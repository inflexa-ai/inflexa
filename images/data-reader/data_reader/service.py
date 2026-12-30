"""`POST /read`: check the grant, run the decoder, and write the log line."""

import asyncio
import dataclasses
import json
import multiprocessing
import socket
import struct
import time
from collections.abc import AsyncIterator, Callable
from contextlib import asynccontextmanager
from typing import Any

from aiohttp import web
from yarl import URL

from data_reader import grant, storage
from data_reader.decoder import DELIMITERS, check_lock, is_named_r, is_named_scan, members, read_file
from data_reader.errors import REASONS, Code, ReadError
from data_reader.limits import (
    ANSWER_BYTES,
    ANSWER_PIECE_BYTES,
    BODY_BYTES,
    BODY_SECONDS,
    GRANT_MARGIN_SECONDS,
    KEYS_BYTES,
    KEYS_FETCH_SECONDS,
    LARGE_BODIES,
    READ_BYTES,
    READ_SECONDS,
    USUAL_BODY_BYTES,
)
from data_reader.request import Read, parse
from data_reader.room import Room, machine_memory

STATUS: dict[Code, int] = {
    "bad_request": 400,
    "grant_expired": 401,
    "grant_invalid": 401,
    "not_found": 404,
    "file_changed": 409,
    "too-large": 422,
    "unsupported": 422,
    "storage_failed": 502,
    "busy": 503,
}

_CELL_FORMATS = ("h5ad", "h5mu", "loom", "10x", "h5seurat", "rds", "rdata", "10x-folder", "fcs")
_IMAGE_FORMATS = ("ome-tiff", "tiff", "imagej", "svs", "ndpi", "czi", "nd2", "lif", "mrxs", "lsm", "qptiff", "leica-scn", "biorad-scn")
_RUN_FORMATS = ("thermo-raw", "mzml", "mzxml", "mgf")
_TABLE_FORMATS = ("xlsx", "xlsb", "xls", "ods", "sas7bdat", "xpt", "sav", "dta", "parquet", "csv", "gmt", "biom", "fastq")
_FORMATS = (*_CELL_FORMATS, *_IMAGE_FORMATS, *_RUN_FORMATS, *_TABLE_FORMATS, "cool", "mcool", "bam", "vcf", "nifti", "dicom")
# The first ending that fits a name gives its format.
_ENDINGS = {
    ".ome.tif": "ome-tiff",
    ".ome.tiff": "ome-tiff",
    ".tif": "tiff",
    ".rda": "rdata",
    ".h5": "10x",
    ".raw": "thermo-raw",
    **{f".{name}{packed}": "csv" for name in DELIMITERS for packed in ("", ".gz")},
    "matrix.mtx": "10x-folder",
    "matrix.mtx.gz": "10x-folder",
    ".zsav": "sav",
    ".vcf.gz": "vcf",
    ".nii": "nifti",
    ".nii.gz": "nifti",
    ".dcm": "dicom",
    ".fq": "fastq",
    ".fq.gz": "fastq",
    ".fastq.gz": "fastq",
    **{f".{name}": name for name in _FORMATS},
}
_LAYOUTS = ("by_cell", "by_feature", "dense", "none", "tiles", "strips", "planes", "made")
_JSON_READS = ("facts", "features", "rows", "aggregate", "alterations", "trace", "pairs", "coverage", "variants", "volume", "measure")
_DECODER_ERRORS = ("bad_request", "not_found", "too-large", "unsupported")
_RANGES = 16_384
_TOLD_BYTES = 10_000

# The parent of each decoder is a process that never holds a grant, thus a decoder cannot find one in its memory.
_PROCESSES = multiprocessing.get_context("forkserver")
_PROCESSES.set_forkserver_preload(["data_reader.warm"])

_READER: web.AppKey["Reader"] = web.AppKey("reader")


@dataclasses.dataclass
class Line:
    """The log line of a read. It holds no address, no grant, and no name from the file."""

    kind: str | None = None
    format: str | None = None
    layout: str | None = None
    cells: int | None = None
    matching: int | None = None
    shown: int | None = None
    storage_bytes: int = 0
    storage_requests: int = 0
    answer_bytes: int = 0
    storage_ms: int = 0
    decoder_ms: int = 0
    total_ms: int = 0
    memory_bytes: int | None = None
    result: str = "internal"
    reason: str | None = None
    needed_bytes: int | None = None

    def refuse(self, error: ReadError, status: int) -> web.Response:
        self.result, self.reason, self.needed_bytes = error.code, error.reason, error.needed
        wait = {"Retry-After": str(error.retry_after)} if error.retry_after else {}
        return web.json_response({"error": error.code}, status=status, headers=wait)

    def tell(self, told: dict[str, Any]) -> None:
        """Take the report of a decoder. A hostile file can control it, thus a text must be one of the known ones."""
        self.format = told.get("format") if told.get("format") in _FORMATS else None
        self.layout = told.get("layout") if told.get("layout") in _LAYOUTS else None
        self.cells, self.matching, self.shown = (_count(told.get(name)) for name in ("cells", "matching", "shown"))
        self.memory_bytes = _count(told.get("memory"))


class Reader:
    def __init__(self, keys: grant.Keys, http: storage.Http, locked: bool) -> None:
        self._keys = keys
        self._http = http
        self._locked = locked
        self._room = Room(machine_memory())
        self._large_bodies = 0

    async def read(self, request: web.Request) -> web.StreamResponse:
        line, started = Line(), time.monotonic()
        try:
            answer = await self._answer(request, line)
        except web.HTTPRequestEntityTooLarge:
            return line.refuse(ReadError("bad_request", "form"), 413)
        except ReadError as error:
            return line.refuse(error, STATUS[error.code])
        except asyncio.CancelledError:
            line.result = "client_gone"
            raise
        except ConnectionError:
            line.result = "client_gone"
            return web.Response()
        else:
            line.result = "ok"
            return answer
        finally:
            line.total_ms = _ms(time.monotonic() - started)
            print(json.dumps(dataclasses.asdict(line)), flush=True)

    async def _answer(self, request: web.Request, line: Line) -> web.StreamResponse:
        # A page can send another type to any address without a question of the browser (CORS).
        if request.content_type != "application/json" or "Content-Encoding" in request.headers:
            raise ReadError("bad_request", "form")
        granted, read = await self._asked(request, line)
        try:
            async with asyncio.timeout(granted.ends - GRANT_MARGIN_SECONDS - time.time()) as deadline:
                body = await self._body(granted.files, read, line)
                return await _send(request, body, "json" if read.kind in _JSON_READS else "octet-stream", deadline, line)
        except TimeoutError:
            raise ReadError("grant_expired", "token") from None
        except ReadError:
            # The reason of a refusal also tells something of the file.
            if time.time() >= granted.ends - GRANT_MARGIN_SECONDS:
                raise ReadError("grant_expired", "token") from None
            raise

    async def _asked(self, request: web.Request, line: Line) -> tuple[grant.Grant, Read]:
        async with self._place_of_body(request.content_length):
            token, read = parse(await request.read())
            line.kind = read.kind
            return await grant.check(token, self._keys), read

    @asynccontextmanager
    async def _place_of_body(self, length: int | None) -> AsyncIterator[None]:
        if length is not None and length <= USUAL_BODY_BYTES:
            yield
            return
        if self._large_bodies == LARGE_BODIES:
            raise ReadError("busy", "places", retry_after=1)
        self._large_bodies += 1
        try:
            async with asyncio.timeout(BODY_SECONDS):
                yield
        except TimeoutError:
            raise ReadError("bad_request", "form") from None
        finally:
            self._large_bodies -= 1

    async def _body(self, files: list[grant.GrantFile], read: Read, line: Line) -> bytes:
        file = files[0]
        # The decoder gets only the files that it needs.
        files = [file, *(files[at] for at in members([one.path for one in files], read.kind))]
        named_r = is_named_r(file.path)
        memory = self._room.memory_of(named_r or is_named_scan(file.path))
        try:
            # Each read of a file of R goes through all of it.
            if named_r and file.size > READ_BYTES:
                raise ReadError("too-large", "source_bytes", needed=file.size)
            async with self._room.place(memory):
                asked = ([(file.path, file.size) for file in files], read, memory, self._locked)
                return await _decode(storage.Source(self._http, files), asked, line)
        except ReadError as error:
            # Such a read can end before the decoder tells the format.
            if error.code == "too-large" and line.format is None:
                line.format = _named_format(file.path)
            raise


async def _send(request: web.Request, body: bytes, kind: str, deadline: asyncio.Timeout, line: Line) -> web.StreamResponse:
    """Send the answer before the deadline, or raise TimeoutError. An answer that is late after its first piece loses its connection."""
    answer = web.StreamResponse(headers={"Content-Type": f"application/{kind}", "X-Content-Type-Options": "nosniff"})
    answer.content_length = len(body)
    loop, ends, transport = asyncio.get_running_loop(), deadline.when(), request.transport
    if transport is None:
        raise ConnectionResetError
    # A drain then returns only when the socket has everything, thus at most one piece waits in this process, and none after the last drain.
    transport.set_write_buffer_limits(high=0)
    sent = False
    try:
        # A hostile file can make an empty answer, which still has a head.
        for at in range(0, max(1, len(body)), ANSWER_PIECE_BYTES):
            # The deadline ends each wait. This check is for the work since the last one, because a write does not wait first.
            if ends is None or loop.time() >= ends:
                raise TimeoutError
            if not sent:
                await answer.prepare(request)
            sent = True
            piece = memoryview(body)[at : at + ANSWER_PIECE_BYTES]
            await answer.write(piece)
            await request.writer.drain()
            line.answer_bytes += len(piece)
        await answer.write_eof()
    except (TimeoutError, asyncio.CancelledError):
        if sent:
            transport.abort()
        raise
    return answer


async def _decode(source: storage.Source, asked: tuple[Any, ...], line: Line) -> bytes:
    started = time.monotonic()
    try:
        async with asyncio.timeout(READ_SECONDS):
            told, body = await _run(read_file, asked, source)
    except TimeoutError:
        raise ReadError("storage_failed", "storage") if source.waiting else ReadError("too-large", "time") from None
    finally:
        line.storage_bytes, line.storage_requests, line.storage_ms = source.bytes, source.requests, _ms(source.seconds)
        line.decoder_ms = _ms(time.monotonic() - started - source.seconds)
    line.tell(told)
    if told.get("error") is None:
        return body
    # A hostile file can control the decoder, thus only the errors that a decoder has may pass.
    if told["error"] not in _DECODER_ERRORS or told.get("reason") not in REASONS:
        raise ReadError("unsupported", "crash")
    raise ReadError(told["error"], told["reason"], needed=_count(told.get("needed")))


async def platform_locks() -> bool:
    """Whether the platform permits the lock of a decoder. A ReadError means that no decoder started, or that its lock does not hold.

    This also starts the parent of the decoders.
    """
    told, body = await _run(check_lock, (), None)
    if told.get("error") is not None or body not in (b"locked", b"refused"):
        raise ReadError("unsupported", "crash")
    return body == b"locked"


async def _run(target: Callable[..., None], args: tuple[Any, ...], source: storage.Source | None) -> tuple[dict[str, Any], bytes]:
    """Start a decoder, give it the ranges that it asks for, and return its report and its answer. The decoder ends with this call."""
    ours, theirs = socket.socketpair()
    process = _PROCESSES.Process(target=target, args=(theirs, *args), daemon=True)
    writer: asyncio.StreamWriter | None = None
    try:
        with theirs:
            process.start()
        reader, writer = await asyncio.open_unix_connection(sock=ours)
        while count := _numbers("I", await reader.readexactly(4))[0]:
            if source is None or count > _RANGES:
                raise ReadError("unsupported", "crash")
            numbers = _numbers(f"{2 * count}Q", await reader.readexactly(16 * count))
            await source.copy([(start, start + size) for start, size in zip(numbers[::2], numbers[1::2], strict=True)], writer)
        told_size, body_size = _numbers("II", await reader.readexactly(8))
        if told_size > _TOLD_BYTES or body_size > ANSWER_BYTES:
            raise ReadError("unsupported", "crash")
        told = json.loads(await reader.readexactly(told_size))
        if not isinstance(told, dict):
            raise ReadError("unsupported", "crash")
        return told, await reader.readexactly(body_size)
    except (asyncio.IncompleteReadError, ConnectionError, ValueError, RecursionError):
        raise ReadError("unsupported", "crash") from None
    finally:
        # The transport of the writer owns the socket. A close behind its back leaves the number of the socket in the event loop.
        (writer or ours).close()
        if process.pid is not None:
            process.kill()
            # The place of this read is free only when the memory of its decoder is.
            await asyncio.to_thread(process.join)


def _numbers(form: str, data: bytes) -> tuple[int, ...]:
    return struct.unpack(f"<{form}", data)


def _named_format(path: str) -> str | None:
    return next((name for ending, name in _ENDINGS.items() if path.casefold().endswith(ending)), None)


def _count(value: object) -> int | None:
    return value if type(value) is int and 0 <= value < 1 << 63 else None


def _ms(seconds: float) -> int:
    return round(1000 * seconds)


def application(keys_url: URL, origins: frozenset[str], locked: bool) -> web.Application:
    async def cors(request: web.Request, answer: web.StreamResponse) -> None:
        answer.headers["Vary"] = "Origin"
        if (origin := request.headers.get("Origin")) in origins:
            answer.headers["Access-Control-Allow-Origin"] = origin
            answer.headers["Access-Control-Expose-Headers"] = "Retry-After"

    async def preflight(_: web.Request) -> web.Response:
        return web.Response(
            status=204,
            headers={
                "Access-Control-Allow-Methods": "POST",
                "Access-Control-Allow-Headers": "Content-Type",
                "Access-Control-Max-Age": "7200",
            },
        )

    async def reader(app: web.Application) -> AsyncIterator[None]:
        async with storage.session(keys_url) as http:

            async def fetch() -> object:
                body = bytearray()
                async with asyncio.timeout(KEYS_FETCH_SECONDS), http.get(keys_url) as answer:
                    if answer.status != 200:
                        raise ValueError
                    async for piece in answer.content.iter_any():
                        body += piece
                        if len(body) > KEYS_BYTES:
                            raise ValueError
                return json.loads(body)

            app[_READER] = Reader(grant.Keys(fetch), http, locked)
            yield

    async def read(request: web.Request) -> web.StreamResponse:
        return await request.app[_READER].read(request)

    app = web.Application(client_max_size=BODY_BYTES)
    app.on_response_prepare.append(cors)
    app.cleanup_ctx.append(reader)
    app.router.add_post("/read", read)
    app.router.add_options("/read", preflight)
    return app

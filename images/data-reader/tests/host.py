"""A host for the tests and for a laptop: it signs grants and serves the files of a folder as a storage does.

usage: python -m tests.host <folder> [--delay <ms>] [--mbit <n>]
"""

import argparse
import json
import os
import re
import socket
import threading
import time
from collections.abc import Callable
from hashlib import sha256
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any
from urllib.parse import parse_qs, quote, unquote, urlsplit

import jwt
from cryptography.hazmat.primitives.asymmetric import rsa

PIECE = 64 << 10


def new_key() -> rsa.RSAPrivateKey:
    return rsa.generate_private_key(public_exponent=65537, key_size=2048)


def public(key: rsa.RSAPrivateKey, kid: str) -> dict[str, Any]:
    return {**json.loads(jwt.algorithms.RSAAlgorithm.to_jwk(key.public_key())), "kid": kid, "use": "sig", "alg": "RS256"}


def network_address() -> str:
    """The address of this container in its private network. The reader goes there for each host."""
    address = socket.gethostbyname(socket.gethostname())
    assert not address.startswith("127."), "the tests need a network"
    return address


class Host:
    def __init__(self, folder: Path, *, port: int = 0, delay: float = 0, mbit: float = 0) -> None:
        self.folder, self.delay, self.mbit = folder, delay, mbit
        self.key = new_key()
        self.keys = [public(self.key, "first")]
        self.key_requests = 0
        # The path, the query, and the headers of each request for a file.
        self.requests: list[tuple[str, dict[str, str]]] = []
        # A test puts a function here to answer in the place of the storage. It returns False to let the storage answer.
        self.fault: Callable[[BaseHTTPRequestHandler], bool] | None = None
        self._free = 0.0
        self._lock = threading.Lock()
        host = self

        class Handler(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"
            # Without this, each answer waits 40 ms for the confirmation of its headers.
            disable_nagle_algorithm = True

            def log_message(self, *_: object) -> None:
                pass

            def do_GET(self) -> None:
                host._answer(self)

        class Server(ThreadingHTTPServer):
            daemon_threads = True
            request_queue_size = 128

            def handle_error(self, *_: object) -> None:
                pass  # The reader ends connections on purpose.

        self._server = Server(("0.0.0.0", port), Handler)
        self.url = f"http://127.0.0.1:{self._server.server_port}"
        threading.Thread(target=self._server.serve_forever, daemon=True).start()

    def close(self) -> None:
        self._server.shutdown()
        self._server.server_close()

    def file(self, name: str) -> dict[str, Any]:
        path = self.folder / name
        return {
            "path": name,
            "url": f"{self.url}/files/{quote(name)}?signature=a%2Fb%3D",
            "headers": {"If-Match": tag(path)},
            "size": path.stat().st_size,
        }

    def grant(self, *names: str, **claims: Any) -> str:
        now = int(time.time())
        return self.sign({"aud": "data-reader", "iat": now, "exp": now + 300, "files": [self.file(name) for name in names], **claims})

    def sign(self, claims: dict[str, Any], *, kid: str = "first", key: rsa.RSAPrivateKey | None = None) -> str:
        return jwt.encode(claims, key or self.key, algorithm="RS256", headers={"kid": kid})

    def _answer(self, handler: BaseHTTPRequestHandler) -> None:
        address = urlsplit(handler.path)
        if address.path == "/keys":
            self.key_requests += 1
            return send(handler, 200, json.dumps({"keys": self.keys}).encode())
        if address.path == "/grant":
            name = parse_qs(address.query)["path"][0]
            if not (self.folder / name).resolve().is_relative_to(self.folder.resolve()) or not (self.folder / name).is_file():
                return send(handler, 404, b"{}")
            return send(handler, 200, json.dumps({"grant": self.grant(name, *self._members(name))}).encode())
        self.requests.append((handler.path, dict(handler.headers)))
        time.sleep(self.delay)
        if self.fault and self.fault(handler):
            return None
        self._serve(handler, self.folder / unquote(address.path.removeprefix("/files/")))

    def _members(self, name: str) -> list[str]:
        """The files in the folder of a slide `<folder>.mrxs`, or the two tables beside a matrix of 10x, by their names below the folder of
        the host."""
        matrix = name.removesuffix(".gz")
        if matrix.endswith("matrix.mtx"):
            front = matrix.removesuffix("matrix.mtx")
            tables = (f"{front}{table}.tsv{end}" for table in ("barcodes", "features", "genes") for end in ("", ".gz"))
            return [one for one in tables if (self.folder / one).is_file()]
        root = os.path.realpath(self.folder)
        slide = os.path.realpath(os.path.join(root, name[: -len(".mrxs")]))
        if not name.casefold().endswith(".mrxs") or not slide.startswith(root + os.sep) or not os.path.isdir(slide):
            return []
        return [os.path.relpath(os.path.join(slide, one), root) for one in os.listdir(slide)]

    def _serve(self, handler: BaseHTTPRequestHandler, path: Path) -> None:
        asked = re.fullmatch(r"bytes=(\d+)-(\d+)", handler.headers.get("Range", ""))
        if not path.resolve().is_relative_to(self.folder.resolve()) or not path.is_file():
            return send(handler, 404, b"")
        if handler.headers.get("If-Match") != tag(path):
            return send(handler, 412, b"")
        size = path.stat().st_size
        if not asked or int(asked[1]) >= size:
            return send(handler, 416, b"", {"Content-Range": f"bytes */{size}"})
        start, end = int(asked[1]), min(int(asked[2]) + 1, size)
        handler.send_response(206)
        handler.send_header("Content-Range", f"bytes {start}-{end - 1}/{size}")
        handler.send_header("Content-Length", str(end - start))
        handler.end_headers()
        with path.open("rb") as file:
            file.seek(start)
            for at in range(start, end, PIECE):
                piece = file.read(min(PIECE, end - at))
                self._wait_for(len(piece))
                handler.wfile.write(piece)

    def _wait_for(self, count: int) -> None:
        """Share the bandwidth between all connections."""
        if not self.mbit:
            return
        with self._lock:
            self._free = max(self._free, time.monotonic()) + count * 8 / (self.mbit * 1e6)
            wait = self._free - time.monotonic()
        # A sleep is not exact below some milliseconds, thus a connection runs ahead by this time.
        if wait > 0.005:
            time.sleep(wait)


def tag(path: Path) -> str:
    stat = path.stat()
    return f'"{sha256(f"{path.name} {stat.st_mtime_ns} {stat.st_size}".encode()).hexdigest()[:16]}"'


def send(handler: BaseHTTPRequestHandler, status: int, body: bytes, headers: dict[str, str] | None = None) -> None:
    handler.send_response(status)
    for name, value in {"Content-Length": str(len(body)), "Access-Control-Allow-Origin": "*", **(headers or {})}.items():
        handler.send_header(name, value)
    handler.end_headers()
    handler.wfile.write(body)


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("folder", type=Path)
    parser.add_argument("--port", type=int, default=8081)
    parser.add_argument("--delay", type=float, default=0, help="milliseconds for each request")
    parser.add_argument("--mbit", type=float, default=0, help="the bandwidth of the storage")
    asked = parser.parse_args()
    host = Host(asked.folder, port=asked.port, delay=asked.delay / 1000, mbit=asked.mbit)
    print(f"The host signs a grant at {host.url}/grant?path=<file>", flush=True)
    threading.Event().wait()


if __name__ == "__main__":
    main()

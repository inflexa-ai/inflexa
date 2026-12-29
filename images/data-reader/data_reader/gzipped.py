"""A file or a part of one, out of gzip when it is in gzip."""

import zlib
from collections.abc import Iterator

from data_reader.errors import ReadError
from data_reader.limits import MIB, UNPACKED_BYTES
from data_reader.remote import Range, Remote

GZIP = b"\x1f\x8b"
_PIECE_BYTES = 4 * MIB


def unpacked(remote: Remote, place: Range) -> Iterator[bytes]:
    """A file in pieces, out of gzip when it is in gzip. A file can have more than one block of gzip."""
    start, end = place
    remote.seek(start)
    is_packed = remote.read(min(2, end - start)) == GZIP
    done, unpacker = 0, zlib.decompressobj(wbits=31)
    while start < end:
        remote.seek(start)
        piece = remote.read(min(_PIECE_BYTES, end - start))
        start += len(piece)
        if not is_packed:
            yield piece
            continue
        while piece:
            if unpacker.eof:
                unpacker = zlib.decompressobj(wbits=31)
            out = unpacker.decompress(piece, _PIECE_BYTES)
            piece = unpacker.unconsumed_tail or unpacker.unused_data
            if (done := done + len(out)) > UNPACKED_BYTES:
                raise ReadError("too-large", "address_space", needed=done)
            if out:
                yield out
    if is_packed and not unpacker.eof:
        raise ReadError("unsupported", "layout")

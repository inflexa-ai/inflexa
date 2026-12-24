"""The errors of a read, as the contract names them."""

from typing import Literal, get_args

Code = Literal[
    "bad_request",
    "grant_expired",
    "grant_invalid",
    "not_found",
    "file_changed",
    "too-large",
    "unsupported",
    "storage_failed",
    "busy",
]

# The reason goes only to the log. It comes from this list, thus no decoder can write a name of a file there.
Reason = Literal[
    "address",
    "address_space",
    "answer_size",
    "certificate",
    "colors",
    "compression",
    "crash",
    "decode",
    "form",
    "keys",
    "layout",
    "name",
    "outside_file",
    "places",
    "source_bytes",
    "storage",
    "time",
    "token",
    "version",
]

REASONS: tuple[str, ...] = get_args(Reason)


class ReadError(Exception):
    """An answer that is not the asked data. `needed` is the count of bytes that a refused read asked for."""

    def __init__(self, code: Code, reason: Reason, *, needed: int | None = None, retry_after: int | None = None) -> None:
        super().__init__(code, reason)
        self.code = code
        self.reason = reason
        self.needed = needed
        self.retry_after = retry_after

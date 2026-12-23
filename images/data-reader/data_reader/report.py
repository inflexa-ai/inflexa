"""What a decoder tells the log line about a file. It holds no name of the file."""

from dataclasses import dataclass


@dataclass
class Report:
    format: str | None = None
    layout: str | None = None
    cells: int | None = None
    matching: int | None = None
    shown: int | None = None

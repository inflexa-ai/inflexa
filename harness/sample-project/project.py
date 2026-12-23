"""The folder and the manifest of the sample project."""

import gzip
import hashlib
import json
from pathlib import Path

MAX_FILE_BYTES = 1024 * 1024
MAX_PROJECT_BYTES = 6 * 1024 * 1024


class Project:
    def __init__(self, root: Path):
        self.root = root
        self.entries: list[dict] = []

    def path(self, name: str) -> Path:
        path = self.root / name
        path.parent.mkdir(parents=True, exist_ok=True)
        return path

    def text(self, name: str, text: str) -> str:
        self.path(name).write_bytes(text.encode())
        return name

    def bytes(self, name: str, content: bytes) -> str:
        self.path(name).write_bytes(content)
        return name

    def gzip(self, name: str, content: bytes) -> str:
        return self.bytes(name, gzip.compress(content, 9, mtime=0))

    def cut(self, name: str, source: str) -> str:
        content = (self.root / source).read_bytes()
        return self.bytes(name, content[: len(content) // 2])

    def add(self, path: str, type: str, viewer: str, see: str, *, parts: dict[str, str] | None = None, **facts) -> None:
        """One thing that a person opens. `path` is a file or a folder, and `parts` names the role of each other file."""
        roles = {path: "data", **(parts or {})}
        if (self.root / path).is_dir():
            roles = {file.relative_to(self.root).as_posix(): "data" for file in (self.root / path).rglob("*") if file.is_file()}
            roles |= parts or {}
        members = []
        for name in sorted(roles):
            content = (self.root / name).read_bytes()
            members.append({"path": name, "role": roles[name], "size": len(content), "sha256": hashlib.sha256(content).hexdigest()})
        self.entries.append(
            {
                "path": path,
                "type": type,
                "viewer": viewer,
                "state": "whole",
                "see": see,
                **{name: fact for name, fact in facts.items() if fact is not None},
                "members": members,
            }
        )

    def manifest(self, study: dict, absent: list[dict]) -> str:
        members = [member for entry in self.entries for member in entry["members"]]
        named = sorted(member["path"] for member in members)
        held = sorted(file.relative_to(self.root).as_posix() for file in self.root.rglob("*") if file.is_file())
        if named != held:
            raise SystemExit(f"these files are not in exactly one entry: {sorted(set(named) ^ set(held)) or 'a file is in two entries'}")
        large = [member["path"] for member in members if member["size"] > MAX_FILE_BYTES]
        total = sum(member["size"] for member in members)
        if large or total > MAX_PROJECT_BYTES:
            raise SystemExit(f"the sample project is too large for git: {total} bytes, large files: {large}")
        entries = sorted(self.entries, key=lambda entry: entry["path"])
        return json.dumps({"study": study, "entries": entries, "absent": absent}, indent=2, ensure_ascii=False) + "\n"

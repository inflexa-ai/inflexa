"""The reader as a process, and a client that knows only the contract."""

import http.client
import json
import os
import socket
import struct
import subprocess
import sys
import threading
import time
from collections.abc import Callable
from dataclasses import dataclass, field
from typing import Any

import numpy as np

ORIGIN = "https://app.example"


@dataclass
class Answer:
    status: int
    headers: dict[str, str]
    json: dict[str, Any]
    arrays: dict[str, np.ndarray[Any, Any]] = field(default_factory=dict)

    @property
    def refusal(self) -> tuple[int, Any]:
        return self.status, self.json.get("error")


class Reader:
    """`module` is the program that starts, which is the one of the image or a hostile form of it."""

    def __init__(self, keys_url: str, module: str = "data_reader", **more: str) -> None:
        with socket.create_server(("127.0.0.1", 0)) as free:
            self.port = free.getsockname()[1]
        settings = {"GRANT_KEYS_URL": keys_url, "ORIGINS": ORIGIN, "PORT": str(self.port), "CLOUD_SECRET": "secret-of-the-service", **more}
        # Only a test sets the time of a read: a value of the shell would change what the tests of the deadline prove.
        inherited = {name: value for name, value in os.environ.items() if name != "READ_SECONDS"}
        self.process = subprocess.Popen([sys.executable, "-m", module], env={**inherited, **settings}, stdout=subprocess.PIPE, text=True)
        self.lines: list[dict[str, Any]] = []
        self._more = threading.Condition()
        threading.Thread(target=self._listen, daemon=True).start()
        until(self._listens)

    def _listens(self) -> bool:
        assert self.process.poll() is None, "the reader ended"
        with socket.socket() as probe:
            return probe.connect_ex(("127.0.0.1", self.port)) == 0

    def _listen(self) -> None:
        assert self.process.stdout
        for text in self.process.stdout:
            with self._more:
                self.lines.append(json.loads(text))
                self._more.notify_all()

    def line(self, at: int) -> dict[str, Any]:
        """The log line with this number. It can come after the answer."""
        with self._more:
            assert self._more.wait_for(lambda: len(self.lines) > at, timeout=10)
            return self.lines[at]

    def next_line(self) -> int:
        """The number of the line of the next read. Earlier lines can still be on their way, thus one more read goes after them."""

        def ends() -> int:
            return sum((line["kind"], line["result"]) == ("column", "grant_invalid") for line in self.lines)

        with self._more:
            before = ends()
        assert self.read("no grant", "column", column="end").refusal == (401, "grant_invalid")
        with self._more:
            assert self._more.wait_for(lambda: ends() > before, timeout=10)
            return len(self.lines)

    def logged(self, **fields: Any) -> None:
        """Wait for a line with these fields. The line of an earlier read can come late, thus a number does not find it."""
        with self._more:
            assert self._more.wait_for(lambda: any(fields.items() <= line.items() for line in self.lines), timeout=10)

    def close(self) -> None:
        self.process.terminate()
        self.process.wait(timeout=10)

    def post(self, body: bytes, headers: dict[str, str] | None = None, method: str = "POST") -> Answer:
        connection = http.client.HTTPConnection("127.0.0.1", self.port, timeout=30)
        try:
            connection.request(method, "/read", body, {"Content-Type": "application/json", **(headers or {})})
            response = connection.getresponse()
            data = response.read()
        finally:
            connection.close()
        found = dict(response.headers)
        if found.get("Content-Type") == "application/octet-stream":
            return Answer(response.status, found, *decoded(data))
        return Answer(response.status, found, json.loads(data) if data else {})

    def read(self, grant: str, kind: str, *, limit: int = 500_000, region: Any = None, **asked: Any) -> Answer:
        request = {"grant": grant, "limit": limit, "read": {"kind": kind, **asked}}
        return self.post(json.dumps({**request, "region": region} if region else request).encode())

    def hang_up(self, grant: str, after: Callable[[], None]) -> None:
        """Send a read, and end the connection before its answer."""
        connection = http.client.HTTPConnection("127.0.0.1", self.port, timeout=30)
        request = {"grant": grant, "limit": 1, "read": {"kind": "facts"}}
        connection.request("POST", "/read", json.dumps(request), {"Content-Type": "application/json"})
        after()
        connection.close()

    def feature(self, grant: str, name: str, **asked: Any) -> np.ndarray[Any, Any]:
        """A whole feature: all its parts at the same time, joined."""
        parts = self.read(grant, "facts", **asked).json["featureParts"]
        answers = [self.read(grant, "feature", feature=name, part=part, **asked) for part in range(parts)]
        assert [answer.status for answer in answers] == [200] * parts
        return np.concatenate([answer.arrays["values"] for answer in answers])


def decoded(data: bytes) -> tuple[dict[str, Any], dict[str, np.ndarray[Any, Any]]]:
    [length] = struct.unpack_from("<I", data)
    header = json.loads(data[4 : 4 + length])
    at, arrays = 4 + length, {}
    for array in header["arrays"]:
        at += -at % 8
        arrays[array["name"]] = np.frombuffer(data, f"<{array['type']}", array["length"], at)
        at += arrays[array["name"]].nbytes
    assert at == len(data)
    return header, arrays


def until(test: Any, seconds: float = 10) -> None:
    end = time.monotonic() + seconds
    while not test():
        assert time.monotonic() < end, "it did not come in time"
        time.sleep(0.01)

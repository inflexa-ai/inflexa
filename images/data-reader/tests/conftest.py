from collections.abc import Iterator
from pathlib import Path

import pytest

from tests import study
from tests.client import Reader
from tests.host import Host
from tests.image_file import File


@pytest.fixture(scope="session")
def host(tmp_path_factory: pytest.TempPathFactory) -> Iterator[Host]:
    folder = tmp_path_factory.mktemp("files")
    study.write_all(folder)
    host = Host(folder)
    yield host
    host.close()


@pytest.fixture(scope="session")
def files(host: Host) -> Path:
    return host.folder


@pytest.fixture(scope="session")
def reader(host: Host) -> Iterator[Reader]:
    reader = Reader(f"{host.url}/keys")
    yield reader
    reader.close()


@pytest.fixture(autouse=True)
def no_fault(host: Host) -> Iterator[None]:
    yield
    host.fault = None


@pytest.fixture
def file(reader: Reader, host: Host, files: Path) -> Iterator[File]:
    made = File(reader, host, files)
    yield made
    (files / "image.tif").unlink(missing_ok=True)

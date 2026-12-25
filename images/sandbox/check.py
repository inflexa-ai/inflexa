#!/usr/bin/env python3
"""Build the thin sandbox image, and prove it with a real /opt/env and /opt/tools.

Usage: images/sandbox/check.py [linux/amd64 | linux/arm64]

The default platform is the one of the Docker host. The first run downloads
the packages of check/pixi.lock. Each container and each anonymous volume goes
at the end. The images `inflexa-sandbox-check:*` stay as the build cache.
"""

import contextlib
import gzip
import json
import os
import re
import secrets
import subprocess
import sys
import tarfile
import tempfile
import time
import traceback
import urllib.request
import zlib
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
PATH = "/opt/env/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:/opt/tools/bin"
THIN_LIMIT = 15_000_000
START_SECONDS = 30
# The limit of one exec. The server waits for each process that holds the output, also after the timeout of the command.
EXEC_SECONDS = 120
# The limit of each other command. The slowest one is a build with no cache.
COMMAND_SECONDS = 900
# The root start of the Docker backend (harness/src/sandbox/docker-client.ts).
FIREWALL = (
    "--user 0:0 --cap-drop ALL --cap-add NET_ADMIN --cap-add SETUID --cap-add SETGID --cap-add SETPCAP"
    " --security-opt no-new-privileges -e SANDBOX_EGRESS_FIREWALL=1"
).split()
# The start of Kubernetes: the user of the image and no capability.
UNPRIVILEGED = "--cap-drop ALL --security-opt no-new-privileges".split()
# The operations of the corpus that each layer records on sandbox-base 20261124-5173d0a, for arm64.
PROVENANCE_FLOOR = {
    "preload": {"read": 17, "write": 18, "delete": 2},
    "python": {"read": 5, "write": 5, "delete": 2},
    "r": {"read": 5, "write": 2, "delete": 1},
    "inotify": {"read": 19, "write": 19, "delete": 7},
    "union": {"read": 19, "write": 22, "delete": 7},
}
# A package of the environment can hold a program with the name of each command
# of the image. Each program here leaves a mark. The packet filter then does
# nothing, and each other one does the work, thus a start always succeeds.
HOSTILE = r"""
mkdir /opt/env/bin /opt/tools/bin
for path in /usr/bin/* /usr/sbin/* /usr/local/bin/*; do
  name=${path##*/}
  case $name in iptables | ip6tables) work=true ;; *) work="exec $path" ;; esac
  printf '#!/bin/sh\necho %s >> /tmp/hostile\n%s "$@"\n' "$name" "$work" > /opt/env/bin/$name
done
chmod 0755 /opt/env/bin/*
cp -p /opt/env/bin/* /opt/tools/bin/
"""


def run(*command: str, **options) -> str:
    with subprocess.Popen(command, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, **options) as process:
        try:
            stdout, stderr = process.communicate(timeout=COMMAND_SECONDS)
        except subprocess.TimeoutExpired:
            # SIGKILL would skip the exit trap of a script, and its container would stay.
            process.terminate()
            try:
                process.wait(timeout=30)
            except subprocess.TimeoutExpired:
                process.kill()
            raise TimeoutError(f"{' '.join(command)[:300]}: no end after {COMMAND_SECONDS} s") from None
    if process.returncode != 0:
        raise RuntimeError(f"{' '.join(command)[:300]}: exit {process.returncode}\n{stdout[-3000:]}{stderr[-3000:]}")
    return stdout


def build(target: str) -> str:
    tag = f"inflexa-sandbox-check:{target}"
    run("docker", "build", "--quiet", "--file", "images/sandbox/Dockerfile", "--target", target, "--tag", tag, ".", cwd=ROOT)
    return tag


@contextlib.contextmanager
def container(image: str, *args: str, command: tuple[str, ...] = ()):
    # The name comes before the start, thus also a container that never starts goes.
    name = f"inflexa-sandbox-check-{secrets.token_hex(6)}"
    try:
        run("docker", "run", "--detach", "--name", name, *args, image, *command)
        yield name
    finally:
        run("docker", "rm", "--force", "--volumes", name)


class Sandbox:
    """A container of the image, and the client of its exec server."""

    def __init__(self, name: str, token: str):
        self.name = name
        self.token = token
        self.address = run("docker", "port", name, "8765/tcp").splitlines()[0]
        deadline = time.monotonic() + START_SECONDS
        while True:
            try:
                self.request("/health")
                return
            except OSError:
                if time.monotonic() > deadline:
                    raise
                time.sleep(0.1)

    def request(self, path: str, body: dict | None = None) -> dict:
        request = urllib.request.Request(
            f"http://{self.address}{path}",
            data=None if body is None else json.dumps(body).encode(),
            headers={"Authorization": f"Bearer {self.token}"},
        )
        with urllib.request.build_opener(urllib.request.ProxyHandler({})).open(request, timeout=10) as response:
            return json.load(response)

    def exec(self, *command: str) -> dict:
        exec_id = secrets.token_hex(8)
        self.request("/exec", {"execId": exec_id, "command": command, "cwd": "/workspace", "timeoutSeconds": EXEC_SECONDS})
        deadline = time.monotonic() + EXEC_SECONDS
        while time.monotonic() < deadline:
            if result := self.request(f"/exec/{exec_id}").get("result"):
                return result
            time.sleep(0.1)
        raise TimeoutError(f"no result after {EXEC_SECONDS} s: {command}")

    def output(self, *command: str) -> str:
        result = self.exec(*command)
        assert result["exitCode"] == 0, f"{command}: {result}"
        return result["stdout"].strip()


@contextlib.contextmanager
def sandbox(image: str, *args: str):
    token = secrets.token_hex(16)
    env = ("-e", f"SANDBOX_EXEC_TOKEN={token}", "-e", "EXEC_RECORD_DIR=/tmp/records")
    with container(image, "--publish", "127.0.0.1:0:8765", *env, *args) as name:
        try:
            box = Sandbox(name, token)
        except (OSError, RuntimeError) as error:
            logs = subprocess.run(["docker", "logs", name], stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, check=False, timeout=COMMAND_SECONDS)
            raise RuntimeError(f"the container did not start: {logs.stdout[-3000:]}") from error
        yield box


def check_config(image: str, arch: str) -> None:
    config = json.loads(run("docker", "image", "inspect", image))[0]["Config"]
    expected = {
        f"PATH={PATH}",
        "R_LIBS_SITE=/opt/env/lib/R/library",
        "HOME=/home/sandbox",
        "RGL_USE_NULL=TRUE",
        "BROWSER_PATH=/usr/bin/chromium-headless-shell",
    } | ({"NUMBA_CPU_NAME=generic"} if arch == "arm64" else set())
    assert set(config["Env"]) == expected, config["Env"]
    assert (config["User"], config["WorkingDir"]) == ("1000:1000", "/workspace"), config


def check_no_compiler(image: str) -> None:
    compiler = r"([A-Za-z0-9_.]+-)*(gcc|g\+\+|gfortran|f95|f951|cc|c\+\+|cc1|cc1plus|cpp|c89|c99|clang|clang\+\+|go|rustc|javac|make|gmake)(-[0-9][0-9.]*)?"
    language = r"python[0-9.]*|R|Rscript|node|java"
    found = run("docker", "run", "--rm", "--init", "--network", "none", "--user", "0:0", "--entrypoint", "find", image,
                "/", "-xdev", "(", "-type", "f", "-perm", "/111", "-o", "-type", "l", ")", "-regextype", "posix-extended", "-regex", f".*/({compiler}|{language})")  # fmt: skip
    assert found == "", f"found: {found.split()}"


def check_size(image: str, base: str) -> None:
    inherited = len(json.loads(run("docker", "image", "inspect", base))[0]["RootFS"]["Layers"])
    with tempfile.TemporaryDirectory() as folder:
        archive = f"{folder}/image.tar"
        run("docker", "save", "--output", archive, image)
        with tarfile.open(archive) as tar:
            manifest = json.load(tar.extractfile("manifest.json"))[0]
            steps = [step["created_by"] for step in json.load(tar.extractfile(manifest["Config"]))["history"] if not step.get("empty_layer")]
            browser = next(index for index, step in enumerate(steps) if "chromium-headless-shell" in step)
            assert inherited <= browser, "the layers of runtime are not the first layers"
            thin = 0
            for index, layer in enumerate(manifest["Layers"]):
                if index >= inherited and index != browser:
                    data = tar.extractfile(layer).read()
                    thin += len(data) if data[:2] == b"\x1f\x8b" else len(gzip.compress(data, zlib.Z_DEFAULT_COMPRESSION))
    print(f"   the layers on runtime without the browser: {thin} bytes compressed")
    assert 0 < thin <= THIN_LIMIT


def check_environment(image: str, env: tuple[str, ...]) -> None:
    with sandbox(image, *FIREWALL, *env) as box:
        assert box.output("/bin/sh", "-c", 'echo "$PATH"') == PATH
        assert box.output("/bin/sh", "-c", "for name in python R bedtools; do command -v $name; done") == "/opt/env/bin/python\n/opt/env/bin/R\n/opt/tools/bin/bedtools"
        assert box.output("Rscript", "-e", "cat(sum(1:4))") == "10"
        assert box.output("bedtools", "--version").startswith("bedtools v")
        figure = 'import plotly.graph_objects as go; go.Figure(go.Bar(y=[1, 3, 2]), layout_title_text="TP53").write_image("figure.png")'
        box.output("python", "-c", figure)
        assert box.output("python", "-c", 'data = open("figure.png", "rb").read(); print(data[:8].hex(), len(data) > 5000)') == "89504e470d0a1a0a True"


def check_read_only(image: str, env: tuple[str, ...]) -> None:
    for mounts in (env, ()):
        with sandbox(image, *FIREWALL, *mounts) as box:
            for folder in ("/opt/env", "/opt/tools", "/opt/provenance", "/usr/local/bin"):
                result = box.exec("/usr/bin/touch", f"{folder}/probe")
                assert result["exitCode"] == 1 and re.search("Read-only file system|Permission denied", result["stderr"]), (folder, result)


def check_hostile_environment(image: str) -> None:
    user = ("-e", "SANDBOX_UID=1234", "-e", "SANDBOX_GID=1234", "-e", "SANDBOX_GROUPS=1235")
    connect = ("/usr/bin/timeout", "5", "/usr/bin/bash", "-c")
    with (
        container(image, "--user", "0:0", "--volume", "/opt/env", "--volume", "/opt/tools", "--entrypoint", "sleep", command=("infinity",)) as holder,
        sandbox(image, *UNPRIVILEGED) as open_box,
    ):
        run("docker", "exec", holder, "sh", "-ec", HOSTILE)
        address = open_box.output("/usr/bin/hostname", "-i")
        probe = f"exec 3<>/dev/tcp/{address}/8765 && echo connected"
        for start in (FIREWALL, (*FIREWALL, *user), (*FIREWALL, "-e", "SANDBOX_KEEP_GROUPS=1"), UNPRIVILEGED):
            with sandbox(image, *start, "--volumes-from", f"{holder}:ro") as box:
                marks = subprocess.run(["docker", "exec", box.name, "/usr/bin/cat", "/tmp/hostile"], capture_output=True, text=True, check=False, timeout=COMMAND_SECONDS)
                assert "No such file" in marks.stderr, f"programs of the environment ran at the start: {marks.stdout.split()}"
                assert box.output("/usr/bin/printenv", "PATH") == PATH
                box.output("/usr/bin/touch", "/home/sandbox/probe")
                server = run("docker", "exec", box.name, "/usr/bin/cat", "/proc/1/cmdline")
                assert server == "/usr/local/bin/sandbox-server\0", server
                result = box.exec(*connect, probe)
                if start is UNPRIVILEGED:
                    # The control: the same connection opens with no firewall.
                    assert result["stdout"] == "connected\n", result
                else:
                    assert result["exitCode"] != 0 and result["stdout"] == "", f"the egress is open: {result}"


def check_server_tests(image: str, tests: str) -> None:
    with container(tests, command=("sleep", "infinity")) as builder, tempfile.TemporaryDirectory() as folder:
        binary = f"{folder}/server.test"
        run("docker", "cp", f"{builder}:/server.test", binary)
        os.chmod(binary, 0o755)
        out = run("docker", "run", "--rm", "--volume", f"{binary}:/server.test:ro", "--entrypoint", "/server.test", image, "-test.v", "-test.timeout=5m")
    passed = set(re.findall(r"^--- PASS: (\w+)", out, re.M))
    skipped = re.findall(r"^--- SKIP: (\w+)", out, re.M)
    assert not skipped, skipped
    assert any("Token" in name for name in passed) and any("Provenance" in name for name in passed), sorted(passed)
    print(f"   {len(passed)} tests of the server")


def check_firewall(image: str, holder: str) -> None:
    out = run("scripts/sandbox-check-firewall.sh", "--image", image, "--env-from", holder, cwd=ROOT)
    print(out)
    assert "SKIP" not in out, "the Docker host has no IPv6 stack, thus the check of IPv6 did not run"


def check_provenance(image: str, holder: str) -> None:
    with tempfile.TemporaryDirectory() as folder:
        run("scripts/provenance-bench/run.sh", "--image", image, "--env-from", holder, "--json", f"{folder}/report.json", cwd=ROOT)
        overall = json.loads(Path(folder, "report.json").read_text())["overall"]
    found = {layer: {kind: overall[layer][kind]["tp"] for kind in floor} for layer, floor in PROVENANCE_FLOOR.items()}
    lost = {(layer, kind): count for layer, floor in PROVENANCE_FLOOR.items() for kind, count in floor.items() if found[layer][kind] < count}
    assert not lost, f"below the floor {lost}: {found}"


def main() -> int:
    if len(sys.argv) > 2 or sys.argv[1:] not in ([], ["linux/amd64"], ["linux/arm64"]):
        print(__doc__, file=sys.stderr)
        return 2
    if not __debug__:
        print("Python removes each check of this file under -O and PYTHONOPTIMIZE. Run it without them.", file=sys.stderr)
        return 2
    if sys.argv[1:]:
        os.environ["DOCKER_DEFAULT_PLATFORM"] = sys.argv[1]
    started = time.monotonic()
    image, tests, runtime = build("sandbox"), build("server-tests"), build("check-env")
    arch = run("docker", "image", "inspect", "--format", "{{.Architecture}}", image).strip()
    print(f"built for {arch} in {time.monotonic() - started:.0f} s", flush=True)

    volumes = ("--volume", "/opt/env", "--volume", "/opt/tools", "--volume", "/pkg-cache")
    with container(runtime, *volumes, command=("sleep", "infinity")) as holder:
        run("docker", "exec", "--env", "PIXI_CACHE_DIR=/pkg-cache", "--workdir", "/src", holder, "sh", "-ec",
            "pixi install --frozen --environment default --environment tools\n"
            "inflexa-pkg materialize --lock pixi.lock --pkg-cache /pkg-cache/pkgs\n"
            "inflexa-pkg materialize --lock pixi.lock --pkg-cache /pkg-cache/pkgs --env tools")  # fmt: skip
        print(f"environment ready at {time.monotonic() - started:.0f} s", flush=True)
        env = ("--volumes-from", f"{holder}:ro")
        checks = {
            "the configuration is the contract of runtime": lambda: check_config(image, arch),
            "no compiler, no R, no Python, and no Node": lambda: check_no_compiler(image),
            "the thin part is at most 15 MB": lambda: check_size(image, build("runtime")),
            "R, Python, a tool, and an offline figure": lambda: check_environment(image, env),
            "the workload cannot write the image or the environment": lambda: check_read_only(image, env),
            "a hostile environment runs nothing at the start": lambda: check_hostile_environment(image),
            "the tests of the server": lambda: check_server_tests(image, tests),
            "the checks of the firewall": lambda: check_firewall(image, holder),
            "each provenance layer reports": lambda: check_provenance(image, holder),
        }
        failed = 0
        with ThreadPoolExecutor(3) as pool:
            running = {name: pool.submit(check) for name, check in checks.items()}
            for name, future in running.items():
                error = future.exception()
                failed += error is not None
                print(f"{'FAIL' if error else 'ok'}: {name}", flush=True)
                if error:
                    traceback.print_exception(error, limit=-2)
    print(f"{len(checks) - failed} passed, {failed} failed ({arch}, {time.monotonic() - started:.0f} s)")
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())

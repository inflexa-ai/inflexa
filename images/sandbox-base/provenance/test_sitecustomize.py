"""Tests for Python provenance of deletes with directory file descriptors."""

import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest


HOOK = Path(__file__).with_name("sitecustomize.py")
CHILD = """
import importlib.util
import json
import os
import shutil
import sys

hook, root, scenario = sys.argv[1:]
spec = importlib.util.spec_from_file_location("provenance_hook", hook)
track = importlib.util.module_from_spec(spec)
spec.loader.exec_module(track)
watched = os.path.join(root, "watched")
outside = os.path.join(root, "outside")
track.DATA_PREFIXES = (watched + os.sep,)
events = []
track._send = lambda path, op: events.append((path, op)) if op == "delete" else None
sys.addaudithook(track._audit_hook)

if scenario == "outside":
    os.chdir(watched)
    fd = os.open(outside, os.O_RDONLY | os.O_DIRECTORY)
    try:
        os.remove("item", dir_fd=fd)
    finally:
        os.close(fd)
elif scenario == "inside":
    os.chdir(outside)
    fd = os.open(watched, os.O_RDONLY | os.O_DIRECTORY)
    try:
        os.remove("item", dir_fd=fd)
    finally:
        os.close(fd)
elif scenario == "absolute":
    os.chdir(outside)
    fd = os.open(outside, os.O_RDONLY | os.O_DIRECTORY)
    try:
        os.remove(os.path.join(watched, "item"), dir_fd=fd)
    finally:
        os.close(fd)
elif scenario == "cwd":
    os.chdir(watched)
    os.remove("item")
elif scenario == "invalid":
    os.chdir(watched)
    try:
        os.remove("item", dir_fd=999999)
    except OSError:
        pass
elif scenario == "rmtree":
    os.chdir(watched)
    shutil.rmtree(outside)
print(json.dumps(events))
"""


class DeleteProvenanceTests(unittest.TestCase):
    def run_scenario(self, scenario):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory).resolve()
            for name in ("watched", "outside"):
                (root / name).mkdir()
                (root / name / "item").touch()
            env = os.environ.copy()
            env.pop("PROVENANCE_SOCKET", None)
            result = subprocess.run(
                [sys.executable, "-c", CHILD, str(HOOK.resolve()), str(root), scenario],
                check=True,
                capture_output=True,
                text=True,
                env=env,
            )
            return json.loads(result.stdout), str(root / "watched" / "item")

    def test_outside_directory_is_not_reported_as_cwd(self):
        events, _ = self.run_scenario("outside")
        self.assertEqual(events, [])

    def test_watched_directory_is_resolved_from_fd(self):
        events, path = self.run_scenario("inside")
        self.assertEqual(events, [[path, "delete"]])

    def test_absolute_path_ignores_directory_fd(self):
        events, path = self.run_scenario("absolute")
        self.assertEqual(events, [[path, "delete"]])

    def test_relative_path_without_fd_uses_cwd(self):
        events, path = self.run_scenario("cwd")
        self.assertEqual(events, [[path, "delete"]])

    def test_invalid_directory_fd_does_not_report_cwd(self):
        events, _ = self.run_scenario("invalid")
        self.assertEqual(events, [])

    def test_rmtree_outside_does_not_report_watched_files(self):
        events, _ = self.run_scenario("rmtree")
        self.assertEqual(events, [])


if __name__ == "__main__":
    unittest.main()

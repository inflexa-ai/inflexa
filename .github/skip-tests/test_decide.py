import contextlib
import io
import subprocess
import tempfile
import unittest
from pathlib import Path

import decide

MANIFEST = '{\n    "name": "h",\n    "version": "%s",\n    "type": "%s"\n}\n'
JOB_NAMES = ["tested before", "test (cli)", "test (harness, part 1)", "test (harness)"]


def job(name, conclusion="success", at_head="success"):
    steps = [{"name": decide.AT_HEAD_STEP, "conclusion": at_head}] if name == "tested before" else []
    return {"name": name, "conclusion": conclusion, "steps": steps}


REAL = [job(name) for name in JOB_NAMES]
SKIPPED = [job(name, "skipped" if "part" in name else "success") for name in JOB_NAMES]
BEHIND_MAIN = [job(name, at_head="skipped") for name in JOB_NAMES]


class Decide(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.repo = Path(folder.name)
        self.git("init", "-q")
        self.commit({"harness/package.json": MANIFEST % ("1.0.0", "module")})
        self.commit({"a.txt": "a\n"})

    def git(self, *args):
        config = ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false"]
        subprocess.run(["git", *config, *args], cwd=self.repo, check=True, capture_output=True)

    def commit(self, files):
        for name, text in files.items():
            path = self.repo / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(text)
        self.git("add", "-A")
        self.git("commit", "-q", "-m", "c")

    def tree(self, commit="HEAD"):
        return decide.tree_of(commit, self.repo)

    def decide(self, runs, on_main=True):
        """`runs` holds a (tree, jobs) pair for each successful run, newest first."""

        def api(path):
            if "/jobs?" in path:
                jobs = runs[int(path.split("/runs/")[1].split("/")[0])][1]
                return {"total_count": len(jobs), "jobs": jobs}
            page = int(path.split("&page=")[1])
            listed = [{"id": i, "html_url": f"run/{i}", "head_commit": {"tree_id": tree}}
                      for i, (tree, _) in enumerate(runs)]
            return {"workflow_runs": listed[(page - 1) * decide.PAGE_SIZE:page * decide.PAGE_SIZE]}

        log = io.StringIO()
        with contextlib.redirect_stdout(log):
            url = decide.decide("o/r", on_main, api=api, cwd=self.repo)
        # An error also gives None, thus a test must not pass because of one.
        self.assertEqual(log.getvalue(), "")
        return url

    def test_same_tree(self):
        self.assertEqual(self.decide([(self.tree(), REAL)], on_main=False), "run/0")

    def test_same_tree_on_a_later_page(self):
        runs = [("other", REAL)] * decide.PAGE_SIZE + [(self.tree(), REAL)]
        self.assertEqual(self.decide(runs), f"run/{decide.PAGE_SIZE}")

    def test_other_tree(self):
        self.assertIsNone(self.decide([("other", REAL)]))

    def test_version_only_commit_uses_the_parent(self):
        self.commit({"harness/package.json": MANIFEST % ("1.1.0", "module")})
        self.assertEqual(self.decide([(self.tree("HEAD^"), REAL)]), "run/0")

    def test_version_only_commit_outside_main_does_not_use_the_parent(self):
        self.commit({"harness/package.json": MANIFEST % ("1.1.0", "module")})
        self.assertIsNone(self.decide([(self.tree("HEAD^"), REAL)], on_main=False))

    def test_version_plus_another_line(self):
        self.commit({"harness/package.json": MANIFEST % ("1.1.0", "commonjs")})
        self.assertIsNone(self.decide([(self.tree("HEAD^"), REAL)]))

    def test_version_plus_another_file(self):
        self.commit({"harness/package.json": MANIFEST % ("1.1.0", "module"), "a.txt": "b\n"})
        self.assertIsNone(self.decide([(self.tree("HEAD^"), REAL)]))

    def test_version_plus_a_new_mode(self):
        (self.repo / "harness/package.json").chmod(0o755)
        self.commit({"harness/package.json": MANIFEST % ("1.1.0", "module")})
        self.assertIsNone(self.decide([(self.tree("HEAD^"), REAL)]))

    def test_version_of_another_manifest(self):
        self.commit({"other/package.json": MANIFEST % ("1.0.0", "module")})
        self.commit({"other/package.json": MANIFEST % ("1.1.0", "module")})
        self.assertIsNone(self.decide([(self.tree("HEAD^"), REAL)]))

    def test_api_error(self):
        def api(path):
            raise subprocess.CalledProcessError(1, "gh")

        log = io.StringIO()
        with contextlib.redirect_stdout(log):
            self.assertIsNone(decide.decide("o/r", True, api=api, cwd=self.repo))
        self.assertIn("CalledProcessError", log.getvalue())

    def test_only_a_skipped_run(self):
        self.assertIsNone(self.decide([(self.tree(), SKIPPED)]))

    def test_real_run_behind_a_skipped_run(self):
        self.assertEqual(self.decide([(self.tree(), SKIPPED), (self.tree(), REAL)]), "run/1")

    def test_run_that_tested_a_merge_with_other_content(self):
        self.assertIsNone(self.decide([(self.tree(), BEHIND_MAIN)]))


if __name__ == "__main__":
    unittest.main()

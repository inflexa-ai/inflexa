"""Tells test.yml if an earlier run of it already tested the content of this commit.

Writes `tested` and `at_head` (each `true` or `false`) to $GITHUB_OUTPUT.
Every doubt and every error gives `tested=false`, thus the tests run.
"""

import json
import os
import re
import subprocess
import sys
from datetime import datetime, timedelta, timezone

WORKFLOW = "test.yml"
MAX_AGE = timedelta(days=2)
PAGE_SIZE = 100
# The API gives at most 1000 runs for a filtered list.
MAX_PAGES = 10

# test.yml gives this name to a step that runs only when the checked-out tree is
# the tree of the head commit. The API reports the head commit of a pull request,
# but the tests run on its merge with main, which can have other content.
AT_HEAD_STEP = "Tests run on the tree of the head commit"

MANIFEST = r"(?:cli|harness|prov-kernel)/package\.json"
# The four spaces select the top-level field. A line of any other form (another
# file, another field, a new mode) makes the commit more than a version change.
VERSION_DIFF_LINE = re.compile(
    rf"diff --git a/{MANIFEST} b/{MANIFEST}"
    r"|index [0-9a-f]+\.\.[0-9a-f]+ 100644"
    rf"|--- a/{MANIFEST}"
    rf"|\+\+\+ b/{MANIFEST}"
    r"|@@ .*"
    r'|[-+]    "version": "[^"]*",'
)


def git(*args, cwd=None):
    return subprocess.run(["git", *args], cwd=cwd, check=True, capture_output=True, text=True).stdout


def github_api(path):
    result = subprocess.run(["gh", "api", path], check=True, capture_output=True, text=True, timeout=60)
    return json.loads(result.stdout)


def tree_of(commit, cwd=None):
    return git("rev-parse", "--verify", f"{commit}^{{tree}}", cwd=cwd).strip()


def changes_only_versions(cwd=None):
    diff = git("diff", "--no-ext-diff", "--no-textconv", "--no-color", "--no-renames",
               "--src-prefix=a/", "--dst-prefix=b/", "-U0", "HEAD^", "HEAD", cwd=cwd)
    lines = diff.splitlines()
    return bool(lines) and all(VERSION_DIFF_LINE.fullmatch(line) for line in lines)


def ran_the_tests(jobs):
    """True if no job was skipped and the tests ran on the tree of the head commit.

    A run that skipped its tests has skipped jobs, thus it is never a proof, and
    each proof is a real run.
    """
    if jobs["total_count"] != len(jobs["jobs"]):
        return False
    if not all(job["conclusion"] == "success" for job in jobs["jobs"]):
        return False
    return any(
        step["name"] == AT_HEAD_STEP and step["conclusion"] == "success"
        for job in jobs["jobs"]
        for step in job["steps"]
    )


def find_real_run(trees, repo, api, now):
    since = (now - MAX_AGE).strftime("%Y-%m-%dT%H:%M:%SZ")
    for page in range(1, MAX_PAGES + 1):
        runs = api(f"repos/{repo}/actions/workflows/{WORKFLOW}/runs"
                   f"?status=success&created=%3E%3D{since}&per_page={PAGE_SIZE}&page={page}")["workflow_runs"]
        for run in runs:
            # `head_commit` is null when GitHub no longer has the commit.
            if (run["head_commit"] or {}).get("tree_id") not in trees:
                continue
            if ran_the_tests(api(f"repos/{repo}/actions/runs/{run['id']}/jobs?per_page=100")):
                return run["html_url"]
        if len(runs) < PAGE_SIZE:
            break
    return None


def decide(repo, on_main, api=github_api, now=None, cwd=None):
    """The URL of the run that tested this content, or None if the tests must run."""
    try:
        trees = {tree_of("HEAD", cwd)}
        if on_main and changes_only_versions(cwd):
            trees.add(tree_of("HEAD^", cwd))
        return find_real_run(trees, repo, api, now or datetime.now(timezone.utc))
    except Exception as error:
        print(f"::warning::cannot look for an earlier run, thus the tests run: {error!r}")
        return None


def main():
    url = decide(
        repo=os.environ["GITHUB_REPOSITORY"],
        on_main=os.environ["GITHUB_EVENT_NAME"] == "push" and os.environ["GITHUB_REF"] == "refs/heads/main",
    )
    print(f"already tested: {url}" if url else "no earlier run tested this content")
    at_head = tree_of("HEAD") == tree_of(os.environ["HEAD_SHA"])
    with open(os.environ["GITHUB_OUTPUT"], "a", encoding="utf-8") as output:
        output.write(f"tested={'true' if url else 'false'}\nat_head={'true' if at_head else 'false'}\n")


if __name__ == "__main__":
    sys.exit(main())

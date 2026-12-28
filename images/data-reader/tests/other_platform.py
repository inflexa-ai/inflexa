"""The hostile reader on a platform that answers `CALLS` with the error number `ANSWER`. With 0, the calls seem to work."""

import os
import sys

import pyseccomp

if __name__ == "__main__":
    answer = pyseccomp.ERRNO(int(os.environ["ANSWER"]))
    rules = pyseccomp.SyscallFilter(pyseccomp.ALLOW)
    for name in os.environ.get("CALLS", "prctl seccomp").split():
        rules.add_rule(answer, name)
    rules.load()
    os.execv(sys.executable, [sys.executable, "-m", "tests.hostile_reader"])

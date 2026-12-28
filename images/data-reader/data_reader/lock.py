"""The bounds and the lock of the process that decodes a file."""

import ctypes
import errno
import os
import resource

import pyseccomp

from data_reader.limits import READ_SECONDS

_PERMITTED = (
    "read",
    "readv",
    "write",
    "writev",
    "close",
    "fstat",
    "lseek",
    "munmap",
    "mremap",
    "madvise",
    "brk",
    "futex",
    "sched_yield",
    "sched_getaffinity",
    "set_robust_list",
    "rseq",
    "rt_sigaction",
    "rt_sigprocmask",
    "rt_sigreturn",
    "sigaltstack",
    "restart_syscall",
    "clock_gettime",
    "gettimeofday",
    "getrandom",
    "getrusage",
    "getpid",
    "gettid",
    "exit",
    "exit_group",
)

_CLONE_THREAD = 0x10000
_PROT_EXEC = 4
_NO_NEW_PRIVILEGES = 38
_SET_FILTER = 1


def keep_only(descriptor: int) -> None:
    """Close each open file but this one, which moves to 0. A library that writes to its output then writes to nothing."""
    os.dup2(descriptor, 0)
    os.closerange(1, os.sysconf("SC_OPEN_MAX"))


def bound(memory: int) -> None:
    resource.setrlimit(resource.RLIMIT_AS, (memory, memory))
    resource.setrlimit(resource.RLIMIT_CPU, (READ_SECONDS, READ_SECONDS))
    resource.setrlimit(resource.RLIMIT_CORE, (0, 0))


def refused() -> bool:
    """Whether the platform forbids one of the two calls that load a lock. The library has one error for each failure of the system."""
    library = ctypes.CDLL(None, use_errno=True)
    seccomp = pyseccomp.resolve_syscall(pyseccomp.system_arch(), "seccomp")
    # Without a filter, the second call always fails. EFAULT then means that the platform permits it.
    for call, *arguments in ((library.prctl, _NO_NEW_PRIVILEGES, 1, 0, 0, 0), (library.syscall, seccomp, _SET_FILTER, 0, None)):
        if call(*arguments) == -1 and ctypes.get_errno() == errno.EPERM:
            return True
    return False


def lock() -> pyseccomp.SyscallFilter:
    """The lock. Its `load` takes the rights of this process away, for good."""
    rules = pyseccomp.SyscallFilter(defaction=pyseccomp.ERRNO(errno.EACCES))
    for name in _PERMITTED:
        rules.add_rule(pyseccomp.ALLOW, name)
    # A thread is permitted, because libraries decode with threads. A new process is not.
    rules.add_rule(pyseccomp.ALLOW, "clone", pyseccomp.Arg(0, pyseccomp.MASKED_EQ, _CLONE_THREAD, _CLONE_THREAD))
    # The arguments of clone3 are in memory, where a rule cannot see them. ENOSYS makes the C library use clone.
    rules.add_rule(pyseccomp.ERRNO(errno.ENOSYS), "clone3")
    for name in ("mmap", "mprotect"):
        rules.add_rule(pyseccomp.ALLOW, name, pyseccomp.Arg(2, pyseccomp.MASKED_EQ, _PROT_EXEC, 0))
    return rules

#!/usr/bin/env python3
"""Measure sandbox provenance capture precision and recall against strace.

Drives a deterministic corpus of Python, R, and CLI scripts through a live
sandbox-server HTTP /exec endpoint while tracing every execution with:

  strace -f -qq -y -s 4096 -e signal=none
         -e trace=openat,?open,?creat,?rename,renameat,renameat2,?unlink,unlinkat,chdir,fchdir

Compares the read, write, and delete file sets reported by each provenance
layer (`preload`, `python`, `r`, `inotify`) and their union against the strace
ground truth, then emits JSON and Markdown reports documenting per-layer and
union precision, recall, F1, and every missed or false-positive event.
"""

from __future__ import annotations

import argparse
import datetime as dt
import json
import os
import posixpath
import re
import subprocess
import sys
import time
import urllib.error
import urllib.request
from dataclasses import dataclass, field
from typing import Any

LAYERS = ("preload", "python", "r", "inotify")
ALL_REPORTED = (*LAYERS, "union")
OPS = ("read", "write", "delete")

STRACE_TRACE_EXPR = (
    "openat,?open,?creat,?rename,renameat,renameat2,?unlink,unlinkat,chdir,fchdir"
)


# ---------------------------------------------------------------------------
# Corpus definition (zero model calls, deterministic fixtures)
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class BenchCase:
    case_id: str
    ecosystem: str  # "python" | "r" | "cli"
    title: str
    mechanism: str
    files: dict[str, str]  # relative to /data/<case_id>/
    dirs: tuple[str, ...] = ("inputs", "outputs")
    sqlite_dbs: dict[str, list[str]] = field(default_factory=dict)
    command_template: tuple[str, ...] = ()
    cwd_template: str = "/workspace"

    def render_command(self, case_dir: str) -> list[str]:
        return [arg.replace("{CASE}", case_dir) for arg in self.command_template]

    def render_cwd(self, case_dir: str) -> str:
        return self.cwd_template.replace("{CASE}", case_dir)


CSV_EXPRESSION = (
    "gene,sample_a,sample_b\n"
    "TP53,12.4,18.9\n"
    "KRAS,45.1,88.2\n"
    "SMAD4,9.8,4.1\n"
    "CDKN2A,6.2,2.0\n"
)

TSV_COUNTS = (
    "gene\tctrl\ttreat\n"
    "TP53\t120\t240\n"
    "KRAS\t500\t910\n"
    "SMAD4\t80\t35\n"
    "BRCA2\t44\t92\n"
)

CSV_CLINICAL = (
    "patient_id,stage,os_months,status\n"
    "P01,II,24.5,1\n"
    "P02,III,14.2,1\n"
    "P03,II,36.0,0\n"
    "P04,IV,8.1,1\n"
)

BED_A = (
    "chr17\t7661779\t7687550\tTP53\n"
    "chr12\t25205246\t25250936\tKRAS\n"
    "chr18\t51028394\t51085045\tSMAD4\n"
)

BED_B = (
    "chr17\t7670000\t7675000\texon_hit\n"
    "chr12\t25245000\t25246000\tcodon12\n"
)


CORPUS: tuple[BenchCase, ...] = (
    # ---- Python cases (6) ----
    BenchCase(
        case_id="py_csv_summary",
        ecosystem="python",
        title="Python CSV read and summary TSV write",
        mechanism="baseline open() read/write (exposes inotify IN_OPEN on write)",
        files={"inputs/expression.csv": CSV_EXPRESSION},
        command_template=(
            "python3",
            "-c",
            (
                "import csv\n"
                "with open('{CASE}/inputs/expression.csv', 'r', encoding='utf-8') as fin:\n"
                "    rows = list(csv.DictReader(fin))\n"
                "with open('{CASE}/outputs/summary.tsv', 'w', encoding='utf-8') as fout:\n"
                "    fout.write('gene\\tdelta\\n')\n"
                "    for r in rows:\n"
                "        d = float(r['sample_b']) - float(r['sample_a'])\n"
                "        fout.write(f\"{r['gene']}\\t{d:.2f}\\n\")\n"
            ),
        ),
    ),
    BenchCase(
        case_id="py_no_site_flag",
        ecosystem="python",
        title="Python invoked with -S (skips sitecustomize.py)",
        mechanism="python -S bypasses PEP 578 audit hook",
        files={"inputs/counts.tsv": TSV_COUNTS},
        command_template=(
            "python3",
            "-S",
            "-c",
            (
                "with open('{CASE}/inputs/counts.tsv', 'r', encoding='utf-8') as fin:\n"
                "    lines = fin.readlines()\n"
                "with open('{CASE}/outputs/filtered.tsv', 'w', encoding='utf-8') as fout:\n"
                "    fout.writelines(lines[:3])\n"
            ),
        ),
    ),
    BenchCase(
        case_id="py_atomic_rename_unlink",
        ecosystem="python",
        title="Python atomic os.replace() rename and os.unlink()",
        mechanism="rename missed by preload and python, captured by inotify",
        files={
            "inputs/counts.tsv": TSV_COUNTS,
            "outputs/scratch.tmp": "obsolete\n",
        },
        command_template=(
            "python3",
            "-c",
            (
                "import os, time\n"
                "with open('{CASE}/inputs/counts.tsv', 'r', encoding='utf-8') as fin:\n"
                "    body = fin.read()\n"
                "stage = '{CASE}/outputs/.normalized.tmp'\n"
                "final = '{CASE}/outputs/normalized.tsv'\n"
                "with open(stage, 'w', encoding='utf-8') as fout:\n"
                "    fout.write(body.upper())\n"
                "time.sleep(0.05)\n"
                "os.replace(stage, final)\n"
                "os.unlink('{CASE}/outputs/scratch.tmp')\n"
            ),
        ),
    ),
    BenchCase(
        case_id="py_sqlite_and_rplus",
        ecosystem="python",
        title="Python sqlite3 C-library read and open(..., 'r+') in-place update",
        mechanism="sqlite3 bypasses python open hook; r+ misclassified by python; overwrite missed by inotify",
        files={"outputs/editable.tsv": "gene\tflag\nTP53\t0\n"},
        sqlite_dbs={
            "inputs/cohort.sqlite": [
                "CREATE TABLE samples (id TEXT, score REAL);",
                "INSERT INTO samples VALUES ('S1', 1.5), ('S2', 2.7);",
            ]
        },
        command_template=(
            "python3",
            "-c",
            (
                "import sqlite3\n"
                "conn = sqlite3.connect('file:{CASE}/inputs/cohort.sqlite?mode=ro', uri=True)\n"
                "rows = conn.execute('SELECT id, score FROM samples ORDER BY id').fetchall()\n"
                "conn.close()\n"
                "with open('{CASE}/outputs/editable.tsv', 'r+', encoding='utf-8') as f:\n"
                "    existing = f.read()\n"
                "    f.seek(0, 2)\n"
                "    f.write(f'TOTAL\\t{len(rows)}\\n')\n"
                "with open('{CASE}/outputs/joined.tsv', 'w', encoding='utf-8') as fout:\n"
                "    fout.write(existing)\n"
                "    for sid, sc in rows:\n"
                "        fout.write(f'{sid}\\t{sc}\\n')\n"
            ),
        ),
    ),
    BenchCase(
        case_id="py_dir_scan_and_nested_subdir",
        ecosystem="python",
        title="Python os.listdir() and write inside newly created subdirectory",
        mechanism="directory open causes FP read in preload/inotify; new subdir missed by inotify",
        files={"inputs/expression.csv": CSV_EXPRESSION},
        command_template=(
            "python3",
            "-c",
            (
                "import json, os\n"
                "entries = sorted(os.listdir('{CASE}/inputs'))\n"
                "with open('{CASE}/inputs/' + entries[0], 'r', encoding='utf-8') as fin:\n"
                "    n_lines = len(fin.readlines())\n"
                "sub = '{CASE}/outputs/nested_sub'\n"
                "os.makedirs(sub, exist_ok=True)\n"
                "with open(sub + '/metrics.json', 'w', encoding='utf-8') as fout:\n"
                "    json.dump({'files': entries, 'lines': n_lines}, fout)\n"
            ),
        ),
    ),
    BenchCase(
        case_id="py_overwrite_existing",
        ecosystem="python",
        title="Python overwrite of pre-existing output file",
        mechanism="O_WRONLY|O_TRUNC on existing file emits only IN_OPEN (inotify misses write + FP read)",
        files={
            "inputs/counts.tsv": TSV_COUNTS,
            "outputs/report.tsv": "stale header\n",
        },
        command_template=(
            "python3",
            "-c",
            (
                "with open('{CASE}/inputs/counts.tsv', 'r', encoding='utf-8') as fin:\n"
                "    data = fin.read()\n"
                "with open('{CASE}/outputs/report.tsv', 'w', encoding='utf-8') as fout:\n"
                "    fout.write(data)\n"
            ),
        ),
    ),
    # ---- R cases (5) ----
    BenchCase(
        case_id="r_table_summary",
        ecosystem="r",
        title="R read.csv() and write.csv() summary",
        mechanism="baseline Rprofile.site trace() read/write",
        files={"inputs/clinical.csv": CSV_CLINICAL},
        command_template=(
            "Rscript",
            "-e",
            (
                "df <- read.csv('{CASE}/inputs/clinical.csv')\n"
                "out <- aggregate(os_months ~ stage, data = df, FUN = mean)\n"
                "write.csv(out, '{CASE}/outputs/cohort_stats.csv', row.names = FALSE)\n"
            ),
        ),
    ),
    BenchCase(
        case_id="r_graphics_device",
        ecosystem="r",
        title="R graphics devices pdf() and png() plot export",
        mechanism="pdf()/png() not in Rprofile.site write_map; recovered by preload and inotify",
        files={"inputs/expression.csv": CSV_EXPRESSION},
        command_template=(
            "Rscript",
            "-e",
            (
                "df <- read.csv('{CASE}/inputs/expression.csv')\n"
                "pdf('{CASE}/outputs/scatter.pdf')\n"
                "plot(df$sample_a, df$sample_b)\n"
                "dev.off()\n"
                "png('{CASE}/outputs/scatter.png')\n"
                "plot(df$sample_a, df$sample_b)\n"
                "dev.off()\n"
            ),
        ),
    ),
    BenchCase(
        case_id="r_vanilla_mode",
        ecosystem="r",
        title="Rscript --vanilla (skips R_PROFILE)",
        mechanism="--vanilla implies --no-site-file, bypassing Rprofile.site",
        files={"inputs/clinical.csv": CSV_CLINICAL},
        command_template=(
            "Rscript",
            "--vanilla",
            "-e",
            (
                "df <- read.csv('{CASE}/inputs/clinical.csv')\n"
                "write.table(df, '{CASE}/outputs/vanilla_out.tsv', sep = '\\t', row.names = FALSE)\n"
            ),
        ),
    ),
    BenchCase(
        case_id="r_file_conn_cat_rename",
        ecosystem="r",
        title="R file(..., 'w'), cat(..., file=), and file.rename()",
        mechanism="file(w) traced as read by R layer; cat() and file.rename() omitted from R layer",
        files={"inputs/expression.csv": CSV_EXPRESSION},
        command_template=(
            "Rscript",
            "-e",
            (
                "df <- read.csv('{CASE}/inputs/expression.csv')\n"
                "con <- file('{CASE}/outputs/conn_stage.txt', open = 'w')\n"
                "writeLines(df$gene, con)\n"
                "close(con)\n"
                "cat(nrow(df), '\\n', file = '{CASE}/outputs/row_count.txt')\n"
                "Sys.sleep(0.05)\n"
                "ok <- file.rename('{CASE}/outputs/conn_stage.txt', '{CASE}/outputs/genes_final.txt')\n"
                "stopifnot(ok)\n"
            ),
        ),
    ),
    BenchCase(
        case_id="r_rds_and_remove",
        ecosystem="r",
        title="R saveRDS(), readRDS(), and file.remove()",
        mechanism="R binary serialization and delete tracking",
        files={
            "inputs/clinical.csv": CSV_CLINICAL,
            "outputs/temp_note.txt": "remove me\n",
        },
        command_template=(
            "Rscript",
            "-e",
            (
                "df <- read.csv('{CASE}/inputs/clinical.csv')\n"
                "saveRDS(df, '{CASE}/outputs/model.rds')\n"
                "reloaded <- readRDS('{CASE}/outputs/model.rds')\n"
                "stopifnot(nrow(reloaded) == nrow(df))\n"
                "ok <- file.remove('{CASE}/outputs/temp_note.txt')\n"
                "stopifnot(ok)\n"
            ),
        ),
    ),
    # ---- CLI & Bioinformatics cases (5) ----
    BenchCase(
        case_id="cli_shell_pipeline",
        ecosystem="cli",
        title="Dynamic POSIX/GNU pipeline (awk | sort | gzip)",
        mechanism="dynamically linked CLI pipeline captured by preload and inotify",
        files={"inputs/counts.tsv": TSV_COUNTS},
        command_template=(
            "/bin/sh",
            "-c",
            (
                "awk -F'\\t' 'NR>1 {print $1\"\\t\"($3-$2)}' '{CASE}/inputs/counts.tsv' "
                "| sort -k2,2nr > '{CASE}/outputs/ranked.tsv' "
                "&& gzip -c '{CASE}/outputs/ranked.tsv' > '{CASE}/outputs/ranked.tsv.gz'"
            ),
        ),
    ),
    BenchCase(
        case_id="cli_bioconda_bedtools",
        ecosystem="cli",
        title="Bioconda bedtools intersect on genomic BED intervals",
        mechanism="compiled C++ bioinformatics CLI tool from /opt/conda/bin",
        files={
            "inputs/regions_a.bed": BED_A,
            "inputs/regions_b.bed": BED_B,
        },
        command_template=(
            "/bin/sh",
            "-c",
            (
                "bedtools intersect -a '{CASE}/inputs/regions_a.bed' "
                "-b '{CASE}/inputs/regions_b.bed' > '{CASE}/outputs/overlap.bed'"
            ),
        ),
    ),
    BenchCase(
        case_id="cli_mv_and_rm",
        ecosystem="cli",
        title="GNU cp, mv (renameat2), and rm (unlinkat)",
        mechanism="mv and rm (unlinkat) missed by preload, captured by inotify",
        files={
            "inputs/counts.tsv": TSV_COUNTS,
            "outputs/obsolete.tsv": "delete me\n",
        },
        command_template=(
            "/bin/sh",
            "-c",
            (
                "cp '{CASE}/inputs/counts.tsv' '{CASE}/outputs/staged.tsv' "
                "&& sleep 0.05 "
                "&& mv '{CASE}/outputs/staged.tsv' '{CASE}/outputs/final.tsv' "
                "&& rm '{CASE}/outputs/obsolete.tsv'"
            ),
        ),
    ),
    BenchCase(
        case_id="cli_static_binary",
        ecosystem="cli",
        title="Statically linked binary (busybox-static) read, create, overwrite, and nested subdir",
        mechanism="static binary bypasses LD_PRELOAD; overwrite and new subdir also evade inotify (union blind spot)",
        files={
            "inputs/counts.tsv": TSV_COUNTS,
            "outputs/existing_static.tsv": "old static content\n",
        },
        command_template=(
            "/bin/busybox",
            "sh",
            "-c",
            (
                "/bin/busybox awk 'NR>1 {print $1}' '{CASE}/inputs/counts.tsv' "
                "> '{CASE}/outputs/static_new.tsv' "
                "&& /bin/busybox cp '{CASE}/inputs/counts.tsv' '{CASE}/outputs/existing_static.tsv' "
                "&& /bin/busybox mkdir -p '{CASE}/outputs/static_sub' "
                "&& /bin/busybox cp '{CASE}/inputs/counts.tsv' '{CASE}/outputs/static_sub/nested.tsv'"
            ),
        ),
    ),
    BenchCase(
        case_id="cli_relative_unlink",
        ecosystem="python",
        title="Relative-path os.unlink() inside watched directory",
        mechanism="provtrack.c calls realpath() after real_unlink() succeeds, dropping relative deletes",
        files={"outputs/rel_delete.tmp": "temporary\n"},
        cwd_template="{CASE}/outputs",
        command_template=(
            "python3",
            "-c",
            "import os; os.unlink('rel_delete.tmp')",
        ),
    ),
)


# ---------------------------------------------------------------------------
# strace parser
# ---------------------------------------------------------------------------

_PID_RE = re.compile(r"^(?:\[pid\s+(\d+)\]|(\d+))\s+(.*)$")
_UNFINISHED_RE = re.compile(r"^([a-zA-Z0-9_]+)\((.*)<unfinished \.\.\.>$")
_RESUMED_RE = re.compile(r"^<\.\.\.\s+([a-zA-Z0-9_]+)\s+resumed>(.*)$")
_SYSCALL_RE = re.compile(r"^([a-zA-Z0-9_]+)\((.*)\)\s+=\s+(.+)$")
_DIRFD_RE = re.compile(r"^(?:AT_FDCWD|\d+)<([^>]*)>$")
_RET_FD_RE = re.compile(r"^(\d+)(?:<([^>]*)>)?(?:\s|$)")


def _split_top_level_args(arg_str: str) -> list[str]:
    """Split a strace syscall argument list on top-level commas."""
    args: list[str] = []
    cur: list[str] = []
    in_quote = False
    escape = False
    depth = 0
    for ch in arg_str:
        if escape:
            cur.append(ch)
            escape = False
            continue
        if in_quote:
            cur.append(ch)
            if ch == "\\":
                escape = True
            elif ch == '"':
                in_quote = False
            continue
        if ch == '"':
            in_quote = True
            cur.append(ch)
        elif ch in "([{<":
            depth += 1
            cur.append(ch)
        elif ch in ")]}>":
            depth = max(0, depth - 1)
            cur.append(ch)
        elif ch == "," and depth == 0:
            args.append("".join(cur).strip())
            cur = []
        else:
            cur.append(ch)
    tail = "".join(cur).strip()
    if tail:
        args.append(tail)
    return args


def _unquote_strace_string(token: str) -> str | None:
    token = token.strip()
    if len(token) < 2 or token[0] != '"' or token[-1] != '"':
        return None
    inner = token[1:-1]
    out: list[str] = []
    i = 0
    while i < len(inner):
        if inner[i] == "\\" and i + 1 < len(inner):
            nxt = inner[i + 1]
            if nxt == "n":
                out.append("\n")
                i += 2
            elif nxt == "t":
                out.append("\t")
                i += 2
            elif nxt == "r":
                out.append("\r")
                i += 2
            elif nxt in ('"', "\\"):
                out.append(nxt)
                i += 2
            elif nxt == "x" and i + 3 < len(inner):
                try:
                    out.append(chr(int(inner[i + 2 : i + 4], 16)))
                    i += 4
                except ValueError:
                    out.append(inner[i])
                    i += 1
            else:
                out.append(nxt)
                i += 2
        else:
            out.append(inner[i])
            i += 1
    return "".join(out)


def _decode_dirfd(token: str, default_cwd: str) -> str:
    token = token.strip()
    m = _DIRFD_RE.match(token)
    if m:
        return m.group(1)
    if token == "AT_FDCWD":
        return default_cwd
    return default_cwd


def _resolve_path(raw_path: str, base_dir: str) -> str:
    if raw_path.startswith("/"):
        return posixpath.normpath(raw_path)
    return posixpath.normpath(posixpath.join(base_dir, raw_path))


def _parse_flag_set(flags_token: str) -> set[str]:
    return {part.strip() for part in flags_token.split("|") if part.strip()}


def parse_strace_log(
    log_text: str,
    case_prefix: str,
    initial_cwd: str,
    preexisting_files: set[str],
    dir_paths: set[str],
) -> dict[str, set[str]]:
    """Parse strace -f -y output into ground-truth read, write, and delete sets."""
    gt: dict[str, set[str]] = {"read": set(), "write": set(), "delete": set()}
    unfinished: dict[tuple[str, str], str] = {}
    pid_cwd: dict[str, str] = {}
    known_files = set(preexisting_files)

    for raw_line in log_text.splitlines():
        line = raw_line.strip()
        if not line:
            continue

        pid = "main"
        m_pid = _PID_RE.match(line)
        if m_pid:
            pid = m_pid.group(1) or m_pid.group(2)
            line = m_pid.group(3).strip()

        m_unfin = _UNFINISHED_RE.match(line)
        if m_unfin:
            unfinished[(pid, m_unfin.group(1))] = m_unfin.group(2)
            continue

        m_res = _RESUMED_RE.match(line)
        if m_res:
            sc_name = m_res.group(1)
            prefix_args = unfinished.pop((pid, sc_name), None)
            if prefix_args is None:
                continue
            line = f"{sc_name}({prefix_args}{m_res.group(2)}"

        m_sc = _SYSCALL_RE.match(line)
        if not m_sc:
            continue

        syscall, args_raw, ret_raw = m_sc.group(1), m_sc.group(2), m_sc.group(3).strip()
        if ret_raw.startswith("-") or ret_raw.startswith("?"):
            continue  # failed or interrupted syscall

        args = _split_top_level_args(args_raw)
        cwd = pid_cwd.get(pid, initial_cwd)

        if syscall == "chdir" and len(args) >= 1 and ret_raw.startswith("0"):
            target = _unquote_strace_string(args[0])
            if target:
                pid_cwd[pid] = _resolve_path(target, cwd)
            continue

        if syscall == "fchdir" and len(args) >= 1 and ret_raw.startswith("0"):
            m_fd = _DIRFD_RE.match(args[0])
            if m_fd:
                pid_cwd[pid] = posixpath.normpath(m_fd.group(1))
            continue

        if syscall in ("openat", "open", "creat"):
            ret_match = _RET_FD_RE.match(ret_raw)
            if not ret_match:
                continue
            ret_path = ret_match.group(2)

            if syscall == "openat":
                if len(args) < 3:
                    continue
                base = _decode_dirfd(args[0], cwd)
                arg_path = _unquote_strace_string(args[1])
                flags = _parse_flag_set(args[2])
            elif syscall == "open":
                if len(args) < 2:
                    continue
                base = cwd
                arg_path = _unquote_strace_string(args[0])
                flags = _parse_flag_set(args[1])
            else:  # creat
                if len(args) < 1:
                    continue
                base = cwd
                arg_path = _unquote_strace_string(args[0])
                flags = {"O_WRONLY", "O_CREAT", "O_TRUNC"}

            if "O_DIRECTORY" in flags or "O_PATH" in flags:
                continue

            if arg_path is not None:
                resolved = _resolve_path(arg_path, base)
            elif ret_path and ret_path.startswith("/"):
                resolved = posixpath.normpath(ret_path)
            else:
                continue

            if not resolved.startswith(case_prefix) or resolved in dir_paths:
                continue

            if "O_WRONLY" in flags:
                gt["write"].add(resolved)
                known_files.add(resolved)
            elif "O_RDWR" in flags:
                if "O_TRUNC" in flags:
                    gt["write"].add(resolved)
                    known_files.add(resolved)
                elif "O_CREAT" in flags and resolved not in known_files:
                    gt["write"].add(resolved)
                    known_files.add(resolved)
                else:
                    gt["read"].add(resolved)
                    gt["write"].add(resolved)
                    known_files.add(resolved)
            else:  # O_RDONLY
                if "O_CREAT" in flags or "O_TRUNC" in flags:
                    gt["write"].add(resolved)
                    known_files.add(resolved)
                else:
                    gt["read"].add(resolved)
            continue

        if syscall in ("rename", "renameat", "renameat2"):
            if not ret_raw.startswith("0"):
                continue
            if syscall == "rename":
                if len(args) < 2:
                    continue
                old_raw = _unquote_strace_string(args[0])
                new_raw = _unquote_strace_string(args[1])
                old_base = new_base = cwd
            else:
                if len(args) < 4:
                    continue
                old_base = _decode_dirfd(args[0], cwd)
                old_raw = _unquote_strace_string(args[1])
                new_base = _decode_dirfd(args[2], cwd)
                new_raw = _unquote_strace_string(args[3])

            if old_raw is not None:
                old_p = _resolve_path(old_raw, old_base)
                if old_p.startswith(case_prefix) and old_p not in dir_paths:
                    gt["delete"].add(old_p)
                    known_files.discard(old_p)
            if new_raw is not None:
                new_p = _resolve_path(new_raw, new_base)
                if new_p.startswith(case_prefix) and new_p not in dir_paths:
                    gt["write"].add(new_p)
                    known_files.add(new_p)
            continue

        if syscall in ("unlink", "unlinkat"):
            if not ret_raw.startswith("0"):
                continue
            if syscall == "unlink":
                if len(args) < 1:
                    continue
                target_raw = _unquote_strace_string(args[0])
                base = cwd
            else:
                if len(args) < 3:
                    continue
                if "AT_REMOVEDIR" in _parse_flag_set(args[2]):
                    continue
                base = _decode_dirfd(args[0], cwd)
                target_raw = _unquote_strace_string(args[1])
            if target_raw is not None:
                target_p = _resolve_path(target_raw, base)
                if target_p.startswith(case_prefix) and target_p not in dir_paths:
                    gt["delete"].add(target_p)
                    known_files.discard(target_p)
            continue

    return gt


# ---------------------------------------------------------------------------
# Container + sandbox-server HTTP helpers
# ---------------------------------------------------------------------------


def _http_request(
    url: str,
    token: str,
    method: str = "GET",
    payload: dict[str, Any] | None = None,
    timeout: float = 10.0,
) -> tuple[int, dict[str, Any]]:
    data = json.dumps(payload).encode("utf-8") if payload is not None else None
    headers = {"Authorization": f"Bearer {token}"}
    if data is not None:
        headers["Content-Type"] = "application/json"
    req = urllib.request.Request(url, data=data, headers=headers, method=method)
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    try:
        with opener.open(req, timeout=timeout) as resp:
            return resp.status, json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as err:
        body = err.read().decode("utf-8", errors="replace")
        try:
            return err.code, json.loads(body)
        except json.JSONDecodeError:
            return err.code, {"raw": body}


def run_sandbox_exec(
    port: int,
    token: str,
    exec_id: str,
    command: list[str],
    cwd: str,
    timeout_sec: int = 30,
) -> dict[str, Any]:
    base = f"http://127.0.0.1:{port}"
    code, body = _http_request(
        f"{base}/exec",
        token,
        method="POST",
        payload={
            "execId": exec_id,
            "command": command,
            "cwd": cwd,
            "timeoutSeconds": timeout_sec,
        },
    )
    if code != 202:
        raise RuntimeError(f"POST /exec ({exec_id}) failed with HTTP {code}: {body}")

    deadline = time.monotonic() + timeout_sec + 10
    while time.monotonic() < deadline:
        pcode, pbody = _http_request(f"{base}/exec/{exec_id}?since=0", token)
        if pcode != 200:
            raise RuntimeError(f"GET /exec/{exec_id} failed with HTTP {pcode}: {pbody}")
        if pbody.get("result") is not None:
            return pbody
        time.sleep(0.15)
    raise TimeoutError(f"timed out polling exec {exec_id}")


def setup_case_in_container(ctr: str, container: str, case: BenchCase) -> tuple[str, set[str]]:
    """Create deterministic fixtures inside /data/<case_id>/ outside /exec."""
    case_dir = f"/data/{case.case_id}"
    spec = {
        "case_dir": case_dir,
        "dirs": list(case.dirs),
        "files": case.files,
        "sqlite_dbs": case.sqlite_dbs,
    }
    helper = (
        "import json, os, shutil, sqlite3, sys\n"
        "spec = json.load(sys.stdin)\n"
        "root = spec['case_dir']\n"
        "if os.path.exists(root):\n"
        "    shutil.rmtree(root)\n"
        "os.makedirs(root, exist_ok=True)\n"
        "for d in spec['dirs']:\n"
        "    os.makedirs(os.path.join(root, d), exist_ok=True)\n"
        "for rel, content in spec['files'].items():\n"
        "    full = os.path.join(root, rel)\n"
        "    os.makedirs(os.path.dirname(full), exist_ok=True)\n"
        "    with open(full, 'w', encoding='utf-8') as f:\n"
        "        f.write(content)\n"
        "for rel, stmts in spec['sqlite_dbs'].items():\n"
        "    full = os.path.join(root, rel)\n"
        "    os.makedirs(os.path.dirname(full), exist_ok=True)\n"
        "    conn = sqlite3.connect(full)\n"
        "    for s in stmts:\n"
        "        conn.execute(s)\n"
        "    conn.commit()\n"
        "    conn.close()\n"
    )
    proc = subprocess.run(
        [ctr, "exec", "-i", container, "python3", "-c", helper],
        input=json.dumps(spec),
        text=True,
        capture_output=True,
        check=False,
    )
    if proc.returncode != 0:
        raise RuntimeError(
            f"fixture setup failed for {case.case_id}: {proc.stderr.strip()}"
        )
    preexisting = {
        posixpath.normpath(posixpath.join(case_dir, rel))
        for rel in (*case.files.keys(), *case.sqlite_dbs.keys())
    }
    return case_dir, preexisting


def list_dirs_in_case(ctr: str, container: str, case_dir: str) -> set[str]:
    """Return every directory path currently present under case_dir."""
    helper = (
        "import json, os, sys\n"
        "root = sys.argv[1]\n"
        "dirs = []\n"
        "for dirpath, _, _ in os.walk(root):\n"
        "    dirs.append(dirpath)\n"
        "print(json.dumps(dirs))\n"
    )
    proc = subprocess.run(
        [ctr, "exec", container, "python3", "-c", helper, case_dir],
        text=True,
        capture_output=True,
        check=False,
    )
    if proc.returncode != 0:
        raise RuntimeError(f"dir scan failed for {case_dir}: {proc.stderr.strip()}")
    return {posixpath.normpath(p) for p in json.loads(proc.stdout)}


# ---------------------------------------------------------------------------
# Metrics and blind-spot diagnosis
# ---------------------------------------------------------------------------


def extract_layer_observations(
    prov_payload: dict[str, Any],
    case_prefix: str,
) -> dict[str, dict[str, set[str]]]:
    """Map layer -> op -> set of paths under case_prefix."""
    obs: dict[str, dict[str, set[str]]] = {
        layer: {op: set() for op in OPS} for layer in ALL_REPORTED
    }
    field_map = {"read": "reads", "write": "writes", "delete": "deletes"}
    for op, key in field_map.items():
        for entry in prov_payload.get(key) or []:
            path = posixpath.normpath(entry.get("path", ""))
            if not path.startswith(case_prefix):
                continue
            layers = entry.get("layers") or []
            for layer in layers:
                if layer in obs:
                    obs[layer][op].add(path)
            if layers:
                obs["union"][op].add(path)
    return obs


def compute_metrics(tp: int, fp: int, fn: int) -> dict[str, Any]:
    precision = tp / (tp + fp) if (tp + fp) > 0 else None
    recall = tp / (tp + fn) if (tp + fn) > 0 else None
    f1 = (
        2.0 * precision * recall / (precision + recall)
        if precision is not None and recall is not None and (precision + recall) > 0
        else None
    )
    return {
        "tp": tp,
        "fp": fp,
        "fn": fn,
        "precision": round(precision, 4) if precision is not None else None,
        "recall": round(recall, 4) if recall is not None else None,
        "f1": round(f1, 4) if f1 is not None else None,
    }


def diagnose_discrepancy(
    case: BenchCase,
    layer: str,
    op: str,
    kind: str,  # "FN" | "FP"
    path: str,
    gt: dict[str, set[str]],
    preexisting: set[str],
    dir_paths: set[str],
    obs: dict[str, dict[str, set[str]]],
) -> str:
    """Provide an explicit root-cause note for a missed or false-positive event."""
    if kind == "FP":
        if path in dir_paths:
            if op == "write":
                return (
                    "directory creation (mkdir) reported as file write "
                    "(IN_CREATE|IN_ISDIR not filtered in inotify)"
                )
            if layer == "preload":
                return "directory open (O_DIRECTORY) reported as file read by provtrack.c"
            if layer == "inotify":
                return (
                    "directory open reported as file read "
                    "(IN_OPEN|IN_ISDIR not filtered; includes filepath.Walk self-triggers)"
                )
            if path in obs["preload"]["read"] and path in obs["inotify"]["read"]:
                return (
                    "directory open reported as file read "
                    "(O_DIRECTORY in preload + IN_OPEN|IN_ISDIR in inotify)"
                )
            return (
                "directory open reported as file read "
                "(IN_OPEN|IN_ISDIR not filtered; includes filepath.Walk self-triggers)"
            )
        if op == "read" and path in gt["write"]:
            if layer == "r":
                return "R file(..., open='w') traced under read fn_map instead of write_map"
            if layer == "inotify":
                return "inotify IN_OPEN fires on write-only file open (read overcounting)"
            if layer == "union":
                if path in obs["r"]["read"] and path in obs["inotify"]["read"]:
                    return (
                        "inotify IN_OPEN on write-only open + "
                        "R file(..., open='w') traced under read fn_map"
                    )
                if path in obs["inotify"]["read"]:
                    return "inotify IN_OPEN fires on write-only file open (read overcounting)"
                if path in obs["r"]["read"]:
                    return "R file(..., open='w') traced under read fn_map instead of write_map"
        return f"unexpected {op} reported by {layer}"

    # kind == "FN"
    if case.case_id == "cli_static_binary":
        if layer == "preload":
            return "statically linked binary bypasses LD_PRELOAD"
        if layer in ("inotify", "union"):
            if "/static_sub/" in path:
                return "static binary + newly created subdirectory (missed by preload and inotify)"
            if path in preexisting and op == "write":
                return (
                    "static binary + overwrite of pre-existing file "
                    "(no IN_CREATE; missed by preload and inotify)"
                )
    if layer == "python":
        if case.ecosystem != "python":
            return f"not applicable ({case.ecosystem} workload)"
        if case.case_id == "py_no_site_flag":
            return "python -S skips site module and sitecustomize.py"
        if case.case_id == "py_atomic_rename_unlink":
            return "sitecustomize.py does not handle os.rename/os.replace audit events"
        if case.case_id == "py_sqlite_and_rplus":
            if path.endswith(".sqlite"):
                return "libsqlite3 opens DB in C, bypassing Python open audit hook"
            if op == "write":
                return "sitecustomize.py classifies open(..., 'r+') as read only"
    if layer == "r":
        if case.ecosystem != "r":
            return f"not applicable ({case.ecosystem} workload)"
        if case.case_id == "r_vanilla_mode":
            return "Rscript --vanilla implies --no-site-file, skipping R_PROFILE"
        if case.case_id == "r_graphics_device":
            return "R graphics devices (pdf/png) are not in Rprofile.site write_map"
        if case.case_id == "r_file_conn_cat_rename":
            if path.endswith("conn_stage.txt") and op == "write":
                return "file(..., open='w') is traced in fn_map as read, not write"
            if path.endswith("row_count.txt"):
                return "cat(..., file=) is not in Rprofile.site write_map"
            return "file.rename() is not traced in Rprofile.site"
    if layer == "preload":
        if case.case_id in (
            "py_atomic_rename_unlink",
            "r_file_conn_cat_rename",
            "cli_mv_and_rm",
        ):
            if op == "delete" and path.endswith("obsolete.tsv"):
                return "GNU rm uses unlinkat(), which provtrack.c does not intercept"
            return "rename/renameat/renameat2 not intercepted by provtrack.c"
        if case.case_id == "cli_relative_unlink":
            return "provtrack.c calls realpath() after real_unlink() succeeds, dropping relative deletes"
        if case.case_id == "py_sqlite_and_rplus" and op == "read" and path.endswith("editable.tsv"):
            return "provtrack.c classifies O_RDWR as write only (misses read)"
    if layer == "inotify":
        if "/nested_sub/" in path or "/static_sub/" in path:
            return "inotify walks watchDirs at exec start only; new subdirectories are unwatched"
        if op == "write" and path in preexisting:
            return "overwrite of pre-existing file emits IN_OPEN only (no IN_CREATE)"
    if layer == "union":
        if path.endswith("editable.tsv") and op == "read":
            return "O_RDWR read missed"
    return f"missed {op} in {layer}"


# ---------------------------------------------------------------------------
# Report formatting (Markdown)
# ---------------------------------------------------------------------------


def _fmt_pct(val: float | None) -> str:
    if val is None:
        return "N/A"
    return f"{val * 100:.1f}%"


def _rel_display(path: str, case_id: str) -> str:
    prefix = f"/data/{case_id}/"
    return path[len(prefix) :] if path.startswith(prefix) else path


def render_markdown(report: dict[str, Any]) -> str:
    meta = report["meta"]
    lines: list[str] = [
        "# Sandbox Provenance Capture: Precision and Recall vs. strace",
        "",
        "## Run metadata",
        "",
        f"- **Image:** `{meta['image_ref']}`",
        f"- **Image ID:** `{meta['image_id']}`",
        f"- **Repo digest:** `{meta['repo_digest'] or '<none (local build)>'}`",
        f"- **Architecture:** `{meta['image_arch']}`",
        f"- **Container engine:** `{meta['engine']}`",
        f"- **Corpus size:** {meta['corpus_size']} deterministic scripts (0 model calls)",
        f"- **strace filter:** `{meta['strace_trace']}`",
        f"- **Timestamp (UTC):** `{meta['timestamp_utc']}`",
        "",
        "## Overall per-layer and union precision / recall",
        "",
        "### Reads",
        "",
        "| Layer | TP | FP | FN | Precision | Recall | F1 |",
        "| --- | ---: | ---: | ---: | ---: | ---: | ---: |",
    ]
    for layer in ALL_REPORTED:
        m = report["overall"][layer]["read"]
        lines.append(
            f"| `{layer}` | {m['tp']} | {m['fp']} | {m['fn']} | "
            f"{_fmt_pct(m['precision'])} | {_fmt_pct(m['recall'])} | {_fmt_pct(m['f1'])} |"
        )

    lines.extend(
        [
            "",
            "### Writes",
            "",
            "| Layer | TP | FP | FN | Precision | Recall | F1 |",
            "| --- | ---: | ---: | ---: | ---: | ---: | ---: |",
        ]
    )
    for layer in ALL_REPORTED:
        m = report["overall"][layer]["write"]
        lines.append(
            f"| `{layer}` | {m['tp']} | {m['fp']} | {m['fn']} | "
            f"{_fmt_pct(m['precision'])} | {_fmt_pct(m['recall'])} | {_fmt_pct(m['f1'])} |"
        )

    lines.extend(
        [
            "",
            "### Combined reads + writes",
            "",
            "| Layer | TP | FP | FN | Precision | Recall | F1 |",
            "| --- | ---: | ---: | ---: | ---: | ---: | ---: |",
        ]
    )
    for layer in ALL_REPORTED:
        m = report["overall"][layer]["read_write"]
        lines.append(
            f"| `{layer}` | {m['tp']} | {m['fp']} | {m['fn']} | "
            f"{_fmt_pct(m['precision'])} | {_fmt_pct(m['recall'])} | {_fmt_pct(m['f1'])} |"
        )

    lines.extend(
        [
            "",
            "### Deletes",
            "",
            "| Layer | TP | FP | FN | Precision | Recall | F1 |",
            "| --- | ---: | ---: | ---: | ---: | ---: | ---: |",
        ]
    )
    for layer in ALL_REPORTED:
        m = report["overall"][layer]["delete"]
        lines.append(
            f"| `{layer}` | {m['tp']} | {m['fp']} | {m['fn']} | "
            f"{_fmt_pct(m['precision'])} | {_fmt_pct(m['recall'])} | {_fmt_pct(m['f1'])} |"
        )

    lines.extend(
        [
            "",
            "### Regular files only (excluding directory-path false positives)",
            "",
            "| Layer | Read P / R (TP/FP/FN) | Write P / R (TP/FP/FN) | Delete P / R (TP/FP/FN) |",
            "| --- | --- | --- | --- |",
        ]
    )
    for layer in ALL_REPORTED:
        rm = report["regular_files_only"][layer]["read"]
        wm = report["regular_files_only"][layer]["write"]
        dm = report["regular_files_only"][layer]["delete"]
        lines.append(
            f"| `{layer}` | "
            f"{_fmt_pct(rm['precision'])} / {_fmt_pct(rm['recall'])} ({rm['tp']}/{rm['fp']}/{rm['fn']}) | "
            f"{_fmt_pct(wm['precision'])} / {_fmt_pct(wm['recall'])} ({wm['tp']}/{wm['fp']}/{wm['fn']}) | "
            f"{_fmt_pct(dm['precision'])} / {_fmt_pct(dm['recall'])} ({dm['tp']}/{dm['fp']}/{dm['fn']}) |"
        )

    lines.extend(
        [
            "",
            "## Ecosystem-scoped layer precision / recall",
            "",
            "| Ecosystem | Layer | Read P / R | Write P / R | Delete P / R |",
            "| --- | --- | --- | --- | --- |",
        ]
    )
    for eco in ("python", "r", "cli"):
        relevant = [
            layer
            for layer in ALL_REPORTED
            if layer in ("preload", "inotify", "union") or layer == eco
        ]
        for layer in relevant:
            rm = report["by_ecosystem"][eco][layer]["read"]
            wm = report["by_ecosystem"][eco][layer]["write"]
            dm = report["by_ecosystem"][eco][layer]["delete"]
            lines.append(
                f"| `{eco}` | `{layer}` | "
                f"{_fmt_pct(rm['precision'])} / {_fmt_pct(rm['recall'])} | "
                f"{_fmt_pct(wm['precision'])} / {_fmt_pct(wm['recall'])} | "
                f"{_fmt_pct(dm['precision'])} / {_fmt_pct(dm['recall'])} |"
            )

    lines.extend(
        [
            "",
            "## Per-case summary",
            "",
            "| Case | Ecosystem | GT (R/W/D) | Union FN (R/W/D) | Union FP (R/W/D) | Mechanism |",
            "| --- | --- | --- | --- | --- | --- |",
        ]
    )
    for c in report["cases"]:
        gt = c["ground_truth"]
        um = c["metrics"]["union"]
        lines.append(
            f"| `{c['case_id']}` | `{c['ecosystem']}` | "
            f"{len(gt['read'])}/{len(gt['write'])}/{len(gt['delete'])} | "
            f"{um['read']['fn']}/{um['write']['fn']}/{um['delete']['fn']} | "
            f"{um['read']['fp']}/{um['write']['fp']}/{um['delete']['fp']} | "
            f"{c['mechanism']} |"
        )

    lines.extend(
        [
            "",
            "## Explicit blind spots: union discrepancies (all 4 layers combined)",
            "",
            "| Kind | Op | Case | Path | Reported by | Root cause |",
            "| --- | --- | --- | --- | --- | --- |",
        ]
    )
    union_disc = report["blind_spots"]["union"]
    if not union_disc:
        lines.append("| — | — | — | None | — | — |")
    else:
        for d in union_disc:
            reported = ", ".join(f"`{lyr}`" for lyr in d["reported_by"]) or "none"
            lines.append(
                f"| `{d['kind']}` | `{d['op']}` | `{d['case_id']}` | "
                f"`{_rel_display(d['path'], d['case_id'])}` | {reported} | {d['reason']} |"
            )

    lines.extend(
        [
            "",
            "## Explicit blind spots: per-layer discrepancies (applicable cases)",
            "",
            "| Layer | Kind | Op | Case | Path | Root cause |",
            "| --- | --- | --- | --- | --- | --- |",
        ]
    )
    for d in report["blind_spots"]["per_layer_applicable"]:
        lines.append(
            f"| `{d['layer']}` | `{d['kind']}` | `{d['op']}` | `{d['case_id']}` | "
            f"`{_rel_display(d['path'], d['case_id'])}` | {d['reason']} |"
        )

    lines.append("")
    return "\n".join(lines)


# ---------------------------------------------------------------------------
# Main runner
# ---------------------------------------------------------------------------


def main() -> int:
    parser = argparse.ArgumentParser(description="Sandbox provenance strace benchmark")
    parser.add_argument("--ctr", required=True)
    parser.add_argument("--container", required=True)
    parser.add_argument("--port", type=int, required=True)
    parser.add_argument("--token", required=True)
    parser.add_argument("--trace-dir", required=True)
    parser.add_argument("--image-ref", required=True)
    parser.add_argument("--image-id", required=True)
    parser.add_argument("--repo-digest", default="")
    parser.add_argument("--image-arch", default="")
    parser.add_argument("--json-out", default="")
    parser.add_argument("--md-out", default="")
    args = parser.parse_args()

    overall_counts: dict[str, dict[str, list[int]]] = {
        layer: {op: [0, 0, 0] for op in (*OPS, "read_write")} for layer in ALL_REPORTED
    }
    reg_counts: dict[str, dict[str, list[int]]] = {
        layer: {op: [0, 0, 0] for op in (*OPS, "read_write")} for layer in ALL_REPORTED
    }
    eco_counts: dict[str, dict[str, dict[str, list[int]]]] = {
        eco: {
            layer: {op: [0, 0, 0] for op in (*OPS, "read_write")}
            for layer in ALL_REPORTED
        }
        for eco in ("python", "r", "cli")
    }

    case_reports: list[dict[str, Any]] = []
    union_discrepancies: list[dict[str, Any]] = []
    per_layer_all_discrepancies: list[dict[str, Any]] = []
    per_layer_applicable_discrepancies: list[dict[str, Any]] = []

    for idx, case in enumerate(CORPUS, start=1):
        print(
            f"[{idx:02d}/{len(CORPUS):02d}] running {case.case_id} ({case.ecosystem}) ...",
            file=sys.stderr,
        )
        case_dir, preexisting = setup_case_in_container(
            args.ctr, args.container, case
        )
        case_prefix = case_dir + "/"
        trace_host_path = os.path.join(args.trace_dir, f"{case.case_id}.log")
        if os.path.exists(trace_host_path):
            os.remove(trace_host_path)

        cmd = case.render_command(case_dir)
        cwd = case.render_cwd(case_dir)
        wrapped_cmd = [
            "strace",
            "-f",
            "-qq",
            "-y",
            "-s",
            "4096",
            "-e",
            "signal=none",
            "-e",
            f"trace={STRACE_TRACE_EXPR}",
            "-o",
            f"/traces/{case.case_id}.log",
            "--",
            *cmd,
        ]

        exec_id = f"prov-bench-{case.case_id}"
        poll_resp = run_sandbox_exec(args.port, args.token, exec_id, wrapped_cmd, cwd)
        result = poll_resp.get("result") or {}
        exit_code = result.get("exitCode")
        if exit_code != 0:
            raise RuntimeError(
                f"corpus case {case.case_id} exited with code {exit_code}\n"
                f"stdout: {result.get('stdout', '')}\n"
                f"stderr: {result.get('stderr', '')}"
            )

        if not os.path.exists(trace_host_path):
            raise RuntimeError(f"missing strace log for {case.case_id}: {trace_host_path}")
        with open(trace_host_path, "r", encoding="utf-8", errors="replace") as tf:
            trace_text = tf.read()

        dir_paths = list_dirs_in_case(args.ctr, args.container, case_dir)
        gt = parse_strace_log(trace_text, case_prefix, cwd, preexisting, dir_paths)
        if not gt["read"] and not gt["write"] and not gt["delete"]:
            raise RuntimeError(
                f"strace parser extracted zero ground-truth events for {case.case_id}; "
                f"inspect trace file: {trace_host_path}"
            )
        prov = result.get("provenance") or {}
        obs = extract_layer_observations(prov, case_prefix)

        case_metrics: dict[str, dict[str, Any]] = {}
        for layer in ALL_REPORTED:
            case_metrics[layer] = {}
            rw_tp = rw_fp = rw_fn = 0
            reg_rw_tp = reg_rw_fp = reg_rw_fn = 0
            for op in OPS:
                gt_set = gt[op]
                obs_set = obs[layer][op]
                tp = len(gt_set & obs_set)
                fp = len(obs_set - gt_set)
                fn = len(gt_set - obs_set)
                case_metrics[layer][op] = compute_metrics(tp, fp, fn)

                reg_obs_set = obs_set - dir_paths
                reg_tp = len(gt_set & reg_obs_set)
                reg_fp = len(reg_obs_set - gt_set)
                reg_fn = len(gt_set - reg_obs_set)
                reg_counts[layer][op][0] += reg_tp
                reg_counts[layer][op][1] += reg_fp
                reg_counts[layer][op][2] += reg_fn

                for bucket in (
                    overall_counts[layer][op],
                    eco_counts[case.ecosystem][layer][op],
                ):
                    bucket[0] += tp
                    bucket[1] += fp
                    bucket[2] += fn

                if op in ("read", "write"):
                    rw_tp += tp
                    rw_fp += fp
                    rw_fn += fn
                    reg_rw_tp += reg_tp
                    reg_rw_fp += reg_fp
                    reg_rw_fn += reg_fn

                for path in sorted(gt_set - obs_set):
                    reported_by = [lyr for lyr in LAYERS if path in obs[lyr][op]]
                    rec = {
                        "layer": layer,
                        "kind": "FN",
                        "op": op,
                        "case_id": case.case_id,
                        "ecosystem": case.ecosystem,
                        "path": path,
                        "reported_by": reported_by,
                        "reason": diagnose_discrepancy(
                            case, layer, op, "FN", path, gt, preexisting, dir_paths, obs
                        ),
                    }
                    if layer == "union":
                        union_discrepancies.append(rec)
                    else:
                        per_layer_all_discrepancies.append(rec)
                        if layer in ("preload", "inotify") or layer == case.ecosystem:
                            per_layer_applicable_discrepancies.append(rec)

                for path in sorted(obs_set - gt_set):
                    reported_by = [lyr for lyr in LAYERS if path in obs[lyr][op]]
                    rec = {
                        "layer": layer,
                        "kind": "FP",
                        "op": op,
                        "case_id": case.case_id,
                        "ecosystem": case.ecosystem,
                        "path": path,
                        "reported_by": reported_by,
                        "reason": diagnose_discrepancy(
                            case, layer, op, "FP", path, gt, preexisting, dir_paths, obs
                        ),
                    }
                    if layer == "union":
                        union_discrepancies.append(rec)
                    else:
                        per_layer_all_discrepancies.append(rec)
                        if layer in ("preload", "inotify") or layer == case.ecosystem:
                            per_layer_applicable_discrepancies.append(rec)

            case_metrics[layer]["read_write"] = compute_metrics(rw_tp, rw_fp, rw_fn)
            reg_counts[layer]["read_write"][0] += reg_rw_tp
            reg_counts[layer]["read_write"][1] += reg_rw_fp
            reg_counts[layer]["read_write"][2] += reg_rw_fn
            for bucket in (
                overall_counts[layer]["read_write"],
                eco_counts[case.ecosystem][layer]["read_write"],
            ):
                bucket[0] += rw_tp
                bucket[1] += rw_fp
                bucket[2] += rw_fn

        case_reports.append(
            {
                "case_id": case.case_id,
                "ecosystem": case.ecosystem,
                "title": case.title,
                "mechanism": case.mechanism,
                "ground_truth": {op: sorted(gt[op]) for op in OPS},
                "observed": {
                    layer: {op: sorted(obs[layer][op]) for op in OPS}
                    for layer in ALL_REPORTED
                },
                "metrics": case_metrics,
            }
        )

    overall_summary = {
        layer: {
            op: compute_metrics(*overall_counts[layer][op])
            for op in (*OPS, "read_write")
        }
        for layer in ALL_REPORTED
    }
    regular_files_summary = {
        layer: {
            op: compute_metrics(*reg_counts[layer][op])
            for op in (*OPS, "read_write")
        }
        for layer in ALL_REPORTED
    }
    eco_summary = {
        eco: {
            layer: {
                op: compute_metrics(*eco_counts[eco][layer][op])
                for op in (*OPS, "read_write")
            }
            for layer in ALL_REPORTED
        }
        for eco in ("python", "r", "cli")
    }

    report: dict[str, Any] = {
        "meta": {
            "image_ref": args.image_ref,
            "image_id": args.image_id,
            "repo_digest": args.repo_digest,
            "image_arch": args.image_arch,
            "engine": args.ctr,
            "corpus_size": len(CORPUS),
            "strace_trace": STRACE_TRACE_EXPR,
            "timestamp_utc": dt.datetime.now(dt.timezone.utc).strftime(
                "%Y-%m-%dT%H:%M:%SZ"
            ),
        },
        "overall": overall_summary,
        "regular_files_only": regular_files_summary,
        "by_ecosystem": eco_summary,
        "blind_spots": {
            "union": union_discrepancies,
            "per_layer_applicable": per_layer_applicable_discrepancies,
            "per_layer_all": per_layer_all_discrepancies,
        },
        "cases": case_reports,
    }

    md_text = render_markdown(report)

    if args.json_out:
        os.makedirs(os.path.dirname(os.path.abspath(args.json_out)), exist_ok=True)
        with open(args.json_out, "w", encoding="utf-8") as jf:
            json.dump(report, jf, indent=2)
            jf.write("\n")
        print(f"Wrote JSON report: {args.json_out}", file=sys.stderr)

    if args.md_out:
        os.makedirs(os.path.dirname(os.path.abspath(args.md_out)), exist_ok=True)
        with open(args.md_out, "w", encoding="utf-8") as mf:
            mf.write(md_text)
        print(f"Wrote Markdown report: {args.md_out}", file=sys.stderr)

    print(md_text)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

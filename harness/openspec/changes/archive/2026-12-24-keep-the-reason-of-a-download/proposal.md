# Proposal

## Why

The project keeps where a downloaded file came from, but not why somebody wanted it. Weeks later, no person and no agent can say which question a GEO Series or a reference file was for.

## What Changes

- **BREAKING** for a host that calls the tool or writes the ledger: `download` takes a `reason`, one sentence that says what the project needs the data for, and a row of the ledger holds it.
- `file_stat` gives the reason of a downloaded file beside its source.
- A row from before this release has no reason. Nothing fills it later.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `project-downloads`: a call gives a reason, the ledger keeps it, and `file_stat` shows it.

## Impact

- Harness: `tools/downloads/download.ts`, `state/downloads.ts`, `tools/workspace/download-sources.ts`, `tools/workspace/file-stat.ts`, and one migration (`20261224170000`).
- CLI: no change of the product code. Its test of the download folder calls the tool, thus it gives a reason.
- Hosts: `DownloadRow` needs `reason`, and `DownloadedFile` gives it, `null` for an older row.

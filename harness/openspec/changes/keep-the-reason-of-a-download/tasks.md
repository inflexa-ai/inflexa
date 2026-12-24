# Tasks

## 1. The tests that fail first

- [x] 1.1 The tool and `file_stat`: the reason of a call comes back for a file of it, also in another analysis, and a second call for the same source keeps the first one
- [x] 1.2 The text: one line, a redacted key, and a refused reason with no text or with a hidden character
- [x] 1.3 The ledger: a row with a reason, and a row from before with none

## 2. The change

- [x] 2.1 The migration `20261224170000`, `writeDownloads`, and `readDownloadSources` (database task)
- [x] 2.2 The input of the tool with its description, and the clean text in each row
- [x] 2.3 `file_stat` gives the reason: `download-sources.ts` gives the row of a file, and `list_files` and `workspace_search` still take only the source
- [x] 2.4 The CLI test of the download folder gives a reason

## 3. Proof

- [x] 3.1 One real call with a real model: the reason that it writes, and the answer of `file_stat`

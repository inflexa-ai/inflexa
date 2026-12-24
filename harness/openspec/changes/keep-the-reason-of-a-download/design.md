# Design

## Context

`download` takes only a source. The ledger `cortex_downloads` holds one row for each file, with the source, the analysis, and the time. `list_files`, `file_stat`, and `workspace_search` show the source of a file whose version is the version of its row.

## Goals / Non-Goals

**Goals:**

- An agent of any analysis of the project can say why a downloaded file is there.

**Non-Goals:**

- A screen for a person. The person asks the agent.
- The reason in the lineage or in the question of an approval.

## Decisions

**The agent must give the reason.** Only the agent knows it at the time of the call. An optional field stays empty in most calls. A pending approval from the release before has no reason, thus its call fails the check of the input, and the agent calls again.

**Each row of a request holds the reason.** The ledger has one row for each file and no table of the requests. The rows already repeat the source and the analysis in the same way.

**A call that transfers nothing keeps the first reason.** When the project has the source, the call writes no row. The reason says why the file came, and that does not change with a second use. A new transfer of the same source writes its own reason.

**Only `file_stat` shows it.** A Series has many files with one reason, thus a listing or a page of hits would repeat the sentence for each file. `file_stat` is the read of one file.

**The check of the input cleans the text, one time.** Each analysis of the project reads a reason, thus the rules are those of the shared memory and more: `redactSplitSecrets` and `redactSecrets` find a key, also a split one, and `redactSecretForms` finds a password in a URL and a named secret. The rule for a split key runs first, because it needs the gaps. The other rules read the one line that the row stores, thus a value below its name is found, and the words on the line after a `token: value` pair go with it. The schema refuses a text of more than 300 characters before the cleaning, and a text with nothing left after it. The loop gives the result of the check to the tool, thus the ask and the call see the clean text, and a write of the ledger cannot fail on it after the transfer. The table checks only that the text is not empty, because the tool is its one writer.

**A reason with a hidden character is refused, not cleaned.** Such a character joins two words in one text and stands for a gap in another. To remove it before the rules hides the start of a secret, and to remove it after them shows a name that no rule saw. An agent writes the sentence again at the cost of one call, and a normal sentence holds no such character. A joined emoji is refused too.

## Risks / Trade-offs

- An agent can write an empty phrase such as "needed for the analysis". → The description asks for the question or the step that needs the data.
- The refusal is a list of character classes, and a filter cannot list each disguise. A letter that looks the same, a sign inside a name, or a rare blank character can still hide a secret from the rules. → The limit is accepted. The rules are a net for a mistake, not for an agent that hides a secret.

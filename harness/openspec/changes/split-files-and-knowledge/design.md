# Design

## The tables

`cortex_listed_files` — the copy of the last look. Key `(index_root_id, path)`, foreign key to the profile row with `ON DELETE CASCADE`. Columns: `file_key` (null: the host named none), `version`, `size_bytes`, `format`, `columns`, `shape`, `members`, `any_slice_name`, `modified_at`, `changed_at`, `group_key`. An index on `file_key`. The key is not unique: two names of one file, and two index roots over one folder, give one key two times.

`cortex_outputs` — what the harness wrote. Key `(analysis_id, path)`. Columns: `origin` (`step`, `run`, `thread`, `analysis`), the facts and the shape, `hash`, the run, the step, the threads, `role`, `artifact_type`, `template`, `link_target`, `artifact_id`, `group_key`, `created_at`, `file_key`, and `stored_version`. The last two come from `recordStoredFiles`. The version tells which bytes the hash names. No column says where the stored copy is: the listing says it, by key.

`cortex_file_notes` — the words about one file or one dataset. A row is about a `file_key`, or about an output with no key (`analysis_id`, `path`, foreign key to the output with `ON DELETE CASCADE`), never both. The writer is an analysis (`analysis_id`) or the profile of a drive (`index_root_id` with `generation`), never both. A file key has at most one row. `target` is `item` or `text` (the summary of a step or of a run). `title`, `words`, `kind`, `watch_out`, `embedding`, `text_digest`, `updated_at`.

`cortex_group_notes` — the words about a group or a dimension. The columns and checks of today for these two targets. Owner: an analysis or an index root.

`cortex_downloads` — key `file_key`. It keeps `index_root_id`, `path`, and `request_path`, which say where the host placed the file at that time.

`cortex_left_files` — see "A file that leaves a drive".

`cortex_gone_files` — key `(organization_id, file_key)`, `gone_since`. The mark of the cleanup. One database can hold many organizations, and the host calls a key of another organization not gone, thus an answer changes only the marks of the organization that asked.

## Decisions

**The listing is a cache, thus it has more than one writer but only one truth.** The host says two things about where a file is: a listing, and the answer that it stored an output. `recordStoredFiles` writes the key and the version onto the output, and it writes the listed row of the file at its place in the drive. Else the words of a new output show nowhere until the next look, which can come a day later. The next look replaces the row. An index root with no profile row gets none.

**The words of an output go to the key one time.** While an output has no key, its words hang on it. When `recordStoredFiles` gives it a key, the same row gets the key in the same statement. A row that the key had goes, because the last writer wins. A step whose output has a key writes on the key.

**A dataset of a step gets the key of its entry file**, as a listed dataset has: the file that holds its regions, else its first file by name.

**A finding needs no key.** The check of the links admits only a path of an output of the analysis (`postgres-store.ts`, `unknown_link_target`), and the path of an output never changes now.

**An open tab keeps its path.** The state of a workbench belongs to the app. A tab with the key is a later change of the app.

### The rights on words

A reader sees the words, the title, the kind, and the columns of a file by one rule, over the index roots of the view:

- A file with a key: an open index root of the view lists the key, and no protected index root of the view lists it.
- An output with no key: the outputs of its analysis are open in the view, as today.

- In both cases, words that a step, a run, or a chat wrote (`analysis_id`) show only when the view names that analysis. Words that a profile wrote show to each reader of the file. The names of the columns are facts of the file, thus they need no analysis.

This rule is in ONE place, `state/word-rights.ts`. The search and `queryFileNotes` share its SQL fragment, and `queryShutParts` applies the fragment to the parts of a stored profile. `app/test/word-readers.test.ts` lists each reader of words, and it fails for one that does not ask. The read decides, not the write, thus a drive that is open again shows its words again. The condition on the writer is one line of it (card C100: the user can remove it, and then no data changes).

A protected index root wins over an open one. A listing is a copy, thus during a move from an open to a protected drive both can list the key, and the words must not show then. The drive where the words were written plays no part.

A group note of an analysis obeys its outputs: it is open when the analysis is open in the view and no output of the group is protected. A dimension note is the same over all outputs of the analysis.

A group note and a dimension note of a drive obey the listed files of the drive in the same way. The listed row says the group of its file, and a look keeps it when the file gets a new path. A protected file with no group and no words of a profile can be a member that no profile placed yet, thus it shuts each group of its drive. The other form, a match of the path with the pattern of the group, computes a membership from a text for display. A listed file with no key shuts nothing: a key stays through each move, thus a file with no key was in one drive only.

The overview of a drive that shares one file with a protected drive is absent, because no part of it says which files it speaks about. The answer gives the reason (`withheld: "protected_files"`), and the agent reads the same reason as a sentence. A protected hit gives no run and no step.

**Known limit, accepted for this release (2026-12-27).** The harness knows a file by its key. The cloud host keys a file by its drive and its path, thus one object through two drives over one bucket is two files with two keys. The words of the open drive then show. One drive has at most one mount in a project, thus a mount below another mount of the same drive does not exist. Only the host can tell that two drives reach one object.

### A file that leaves a drive

The words about a drive (the summary, what varies) and the words of a group can speak about a file that is not in the drive any more. When such a file is in a protected drive now, these words must not show (decision of 2026-12-27). Nothing in a summary says which files it speaks about, thus the listing must remember which files left.

`cortex_left_files` — a file that left a drive since the words of the drive were written. Key `(index_root_id, file_key)`, foreign key to the profile row with `ON DELETE CASCADE`. Columns: `group_key` and `any_group` (what the listed row said when the file left, see `anyGroupSql`), and `rewrite_id` (the workflow that writes the words again). An index on `file_key`. A look writes the row in the statement that deletes the listed row, or that gives the listed row another key, only when the drive has a stored result, and when no other row of the drive lists the key. A file in the folder of a known analysis gets no row, because no profile describes it. A listed row with the key deletes the row. A row that is still there when its file leaves again shuts each group when the two groups differ. The cleanup asks about these keys too, and it deletes the rows of a gone file.

**The read.** A left file counts as a file of its drive for the rule of the group, of the variations, of the overview, and of the error. Thus a protected drive of the view that lists the key shuts them, from the look that sees the file go. A later refresh keeps them shut, because the row stays.

**The rewrite.** The words of a drive wait for a rewrite when an index root that is protected lists the key of a left file, and the drive itself is open. The scope of a profile holds one index root only, thus the profile row holds `protected` as the last look of that index root got it from the host. A refresh writes it before its look, and a trigger writes it in the transaction of the claim. It decides the start of the rewrite only. The rights always come from the view of the reader.

- An attempt over the files of the last success does not rest while words wait. The row says it (`wordsWait`), thus `indexRootNeedsProfile` is true, and the host triggers at its next moment.
- The attempt marks each waiting left file with its workflow id directly after its look, in the step of the look, and it takes the groups of these files. The replay leaves out these groups, the summary, the organism, and what varies, also as a hint. Thus it never completes with no model. The agent gets the other stored notes, the files of these groups as new files, and the request for a new summary.
- One attempt takes all the files that wait at its start, thus many moved files give one profile. A file that leaves later stays for the next one.
- The end of a success deletes the marked rows, and the older group and dimension notes that they shut, also with a cut listing, in the transaction that stores the result. A failure keeps the rows, and the words stay shut.
- A drive with no stored result has no words, thus an end that stores no result deletes each left file of the drive, when the older notes went too.

Rejected: to delete the words in the look. A drive can become open again before the profile runs, and a failed profile then leaves a drive with no words.
Rejected: a rewrite for each file that leaves to any drive. A move between two open drives must start no sandbox.

### One file gives one hit

- An output whose key is listed at its own place (the output folder of its analysis and its path) is the hit, and that listed row is none.
- An output whose key an index root of the view lists only at other places is no hit. The listed row is the hit, with the words that the rule above gives, and with the run and the step of the output when the view names the analysis.
- An output whose key no index root of the view lists is a hit by its name and its path only.
- An output with no key is a hit as today.

The place of an output with no key hides a listed row at the same path as today.

### The profile

`followKeys(prior, fileKeys)` gives the stored result with the paths of now. It finds each file and dataset item by the key in its target, then by its path. A path counts only when the item or the file there has no key, or when the two keys are equal: a new file at an old path is another file. The new paths also go into the places of the variations and into the groups that name paths.

One replay serves the profile and the refresh of the facts. Each kept file with words of a PROFILE on its key is an entry, also a file that came from another drive. Words of a step are no entry: a stored profile shows to each reader of the drive, and they must not go into it. Such a file is a new file for the agent, and the words of the profile then replace those of the step on the key. Then come the stored items that resolve. An item that does not resolve goes alone, and its files are new files. A group that does not resolve is also a hint in the seed: its old words, and no target.

Before the notes land, the harness asks the host to make the keys of the noted files, in parts of 100. A busy path is asked again three times. A file with no key keeps its words in the stored result only, the log names it, and the attempt does not count as a success, thus the next attempt writes them. The one exception is `none`: the host has no such file, and no later attempt helps.

A replace of the profile of a drive deletes the words that a profile wrote on the keys that the drive lists outside of the folders of the known analyses and that the new generation did not write. No profile describes a file in such a folder, thus the words of a file that moves there stay. It deletes no words of a step. The groups and the dimensions of the drive go by generation as today.

### The cleanup

`cleanGoneFiles` reads the keys with words or a download row that no index root lists, in pages of 1,000, and asks `findGoneKeys` for one organization. A key that is gone gets a mark with the time of the database. A key that is not gone loses the mark of that organization. A key with a mark of at least 30 days that the host calls gone again loses its words, its download row, and its mark. A look that lists a key deletes each mark of it in the statement that writes the row. A failure of the host changes nothing for the page that it asked about, and it ends the cleanup. The host calls the cleanup, for example once a day.

A region stays. Only a person and the end of a project delete one (file-regions spec).

The removal of an index root deletes the words that a profile wrote and the download rows, when the file is listed in it or was written for it, and when no other index root lists the file. The words of a step stay, because a new mount gives the drive a new index root id. The purge of an analysis deletes the words that its steps and runs wrote.

## The migration

- The rows of `cortex_items` go to the two tables, with keys, columns, and groups.
- A note of an output goes to its key, or to the output. A note of a drive on a file with a key goes to the key. A note of a drive on a file with no key goes, and the attempt of that drive is cleared, thus the next profile writes it again from the stored result with no model.
- A download row with no key goes: no deployed host holds one.
- The target of each file and dataset item of a stored result gets the key of the listed file at its path, else `fileKey: null`.
- `cortex_analysis_projects.notes_generation` goes: no profile of an analysis exists.

## Rejected

- One note table with an owner of the kind `file`. Its key would mean a file, a path, or a group, and each statement would tell them apart again.
- The words of an output stay on the output, and a read falls back to it from the key. Then one file has two places for its words, and each reader needs an order between them.
- A look in one transaction. No knowledge moves in it, thus a look that stops leaves a listing that the next look completes.

## Risks

- A drive that moved a file away still lists it until its next look. Its words then show in that drive for that time, as today.
- A rename or a move outside of the host gives a new key in the cloud. What we knew does not follow.

# memory-module Specification

## Purpose
The memory module provides one swappable harness port (`MemoryPort`) for user-in-organization preferences and an append-only analysis claim log, with internal run-synthesis folding, bounded turn injection, relevance recall, and typed read views.

## Requirements

### Requirement: One swappable memory port owns memory reads and writes

The harness MUST declare one `MemoryPort` interface with four operations: `write`, `readTurn`, `recall`, and `readView`. Consolidation MUST stay internal to the module so callers never observe or trigger it directly. `assembleCoreRuntime` MUST accept an optional `memory` realization, defaulting to the Postgres realization, and expose it on `CoreRuntime.memory`.

#### Scenario: An embedder supplies a custom memory realization

- **GIVEN** an embedder passes a custom `MemoryPort` to `assembleCoreRuntime`
- **WHEN** a chat turn runs or a host reads `CoreRuntime.memory`
- **THEN** all memory reads and writes route through that custom `MemoryPort`

#### Scenario: Default runtime uses the Postgres memory realization

- **GIVEN** an embedder omits `memory` in `assembleCoreRuntime`
- **WHEN** the runtime assembles
- **THEN** `CoreRuntime.memory` is the Postgres realization bound to the runtime pool

### Requirement: User preferences are strictly isolated by organization

User preferences MUST live in the `user` scope keyed by `(identity.org, identity.user)`. Every write, recall, turn read, and `about-me` view read MUST filter by both `orgId` and `userId` and MUST never cross organizations or users. Local hosts (CLI) set `identity.org` to `"local"`. When `orgId` is empty, user-scope reads MUST return empty and writes MUST reject with `org_required`. Replayed `memory-card` messages and `recall_memory` user-scope results MUST strip/redact preferences when the live `(orgId, userId)` differs.

#### Scenario: Preferences never cross organizations

- **GIVEN** user `u1` has a preference in organization `org-a`
- **WHEN** `readTurn`, `recall`, or `readView("about-me")` runs for `(org-b, u1)`
- **THEN** the preference from `org-a` is not returned

#### Scenario: Empty organization scope fails closed

- **GIVEN** a session or write with an empty `orgId`
- **WHEN** a write targets the `user` scope
- **THEN** the write is rejected with `org_required` and nothing is stored

#### Scenario: About-me view refuses cross-viewer reads

- **GIVEN** user `u1` has preferences in `org-a`
- **WHEN** `readView("about-me")` is called for scope `(org-a, u1)` by viewer `(org-b, u1)` or `(org-a, u2)`
- **THEN** the read fails and returns no preferences

### Requirement: Analysis memory is an append-only log of typed entries

Analysis memory MUST store immutable entries with `id`, monotonic `seq`, `type`, `text`, `author`, `at`, `confidence`, `origin`, and `links`. Entry types MUST be `goal`, `decision`, `constraint`, `hypothesis`, `question`, `finding`, `caveat`, and `deliverable`. Writes with a `callKey` MUST be idempotent across retries.

#### Scenario: Writing appends without mutating earlier entries

- **GIVEN** an existing `constraint` entry `E1` in analysis `A`
- **WHEN** a newer `constraint` entry `E2` is written with link `supersedes -> E1`
- **THEN** both `E1` and `E2` remain stored unchanged and `E1` derives state `superseded`

#### Scenario: Replayed write with the same callKey writes once

- **GIVEN** a write with `callKey` `"step-1"` succeeded and returned entry ids
- **WHEN** the same write runs again with `callKey` `"step-1"`
- **THEN** it returns the same entry ids without inserting duplicate rows

### Requirement: Entry links are typed and validated within one analysis

Link relations MUST be `supports`, `supersedes`, `refutes`, `answers`, `serves_goal`, `refines`, `drops`, `duplicates`, `from_run`, `quote_turn`, `file`, `deliverable`, and `cites`. Every entry-to-entry link MUST reference an existing entry in the same analysis, and any unknown or cross-analysis target MUST reject the write with `unknown_link_target`. External reference links (`file`, `deliverable`, `cites`) MUST attach backing files, deliverables, and citations to finding entries so Evidence and Results views can show what confirms a finding.

#### Scenario: Unknown link target is rejected

- **WHEN** an entry is written with a `supersedes` link targeting a non-existent or cross-analysis entry id
- **THEN** the write returns `{ accepted: false, code: "unknown_link_target" }` and stores nothing

### Requirement: Goal writes require a person turn citation

A `goal` entry MUST carry a `quote_turn` link (`<threadId>:msg:<messageId>` or `<threadId>:<seq>`) referencing an existing genuine person (`user`, non-synthetic) message in a thread belonging to the same analysis. A `goal` write missing `quote_turn` MUST be rejected with `goal_requires_quote_turn`, and any `quote_turn` citing a nonexistent, retracted, cross-analysis, or non-person message MUST be rejected with `invalid_quote_turn`.

#### Scenario: Goal without quote_turn is rejected

- **WHEN** an agent writes a `goal` entry with no `quote_turn` link
- **THEN** the module rejects the write with `goal_requires_quote_turn` and stores no entry

#### Scenario: Fabricated or cross-analysis quote_turn is rejected

- **WHEN** a `goal` entry cites a `quote_turn` pointing to a nonexistent seq, an assistant/synthetic message, or a thread of another analysis
- **THEN** the module rejects the write with `invalid_quote_turn` and stores no entry

#### Scenario: Goal with valid quote_turn is accepted and refines an earlier goal

- **GIVEN** an active goal `G1` and a genuine user message in a thread of the same analysis
- **WHEN** a new `goal` entry `G2` is written with `quote_turn` citing that user message and `refines -> G1`
- **THEN** `G2` is accepted, `G1` derives state `refined`, and the goal chain shows `G1` refined to `G2`

### Requirement: Entry states are deterministically derived from links and confidence

Low-confidence entries MUST be stored, NEVER shown in reads or views, and their links MUST change no state. `supersedes` MUST hide the target only when the new entry has equal or higher confidence. Automatic `refutes` (synthesis origin or agent without `quote_turn`) MUST mark the target `contested` with both entries visible; only a person or an agent citing `quote_turn` marks a target `refuted`.

#### Scenario: Low-confidence entry changes no state and stays hidden

- **GIVEN** an active medium-confidence finding `F1`
- **WHEN** a low-confidence finding `F2` is written with `supersedes -> F1`
- **THEN** `F2` is stored, `F1` stays `active`, and neither `readTurn`, `recall`, nor `readView("evidence")` shows `F2`

#### Scenario: Medium entry cannot supersede a high-confidence entry

- **GIVEN** an active high-confidence finding `F1`
- **WHEN** a medium-confidence finding `F2` is written with `supersedes -> F1`
- **THEN** `F1` remains `active`

#### Scenario: Automatic fold refute marks target contested

- **GIVEN** an active finding `F1` from run `R1`
- **WHEN** a synthesis-origin finding `F2` from run `R2` links `refutes -> F1`
- **THEN** `F1` derives state `contested` and both `F1` and `F2` remain visible in Evidence

### Requirement: Confirmed findings require high confidence or independent support

A finding MUST derive as confirmed only when it is `active`, carries no `duplicates` link, is not low confidence, and either has `high` confidence or has `medium` confidence with a `supports` link from a non-low entry authored by another run or by a person.

#### Scenario: Medium finding becomes confirmed with independent support

- **GIVEN** an active medium-confidence finding `F1` from run `R1`
- **WHEN** a medium-confidence finding `F2` from run `R2` (or from a person) links `supports -> F1`
- **THEN** `F1` is confirmed in `readView("evidence")`

#### Scenario: Unconfirmed medium finding is excluded from confirmed findings

- **GIVEN** an active medium-confidence finding `F1` from run `R1` with no support from another run or a person
- **WHEN** `readView("evidence")` is called
- **THEN** `F1` is not listed in `confirmedFindings`

### Requirement: Run synthesis folds automatically into analysis memory

Run synthesis is structured for extraction (not shown directly to a person) and MUST carry only `runId`, `findings` (each with `stepId`, `title`, `description`, `verdict`, `confidence`, `confirmation`, `references`, `files`, and `deliverables`), and `limitations` for both plan and ad hoc runs. When `write` receives `{ kind: "run-ended", runId, synthesis }`, the module MUST fold findings and limitations against active entries via one small-model call that only places and links entries and extracts open questions, copy the finding claim, verdict, confidence, confirmation, and `from_run`, `file`, `deliverable`, and `cites` links deterministically by code, enforce deterministic post-rules (duplicate links, confidence-gated supersedes, contested refutes, at most 3 open questions, caveats from all limitations), and deduplicate via `callKey`. On model failure, it MUST still append findings as `new` and limitations as `caveat`.

#### Scenario: Completed run synthesis folds into typed entries

- **GIVEN** a run `R1` with a synthesis that has findings and limitations
- **WHEN** `write` receives `{ kind: "run-ended", runId: "R1", synthesis }`
- **THEN** each finding is stored as a `finding` linked `from_run -> R1`, each limitation as a `caveat`, and up to 3 extracted open questions as `question` entries

#### Scenario: Fold degrades gracefully when the small model fails

- **GIVEN** the small model returns an error or invalid JSON during fold
- **WHEN** `write` receives `{ kind: "run-ended", runId: "R1", synthesis }`
- **THEN** the synthesis findings and limitations are still appended as `new` findings and `caveat` entries and the write succeeds

#### Scenario: Replayed run-ended event does not double-fold

- **GIVEN** run `R1` was already folded with `callKey` `"run-fold:R1"`
- **WHEN** `write` receives `{ kind: "run-ended", runId: "R1", synthesis }` again with the same `callKey`
- **THEN** no duplicate entries are created and the original entry ids are returned

### Requirement: Fresh turn reads return a compact card without findings

When `readTurn` is called with `fresh: true` (first turn of a chat or after compaction), it MUST return a `memory-card` record bounded to 8,000 characters containing the user's preferences (when `orgId` is present), the adopted goal chain, and active constraints and decisions, and MUST contain no findings. It MUST also return the list of `seenEntryIds` included in the card so omitted older entries remain eligible for later recall. A card with no room for each entry MUST keep the newest goals and rules, in the order of the log, and MUST say that older entries are left out. The same holds for a person with more preferences than a card shows. Thus no rule of a person goes away without a word.

#### Scenario: Fresh turn returns card with preferences, goal chain, and constraints but no findings

- **GIVEN** an analysis with user preferences, a refined goal, active constraints, and confirmed findings
- **WHEN** `readTurn` is called with `fresh: true`
- **THEN** it returns one `memory-card` record containing preferences, the goal chain, and constraints, no findings, and `seenEntryIds` listing only the entries rendered in the card

### Requirement: Non-fresh turn reads return only unseen external deltas and bounded recall

When `readTurn` is called with `fresh: false`, it MUST return at most one `memory-delta` record bounded to 6,000 characters holding entries after `cursor` not authored by the same `chatId` (excluding low-confidence, caveats, and duplicates), plus at most 3 relevant older entries not in `seenEntryIds`. When unseen external entries exceed the budget, `cursor` MUST advance only to the last included entry's `seq`. When both delta and recall are empty, `readTurn` MUST return no records. The line of a finding MUST hold at most 800 characters, thus the finding of a run is whole as a rule. The line of each other entry MUST hold at most 240. A longer entry MUST be cut by the rule for a cut text for a model (refer to the harness-agent-loop capability), and `recall_memory` MUST give its whole text.

#### Scenario: Same-chat writes are omitted from delta and empty delta appends nothing

- **GIVEN** a chat at cursor `C` that authored a new entry itself and no other chat or run wrote entries
- **WHEN** `readTurn` is called with `fresh: false`, `cursor: C`, and a message matching no older entries
- **THEN** `readTurn` returns an empty `records` array

#### Scenario: Entries from a run fold or another chat appear in the next delta

- **GIVEN** a chat at cursor `C` and a run fold that added a medium finding at `seq > C`
- **WHEN** `readTurn` is called with `fresh: false` and `cursor: C`
- **THEN** it returns one `memory-delta` record containing the new finding and advances `cursor`

#### Scenario: Budgeted delta advances cursor only to the last included entry

- **GIVEN** a chat at cursor `C` and more unseen external entries past `C` than fit in the 6,000-character delta budget
- **WHEN** `readTurn` is called with `fresh: false` and `cursor: C`
- **THEN** the returned `memory-delta` stays within the budget, `cursor` equals the `seq` of the last included entry, and the next `readTurn` delivers the remaining entries

#### Scenario: A full card keeps the newest rules

- **GIVEN** 40 active rules of a person that together pass the budget of the card
- **WHEN** `readTurn` runs with `fresh: true`
- **THEN** the card holds the newest rules in their order, and the line `- (Older entries are not here, recall_memory gives them.)` before them

#### Scenario: A cut finding is read whole

- **GIVEN** a finding of 2,000 characters whose line in the delta ends with `… (cut, read the finding for the rest)`
- **WHEN** the agent calls `recall_memory` with the title of the finding
- **THEN** the first hit holds the whole text

#### Scenario: Older finding omitted from the fresh card is recalled once

- **GIVEN** a chat whose fresh card omitted finding `F1` (`seq <= cursor`, not in `seenEntryIds`)
- **WHEN** `readTurn` runs with `fresh: false` and a user message matching `F1`
- **THEN** `F1` appears in the recall section of `memory-delta` and is added to `seenEntryIds` so a later turn in the same view does not repeat it

### Requirement: Relevance recall ranks entries with vector and lexical fallback

`recall` MUST return relevant entries with their derived states and links, excluding low-confidence entries and duplicates by default. It MUST score by vector similarity when embeddings are stored and fall back to lexical overlap when embeddings are absent or unavailable.

#### Scenario: Recall finds older entries by relevance

- **GIVEN** an analysis containing findings about gene `IL16` and gene `AIMP1`
- **WHEN** `recall` is called with query `"IL16 validation"`
- **THEN** the `IL16` entry ranks ahead of unrelated entries and carries its derived state and links

### Requirement: Typed read views serve Evidence, Catching up, and About me
`readView` MUST return typed view models (not prose): `"evidence"` (read-only goals, open questions, confirmed findings with run refs, contested pairs; no suggested goals or actions), `"catching-up"` (goal chain, run count, confirmed/open counts, new entries since `since`, latest confirmed finding), and `"about-me"` (a page of the active user preferences for `(orgId, userId)`).

#### Scenario: Evidence view is read-only and separates confirmed from contested

- **GIVEN** an analysis with one high-confidence finding, one unconfirmed medium finding, one low-confidence finding, one contested pair, and two open questions
- **WHEN** `readView("evidence")` is called
- **THEN** `confirmedFindings` contains only the high-confidence finding, `contestedPairs` contains the contested pair, `openQuestions` contains the two questions, and the low-confidence finding is absent

#### Scenario: Catching-up view summarizes changes since a timestamp

- **GIVEN** an analysis with two completed runs, one active goal, and one confirmed finding
- **WHEN** `readView("catching-up")` is called with a `since` timestamp before the latest finding
- **THEN** it returns the active goal chain, confirmed and open counts, non-zero `newEntriesSince`, and the latest confirmed finding

### Requirement: Conversation agent exposes remember and recall_memory tools

The conversation agent MUST expose `remember` (inline, quiet) for writing analysis entries and user preferences and `recall_memory` (inline, quiet) for querying memory by relevance. It MUST NOT expose `update_working_memory`. A `from_run` link written from chat MUST verify the run belongs to the analysis.

#### Scenario: Remember writes an analysis entry quietly and surfaces rejections to the model

- **WHEN** the conversation agent calls `remember` to record a `goal` without `quote_turn`
- **THEN** the tool returns a model-visible error naming the missing `quote_turn` requirement and emits no visible tool frame

#### Scenario: Recall_memory queries analysis memory

- **WHEN** the conversation agent calls `recall_memory` with a query
- **THEN** the tool returns the matching entries with their ids, types, states, confidence, and links

### Requirement: A step seed carries a frozen read-only copy of the goal and the constraints

The seed of each sandbox step MUST carry a copy of the active goal chain and active constraints read from `MemoryPort` for its analysis. Each constraint MUST show its origin, `user` (for a `person` author) or `agent`. The copy MUST NOT hold a hypothesis, a finding, or an entry id.

The harness MUST read analysis memory at the dispatch of each step, inside the checkpointed step that composes the seed. It MUST NOT read it one time for each run. Thus a memory edit during a run reaches each step that the scheduler dispatches after the edit. Two steps of one run can thus carry different memory states. A replay of the seed step MUST give the recorded seed, and it MUST NOT read memory again.

The copy is read only. The step agent gets no tool that reads or writes memory.

The copy MUST show under the heading `## Analysis memory (read only)`. This heading is different from the heading of the constraints of the plan step. The section MUST tell the agent that the entries come from the memory of the analysis. It MUST tell the agent to obey a constraint from the user, and to use a constraint from the agent as context.

The section MUST clamp the goal and each constraint text and bound the rendered constraints count. An analysis with no active goal and no active constraints MUST give no section.

If the memory read fails, the seed step MUST compose the seed without the section, and it MUST log a warning that names the analysis and the step. A failed memory read MUST NOT stop the dispatch of the step.

#### Scenario: A step seed shows the goal and the constraints with their origin

- **GIVEN** an analysis whose memory holds an active goal, a constraint authored by a person, a constraint authored by an agent, a hypothesis, and a finding
- **WHEN** the parent workflow dispatches a step of that analysis
- **THEN** the seed holds the section `## Analysis memory (read only)` with the goal and the two constraints
- **AND** each constraint shows its origin (`user` or `agent`)
- **AND** the seed holds no hypothesis and no finding

#### Scenario: An empty memory gives no section

- **GIVEN** an analysis with no memory entries
- **WHEN** the parent workflow dispatches a step of that analysis
- **THEN** the seed holds no analysis-memory section

#### Scenario: A later step sees an edit made during the run

- **GIVEN** a run whose first step started with active constraint `A`
- **AND** the conversation agent then writes constraint `B` superseding `A`
- **WHEN** the parent workflow dispatches a second step of the same run
- **THEN** the seed of the second step holds `B` and not `A`
- **AND** the seed of the first step stays as DBOS recorded it

#### Scenario: A replay gives the recorded seed

- **GIVEN** a seed step that DBOS recorded
- **WHEN** DBOS replays the parent workflow
- **THEN** the step gets the recorded seed, byte for byte
- **AND** the harness does not read memory for that step

#### Scenario: A failed memory read leaves the section out

- **GIVEN** a memory read that returns an error
- **WHEN** the parent workflow composes the seed of a step
- **THEN** the seed has no memory section, and the step is dispatched
- **AND** the log records a warning that names the analysis and the step

### Requirement: Observation-log compaction silently extracts preferences and durable facts

Observation-log compaction MUST remain the memory of one chat without changing its log format. After an observation pass produces new observations, the turn MUST run best-effort silent extraction on the small observer model to write verified user preferences (quoted from a genuine user turn when `orgId` is present) and non-goal durable entries via `MemoryPort.write`. Extraction failure MUST warn without failing compaction.

#### Scenario: Observer pass silently saves a user preference

- **GIVEN** a turn with an organization scope whose observation pass notes the user wants Vancouver citations
- **WHEN** the compaction pass finishes
- **THEN** the preference is written to `(orgId, userId)` via `MemoryPort.write` without asking the user

#### Scenario: Extraction failure does not fail compaction

- **GIVEN** the silent extraction model call fails during compaction
- **WHEN** the compaction pass completes
- **THEN** the observation marker is still appended, a warning is logged, and the turn continues

### Requirement: Memory module emits OpenTelemetry metrics

The memory module MUST emit OpenTelemetry metrics on the `cortex.harness.memory` meter: `cortex.harness.memory.entries_written` (by `type` and `origin`), `cortex.harness.memory.fold.calls` and `cortex.harness.memory.fold.duration` (by `result`: `model`, `fallback`, or `skipped`), `cortex.harness.memory.recall.calls` and `cortex.harness.memory.recall.hits` (by `scope`), and `cortex.harness.memory.turn.injected_chars` (by `kind`: `card` or `delta`).

#### Scenario: A synthesis with nothing to fold counts as skipped

- **GIVEN** a run synthesis with no finding and no limitation
- **WHEN** `write` receives its `run-ended` draft
- **THEN** `cortex.harness.memory.fold.calls` counts one call with the result `skipped`

### Requirement: A goal gives the name of its analysis

A goal chain of a read view MUST carry the `title` of its current goal when that goal has a title. `analysisNameOfGoal` MUST give that title on one line. For a goal with no title it MUST give the text of the current goal by the rule of the thread titles (`deriveThreadTitle`): a short text as it is, else a cut at a word of at most 40 characters and an ellipsis. A cut MUST NOT split a character. The name MUST hold no control character and no bidi format character, and MUST NOT be blank. A title that has nothing else counts as no title. A title above 240 characters gets the same cut at 240. It MUST make no model call.

#### Scenario: A goal with a title

- **GIVEN** an active goal with the title "IL16 in responders"
- **WHEN** a host reads the catching-up view and asks for the name
- **THEN** the goal chain carries the title, and the name is "IL16 in responders"

#### Scenario: A goal with no title

- **GIVEN** an active goal with only the text "Find the genes that separate responders from non-responders"
- **WHEN** a host asks for the name
- **THEN** the name is the start of the text, cut at a word, with an ellipsis

#### Scenario: A refined goal

- **GIVEN** a goal with a title, and a goal with no title that refines it
- **WHEN** a host asks for the name
- **THEN** the name comes from the text of the refined goal, not from the title of the first goal

#### Scenario: A title with a control character

- **WHEN** the title of the goal holds an escape character
- **THEN** the name does not hold it

#### Scenario: A title with nothing to show

- **GIVEN** a goal whose title holds only control characters
- **WHEN** a host asks for the name
- **THEN** the name comes from the text of the goal

### Requirement: The memory stores no secret of a known form

The write of the memory MUST replace each secret of a known form with a redaction marker, before it stores or embeds the text. It MUST do this for the title and the text of an entry, and for the text of a preference. The rule holds for each writer: the tool `remember`, the observer, and the end of a run.

#### Scenario: A key in a goal

- **WHEN** an entry with an API key in its title and in its text is written
- **THEN** the stored title and the stored text hold a redaction marker, and no part of the key

#### Scenario: A secret in the synthesis of a run

- **WHEN** a run ends with a finding that holds a connection string with a password
- **THEN** the entry of that finding does not hold the password

### Requirement: The memory finds a split secret

The write MUST also find a secret that gaps split. A gap is white space, an invisible character, or a blank symbol (U+2800, U+1D159). These forms are recognized, and each other form is a limit:

- **A key with a known prefix** (`sk-ant-`, `sk-`, `gh[psoru]_`, a JWT, `Bearer` in any case): the prefix, then pieces whose letters and digits change as often as in a random key. A `Bearer` token has at least 16 characters, and it can also have pieces of at least 8 letters and digits, for example hexadecimal. A gap or a hidden character is after the word `Bearer`. The first part of a JWT has at most 300 characters.
- **The rest of such a key:** a next piece of at least 16 characters that change as often, or groups of one size.
- **An AWS key:** `AKIA` and 16 capitals and digits, with at least one digit.
- **A connection string** `scheme://user:password@host`: a hidden character at each place, a gap at each side of `://`, one gap in the user, and at most three gaps in the password. A password in quotes can hold each character. A password or a part of it has at most 200 characters.

#### Scenario: A split key

- **WHEN** an entry holds a key with one gap of any kind, and at least 16 characters come after the gap
- **THEN** the stored text holds a redaction marker in place of the key

#### Scenario: A key in groups

- **WHEN** an entry holds a key that is written in groups of 5 or of 10 characters
- **THEN** the stored text holds a redaction marker, and less than one group of the key

#### Scenario: A split password

- **WHEN** an entry holds a connection string whose password has a gap, starts with digits, or is in quotes
- **THEN** the stored text holds a redaction marker in place of the connection string

#### Scenario: A split key in a preference

- **WHEN** a preference holds a key with a blank symbol inside it
- **THEN** the stored preference holds a redaction marker in place of the key

### Requirement: The removal of a split secret keeps normal text

Normal text MUST stay unchanged, for example gene names, cell lines, a sequence in blocks, and a sentence after a key. Where a part of a secret has the form of normal text, it stays:

- A split AWS key with no digit has the form of a protein sequence in blocks.
- A last piece of less than 16 characters, or a last group that is shorter than the others, has the form of a name.
- A group that looks like a word stays when no two groups, and no long piece of the key, come after it. More than three such groups in a row are a sentence.
- A last piece of a hexadecimal token that has another size than the pieces before it has the form of a file name or a checksum.
- Digits after the colon of a connection string are a port when the name before the colon is `localhost` or has a dot (a user name with a dot too), when a path or a punctuation mark ends them, or when more than one word comes before the `@`.

Two forms of normal text go with a secret: a name of the size of the groups directly after a key in groups, and one to four words between `scheme://name:` and an address with an `@`.

#### Scenario: Normal text stays

- **WHEN** an entry says `sk-mel-28 GRCh38 DESeq2 log2FC` or `a bearer of the BRCA1 mutation`
- **THEN** the stored text is equal to the written text

#### Scenario: A sentence after a key stays

- **WHEN** an entry holds a key in groups of 5, and then `these words stand right after BRCA1`
- **THEN** the key is a redaction marker, and the sentence is complete

#### Scenario: A port is no password

- **WHEN** an entry says `redis://localhost:6379 and ask bob@lab.org`
- **THEN** the stored text is equal to the written text

### Requirement: About me gives pages of the active preferences
`readView("about-me")` MUST take a limit, and MUST give at most that many active preferences, the newest first, with `nextCursor`. The limit MUST be clamped to 1 to 200. `nextCursor` MUST be `null` on the last page. A preference that a later one replaced or dropped MUST NOT be on a page, and MUST NOT count toward the limit. A cursor that does not decode MUST give the error `invalid_cursor`.

#### Scenario: The pages hold each active preference one time

- **GIVEN** seven active preferences and three replaced ones
- **WHEN** a host reads each page with a limit of 3 and the cursor of the page before
- **THEN** the pages hold 3, 3, and 1 preferences, the newest first, and none of the replaced ones

#### Scenario: A new preference between two pages

- **GIVEN** a cursor of the first page
- **WHEN** the person states a new preference, and a host reads with the cursor
- **THEN** the page is the same as before the new preference

#### Scenario: A bad cursor

- **WHEN** a host reads with a cursor that does not decode
- **THEN** the view gives the error `invalid_cursor`, and no preference

### Requirement: Each read of the preferences has a bound
The harness MUST select the active preferences in the database. The memory card MUST read at most one preference more than it shows, thus it knows that there are older ones. A recall of the preferences MUST rank at most the newest 1,000.

#### Scenario: The card of a person with many preferences

- **GIVEN** 30 active preferences and 30 replaced ones
- **WHEN** a fresh turn reads its card
- **THEN** the card holds the newest 20 active preferences, the oldest of them first

#### Scenario: A recall with the replaced preferences

- **GIVEN** a preference that a later one replaced
- **WHEN** a recall asks for the inactive entries too
- **THEN** the hits can hold the replaced preference, and a recall that does not ask for them never holds it

### Requirement: The memory gives findings by their ids

`readView("findings")` MUST take at most 200 pairs of an analysis and a finding, and MUST give each finding that the evidence view of its analysis shows: a confirmed one, and each side of a dispute. It MUST keep the order of the pairs. The read MUST be one query for each count of pairs, and MUST NOT load the whole log of an analysis. The caller checks the rights first.

#### Scenario: A finding with too many links

- **WHEN** the asked findings need more than 2,000 entries, or more than 2,000 links that can change a state
- **THEN** the view gives the error `finding_neighborhoods_too_large`, and no part of the findings, because a cut gives a wrong state

#### Scenario: Findings of two analyses

- **WHEN** a host asks for one finding of each of two analyses
- **THEN** the view holds both, in the order of the ask, each with its analysis

#### Scenario: A replaced finding

- **WHEN** a later finding replaced an asked one
- **THEN** the view holds no entry for the asked one

#### Scenario: A pair that names no finding of its analysis

- **WHEN** a pair has an unknown id, or the id of a finding of another analysis
- **THEN** the view holds no entry for this pair

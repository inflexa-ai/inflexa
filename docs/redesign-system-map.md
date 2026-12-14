# The system map of the project and analysis redesign

This document maps each promise of the project and analysis redesign to the
system that makes the promise true. For each promise, it gives the system, the
owner repository, the state of the system with `file:line` evidence, and the
open design question. It names the gaps. It does not design the systems.

## Sources and snapshot

The promises come from these sources. A row cites a source with its letter and
its lines.

| Letter | Source | SHA-256 prefix |
| --- | --- | --- |
| G | `docs/ux-surface-goals-and-prompt-principles.md`, as of 2026-12-11 | `dd573bf6b667` |
| L | `docs/ui-removal-and-parity-ledger.md`, as of 2026-12-14 | `6cfd2a137631` |
| D | `docs/project-analysis-ux-demo-decisions.md`, as of 2026-12-14 | `5fbcd9ae3bcb` |
| P | The prototype `tmp/antigravity/claude-design-final/inflexa-project-analysis-redesign.html` (see the note below) | `ec88cad83378` |
| U | The decisions of the user about the redesign, 2026-12-15 | |

The UX documents and the prototype are not in git at the snapshot. The line
numbers refer to the copies in the primary clone on 2026-12-15. The hash
prefixes identify these copies. The decisions of the user are in the records of
the team, outside this repository.

The prototype stores its UI as gzip and base64 data on line 220 of the HTML
file. A `P` line number refers to the decoded asset `./Main.dc.html`. `P-preview`
refers to the decoded asset `./Preview.dc.html`.

The evidence comes from these commits. Each path starts with the name of its
repository, except the paths of this repository.

| Repository | Commit |
| --- | --- |
| `inflexa` (this repository: `harness/`, `cli/`, `prov-kernel/`) | `236c97f41` |
| `himmel` | `95e4115b` |
| `nexus` | `26209e05` |
| `cortex` | `fe307fb6` |

## The states

| State | Meaning |
| --- | --- |
| `exists` | The system makes the promise true today. Only the UI work of a unit is necessary. |
| `partial` | A part of the system exists. The row names the part that is missing. |
| `missing` | No system makes the promise true. |
| `overridden` | A decision of the user replaces the promise. No unit builds it. |

A question cell that starts with "Decided" gives the decision of the user that
answers the question.

## The work units

The redesign gives the work to these units. "No unit" in a row means that no
unit below owns the work.

| Unit | Scope |
| --- | --- |
| UW-1 | Project-first storage, the default output mount, and the input access of an analysis (`nexus`, `cortex`, `harness`, `cli`) |
| UW-2 | One private chat for each pair of analysis and user (`harness`, `cli`, `cortex`) |
| UW-3 | A data profile at the project level, for agents only (`nexus`, `cortex`, `harness`, `cli`) |
| UW-4 | The cutover of the `himmel` UI (`apps/lumen`, `apps/flamme`, `packages/ui`) |
| EX-1 | Deliverable bundles: a design and a spike, no production code |
| EX-2 | One download path for external datasets and references: a design and evals |
| EX-3 | Memory with more than one scope, the merged `Evidence`, and `Catching up`: a design |
| EX-4 | The `.h5ad` preview and the UMAP lasso: a design and a benchmark |

UW-4 depends on the contracts of UW-1, UW-2, and UW-3. The `EX-*` units are
additive slices after the cutover (U).

## 0. The goals of the redesign

| Id | Promise (source) | System, owner | State | Evidence | Open question | Unit |
| --- | --- | --- | --- | --- | --- | --- |
| Q1 | A user finds the files of an analysis and downloads them simply (U). | File access, `nexus`. Results, `himmel`. | partial | Download and zip routes are in place: `nexus/handler/v1/project/routes.go:34`, `nexus/handler/v1/project/routes.go:46-47`. The files of a run are a flat list with no bundles (R1). | Does a bundle download as one archive? | EX-1, UW-4 |
| Q2 | Local compute, cloud sandboxes, and remote workers stay silent. The UI shows execution plumbing only for an input, a failure, or the `Runs` page (G 42-44). | Chat and Inspector, `himmel` | partial | The chat shows each tool call (C7) and each memory call (C3). The Inspector has an `Agents` tab (PP9). | Is the `Agents` tab plumbing that the Inspector must not show? | UW-4 |
| Q3 | Lumen and Flamme keep one mental model. Collaboration adds to the cloud model and does not change it (G 49-51). | `himmel` apps, `cli` server | partial | Flamme has `@` and preview charts that Lumen does not have (I3, I5). The CLI has no project boundary (S9). | Which data of `Evidence`, `Timeline`, and `Results` does the CLI server give to Flamme? | UW-4, UW-1 |

## 1. Project storage, the start of an analysis, and input access

| Id | Promise (source) | System, owner | State | Evidence | Open question | Unit |
| --- | --- | --- | --- | --- | --- | --- |
| S1 | Each project has `Inflexa Storage` by default. External imports have a known project directory (G 72-75, D 48-52). | Project storage at project creation, `nexus` | partial | `nexus/modules/study/file_access.go:52` gives only the display name. `nexus/modules/study/project.go:210-216` mounts only the mounts that the client sends. `nexus/modules/study/project_mount.go:113-122` puts an org mount at `prjs/{projectId}`. No directory convention is in place. | Which directories does the convention hold, and how does a backfill attach storage to an old project? | UW-1 |
| S2 | Project Settings sets the default output mount. A new analysis can change it before its first run (G 74-75, L 32, D 48-52). | Project setting, `nexus` | partial | No project field: `nexus/modules/study/project.go:60-66`. `nexus/handler/v1/analysis/update.go:26` accepts a new `outputPath` until the first synced artifact, then gives 409 `output_locked`. U removes that late change. | Decided (U): a project can change its default at any time. The output folder of an analysis cannot change after creation, thus the override occurs only at creation. | UW-1 |
| S3 | `+ New analysis` opens the workspace in one click, with no input or output-folder modal (G 76, L 17, D 21-23). | The create route, `nexus`. The dialog, `himmel`. | partial | Inputs are optional: `nexus/handler/v1/analysis/create.go:21-26`. The create route refuses a request with no `outputPath`: `nexus/modules/study/analysis_output.go:59-60`. The dialog asks for a name, a project, goals, inputs, and an output folder: `himmel/apps/lumen/src/widgets/new-analysis/new-analysis-dialog.tsx:270-317`. | What is the name of an analysis before its first message gives a semantic title? | UW-1, UW-4 |
| S4 | Agents get access to the inputs that are necessary for the work. The project files and the mounts are the inventory (L 17, D 181-183). | Input scope, `harness` and `cortex` | partial | `Scope` has no `projectId`: `harness/src/auth/types.ts:34-38`. Cloud staging is for one analysis: `cortex/managed/workspace/input-staging.ts:167-200`. The CLI tool `manage_inputs` attaches files: `cli/src/modules/harness/inputs_tool.ts:131-150`. It asks for approval, except for files of the anchor folder: `cli/src/modules/harness/inputs_tool.ts:88-92`. | Project-wide read access with added or excluded paths, or agent-driven attach? D 181-183 prefers attach, but U keeps the choice open until the contract locks. | UW-1 |
| S5 | All analyses of a project use one project location. Inputs are not copied for each analysis. Writes stay in the analysis (U). | Staging and write confinement, `cortex` and `harness` | partial | The workspace root is one for each analysis: `cortex/managed/workspace/resolve-workspace-root.ts:26-37`. Step writes go only to the directory of the step: `harness/src/workspace/paths.ts:130` (`resolveForWrite`). Chat writes go to each path of the analysis tree, except the staged inputs: `harness/src/tools/workspace/mutator.ts:452-460`. | How does PROV record a file that a different analysis wrote? Is the project location read-only to chat writes? | UW-1 |
| S6 | Agents import external data (GEO, references) through one generic download into the project (D 53-56, G 78-80). | Download tool, `harness` and `cli`. Project refs, `nexus`. | partial | GEO is a search tool only in the harness: `harness/src/tools/bio/search-geo-datasets.ts:107`. The CLI agent runs `geo download` through `run_inflexa`, with approval: `cli/src/cli/index.ts:1388`, `cli/openspec/specs/geo-input-download/spec.md:5`. `download_ref` writes into the ref store: `harness/src/tools/sandbox/download-ref.ts:789-800`. Project refs are a separate store: `nexus/handler/v1/project/routes.go:21-22`. | Which single tool contract replaces the GEO and reference downloads, with limits, checksums, and dedup across analyses? | EX-2 |
| S7 | Project Files keeps only `Upload`. `Import from GEO` goes away (L 23, D 53-56). | Upload, `himmel` and `nexus` | exists | `himmel/apps/lumen/src/modules/projects/files/upload-menu.tsx:14`. Lumen has no GEO import button. | | UW-4 |
| S8 | The `ReferencesNav` section goes into a standard directory on `Inflexa Storage` (L 22). | Reference storage, `nexus`. The UI, `himmel`. | partial | `himmel/apps/lumen/src/modules/projects/files/downloaded-refs.tsx:21`. A project points to its own ref store: `nexus/sql/migrations/20261208173151_study_project_ref_stores.up.sql:1-3`. | How does a sandbox step read a reference after the fold, when the ref store mounts at `/mnt/refs` today? | EX-2, UW-4 |
| S9 | The CLI, the TUI, and Flamme have a mandatory project. A new analysis in a directory makes a project automatically (U). | Projects, `cli` | missing | A CLI project is "Optional, metadata-only grouping of analyses … never required by any flow": `cli/openspec/specs/projects/spec.md:4`. | How does an automatic project map to a directory, and what is the local form of `Inflexa Storage`? | UW-1 |

## 2. The data profile

| Id | Promise (source) | System, owner | State | Evidence | Open question | Unit |
| --- | --- | --- | --- | --- | --- | --- |
| DP1 | The data profile is for agents only. The UI shows no profile (G 60-62, G 81-83, L 18-19, D 57-60). | Profile UI, `himmel` | partial | The agent reads the profile with `inspect_data_profile` (`harness/CLAUDE.md`, Key Components). The UI shows it today: `himmel/apps/lumen/src/layouts/analysis-header.tsx:82-92`, `himmel/apps/lumen/src/layouts/profile-section.tsx:362`, `himmel/apps/lumen/src/modules/data/data-page.tsx:12-62`, `himmel/apps/lumen/src/modules/workspace/data-tab.tsx:22`. | Where does a failed profile show when no profile UI is in place? Today the retry is `POST .../data-profile/retry` (`cortex/managed/http/analyses.ts:322`). | UW-4 |
| DP2 | The profile is at the project level. Each analysis of the project reads it (D 59-60, U). | Profile ledger, `harness` and `cortex` | missing | The profile columns are on `cortex_analysis_state`, keyed by `analysis_id`: `harness/src/state/migrations/20260927120000_baseline.ts:25-38`. The lock is for one analysis: `cortex/managed/http/data-profile-edge.ts:11-16`. U puts `projectId` into `Scope`. | Does an agent get the project profile through a tool or through context injection? | UW-3 |
| DP3 | Automatic profiling skips the output trees of analyses (D 184-187, U). | Profile scope, `harness` | partial | Today the profile reads only `data/inputs`: `harness/src/workspace/paths.ts:288`, `harness/openspec/specs/data-profile-init/spec.md:11-26`. At the project level no output convention is in place (S1). | Which project paths count as analysis outputs? | UW-3 |
| DP4 | An Inflexa-side upload, import, move, or delete starts an incremental profile. An edit outside Inflexa does not (D 185-187, U). | Profile trigger, `nexus`, `cortex`, `harness` | partial | The delta round is in place: `harness/openspec/specs/data-profile-rerun/spec.md:194-230`, `harness/src/tasks/data-profile-absorb.ts`. No project file event starts it. | Which `nexus` file events start the profile, and how do many events in a short time become one profile? | UW-3 |

## 3. The analysis chat

| Id | Promise (source) | System, owner | State | Evidence | Open question | Unit |
| --- | --- | --- | --- | --- | --- | --- |
| C1 | One continuous private chat for each user on a shared analysis. Other members see the runs, the results, and `Evidence`, but not the chat (L 20, D 69-79). | Thread model and read gates, `harness`, `cortex`, `nexus` | partial | An analysis has many threads: `harness/src/memory/thread-store.ts:188-215`, `cortex/managed/http/chat.ts:256-266`. Only the owner writes: `cortex/managed/http/chat.ts:268`. Each reader of the analysis reads the chat, by design (`cortex/openspec/specs/harness-chat-route/spec.md:407`). These routes ask only for analysis `read`: the thread list with titles from the first message (`cortex/managed/http/threads.ts:132-135`, `harness/src/memory/derive-thread-title.ts:16-27`), the transcript and one message (`cortex/managed/http/threads.ts:303`, `cortex/managed/http/threads.ts:348`), the report version (`cortex/managed/http/threads.ts:382-386`), the stream (`cortex/managed/http/chat.ts:356-375`), and the agents and background calls (`cortex/managed/http/chat.ts:456-480`). The files of a thread sync with the owner kind `thread` (`cortex/managed/artifacts/session-file-sync.ts:46-48`), and the file and artifact routes of an analysis in `nexus` have no thread filter: `nexus/handler/v1/analysis/routes.go:38-52`, `nexus/handler/v1/analysis/artifact_list.go:27-28`. The working memory is one for each analysis, and each thread writes it (`harness/src/tools/memory/update-working-memory.ts:158`). The multi-session UI: `himmel/apps/lumen/src/layouts/analysis-sidebar.tsx:171-180`, `himmel/apps/lumen/src/layouts/analysis-sidebar.tsx:221-243`. | Which of these reads become owner-only, and which stay shared? The `nexus` file list is outside the repositories of UW-2. The migration is decided (U): the newest chat of a user becomes canonical, and the others stay as read-only history. | UW-2. No unit for the `nexus` file filter. |
| C2 | Compaction runs silently, and a long thread does not degrade (D 72-73). | Compaction, `harness`. Chat, `himmel`. | partial | The chat turn passes a compaction policy: `harness/src/app/chat-turn.ts:541-561`, `harness/src/agents/conversation-agent.ts:467`. The loop emits a `data-compaction` part: `harness/src/loop/run-loop.ts:742`. Lumen shows it as a notice: `himmel/apps/lumen/src/modules/workspace/chat-view.ts:412`. | Does the compaction notice stay in the chat? | UW-2, UW-4 |
| C3 | The UI never shows memory tool calls, compaction, or profiling plumbing (G 27-28, G 60-62, G 114-116, G 210-211). | Chat stream, `harness`. Chat rendering, `himmel`. | missing | The memory tool gives a visible chip: `harness/src/tools/memory/update-working-memory.ts:200-212`. Lumen does not filter it: `himmel/apps/lumen/src/modules/workspace/chat-view.ts:378`, and labels it: `himmel/apps/lumen/src/modules/workspace/tool-labels.ts:110`. Compaction shows as a notice (C2). UW-2 removes the memory calls from the stream. | The agent history keeps each call, because a conversation is append-only (`harness/CLAUDE.md`). Which layer drops the part from the stream that a person reads? | UW-2 |
| C4 | Each run and each analysis has a short semantic title, never a prompt prefix (G 29-30, G 201-203). | Titles, `harness` | partial | A plan has a title of 3 to 8 words: `harness/src/schemas/plan-schemas.ts:30-41`. A run with no plan title falls back to a generic title: `harness/src/memory/card-builders.ts:154`. Lumen shows an "untitled" label for a run with no plan title: `himmel/apps/lumen/src/modules/runs/runs-table.tsx:76`. A thread title is the first message, cut: `harness/src/memory/derive-thread-title.ts:16-27`. The string `User request (verbatim)` is not in `harness/` or `cli/`. | What gives the title of an ad hoc run and of an analysis? Which code made the verbatim titles in production? | UW-2 |
| C5 | The agent never narrates a rendered card, never pastes UUIDs, and never restates step lists (G 195-197). | Prompts, `harness` | partial | Only narrow rules are in place: `harness/src/prompts/conversation.ts:103-104` (the analogy block), `harness/src/prompts/run-agent.ts:97-99` (step findings). | Prompt content has no typecheck. Which eval proves the rule? | UW-2 |
| C6 | The agent leads with high-confidence verdicts and shows no warning banners for normal uncertainty (G 33-35, G 52-55, G 198-200, D 169-172). | Synthesis, `harness`. Results UI, `himmel`. | partial | A finding has `confidence` `high`, `medium`, or `low`: `harness/src/schemas/run-synthesis.ts:30-39`. Lumen shows the limitations as warning rows: `himmel/apps/lumen/src/modules/results/synthesis-item.tsx:102-113`. | See E2. | EX-3, UW-4 |
| C7 | A live tool call shows one status line. When done, it collapses to `Ran N tools` (G 110-112, D 141-143). | Tool rendering, `himmel` | partial | The `Ran N tools` label is in place: `himmel/apps/lumen/src/modules/workspace/thread-messages.tsx:136`. `ToolChips` is a list of rows that is open by default: `himmel/packages/ui/src/components/ai/tool-chips.tsx:518-548`. | Which call does the one line show when calls run in parallel? | UW-4 |
| C8 | A failed run has `Retry` and `Ask the analysis to fix it`. A paused run shows its recovery action (G 31-32, G 108-110, D 149-153). | Run start, `cortex` and `harness`. Cards, `himmel`. | partial | The plan approval route starts a new run of the same plan when it gets `newestRunId`: `cortex/managed/http/plans.ts:124-128`, `harness/src/tools/execute-analysis.ts:763-803`. The route asks for analysis `execute`, and the caller must own the thread of the request: `cortex/managed/http/plans.ts:145-159`. The new run follows the thread of the caller: `harness/src/tools/execute-analysis.ts:709-711`. Lumen retries a step with a composer draft: `himmel/apps/lumen/src/layouts/use-run-draft.ts:12`. A run pauses only for an outage, a host, a credential, or a sign-in: `harness/openspec/specs/work-pause/spec.md:8-16`. A missing input ends the step with `report`: `harness/src/tools/sandbox/report-blocker.ts:86-96`. L 78-80 keeps the missing-file pause as a UI beacon only. | A collaborator can retry a run only into a thread that the collaborator owns. Does a retry from the run card use the private chat of the person who pushes `Retry`? | UW-4 |

## 4. Evidence, the merged synthesis, emerging goals, `Catching up`, and memory

The user decided that these promises are new systems (U). The first new system
is a memory system. The second new system folds the syntheses of many runs into
one synthesis for each analysis. Their design is not settled.

| Id | Promise (source) | System, owner | State | Evidence | Open question | Unit |
| --- | --- | --- | --- | --- | --- | --- |
| E1 | `Evidence` shows one Analysis Synthesis that changes with each run, merged across runs. Each claim shows its source run and step (G 152-156, L 35, D 135-140). | Synthesis merge, `harness` | missing | Each run writes its own `runs/{runId}/synthesis.json`: `harness/src/workspace/paths.ts:423`. The run id is on the envelope and the step id is on each finding: `harness/src/schemas/run-synthesis.ts:30-39`, `harness/src/schemas/run-synthesis.ts:134`. No code merges syntheses. | How does a claim of a new run replace or refute a claim of an earlier run? Where does the merged record live, and what starts the merge? | EX-3 |
| E2 | Agents can submit low-confidence findings, thus they do not feel forced. The UI does not show them (U, G 52-55). | Confidence filter, `harness` and `himmel` | partial | The schema accepts `low`, and no code filters it: `harness/src/schemas/run-synthesis.ts:34-38`, `harness/src/schemas/run-synthesis.ts:149-154`. The confidence copies the step summary, "not a re-assessment": `harness/src/schemas/run-synthesis.ts:36-37`. Lumen shows the confidence of each finding: `himmel/apps/lumen/src/modules/results/synthesis-item.tsx:55`. | Where does the filter apply: at the merge, at the read, or in the UI? Does a hidden finding still go into the merge? Is the confidence of the summary a strong enough signal? | EX-3 |
| E3 | `Results` filtered to one run shows the synthesis of that run (G 154-156, L 35). | Per-run synthesis, `harness`. Results UI, `himmel`. | exists | `himmel/apps/lumen/src/modules/results/synthesis-item.tsx`, read from the run stream: `himmel/apps/lumen/src/modules/results/results-frame.tsx:36`. | | UW-4 |
| E4 | A click on an evidence item opens its supporting files (G 155-156). | Finding-to-file link, `harness` | partial | A finding carries only `stepId`: `harness/src/schemas/run-synthesis.ts:30-31`. A report reference already pins a file with its path, hash, and run: `harness/src/contracts/report-reference.ts:33-38`. | Does a finding carry file references, or does the UI open the bundle of its step? The answer depends on EX-1. | EX-3, EX-1 |
| E5 | Goals, hypotheses, and findings emerge from the work. The user sets no goal before the work. A header strip shows them (G 46-48, G 87-88, D 85-89). | Working memory, `harness`. Goals, `nexus`. Header, `himmel`. | partial | The working memory holds `goal`, `constraints`, `hypotheses`, and `findings`: `harness/src/memory/working-memory.ts:8-12`, one row for each analysis: `harness/src/state/migrations/20260927120000_baseline.ts:383-392`. `nexus` stores a different `goals` text at creation: `nexus/sql/migrations/20260303194207_study_create_analyses.up.sql:5`. Lumen shows goals only on the Data page: `himmel/apps/lumen/src/modules/data/data-page.tsx:12-21`. No file in `cortex/managed` refers to the working memory, thus no route reads it. | Which store owns the goal: the `nexus` text or the working memory? Which route gives it to the UI, without the content of a private chat? | EX-3 |
| E6 | A collaborator who opens the analysis for the first time gets a `Catching up` card in a private chat (D 33-35, D 74-79). | Handoff summary, `harness` | missing | The only handoff is between steps: `harness/src/prompts/briefing.ts:543-547`. No code makes a summary for a person. | What makes the summary, and when? How does it keep the private chat of the owner out of the summary? | EX-3 |
| E7 | Memory for the project, the analysis, and the preferences of the user (U). | Memory scopes, `harness` and `cortex` | partial | Only the analysis scope is in place: `harness/src/state/migrations/20260927120000_baseline.ts:383-392`. Writes use the analysis as the key: `harness/src/tools/memory/update-working-memory.ts:158`. No background consolidation is in place. | How are the scopes stored, and how does a read get a permission check? Which part is always injected, and which part is recall? How does consolidation keep a private chat out of shared memory? | EX-3 |

## 5. Results and deliverable bundles

The user decided that the group of deliverables is unknown on purpose (U). The
rows below do not decide it.

| Id | Promise (source) | System, owner | State | Evidence | Open question | Unit |
| --- | --- | --- | --- | --- | --- | --- |
| R1 | Results groups files by run into deliverable bundles with `headline`, `supporting`, and `raw` tiers. A step agent emits a manifest, and deterministic rules bundle a step with no manifest (G 141-151, G 204-209, D 124-129). | Deliverable manifest and bundler, `harness`. Results UI, `himmel`. | missing | The artifact manifest is flat, typed by file extension: `harness/src/schemas/artifact-manifest.ts:11-29`. It comes from a disk walk: `harness/openspec/specs/artifact-manifest/spec.md:8-17`. Lumen groups by run, then by step: `himmel/apps/lumen/src/modules/results/results-view.ts:23`. | Open on purpose: how to group deliverables. EX-1 gives the manifest schema and measures the fallback rules on real file trees. | EX-1 |
| R2 | A `Created in analysis` group holds the files that chat wrote and the figures saved from the viewer (G 142-144). | Bundle shape and PROV edges, `harness` | partial | A `write_file` or `edit_file` call emits a `write-file` PROV event with no `used` sources: `harness/src/tools/workspace/mutator.ts:510-522`, `harness/src/provenance/seam.ts:156-176`. A `run_script` event carries its reads and its writes: `harness/src/provenance/seam.ts:177-195`. Results has no such group. | Which bundle shape and which `used` edges do these files get? | EX-1 |
| R3 | A bundle shows a scientific kind (Figure, Table, Atlas, Structure, Document) and a clean subtitle with no step id (G 145-149, D 130-134). | Kind of a deliverable, `harness` | missing | The type is one of `output`, `figure`, `script`, `log`, `notebook`, from the extension: `harness/src/schemas/artifact-manifest.ts:11`. | Does the kind come from the manifest of the step or from a rule? | EX-1 |
| R4 | Search finds each file, also the collapsed logs and intermediates (G 155-156). | File search, `nexus` and `himmel` | partial | `nexus` searches names in one project mount: `nexus/handler/v1/project/routes.go:32`. The analysis tree shows only synced outputs: `nexus/handler/v1/analysis/files.go:41`. Results filters loaded names in the browser: `himmel/apps/lumen/src/modules/results/list-view.tsx:102`. | Does search read the synced files in `nexus` or the workspace in `cortex`? Does it match names or content? | No unit |
| R5 | Lists are virtualized. No pagination banner hides older files (G 161-162, L 25). | File list, `himmel` and `nexus` | partial | `OlderFilesLine`: `himmel/apps/lumen/src/widgets/run-view/older-files-line.tsx:19`. The analysis files use a cursor: `nexus/handler/v1/analysis/files.go:47-48`. | Does a virtual list over a cursor read pages on scroll, or is a count route necessary? | UW-4 |
| R6 | `Lineage` and `Export provenance` keep the provenance (G 137-138, G 187-188). | PROV document, `nexus`, `cli`, `himmel` | exists | `nexus/handler/v1/analysis/routes.go:31`, `himmel/apps/lumen/src/data/artifacts.ts:262-277`, `himmel/apps/lumen/src/layouts/use-export-provenance.ts`, `cli/src/modules/prov/export.ts:18-27`. | | UW-4 |

## 6. The Inspector, `@` references, and viewers

| Id | Promise (source) | System, owner | State | Evidence | Open question | Unit |
| --- | --- | --- | --- | --- | --- | --- |
| I1 | The Inspector is the one interactive stage. Chat shows a compact card that says `Viewing in panel`, never a second heavy canvas (G 96-100, D 93-97). | Inspector and chat parts, `himmel` | partial | The Inspector has the tabs `report`, `data`, `plan`, `run`, `files`, and `agents`: `himmel/apps/lumen/src/modules/workspace/inspector.tsx:32`. Chat file cards are in place: `himmel/apps/lumen/src/modules/workspace/chat-parts.tsx:482`. Chat renders a full chart and a full 3D viewer today: `himmel/apps/lumen/src/modules/workspace/chat-parts.tsx:57`, `himmel/apps/lumen/src/modules/workspace/chat-parts.tsx:115`. The prototype Inspector has Runs, Files, Plans, and Agents, with no Report or Data tab (P 1200). | Does the Report tab stay in the Inspector? | UW-4 |
| I2 | A file-backed chart or 3D view is a file reference with view settings. A click on an agent chart opens the CSV with the same settings (D 98-102, U: one FileReference and ViewSpec model). | Reference contract, `harness`. Viewer state, `himmel`. | partial | An `echart` part carries a chart `spec` and a CSV `dataPath`: `harness/src/contracts/chat-parts.ts:89-92`. Lumen renders it in chat: `himmel/apps/lumen/src/modules/workspace/chat-parts.tsx:78-84`. A file reference is `{path, runId?, caption?}`, with no view settings: `harness/src/contracts/chat-parts.ts:180-191`. The Flamme drag payload has no view settings: `himmel/apps/flamme/src/file-reference.ts:22-30`. Nothing opens a chat chart in the Inspector with its settings. | Does the ViewSpec grow from the `echart` part? Which repository owns its shape? | UW-4 |
| I3 | `@` in Lumen, with a handoff from `Results` or `Project Files` into `Workspace` (G 100-103, L 46-52). | Composer, `himmel`. Message contract, `harness`. | partial | Flamme has `@`: `himmel/apps/flamme/src/modules/workspace/composer-state.ts:99-104`. Flamme sends the paths as plain text: `himmel/apps/flamme/src/modules/workspace/chat-panel.tsx:261-272`. The Lumen draft holds text only: `himmel/apps/lumen/src/layouts/drafts.store.ts:3-23`. | Does a message carry a structured reference that the harness reads, or text? | UW-4 |
| I4 | `@` on a part of a file: a CSV column or cell, a UMAP region, a 3D residue (L 50-51, D 103-108). | Selection chip, `himmel` and `harness` | missing | A chart selection shows rows in a pane: `himmel/apps/flamme/src/widgets/file-preview/figure-selection.ts:25`. Nothing turns a selection into a chip. | Which chip format can an agent read deterministically? | UW-4, EX-4 |
| I5 | A CSV preview offers `Volcano`, `Scatter`, `Bar`, `Box / Violin`, `Line`, `Heatmap`, and `Histogram`, selected from the step manifest or the columns (G 103-105, D 115-120). | Charts, `himmel`. `chartSpec`, `harness`. | partial | `VolcanoChart`, `EmbeddingChart`, and `OptionChart` are in `himmel/packages/ui/src/components/charts/`. Only Flamme uses them for a preview: `himmel/apps/flamme/src/widgets/file-preview/file-preview.tsx:163-165`. Flamme pairs a figure and a CSV by file name: `himmel/apps/flamme/src/data/figures.ts:16-21`. | How does a `chartSpec` link a static figure to its CSV? | UW-4, EX-1 |
| I6 | Zero-token `FDR` and `logFC` thresholds, and `@ Use this cutoff` (D 109-114). | Chart controls, `himmel` | partial | The thresholds are fixed: `himmel/apps/flamme/src/chart-data.ts:11`. | How does the viewer find the `FDR` and `logFC` columns across the output formats of different tools? | UW-4 |
| I7 | Lumen previews tables up to 256 MiB, as Flamme does (L 53-56). | Table preview, `himmel` and `nexus` | partial | Lumen stops at 10 MiB: `himmel/apps/lumen/src/data/files.ts:47`. `FileGrid` takes 256 MiB: `himmel/packages/ui/src/components/tables/file-grid.tsx:33`. | Does the `nexus` file content route stream 256 MiB to a browser within its bounds? | UW-4 |
| I8 | A preview chart stays ephemeral. `Save as figure` writes a file and records its provenance (G 105-107, D 115-120). | Figure write and PROV, `himmel`, `nexus`, `harness` | partial | No save action is in `himmel`. A `run_script` event records the files that a script read: `harness/src/provenance/seam.ts:177-195`. A plain file write has no `used` edge: `harness/src/provenance/seam.ts:156-176`. | Which component writes the figure: the browser through `nexus`, or a harness tool? How does PROV record the CSV that the figure used? | EX-1 (PROV edges), UW-4 (UI). No unit for the write. |
| I9 | `.h5ad` preview with a UMAP lasso (D 26-28, L 84-85). | Sidecar extraction, unknown owner. Viewer, `himmel`. | missing | Lumen only lists the extension: `himmel/apps/lumen/src/data/files.ts:137`. The lasso is in the chart: `himmel/packages/ui/src/scatter-chart-frame.tsx:170`. | Open on purpose: the cost of a UMAP in the browser for a `.h5ad` file. EX-4 measures it on real files. | EX-4 |
| I10 | `Turn into template` on a completed `open` step fills the composer. The agent converts the step with its current tools (L 81-83, D 144-148). | Draft, `himmel`. Template tools, `harness`. | partial | `useRunDraft`: `himmel/apps/lumen/src/layouts/use-run-draft.ts:19`. The agent renders a template directory with `render_template`: `harness/openspec/specs/custom-templates/spec.md:52-60`. The template creator skill is a CLI feature: `cli/openspec/specs/custom-templates/spec.md:52`. | Where does the cloud store a custom template that a chat makes? | UW-4 (UI). No unit for the cloud store. |

## 7. Runs and plans

| Id | Promise (source) | System, owner | State | Evidence | Open question | Unit |
| --- | --- | --- | --- | --- | --- | --- |
| U1 | Finished DAG layers collapse. Active or failed layers stay open (G 125-126). | Run graph, `himmel` | partial | The graph and the step table are in place: `himmel/apps/lumen/src/modules/runs/run-body.tsx:197-226`. Nothing collapses a layer. | The scheduler starts a step when its dependencies finish. What is a layer when the steps do not form clean layers? | UW-4 |
| U2 | An `open` step and a `template` step look different. A `Template` pill opens the slots, the script, and `Open in Library` (G 126-131, D 144-148). | Plan data, `harness`. Pill, `himmel`. | partial | A step has `kind: "open" \| "template"`: `harness/src/schemas/workflow-state.ts:170-181`. Only Flamme has the pill: `himmel/apps/flamme/src/modules/workspace/plan/step-details.tsx:27-44`. | Which `cortex` route gives Lumen the slots and the script of a template? | UW-4 |
| U3 | Cancel, run decisions, and the full-screen graph stay (L 104-108). | Runs, `cortex` and `himmel` | exists | `himmel/apps/lumen/src/widgets/run-view/cancel-run.tsx:62` calls `cortex/managed/http/work.ts:192`. `himmel/apps/lumen/src/widgets/run-view/run-decisions.tsx:11`. `himmel/apps/lumen/src/widgets/run-view/run-graph-dialog.tsx:25`. | | UW-4 |

## 8. The Timeline

| Id | Promise (source) | System, owner | State | Evidence | Open question | Unit |
| --- | --- | --- | --- | --- | --- | --- |
| T1 | `Timeline` is a chronological history of the analysis across collaborators: plans approved, runs completed, figures saved, reports drafted, and findings added to `Evidence`, with links into `Evidence` and `Results` (G 178-185, L 33, U). | Activity events, `nexus` and `cortex`. Page, `himmel`. | partial | The per-analysis audit route asks for analysis `read`: `nexus/handler/v1/analysis/routes.go:30`, `nexus/modules/study/analysis_audit.go:42`. Lumen reads it for file events only: `himmel/apps/lumen/src/modules/audit/audit-page.tsx:169-239`. PROV records `plan_approved`: `cortex/managed/provenance/runtime.ts:301`. Run events are in place: `cortex/managed/nexus/activity-events.ts:8-19`. No event is in place for a saved figure, a report draft, or a finding. The org activity feed has a subject filter, but it is gated on the org activity permission: `nexus/handler/v1/activity/list_activity.go:127-128`, `nexus/modules/activity/list.go:169`. | Does the Timeline grow from the per-analysis audit route? Which system emits `finding added` before EX-3 is complete? | UW-4 (page). No unit for the events. |
| T2 | `Timeline` shows no PROV checks, hashes, or chain UI. Provenance stays in `Lineage` and `Export provenance` (G 186-188, L 33, U). | Page, `himmel` | partial | The Audit detail shows a `leafHash`: `himmel/apps/lumen/src/modules/audit/audit-detail.tsx:31-41`. `Show in lineage` is also in the provenance popover of a file, which L 107 keeps: `himmel/apps/lumen/src/widgets/file-viewer/provenance-popover.tsx:90-92`. | Decided (U): the Timeline is an activity history only. The remaining questions are in T1. | UW-4 |
| T3 | A compact W3C PROV verification and export header on `Timeline` (D 35-36, D 157-158). | None | overridden | U and T2 replace this promise. | Decided (U): no PROV checks in `Timeline`. | No unit |
| T4 | The org `Audit` stays for admins only (G 181, L 33, U). | Activity permission, `nexus` | partial | The activity resource is a child of the organization: `nexus/modules/iam/org.go:216-227`. Thus `read` on the organization gives `read` on the activity log. Platform admins also hold it: `nexus/modules/iam/platform_admin.go:39-42`. A new member starts with no grants: `nexus/modules/iam/authz_grant.go:787-792`. | An admin who grants `organization:read` to a member also gives the activity log. Must the log have its own grant? | UW-4. No unit for the permission. |

## 9. Reports

| Id | Promise (source) | System, owner | State | Evidence | Open question | Unit |
| --- | --- | --- | --- | --- | --- | --- |
| P1 | Reports sit under `Reports` in the analysis sidebar, with drafts nested below (G 92-94, G 168-169, L 34). | Report threads, `harness`. Sidebar, `himmel`. | partial | A report thread is a child of a chat thread: `harness/src/state/migrations/20260927120000_baseline.ts:326-344`. Lumen nests report sessions under chat sessions: `himmel/apps/lumen/src/layouts/sidebar-rows.ts:70-83`. UW-2 keeps the reports shared and the report thread separate from the chat. | Does the report chat stay private to its author while each member sees the report? | UW-2, UW-4 |
| P2 | HTML is the default. A format selector sits in the collapsible Brief (G 172-174, D 159-163). | Render and export, `harness` | partial | HTML render: `harness/src/report-render/render.ts:114`. PDF export: `harness/src/tools/script/file-tools.ts:681`. No selector is in `himmel`. | Which formats besides HTML and PDF? The prototype also shows Word (PP17). | UW-4 |
| P3 | A report cites deliverable bundles, figures, and verified PubMed references (G 170-171). | Report references, `harness` | partial | References pin files and citations: `harness/src/contracts/report-reference.ts:33-38`, `harness/src/contracts/report-reference.ts:173-174`. No bundle is in place (R1). | Does a reference point to a bundle or to a file? | EX-1 |
| P4 | A selection in a report opens a popover with `@ Add to chat` (L 34). | Report page, `himmel` | missing | No popover is in `himmel/apps/lumen/src/widgets/report-page/report-page.tsx`. | Which chat gets the selection: the report chat or the private analysis chat? | UW-4 |
| P5 | A report starts from a subtle action or an agent suggestion (G 168-169). | Report start, `harness` and `himmel` | exists | `start_report_session`: `harness/src/prompts/conversation.ts:114-121`. The draft action: `himmel/apps/lumen/src/modules/reports/use-report-draft.ts:17-40`. | | UW-4 |
| P6 | A user exports a report or shares it with colleagues or external stakeholders (G 166-167, G 173-174, P 717). | Report access, `nexus`. Export, `harness`. | partial | PDF export: `harness/src/tools/script/file-tools.ts:681`. `nexus` gives a content token for the page of a report session: `nexus/handler/v1/analysis/routes.go:34`. No route makes a share link. | Who can open a shared report: members of the organization only, or a person outside it? | UW-4. No unit for a share route. |

## 10. The project surface and the analysis shell

| Id | Promise (source) | System, owner | State | Evidence | Open question | Unit |
| --- | --- | --- | --- | --- | --- | --- |
| J1 | Only the Project header shows the remaining credits. No cost column and no price estimate (G 83, L 21, D 61-65). | Billing, `nexus`. Chip, `himmel`. | partial | `BillingChip` reads the balance of the billing context: `himmel/apps/lumen/src/widgets/billing-chip/billing-chip.tsx:39-76`, `nexus/handler/v1/billing/types.go:21-22`. Cost columns: `himmel/apps/lumen/src/modules/analyses/analyses-table.tsx:88-113`, `himmel/apps/lumen/src/modules/runs/runs-table.tsx:55`. No plan price estimate is in `himmel`. | The balance belongs to a billing context, not to a project. What does "project credits" show when a context pays for more than one project? | UW-4 |
| J2 | The project list shows the `LATEST RUN` status of each analysis (G 77). | Analysis metrics, `cortex` | exists | `cortex/managed/http/analyses.ts:396-462`, read by `himmel/apps/lumen/src/data/analyses.ts:191`. | | UW-4 |
| J3 | A dedicated analysis sidebar with a switcher: `Workspace`, `Evidence`, `Runs`, `Results`, `Reports`, `Timeline`, and a compact card for an active run (G 90-95, D 80-84). | Shell, `himmel` | partial | The sidebar and the switcher are in place: `himmel/apps/lumen/src/layouts/analysis-sidebar.tsx:135-252`. It has no `Workspace`, `Evidence`, or `Timeline` entry, and no run card. | What does the `Evidence` entry show before EX-3 is complete? | UW-4 |
| J4 | The production features of L 90-111 stay. | `himmel`, `nexus`, `cortex` | exists | For example: presence `nexus/handler/v1/pulse/routes.go:14-15`, `ReplyRating` `himmel/apps/lumen/src/modules/workspace/reply-rating.tsx:16`, `RunAskCard` `himmel/packages/ui/src/components/ai/run-ask-card.tsx:178`, `PauseCard` `himmel/packages/ui/src/components/ai/pause-card.tsx:594`. | | UW-4 |
| J5 | The UI uses the current `himmel` patterns of L 37-74 again. | `himmel` | exists | The action icon registry: `himmel/packages/ui/src/action-icon-names.ts:10-36`. The other patterns are in I3 to I7. | | UW-4 |

The intentional removals of L 13-25 are not new systems. UW-4 removes each
element that is in `himmel` today. These rows and lines give the locations:

- The data profile UI: DP1.
- The multi-session controls: C1.
- The cost columns: J1.
- `ReferencesNav`: S8.
- `OlderFilesLine`: R5.
- `Write a report` in Synthesis: `himmel/apps/lumen/src/modules/results/synthesis-item.tsx:238-241`.

`Import from GEO`, `Plot with agent`, and `Current / All versions` are drafts of
the prototype. They are not in `himmel`.

## 11. Explorations

D 37-38 and L 84-88 name `Explorations` as an additive slice. The prototype
does not draw it. No `EX-*` unit covers it.

| Id | Promise (source) | System, owner | State | Evidence | Open question | Unit |
| --- | --- | --- | --- | --- | --- | --- |
| X1 | Project Pinned Highlights (D 37-38, L 86-87). | Unknown | missing | The only pins are folder pins for one user: `nexus/handler/v1/pulse/pins.go:42`. | What is a highlight (a finding, a figure, a bundle), and who pins it? | No unit |
| X2 | An actionable `Needs you` queue (D 37-38, L 86-87). | Work attention, `cortex` | partial | The queue is in place across the organization: `cortex/managed/http/organization-work.ts:106`, shown on Home: `himmel/apps/lumen/src/modules/home/needs-you-section.tsx`. | Is a project scope of the queue necessary for Explorations? | No unit |
| X3 | Slack and Teams cards (D 37-38, L 86-87). | Unknown | missing | No integration is in `nexus` or `cortex`. | Which events go out, and which identity does a card use? | No unit |

## 12. Promises that only the prototype suggests

The UX documents do not state these promises. Each row must get a decision
before a unit builds it. Elements that only change the layout are not in the
table, for example `Snippet · not a file` (P 319) and the slot table of a
template (P 480).

| Id | Promise (source) | System, owner | State | Evidence | Open question | Unit |
| --- | --- | --- | --- | --- | --- | --- |
| PP1 | `Replaced findings (N)`: a claim says which later run replaced it (P 546-547, P 1104). | Synthesis merge, `harness` | missing | See E1. | See E1. | EX-3 |
| PP2 | `OPEN QUESTIONS` in Evidence, each with `CLOSEST EVIDENCE SO FAR` and the run that answers it (P 531-533, P 1114-1116). | Memory, `harness` | missing | The working memory has no open questions: `harness/src/memory/working-memory.ts:8-12`. | Is an open question a new section of the memory, or a hypothesis with a state? | EX-3 |
| PP3 | `EMERGING GOAL`: "From analysis memory · it emerged from the work, nobody set it · last refined Dec 10" (P 527-529, P 1577). | Working memory, `harness` | partial | The goal and its `updated_at` are in place: `harness/src/state/migrations/20260927120000_baseline.ts:383-392`. The time is for the whole row, not for the goal. | See E5. | EX-3 |
| PP4 | Each claim shows `PMID … ✓` and `✓ verified in code` (P 541, P 558). | Citation check, `harness` | partial | The synthesis refuses a PMID that no lookup of the run returned: `harness/src/execution/run-synthesis.ts:211-224`. The UI shows no mark. | Which check does the mark claim: the lookup check, or a check of the claim against the paper? | EX-3, UW-4 |
| PP5 | `Caveat (1)` on a claim (P 564, P 672, P 1102). | Synthesis, `harness` | partial | Lumen shows limitations as warning rows today: `himmel/apps/lumen/src/modules/results/synthesis-item.tsx:102-113`. | How does a caveat show without the warning chrome that G 33-35 removes? | EX-3, UW-4 |
| PP6 | A confidence meter with `High confidence` (P 665-666). | Synthesis UI, `himmel` | exists | `himmel/apps/lumen/src/modules/results/synthesis-item.tsx:55`. | If the UI shows only high-confidence findings (E2), what does the label add? | UW-4 |
| PP7 | Each Timeline entry has a `▸ PROV` disclosure with `prov:used` and `signature ed25519 · verified` (P 596-598, P 1494). | None | overridden | U and T2 replace this promise. | Decided (U): no PROV checks in `Timeline`. | No unit |
| PP8 | Timeline filters (`All`, `Plans & runs`, `Findings`, `Figures & reports`), an actor on each entry, and the kinds `Run paused`, `Run failed`, and `File written` (P 1468-1486, P 1549). | Activity events, `nexus` and `cortex` | partial | See T1. Run events include `failed`: `cortex/managed/nexus/activity-events.ts:8-19`. | See T1. | UW-4. No unit for the events. |
| PP9 | An Inspector `Agents` tab with the agent tree and the sandbox size, for example `8 vCPU / 32 GB` (P 516, P 1340-1347). | Inspector, `himmel` | partial | The tab shows the agent tree: `himmel/apps/lumen/src/modules/workspace/agents/agents-tab.tsx`. Nothing in `himmel` shows a sandbox size. | See Q2. | UW-4 |
| PP10 | An Inspector `Plans` tab: "Plans can't be edited: ask the analysis for a new version" (P 469-470, P 514). | Inspector, `himmel` | exists | The `plan` tab is in place: `himmel/apps/lumen/src/modules/workspace/inspector.tsx:32`. | | UW-4 |
| PP11 | `@ Message step` and `@ Message run`: "Goes through the run agent, which guides the step" (P 428, P 443-444). | Run agent messages, `harness` | partial | A chat sends to an agent instance with `send_to_agent`: `harness/src/tools/agents.ts:3`. The run agent is the only agent that talks to the steps (`harness/CLAUDE.md`, Run agent). | Does a person send a message to the run agent directly, or through the chat agent? | No unit |
| PP12 | A header strip "N running · N paused · N failed", with the owner of each run (P 121-128, P 1498). | Work attention, `cortex` | partial | `GET .../attention` for one analysis: `cortex/managed/http/work.ts:180`. | Does the strip read the attention route or the runs list? | UW-4 |
| PP13 | A Runs filter `All / Mine / Needs attention` (P 496, P 611). | Run owner, `harness` | partial | A run records its person in `cortex_runs.user_id`: `harness/src/state/migrations/20261114120000_record_the_person_of_work.ts:14`. | Is the owner of a run the person who approved its plan? | UW-4 |
| PP14 | A chat banner at the end of a run: "5 findings merged into evidence", with `Write a report from these findings` (P 327-331, P 1132). | Synthesis merge, `harness` | missing | See E1. | L 24 removes `Write report` from Synthesis. Does the chat banner obey the same rule? | EX-3, UW-4 |
| PP15 | Avatars of collaborators on the project and analysis headers (P 108, P 132). | Grants, `nexus` | partial | Access uses generic grants: `nexus/handler/v1/authz/routes.go:24-27`. Live presence is a different feature: `nexus/handler/v1/pulse/routes.go:14-15`. | Do the avatars show the members with access, or the persons who did work? | UW-4 |
| PP16 | From a project file, `@` into a selected analysis chat, and `+ New analysis with it` (P 203-204, P 210). | Input scope (S4), `himmel` | missing | See S4 and I3. | Does the reference attach the file as an input of that analysis? | UW-1, UW-4 |
| PP17 | A report in `HTML`, `Word`, or `PDF`. Quick actions on a selection: `Rewrite`, `Shorten`, `Verify these references`, `Check the numbers` (P 717, P 734, P 741, P 1425). | Report agent, `harness` | partial | See P2 for formats. A report verification spec is in place: `harness/openspec/specs/report-verification/spec.md`. | Is Word a necessary format? | UW-4 |
| PP18 | A report reference expands to input → step script → output file (P 729, P 1394-1397). | Report references, `harness` | partial | A `derivation` reference is in place: `harness/src/contracts/report-reference.ts:205`. | Does the chain come from PROV lineage or from the reference? | UW-4 |
| PP19 | A UMAP with `Colour by` and a selection label "UMAP region (N cells)" (P-preview 33, P-preview 473). | Viewer, `himmel` | missing | See I9. | See I9. | EX-4 |
| PP20 | The composer says `Private to you`. The chat of the analysis of a different person says "Its runs, results and evidence are already loaded" (P 245, P 1568). | Thread privacy, `cortex` and `himmel` | partial | See C1. | See C1. | UW-2, UW-4 |

## 13. Conflicts between the sources

- **The Timeline header.** D 35-36 and D 157-158 promise a W3C PROV
  verification header. G 186-188, L 33, and U forbid PROV checks in `Timeline`.
  U wins (T3).
- **The output override.** G 74-75 and L 32 let an analysis change its output
  before its first run. U lets the change occur only at creation (S2).
- **The input scope.** D 181-183 prefers agent-driven attach. U keeps the choice
  open (S4).
- **`Write a report`.** L 24 removes the button from Synthesis. The prototype
  shows it in a chat banner after a run (PP14).
- **The references.** L 22 removes the separate `ReferencesNav` section. The
  prototype keeps "Downloaded references · Project store" in Project Files
  (P 177-178).
- **The quiet infrastructure.** G 42-44 keeps the execution plumbing silent. The
  prototype shows the sandbox size in an `Agents` tab (PP9).
- **Explorations.** D 37-38 ends the demo on an `Explorations` preview. The
  prototype does not draw it (section 11).

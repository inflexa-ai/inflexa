# agent-cli-tool Specification

## Purpose

Define the conversation-agent tool that drives the local `inflexa` CLI as a policy-gated subprocess: the single-tool argv contract, the commander-as-oracle classifier that auto-allows introspection and resolves every action's registration-declared policy (the `agent-command-policy` capability), the subcommand-path standing grant, subprocess hygiene, and dev/release invocation resolution. The agent drives `inflexa` the way it drives any command — it discovers the surface through `--help`. Policy is declared per command at registration in three tiers and is the command's floor; explicitly-set flags only escalate, and within the `approval` tier the in-chat approval prompt remains the security boundary.

## Requirements

### Requirement: The agent drives the inflexa CLI through one subprocess tool

The system SHALL provide exactly one conversation-agent tool (`run_inflexa`) that takes an argv array, runs the `inflexa` CLI as a subprocess, and returns the exit code and captured stdout/stderr to the model. The tool SHALL NOT be a family of per-command tools. Per-command availability SHALL derive solely from the registration-declared agent policy (the `agent-command-policy` capability): the declared policy is a command's floor, explicitly-set options can only escalate an invocation toward approval, or to a block for a hidden worker mode — never de-escalate it — and within the `approval` tier the in-chat approval prompt remains the security boundary. The surface the agent learns is the CLI's own, discovered through `--help`. Input SHALL be an argv `string[]` passed to the subprocess as an argv array (no shell); a single-element input that contains whitespace SHALL be tokenized shell-style into argv before use, so a model that emits one string still runs safely. Tokenization SHALL happen exactly once — the argv the classifier verdicts on is the same argv displayed for approval and spawned, so the two can never diverge.

#### Scenario: A command runs and returns its result

- **WHEN** the tool is invoked with an approved argv
- **THEN** it spawns the CLI with that argv and returns the process exit code and captured stdout/stderr to the model

#### Scenario: There is no shell to interpret the argv

- **WHEN** the tool spawns the CLI
- **THEN** it passes the argv as an array with no `sh -c`, so no shell metacharacter in an argument is interpreted

### Requirement: Introspection is auto-allowed; every action is approval-gated

The tool SHALL classify each argv before running it. An argv that classification resolves to help or version output — running no action — SHALL run WITHOUT an approval prompt, so the agent explores the CLI surface freely. Every other argv SHALL raise `ctx.ask`; the tool SHALL spawn only on approval, and a rejection SHALL end the turn through the harness denial path. The approval prompt is the security boundary: there is no separate allowlist deciding which non-introspection commands may run.

#### Scenario: A help invocation runs without a prompt

- **WHEN** the tool is invoked with `["--help"]` or `["geo", "--help"]`
- **THEN** it spawns the CLI and returns the help text with no approval prompt

#### Scenario: An action invocation requires approval

- **WHEN** the tool is invoked with an argv that classification resolves to an action (e.g. `["geo", "download", "GSE12345"]`)
- **THEN** it raises an approval request and does not spawn until the user approves

#### Scenario: A rejection ends the turn without spawning

- **WHEN** the user rejects the approval
- **THEN** the tool does not spawn the CLI and the turn ends through the harness denial path

### Requirement: Interactive TUI-launcher commands are blocked from the agent

Some commands exist only to open an interactive terminal UI: bare `inflexa`, `inflexa config`, `inflexa new`, `inflexa resume`, and the dev-channel `inflexa chat`. Such a command cannot work as a captured subprocess, because its `stdin` is ignored and its output is piped. Each MUST have a `blocked` agent policy whose reason tells the model why. The tool MUST refuse such a command with a blocked result, with no approval prompt and no spawn. The introspection of a blocked command (its `--help`) MUST stay permitted, because it runs no UI.

The policy is the courtesy layer, not the safety boundary. Each TUI launcher MUST itself refuse a stdin that is not interactive. The refusal comes before it resolves a target, makes any state of an analysis, or renders a frame. Thus a misdeclared launcher exits non-zero with a clear message and does not hang. `inflexa new` makes the analysis during the resolution of its target, thus it refuses before any state exists.

The launchers bare `inflexa`, `inflexa config`, `inflexa new`, and `inflexa resume` are `instance` commands. Each MUST refuse a stdin that is not interactive before the check of the local server. That check can start a server in the background, and a refused launch MUST NOT leave a server behind. The dev `inflexa chat` refuses at the start of its action, after the check.

#### Scenario: Bare inflexa is refused

- **WHEN** the tool is invoked with an empty argv (bare `inflexa`, which opens the TUI)
- **THEN** it returns a blocked result to the model without prompting and without spawning

#### Scenario: inflexa config is refused

- **WHEN** the tool is invoked with `["config"]` (which opens the interactive settings UI)
- **THEN** it returns a blocked result to the model without prompting and without spawning

#### Scenario: inflexa new is refused before it can create an analysis

- **WHEN** the tool is invoked with `["new", "myanalysis"]` (which creates an analysis and opens its chat TUI)
- **THEN** it returns a blocked result to the model without prompting and without spawning

#### Scenario: inflexa resume is refused

- **WHEN** the tool is invoked with `["resume", "some-analysis"]` (which reopens an analysis's chat TUI)
- **THEN** it returns a blocked result to the model without prompting and without spawning

#### Scenario: A blocked command's help is still allowed

- **WHEN** the tool is invoked with `["config", "--help"]`
- **THEN** it classifies as introspection and runs, returning the help text without prompting

#### Scenario: A TUI launcher invoked headless fails fast instead of hanging

- **WHEN** a TUI-launching command runs with a non-interactive stdin (a pipe, a script, or a captured subprocess)
- **THEN** the launcher exits non-zero with a clear message before it resolves a target, creates any state of an analysis, or renders any frame

#### Scenario: A headless launch starts no server

- **GIVEN** no local server runs
- **WHEN** `inflexa new demo` runs with a stdin that is not interactive
- **THEN** the command exits non-zero with the terminal message, and no server starts

### Requirement: Infrastructure lifecycle commands are blocked from the agent

The commands that manage the infrastructure containers the running conversation itself depends on — `inflexa up`, `inflexa down`, and `inflexa setup` — SHALL be registered with a `blocked` agent policy and refused outright: a blocked result to the model, WITHOUT prompting for approval and WITHOUT spawning. `inflexa down` stops the Postgres the harness session is connected to, so even an informed approval could sever the session mid-turn; `up` and `setup` mutate or re-provision the same stack. These commands run fine headless, so for this family the declared policy IS the gate — and the registration helper makes an undeclared lifecycle command unrepresentable: a new command cannot be registered without a policy at all. Their introspection (`--help`) SHALL remain allowed, since it touches nothing.

#### Scenario: inflexa down is refused

- **WHEN** the tool is invoked with `["down"]` (which stops the containers, including the session's own database)
- **THEN** it returns a blocked result to the model without prompting and without spawning

#### Scenario: inflexa up and setup are refused

- **WHEN** the tool is invoked with `["up"]` or `["setup"]`
- **THEN** it returns a blocked result to the model without prompting and without spawning

#### Scenario: A standing grant cannot resurrect a blocked command

- **GIVEN** an analysis holding an `always` grant whose grant key matches a command that is now registered `blocked`
- **WHEN** the tool is invoked with that command
- **THEN** it returns a blocked result — the policy check runs before the grant lookup, so a stale grant never overrides a block

### Requirement: Auto-classified invocations run without approval

For a command registered with the `auto` policy, the tool SHALL spawn immediately — no approval prompt and no grant lookup — if and only if every explicitly-set option of the invocation is in the policy's `safeFlags`. Any other invocation of the same command SHALL follow the full `approval` flow (`ctx.ask`, grantable per analysis): an out-of-set flag escalates, and nothing de-escalates. Positional operands SHALL NOT affect the auto decision — an `auto` declaration asserts read-only behavior over the command's entire positional domain, so only explicitly-set options are measured against `safeFlags`. An `auto` run's audit posture SHALL equal introspection's — it records no ask-ledger row (the tool result in thread history is its record); this is deliberate, as `auto` is a curated extension of the introspection tier. Introspection classification itself is unaffected by policy: help and version run free for every command, including blocked ones.

#### Scenario: A safe-flagged invocation runs free

- **GIVEN** `mcp ls` registered as `auto` with safeFlags covering `json`
- **WHEN** the tool is invoked with `["mcp", "ls", "--json"]`
- **THEN** it spawns without prompting and returns the captured output

#### Scenario: An out-of-set flag escalates to approval

- **GIVEN** an `auto` command with a newly added option not present in its safeFlags
- **WHEN** the tool is invoked with that option explicitly set
- **THEN** it raises an approval request through the standard approval flow instead of running free

#### Scenario: A defaulted option does not escalate

- **GIVEN** an `auto` command with an option that has a default value and is absent from safeFlags
- **WHEN** the tool is invoked without mentioning that option
- **THEN** the invocation runs free — only explicitly-set options are measured against safeFlags

#### Scenario: Positional operands do not escalate

- **GIVEN** `agent show` registered as `auto` with safeFlags covering `json`
- **WHEN** the tool is invoked with `["agent", "show", "analyst", "--json"]`
- **THEN** the invocation runs free — the positional agent id plays no part in the auto decision

### Requirement: Classification is the commander parse, not a string heuristic

The tool SHALL classify an argv by parsing it against the real commander program tree in-process — built through the `buildProgram()` factory, with a `preAction` hook that fires a classification sentinel the instant an action would run, `exitOverride` set, and help/version output silenced — never by a string match on the argv. Classification SHALL yield exactly one of: introspection (a help/version parse outcome) → auto-allow; a resolved action (the sentinel fires) → the action verdict, carrying the resolved subcommand path, the registration-declared agent policy read from the resolved `Command` instance, and the canonical attribute names of the options explicitly set by the invocation (option-value source, not argv string matching — short forms, `--opt=val`, and negations collapse to one canonical name, and a defaulted option is not "set"); or a parse error (unknown command/option, missing/excess argument) → returned to the model as a tool result WITHOUT spawning and WITHOUT prompting. Because the decision is commander's own parse, an argv that places `--help` after a `--` terminator SHALL classify as an action, not introspection.

#### Scenario: A masked help flag is gated, not auto-allowed

- **WHEN** the tool is invoked with `["geo", "download", "GSE12345", "--", "--help"]`
- **THEN** classification resolves it to the `geo download` action (the post-terminator `--help` is an operand) and it requires approval

#### Scenario: A malformed argv is returned to the model, not spawned

- **WHEN** the tool is invoked with an argv commander cannot resolve (an unknown command or option)
- **THEN** the tool returns a parse error to the model without spawning the CLI and without raising an approval

#### Scenario: Explicitly-set options are derived from the parse

- **WHEN** an option is passed in short form or as `--opt=value`
- **THEN** the action verdict reports the same canonical option name as the long form, and an option that was merely defaulted is not reported as set

### Requirement: An unclassified action fails closed

If an action verdict carries no registration-declared policy — reachable only by bypassing every static enforcement layer — the tool SHALL return a blocked result stating the command is not classified for agent use, WITHOUT prompting and WITHOUT spawning. Drift fails closed: a command can be needlessly blocked by a gap, never silently approvable.

#### Scenario: A policy-less action is blocked, not prompted

- **WHEN** the tool resolves an action whose `Command` carries no stamped policy
- **THEN** it returns a blocked result to the model without raising an approval and without spawning

### Requirement: A hidden worker mode is blocked from the agent

A command starts its detached child with a hidden worker-mode option: `--run-flush` of `store add`, and `--run-transfer` of `store download` and `sandbox pull`. The child does work that the argv does not show. For example, `store add numpy --run-flush` acquires the whole pending set, not `numpy`. When an invocation sets a worker-mode option, the tool MUST return a blocked result whatever the policy of the command. The tool MUST NOT prompt or spawn, and the reason MUST name the option.

#### Scenario: An agent flush of the pending set is blocked

- **WHEN** the tool is invoked with `["store", "add", "numpy", "--run-flush"]`
- **THEN** it returns a blocked result that names `--run-flush`, without raising an approval and without spawning

### Requirement: The standing grant keys on the resolved subcommand path

The approval request SHALL display the exact argv as its `command` (an element carrying whitespace rendered quoted, so the word boundaries the user reads are the word boundaries that spawn), and SHALL set the harness `grantKey` to the resolved subcommand path only (the command names, with no argument or option values) — for example `inflexa geo download`. An `always` reply SHALL therefore auto-approve later invocations that resolve to the same subcommand path in the same analysis, without re-prompting for a different argument. The prompt SHALL make the granted subcommand-path class visible so an `always` is an informed decision.

#### Scenario: Approving one dataset covers the next on the same subcommand

- **GIVEN** an analysis where `["geo","download","GSE12345"]` was approved with `always`
- **WHEN** the tool is later invoked with `["geo","download","GSE67890"]` in that analysis
- **THEN** it spawns without a new approval prompt

#### Scenario: The prompt shows the exact command

- **WHEN** an approval is raised for an action argv
- **THEN** the displayed command is the exact argv being run, while the standing-grant class is the resolved subcommand path

### Requirement: Subprocess hygiene keeps the CLI a captured black box

The tool SHALL spawn the CLI with an argv array (never through a shell), `stdin` ignored, and `stdout`/`stderr` captured rather than inherited, so subprocess output never reaches the TUI alternate screen. The spawn SHALL be bounded by a timeout that terminates a child that does not exit, escalating to an untrappable kill after a grace so a child that traps the first signal cannot outlive the deadline. Captured output SHALL be bounded at capture time by one budget shared across stdout and stderr (the bound is per run — what the turn's context pays for — not per stream) — the streams are drained past the cap but not retained — so a runaway child can neither overflow the turn nor balloon the host process's memory, and neither pipe backpressure nor a grandchild holding the pipes open past the child's exit stalls the tool. A timeout result SHALL carry the (bounded) output produced before the deadline. A run ended by the turn's own abort SHALL be reported as cancelled — distinct from both a timeout and a completed run.

#### Scenario: An interactive command declines rather than hangs

- **WHEN** the tool spawns a command whose interactive path is gated on a TTY (a command that asks for consent only on a TTY)
- **THEN** the ignored `stdin` makes the subprocess non-interactive so it declines instead of waiting for input

#### Scenario: A hung child is terminated

- **WHEN** a spawned child does not exit within the timeout — even one that traps the termination signal
- **THEN** the tool kills it and returns a timeout result carrying the output captured before the deadline

#### Scenario: A grandchild cannot stall the capture

- **WHEN** the spawned child exits but a process it spawned still holds the inherited pipes open
- **THEN** the tool returns shortly after the child's exit with the output captured so far, rather than waiting for the grandchild

#### Scenario: A cancelled turn is not reported as a completed run

- **WHEN** the turn's abort signal fires while the child is running
- **THEN** the child is terminated and the tool reports a cancelled result, not an exit code or a timeout

### Requirement: Invocation resolves dev vs release from the build channel

The tool SHALL resolve how it invokes the CLI from the baked build channel (`env.isDevelopment`): a development run SHALL invoke the CLI source entry through the `bun` runtime with the argv; a release binary SHALL invoke itself via `process.execPath` with the argv. There SHALL be one binary — the classifier and the real dispatch build the same program tree.

#### Scenario: Development run shells through bun

- **WHEN** the tool runs under a development build
- **THEN** it invokes the CLI via the bun entry point with the argv

#### Scenario: Release binary invokes itself

- **WHEN** the tool runs under a release binary
- **THEN** it invokes the compiled binary at `process.execPath` with the argv

### Requirement: run_inflexa runs the child in the session analysis's folder

When the conversation-agent session is analysis-scoped, `run_inflexa` SHALL spawn
the subprocess with its working directory set to the folder that analysis lives
in, so a command that resolves its target from the working directory operates on
the chat's analysis rather than on whatever directory the host process happens to
have been started in — the two differ after a resume, an explicit-reference
launch, or a mid-session analysis swap. That working directory SHALL be derived
from the tool's session scope, never from the model-supplied argv, so no wording
the model chooses can move a cwd-resolved command off the chat's analysis. The
guarantee covers the working directory only: a command whose argv names an
analysis explicitly still resolves to that one, bounded by the approval prompt
that shows the full argv — the same boundary every other approval-gated command
has. When the session is not analysis-scoped, or
the folder cannot be located, the child SHALL inherit the host process's working
directory: an unlocatable folder is routine desync between the database and the
filesystem, never a reason to refuse a command that would otherwise run.

#### Scenario: An analysis-scoped session runs the child in that analysis's folder

- **GIVEN** an analysis-scoped agent session
- **WHEN** `run_inflexa` spawns an `inflexa` command
- **THEN** the child's working directory is the folder that analysis lives in

#### Scenario: The working directory comes from the session, not the argv

- **GIVEN** an analysis-scoped session and an argv naming a different analysis
- **WHEN** `run_inflexa` spawns the command
- **THEN** the working directory is still the session analysis's folder

#### Scenario: A non-analysis session inherits the host's directory

- **GIVEN** a session that is not analysis-scoped
- **WHEN** `run_inflexa` spawns an `inflexa` command
- **THEN** the child inherits the host process's working directory

#### Scenario: An unlocatable folder does not fail the command

- **GIVEN** an analysis-scoped session whose analysis or folder can no longer be located
- **WHEN** `run_inflexa` spawns the command
- **THEN** the child inherits the host process's working directory and the command runs

### Requirement: run_inflexa bounds a subprocess by silence, not by duration

`run_inflexa` SHALL bound a spawned command by how long it produces NO output,
rearming that bound whenever the child writes to either stream, and SHALL apply a
separate absolute ceiling independent of output. A wall-clock-only bound cannot
distinguish a command that is working from one that is wedged, so it either kills
legitimate long-running work or lets a hung command hold the turn for just as long;
bounding on silence separates the two. Output that arrives after the capture cap is
exhausted SHALL still count as activity — the bytes are discarded, but they are
evidence the child is alive. A bound that elapses SHALL be reported as a timeout, and
the caller's own cancellation SHALL remain distinguishable from either bound.

#### Scenario: A silent command is abandoned at the idle bound

- **GIVEN** a spawned command that produces no output
- **WHEN** the idle bound elapses
- **THEN** the command is terminated and reported as timed out, without waiting for the absolute ceiling

#### Scenario: A command that keeps reporting outlives the idle bound

- **GIVEN** a spawned command that produces output more often than the idle bound
- **WHEN** it runs for longer than that bound
- **THEN** it is allowed to continue and run to completion

#### Scenario: The absolute ceiling still bounds a command that never stops talking

- **GIVEN** a spawned command that produces output continuously and never exits
- **WHEN** the absolute ceiling elapses
- **THEN** the command is terminated and reported as timed out

#### Scenario: A caller cancellation is not reported as a timeout

- **GIVEN** a spawned command and a caller that aborts the turn
- **WHEN** the abort fires before either bound
- **THEN** the outcome is reported as cancelled, not as a timeout

### Requirement: run_inflexa describes its call as the argv that will run

`run_inflexa` SHALL declare a `describeCall` hook naming the argv the call will spawn. The hook SHALL describe the CLASSIFIER-NORMALIZED argv — the value every runnable verdict carries — rather than the raw argv the model submitted, and SHALL encode each element the same way the approval prompt encodes it, so an element containing whitespace reads as one quoted word in both places.

The hook SHALL NOT run the classifier. Classification is asynchronous and decides whether an argv may run and under what policy; the argv itself is produced by a synchronous, pure normalization that the classifier applies first and every verdict returns unchanged. The hook SHALL reuse that normalization directly.

The detail SHALL omit the leading `inflexa` word the approval prompt carries, because the surface rendering the detail prints the tool's name beside it.

This tool's standing invariant is that what the user approves is exactly what executes. A chip that named a different argv from the dialog — or encoded the same argv differently — would weaken that guarantee for precisely the inputs where word boundaries are ambiguous.

#### Scenario: A word-argv call names its own words

- **GIVEN** a call whose argv is already a list of words
- **WHEN** the tool call is rendered
- **THEN** the detail is those words, space-separated

#### Scenario: A single-element command string is described as the words that will run

- **GIVEN** a call whose argv is one element containing whitespace, which the normalization tokenizes into several words
- **WHEN** the tool call is rendered
- **THEN** the detail names the tokenized words, matching what the tool spawns, not the single submitted element

#### Scenario: The chip and the approval prompt encode one argv identically

- **GIVEN** a call whose argv contains an element with embedded whitespace
- **WHEN** the call is rendered and its approval prompt is raised
- **THEN** that element is encoded the same way in both, differing only in the prompt's leading `inflexa`

#### Scenario: A rejected argv is still described

- **GIVEN** a call whose argv does not resolve to a runnable command
- **WHEN** the tool call is rendered
- **THEN** the detail names the argv, because the detail is computed before dispatch and does not depend on the verdict

### Requirement: run_inflexa shows its argv, its status, and its output

`run_inflexa` MUST declare a view of the kinds of the harness `tool-call-values` capability, as follows:

- The input is the whole input of the call: the argv that the model sent, after the parse with the input schema. The classifier normalization does not change it. The detail of the call names the normalized argv.
- The result is a `fields` value. Its first field is `status`, a text of the status of the call. The other fields depend on the status:
  - `ran`: `exitCode`, a JSON value, then `stdout` and `stderr`, each a text.
  - `timed_out`: `stdout` and `stderr`, each a text.
  - `invalid` and `blocked`: `message`, a text.
  - `cancelled`: no other field.
- A `stdout` or `stderr` field is absent when its stream is empty.
- The view declares `error`, thus a call with the outcome `error` shows its error text.

#### Scenario: A call shows its argv and declares the error

- **GIVEN** the `run_inflexa` tool
- **WHEN** its view reads a call with the argv `["mcp", "ls"]`
- **THEN** the shown input is `{ "argv": ["mcp", "ls"] }`, and the view declares `error`

#### Scenario: A call that ran shows its status, its exit code, and each stream with text

- **GIVEN** a call that ran with the exit code 0, the stdout `out`, and an empty stderr
- **WHEN** the view reads its result
- **THEN** the result has the fields `status` (text), `exitCode` (JSON), and `stdout` (text), in that order, and no `stderr`

#### Scenario: A blocked call and a canceled call show their status

- **GIVEN** a call with the status `blocked` and a message, and a call with the status `cancelled`
- **WHEN** the view reads each result
- **THEN** the blocked call has the fields `status` and `message`, and the canceled call has the field `status` only

### Requirement: The commands of the local server process are blocked or gated for the agent

The conversation of the agent runs inside the local server, thus a command that starts or stops that server acts on the process of the agent itself. `inflexa serve` and `inflexa server stop` MUST be registered `blocked`, and the tool MUST refuse each one outright: a blocked result to the model, WITHOUT prompting for approval and WITHOUT spawning. The reason of `server stop` MUST tell the model that the stop ends its own turn, and that the user runs it from their own shell. `inflexa server status` MUST be `auto`, with `json` as its one safe flag, because it reads the discovery file, probes the server, and writes nothing. `inflexa server logs` MUST be `approval`. `inflexa server walk` MUST be `blocked`. Its reason MUST tell the model that only the local server starts it, and that it streams a binary protocol on stdout. The introspection of each (`--help`) MUST remain allowed.

#### Scenario: inflexa server stop is refused

- **WHEN** the tool is invoked with `["server", "stop"]`
- **THEN** it returns a blocked result to the model without prompting and without spawning

#### Scenario: inflexa serve is refused

- **WHEN** the tool is invoked with `["serve", "--detach"]`
- **THEN** it returns a blocked result to the model without prompting and without spawning

#### Scenario: The server status runs free

- **WHEN** the tool is invoked with `["server", "status", "--json"]`
- **THEN** it spawns without prompting and returns the captured output

#### Scenario: inflexa server walk is refused

- **WHEN** the tool is invoked with `["server", "walk", "/"]`
- **THEN** it returns a blocked result to the model without prompting and without spawning

### Requirement: Customization write commands are blocked from the agent

A chat changes the customization through the customization tools of the harness, which ask the person where a change needs it. Thus each of these commands MUST be `blocked`, with no prompt and no spawn:

- `inflexa agent clone`, `set`, `use`, `import`, `enable`, `disable`, `attach`, `detach`, and `rm`
- `inflexa skill import` and `rm`
- `inflexa template import` and `rm`
- `inflexa mcp add`, `import`, `install`, `enable`, `disable`, and `rm`.

The reason MUST name the five customization tools of the harness.

#### Scenario: An attach goes through the harness tool

- **WHEN** the tool is invoked with `["agent", "attach", "analyst", "skill", "lab-protocols"]`
- **THEN** it returns a blocked result that names `change_setup`, with no prompt and no spawn

### Requirement: The other customization commands keep their policies

The read commands and the export commands of the customization MUST keep their policies. `inflexa connector set`, `inflexa credential set`, and `inflexa credential rm` MUST keep their policies, because no tool of the harness changes a connector or a credential.

#### Scenario: An export still runs

- **WHEN** the tool is invoked with `["skill", "export", "single-cell", "skills/single-cell"]`
- **THEN** it spawns with no prompt
- **THEN** the tool adds the analysis of the chat

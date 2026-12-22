## MODIFIED Requirements

### Requirement: Classification is the commander parse, not a string heuristic

The tool SHALL classify an argv by parsing it against the real commander program tree in-process — built through the `buildProgram()` factory, with a `preAction` hook that fires a classification sentinel the instant an action would run, `exitOverride` set, and help/version output silenced — never by a string match on the argv. Classification SHALL yield exactly one of: introspection (a help/version parse outcome) → auto-allow; a resolved action (the sentinel fires) → the action verdict, carrying the resolved subcommand path, the registration-declared agent policy read from the resolved `Command` instance, and the canonical attribute names of the options explicitly set by the invocation (option-value source, not argv string matching — short forms, `--opt=val`, and negations collapse to one canonical name, and a defaulted option is not "set"); or a parse error (unknown command/option, missing/excess argument) → returned to the model as a tool result WITHOUT spawning and WITHOUT prompting. Because the decision is commander's own parse, an argv that places `--help` after a `--` terminator SHALL classify as an action, not introspection.

#### Scenario: A masked help flag is gated, not auto-allowed

- **WHEN** the tool is invoked with `["project", "new", "--", "--help"]`
- **THEN** classification resolves it to the `project new` action (the post-terminator `--help` is an operand) and it requires approval

#### Scenario: A malformed argv is returned to the model, not spawned

- **WHEN** the tool is invoked with an argv commander cannot resolve (an unknown command or option)
- **THEN** the tool returns a parse error to the model without spawning the CLI and without raising an approval

#### Scenario: Explicitly-set options are derived from the parse

- **WHEN** an option is passed in short form or as `--opt=value`
- **THEN** the action verdict reports the same canonical option name as the long form, and an option that was merely defaulted is not reported as set

### Requirement: The standing grant keys on the resolved subcommand path

The approval request SHALL display the exact argv as its `command` (an element carrying whitespace rendered quoted, so the word boundaries the user reads are the word boundaries that spawn), and SHALL set the harness `grantKey` to the resolved subcommand path only (the command names, with no argument or option values) — for example `inflexa project new`. An `always` reply SHALL therefore auto-approve later invocations that resolve to the same subcommand path in the same analysis, without re-prompting for a different argument. The prompt SHALL make the granted subcommand-path class visible so an `always` is an informed decision.

#### Scenario: Approving one dataset covers the next on the same subcommand

- **GIVEN** an analysis where `["project","new","pilot"]` was approved with `always`
- **WHEN** the tool is later invoked with `["project","new","cohort"]` in that analysis
- **THEN** it spawns without a new approval prompt

#### Scenario: The prompt shows the exact command

- **WHEN** an approval is raised for an action argv
- **THEN** the displayed command is the exact argv being run, while the standing-grant class is the resolved subcommand path

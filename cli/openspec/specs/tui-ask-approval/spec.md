# tui-ask-approval Specification

## Purpose

Define the CLI's approval surface for the harness tool-approval primitive: how
the chat route of the local server binds `ctx.ask` for each turn, how `data-ask`
parts become reconciled transcript cards, how the docked prompt above the chat
bar captures the user's decision with focus-gated keys, how answers flow back
through the answer route to the gateway, and the surface's deliberate
boundaries (live-turn-only visuals).

## Requirements

### Requirement: data-ask parts render as ask cards reconciled by ask id

The CLI SHALL read `data-ask` parts through a shared defensive reader that
narrows every field and validates the status against
`pending | resolved | rejected | aborted | expired`. In the TUI, a `data-ask`
SHALL become an ask card part in the transcript carrying the ask id, title, the
exact command, optional detail, and status; a re-emission under the same ask id
SHALL update the existing card's status in place (latest-wins) rather than
append a duplicate. In the REPL, a `data-ask` SHALL print a one-line
`approval` mention naming the command and status instead of the generic
unknown-part tag.

#### Scenario: Pending then terminal reconciles to one card

- **GIVEN** a turn in which an ask emits `pending` and later `resolved` under the same ask id
- **WHEN** the TUI applies both events
- **THEN** the transcript holds exactly one ask card for that id, with status `resolved`

#### Scenario: The reader rejects malformed data safely

- **WHEN** a `data-ask` arrives with missing or mistyped fields
- **THEN** the reader coerces them to safe values and an unrecognized status maps to a terminal value rather than `pending`

### Requirement: A pending ask docks the approval prompt above the chat bar

While an ask is pending, the TUI SHALL dock an approval prompt in the chat
column directly above the chat bar — a full-width, non-collapsing row painted
with the panel background — never a modal over the transcript, because the
user needs the transcript visible to decide. The prompt SHALL display the
exact action being approved (title and command, plus detail when present).
When no ask is pending the prompt SHALL NOT be mounted.

The prompt SHALL be laid out as a **gutter-marked block**, aligning with the transcript blocks above it: the marker occupies the shared fixed gutter column (`size.gutter`) and the prompt's content — title, command, optional detail, and the key-hint row — hangs at that indent as a single column beside it. The marker SHALL NOT occupy a row of its own, and SHALL NOT read as decoration attached to the title line; it marks the whole block. The prompt's content SHALL resolve explicit theme foregrounds throughout, including the title.

Two structural properties SHALL be preserved by this layout. The prompt's outer box SHALL remain non-collapsing (`flexShrink: 0`), because it sits directly below the chat's growing scrollbox and would otherwise be squeezed below its own rows. The outer box SHALL remain the prompt's focus target and stay focusable, with the feedback-mode text input mounted as its descendant, because the prompt's bare `y`/`a`/`n` keys are legal only while that focus gate holds.

#### Scenario: The prompt appears docked, not modal

- **GIVEN** a turn whose tool pauses on an ask
- **WHEN** the pending part arrives
- **THEN** the prompt renders above the chat bar with the ask's exact command, and the transcript remains fully visible and scrollable

#### Scenario: The marker occupies the gutter, not its own row

- **WHEN** the docked prompt renders in choice mode
- **THEN** the marker sits in the fixed gutter column on the same row as the title, and the command, detail, and key-hint rows align at the gutter indent beneath the title

#### Scenario: The prompt holds its rows on a short terminal

- **WHEN** the terminal is short enough that the chat scrollbox is squeezed
- **THEN** the docked prompt retains all of its rows and the scroll region absorbs the reduction

#### Scenario: The focus gate survives the layout

- **GIVEN** a docked prompt in choice mode and, separately, in feedback mode
- **WHEN** the user presses `y` in choice mode, and types a character in feedback mode
- **THEN** choice mode answers the ask without the key reaching the composer, and feedback mode routes the character into the feedback input

### Requirement: The prompt captures the decision with focus-gated keys

While the prompt is visible it SHALL hold input focus, which gates the
composer (the textarea is blurred; a submit while an ask is docked is refused
per the requirement "Only a key press on the prompt answers an ask"). Its key layer
SHALL be gated on the prompt's own focus target so its
bare keys never steal characters from a focused editor. Choice mode SHALL
offer approve-once (`y`), approve-always (`a`), and reject (`n`); approve-always
SHALL enter a second step that shows the command again, where enter confirms and
escape returns to choice mode; reject SHALL
enter a feedback mode with a text input where enter submits (an empty entry
means no feedback) and escape returns to choice mode. When the ask queue
drains, the refocus target SHALL be busy-aware: while the turn still runs,
focus returns to the stream pane (NORMAL — the resting state of a running
turn, keeping the interrupt affordance live and its hint honest); when the
turn has ended, focus returns to the composer. The turn-abort chord SHALL
remain reachable while the prompt is focused.

#### Scenario: Approve resolves the suspended tool

- **GIVEN** a docked prompt for a pending ask
- **WHEN** the user presses `y`
- **THEN** the ask is answered approve-once, the suspended tool proceeds, and the turn continues

#### Scenario: Always needs its second step

- **GIVEN** a docked prompt for a pending ask
- **WHEN** the user presses `a`
- **THEN** nothing is approved, and the prompt asks for enter; enter records the standing grant, and escape returns to the choices

#### Scenario: Draining mid-turn returns focus to the pane

- **GIVEN** a docked prompt whose approval lets the turn continue
- **WHEN** the queue drains while the turn is still busy
- **THEN** focus lands on the stream pane, the footer shows `NORMAL`, and two esc presses interrupt the continuing turn

#### Scenario: Reject with feedback stops the turn

- **GIVEN** a docked prompt in feedback mode with typed feedback
- **WHEN** the user presses enter
- **THEN** the ask is answered reject with that feedback, the turn ends with the denial and feedback visible in the transcript, and focus returns to the composer

#### Scenario: Prompt keys never leak into the composer

- **GIVEN** a visible prompt and a composer textarea
- **WHEN** the prompt holds focus and the user presses `y`
- **THEN** the key acts on the prompt and no character is inserted into the textarea

### Requirement: The choice options are mouse-activatable

Each choice option rendered by the docked prompt (`y` approve, `a` always, `n` reject) SHALL be an individual mouse target that, when clicked, invokes the same handler as its key — a click on `n` enters feedback mode exactly as the key does, so the two input methods cannot diverge. Activation SHALL occur on mouse-up, and a release that carries a live text selection (the tail of a selection drag ending on an option) SHALL NOT activate — the guard SHALL read the renderer's live selection, not press state remembered from mouse-down. The option texts SHALL be excluded from text selection (they are buttons, not prose). While an answer is in flight (`busy`), clicks SHALL be inert like the keys. When the prompt is rendered as an inert gallery exhibit, clicks SHALL be no-ops — an exhibit click must neither mutate the exhibit's mode nor let a mounted feedback input steal the gallery's focus.

#### Scenario: Clicking an option answers the ask

- **GIVEN** a docked prompt in choice mode for a pending ask
- **WHEN** the user clicks the `y approve` option without any prior focusing click on the card
- **THEN** the ask is answered approve-once, exactly as if `y` had been pressed while the prompt held focus

#### Scenario: Clicking always asks for the second step

- **GIVEN** a docked prompt in choice mode
- **WHEN** the user clicks the `a always` option
- **THEN** the prompt shows the second step, identical to pressing `a`, and a click on `enter approve always` records the standing grant; a double click on `a always` does not, and a release alone does not

#### Scenario: Clicking reject enters feedback mode

- **GIVEN** a docked prompt in choice mode
- **WHEN** the user clicks the `n reject` option
- **THEN** the prompt switches to feedback mode with the feedback input focused, identical to pressing `n`

#### Scenario: A selection drag released on an option does not activate it

- **GIVEN** a docked prompt and a text-selection drag in progress
- **WHEN** the drag is released over the `y approve` option while selected text exists
- **THEN** the ask is not answered and the release is treated as the tail of the selection gesture

#### Scenario: Gallery exhibit clicks are inert

- **GIVEN** the design gallery's choice-mode ask exhibits
- **WHEN** an option in an exhibit is clicked
- **THEN** no callback fires, the exhibit does not switch modes, and gallery focus is not stolen

### Requirement: Only a key press on the prompt answers an ask

An approval is a decision of a person, thus a text SHALL never answer an ask. The keys and the mouse targets of the docked prompt SHALL be the only answer path. A submit of the composer while an ask is docked SHALL send nothing and answer nothing, whatever the text is: the draft stays, a transient notice names the approval, and the focus goes to the prompt. While an answer is already in flight, such a submit SHALL be dropped without a notice. Slash-command quit aliases keep their precedence, because they are commands.

A deciding key of the prompt SHALL act only when it stands alone, thus a text that reaches the prompt decides nothing. This applies to each key of the choices, to the enter of the always step, and to the enter of the feedback. Such a key SHALL act only while the focus stays on the prompt, and only when no answer is in flight.

#### Scenario: The composer answers nothing

- **GIVEN** a docked prompt for a pending ask and the user focused in the composer
- **WHEN** the user submits a text there
- **THEN** no answer is sent, the draft stays, a notice names the approval, and the prompt has the focus

#### Scenario: A text that reaches the prompt decides nothing

- **GIVEN** a docked prompt that has the focus
- **WHEN** a text reaches the prompt
- **THEN** no answer is sent, the prompt stays in its mode, and a later key that the user presses decides

#### Scenario: A text that reaches the feedback rejects nothing

- **GIVEN** a docked prompt in feedback mode
- **WHEN** a text reaches the feedback input
- **THEN** no answer is sent, the input holds the text, and an enter that the user presses rejects with it

#### Scenario: No interception without a docked ask

- **GIVEN** no pending ask and an idle, ready runtime
- **WHEN** the user submits `y`
- **THEN** the text is sent to the conversation as a normal message

### Requirement: Answers flow through the gateway and every outcome is handled

The prompt's actions SHALL answer through the local server by ask id (`POST {A}/asks/:askId/answer`),
which hands the answer to the runtime gateway, with the three-variant reply
(`once | always | reject(feedback?)`). An applied answer SHALL advance the queue. A `not_found` or
`conflict` refusal (an unknown ask, or an ask that is already answered) SHALL surface a transient
notice and still advance the queue — the ledger has already moved past that ask, and holding the
prompt open would wedge it. Any other failure, for example a server that does not answer, SHALL
surface an error notice and leave the ask queued, so the user can answer it again.

#### Scenario: A stale answer advances with a notice

- **GIVEN** a docked prompt whose ask was already terminal in the ledger
- **WHEN** the user answers it
- **THEN** a notice reports the stale outcome and the prompt advances to the next pending ask (or unmounts)

#### Scenario: A failed write keeps the ask

- **GIVEN** a docked prompt for a pending ask
- **WHEN** the answer request fails because no server answers
- **THEN** an error notice names the failure, and the prompt keeps the ask, so the user can answer again

### Requirement: Pending asks stack and settle first-in-first-out

Multiple concurrent asks SHALL queue; the prompt SHALL show the head ask and a
count hint when more are queued, and the user SHALL answer them one by one.
Turn teardown (completion, failure, or abort) SHALL remove the asks of that
turn from the queue so a stale prompt can never outlive its turn — a terminal
re-emission is not guaranteed on abort. Turn teardown SHALL NOT remove the ask
of a step.

#### Scenario: Two concurrent asks answered in order

- **GIVEN** a turn with two tools pausing on asks
- **WHEN** the parts arrive
- **THEN** the prompt shows the first ask with a one-more-queued hint, and answering it advances to the second

#### Scenario: Abort clears the docked prompt

- **GIVEN** a visible prompt for a pending ask
- **WHEN** the user aborts the turn
- **THEN** the prompt unmounts and the composer regains focus

### Requirement: Asks are live-turn-only visuals

The ask cards of a turn and its docked prompt SHALL exist only within the live
turn that produced them: the CLI SHALL NOT reconstruct `data-ask` parts on
transcript reload. The pending ask of a step is not part of a turn, and the
poll docks it (see the requirement on the asks of a step). The harness ask ledger remains the durable record of every ask and its
outcome.

#### Scenario: Reload does not resurrect asks

- **GIVEN** a session whose earlier turn contained an answered ask
- **WHEN** the chat is reopened and the thread reloads
- **THEN** no ask card renders for it and no prompt appears

### Requirement: The approval surface is exhibited in the design gallery

The design gallery SHALL exhibit the ask surface from pure mock fixtures: the
docked prompt in choice mode, feedback mode, and stacked-queue state, and the
transcript ask card in pending and terminal statuses.

#### Scenario: Gallery shows the prompt states

- **WHEN** the design gallery is opened
- **THEN** exhibits render the choice-mode prompt, the feedback-mode prompt, a queued-count variant, and ask cards across statuses, all from mock data

### Requirement: One marker vocabulary across the ask's two surfaces

A pending ask SHALL present the same marker glyph wherever it is rendered. The docked prompt and the transcript ask card are two views of one ask, so a marker that changes between them misrepresents them as different things.

The vocabulary SHALL be drawn on meaning rather than on surface:

- `GLYPHS.warning` (`⚠`) in the `warning` role SHALL mark a **pending** ask on both surfaces — the docked prompt and the transcript card's `pending` status. A pending ask is not work in progress; it is the system stopped, waiting for the user, which is what a caution marker denotes.
- `GLYPHS.circleHalf` (`◐`) SHALL NOT mark a pending ask. That glyph denotes system-busy elsewhere in the TUI (chat thinking, harness booting, sidebar running); reusing it for an ask that is blocked on the user conflates "the system is working" with "the system needs you".
- The transcript card's terminal statuses SHALL keep their settled outcome markers: `GLYPHS.check` in `success` for `resolved`, `GLYPHS.cross` in `error` for `rejected`, and `GLYPHS.circleHollow` in `fgMuted` for the no-decision outcomes `aborted` and `expired`.

#### Scenario: The same ask shows the same marker on both surfaces

- **WHEN** an ask is pending and is rendered both as the docked prompt and as a transcript card
- **THEN** both render the `⚠` marker in the `warning` role

#### Scenario: A settled ask shows its outcome, not the pending marker

- **WHEN** a transcript ask card moves from `pending` to `resolved`, `rejected`, `aborted`, or `expired`
- **THEN** its marker becomes the matching settled glyph in the matching role, and no longer shows `⚠`

#### Scenario: Busy and blocked are visually distinct

- **WHEN** the chat is thinking (system busy) while an ask is pending (blocked on the user)
- **THEN** the two states render different markers, so the user can tell which one requires action

### Requirement: Each chat turn of the server binds the ask seam, and each chat surface answers it

The chat route of the local server SHALL pass the harness turn engine a pre-bound `ask` for each
turn that it runs, for the TUI and for the REPL alike. The `ask` invokes the runtime's ask gateway
with the turn's own scope — analysis id, thread id, the local ask user id, the turn's abort signal,
and the frame sink of the turn's stream — so the gateway's `data-ask` emissions and its poll ride
the same signal and the same stream as every other turn frame. A client SHALL answer an ask through
the server (`POST {A}/asks/:askId/answer`). The TUI answers through the docked prompt. The REPL
SHALL hold the stream at a pending ask of the root agent, ask the user to approve once, approve
always, or reject, and send that answer before it reads on. A canceled REPL prompt SHALL send a
reject.

#### Scenario: A turn carries the bound ask

- **GIVEN** a chat turn that the server runs for an analysis
- **WHEN** the turn engine assembles the agent-loop options
- **THEN** `ask` is present and bound to the runtime gateway with that turn's analysis id, thread id, abort signal, and the frame sink of its stream

#### Scenario: A REPL approval-gated call asks the user

- **GIVEN** a REPL chat turn whose tool calls `ctx.ask`
- **WHEN** the pending `data-ask` frame of the root agent arrives
- **THEN** the REPL prompts with the title and the exact command, sends the choice of the user to the server, and the turn continues with that decision

#### Scenario: A canceled REPL prompt rejects

- **GIVEN** a REPL ask prompt for a pending ask
- **WHEN** the user cancels the prompt
- **THEN** the REPL sends a reject, and the turn ends with the model-visible denial

### Requirement: The poll docks the pending asks of a step

At each poll of the sidebar, the TUI MUST read the pending asks of the open analysis from the server. It MUST dock each pending ask whose id is not in the queue, after the asks that are already there. It MUST remove an ask of a step from the queue when the poll no longer lists it. An answer MUST go through the same answer route as the ask of a turn.

#### Scenario: A step waits for a download approval

- **GIVEN** a run whose step waits for the approval of a download, and no chat turn
- **WHEN** the next poll of the sidebar completes
- **THEN** the docked prompt shows the ask of the step, and an `once` answer lets the step continue

#### Scenario: An ask that a different client answered

- **GIVEN** a docked ask of a step
- **WHEN** a different client answers it, and the next poll does not list it
- **THEN** the TUI removes the ask from the queue

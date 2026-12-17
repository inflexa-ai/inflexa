// The TUI keybinding engine: bindings are DATA, dispatched by a central router — never
// hand-written `if (key.name === "x" && state === y)`. Each feature *declares* a layer of
// bindings via `useBindings`, self-gated by a reactive `enabled` flag, a `mode`, and/or a focus
// `target`; the single root `useKeyboard` handler (`useKeymapRoot`) collects the active layers and
// routes each keystroke to the winning binding. Opening a modal pushes a `mode` so the whole
// base-UI keymap goes inert at once, with no per-binding `if (dialogOpen)` anywhere.
//
// A complete port of OpenCode's `@opentui/keymap` (not a dependency here), at the right altitude:
//   - declarative layers with `enabled` / `mode` / `target` / `priority` / `fallthrough`
//   - a mode stack for modal capture
//   - a timed LEADER key + multi-stroke chord SEQUENCES (`<leader>n`), with escape-abort and
//     backspace-pop of a half-typed chord, and comma-alternatives in key strings
//   - reactive pending-sequence state (`leaderActive` / `pendingSequence` / `reachableKeys`) that
//     drives the which-key panel — free documentation, since bindings carry `desc`/`group`
//   - config-file remapping of the app-level keys (command id → key string)
//
// Chords are matched STRUCTURALLY against opentui's parsed key (so the matching core is
// opentui-type-free); only the root handler + focus-target check touch opentui. Display labels are
// DERIVED from the chord (`chordLabel`) — one source, never a hand-kept label/chord pair that can
// drift. Labels are ALWAYS LOWERCASE (`ctrl+k`, `esc`) and platform-neutral. Navigation chords use
// Ctrl, NOT Alt (terminals deliver Alt/Option unreliably) and never Cmd (not forwarded).

import { randomUUIDv7 } from "bun";
import { createSignal, onCleanup } from "solid-js";
import { useKeyboard, useRenderer } from "@opentui/solid";
import type { Renderable } from "@opentui/core";

import { GLYPHS } from "../lib/design_system.ts";
import { readConfig } from "../lib/config.ts";
import { splitWhitespace } from "../lib/text.ts";
import { runAfter } from "../lib/timer.ts";
import { keysOf } from "../lib/types.ts";

/** A platform-neutral key chord, matched structurally against opentui's parsed key. */
export type Chord = {
    /** opentui key `name` (lowercase), e.g. `"k"`, `"up"`, `"return"`, `"escape"`. */
    key: string;
    /** Requires the Control modifier when true. */
    ctrl?: boolean;
    /** Requires the Option/Alt modifier when true (delivered as Meta in most terminals). */
    alt?: boolean;
    /**
     * Requires the Shift modifier when true. opentui reports a capital letter as its LOWERCASE name
     * plus `shift` (so `G` is `{ key: "g", shift: true }`) — the only way to bind shift+letter vim
     * keys like `G` (scroll-to-bottom) distinctly from their lowercase counterpart.
     */
    shift?: boolean;
};

/** An ordered run of {@link Chord} strokes — a single key (length 1) or a multi-stroke sequence. */
export type Sequence = Chord[];

/** The minimal shape of opentui's parsed key that the matcher reads. */
export type KeyLike = {
    /** Lowercase key name. */
    name: string;
    /** Control held. */
    ctrl: boolean;
    /** Meta held (terminals deliver Option/Alt here). */
    meta: boolean;
    /** Option held (the kitty protocol sets this alongside `meta`). */
    option: boolean;
    /** Shift held (opentui reports a capital letter as its lowercase name with this set). */
    shift: boolean;
    /** Raw printable sequence delivered by the terminal, when present (e.g. `"@"` under Kitty keyboard protocol). */
    sequence?: string;
};

/** The opentui key event the root handler receives: a {@link KeyLike} plus dispatch controls. */
type KeyEventLike = KeyLike & {
    /** Swallow the key so a focused textarea/input does not also consume it. */
    preventDefault: () => void;
    /** `"release"` events are ignored — only presses/repeats drive bindings. */
    eventType?: "press" | "repeat" | "release";
};

// --- chord comparison -----------------------------------------------------------------------

function isAsciiLetter(key: string): boolean {
    if (key.length !== 1) return false;
    const lower = key.toLowerCase();
    return lower >= "a" && lower <= "z";
}

/** The {@link Chord} a key event represents (Alt folded from either option or meta). */
function eventChord(ev: KeyLike): Chord {
    const alt = ev.option || ev.meta;
    // Printable non-letter symbols (such as `@`) arrive with `shift: true` or `name: "2", sequence: "@"`
    // under Kitty keyboard protocol; normalize them to the bare symbol when no Ctrl/Alt modifier is held.
    if (!ev.ctrl && !alt) {
        if (ev.sequence !== undefined && ev.sequence.length === 1 && !isAsciiLetter(ev.sequence) && ev.sequence > " ") {
            return { key: ev.sequence, ctrl: false, alt: false, shift: false };
        }
        if (ev.name.length === 1 && !isAsciiLetter(ev.name) && ev.name > " ") {
            return { key: ev.name, ctrl: false, alt: false, shift: false };
        }
    }
    return { key: ev.name, ctrl: ev.ctrl, alt, shift: ev.shift };
}

/** Structural equality of two chords, treating an absent modifier as false. */
function chordEq(a: Chord, b: Chord): boolean {
    return a.key === b.key && (a.ctrl ?? false) === (b.ctrl ?? false) && (a.alt ?? false) === (b.alt ?? false) && (a.shift ?? false) === (b.shift ?? false);
}

/**
 * True when `ev` is the `chord`. Option/Alt is accepted from EITHER `option` or `meta` (terminals
 * deliver it inconsistently). Modifiers not required by the chord must be absent.
 */
export function matchChord(chord: Chord, ev: KeyLike): boolean {
    return chordEq(chord, eventChord(ev));
}

/** True when `prefix` is a (non-strict) leading run of `seq`. */
function isPrefix(prefix: Sequence, seq: Sequence): boolean {
    if (prefix.length > seq.length) return false;
    return prefix.every((c, i) => {
        const other = seq[i];
        return other !== undefined && chordEq(c, other);
    });
}

/** True when `prefix` is a STRICTLY shorter leading run of `seq` (a longer sequence is reachable). */
function isStrictPrefix(prefix: Sequence, seq: Sequence): boolean {
    return prefix.length < seq.length && isPrefix(prefix, seq);
}

/** Sequence equality. */
function seqEq(a: Sequence, b: Sequence): boolean {
    return a.length === b.length && isPrefix(a, b);
}

// --- chord parsing & display ----------------------------------------------------------------

// User-typed key names → opentui's canonical name. Lets a config write the friendly `enter`/`esc`
// while the engine matches opentui's `return`/`escape` (the report's alias-expander, inlined).
const CANON: Record<string, string> = {
    enter: "return",
    esc: "escape",
    del: "delete",
    pgup: "pageup",
    pgdn: "pagedown",
};

// opentui key name → lowercase display label. Arrows render as glyphs (the gutter is fixed-width,
// so the glyph set is the single source — never inline a literal); everything else shows its
// friendly name. Keys absent here display verbatim (`k`, `b`, …).
const KEY_LABEL: Record<string, string> = {
    return: "enter",
    escape: "esc",
    up: GLYPHS.arrowUp,
    down: GLYPHS.arrowDown,
    left: GLYPHS.arrowLeft,
    right: GLYPHS.arrowRight,
    space: "space",
};

const LEADER_TOKEN = "<leader>";

/**
 * Parse a single chord (`"ctrl+k"`, `"enter"`, `"alt+enter"`) into a {@link Chord}. Best-effort and
 * total: an unparsable string yields a chord whose `key` never matches a real keystroke, which
 * disables that binding rather than throwing. `opt`/`option` are accepted as aliases for `alt`.
 */
export function parseChord(s: string): Chord {
    const parts = s.toLowerCase().trim().split("+");
    const key = parts.pop() ?? "";
    return {
        key: CANON[key] ?? key,
        ctrl: parts.includes("ctrl"),
        alt: parts.includes("alt") || parts.includes("opt") || parts.includes("option"),
        shift: parts.includes("shift"),
    };
}

/**
 * Parse a key SPEC into the alternative sequences it denotes. The full grammar, expressed as data:
 *   - comma = alternatives: `"ctrl+c,ctrl+d"` → two single-stroke sequences for the same action
 *   - `<leader>` expands to the resolved `leader` chord as the first stroke: `"<leader>n"`
 *   - space = a multi-stroke sequence: `"<leader>g g"` → leader, then g, then g
 *   - `+` = modifiers within one stroke
 */
export function parseKeySpec(spec: string, leader: Chord): Sequence[] {
    return spec
        .split(",")
        .map((alt) => parseSequence(alt.trim(), leader))
        .filter((seq) => seq.length > 0);
}

function parseSequence(s: string, leader: Chord): Sequence {
    if (s.startsWith(LEADER_TOKEN)) {
        const rest = s.slice(LEADER_TOKEN.length).trim();
        return rest ? [leader, ...splitWhitespace(rest).map(parseChord)] : [leader];
    }
    return splitWhitespace(s).filter(Boolean).map(parseChord);
}

/** The lowercase, platform-neutral display label for a single chord, e.g. `ctrl+k`, `alt+enter`, `↑`. */
export function chordLabel(chord: Chord): string {
    const parts: string[] = [];
    if (chord.ctrl) parts.push("ctrl");
    if (chord.shift) parts.push("shift");
    if (chord.alt) parts.push("alt");
    parts.push(KEY_LABEL[chord.key] ?? chord.key);
    return parts.join("+");
}

/** The display label for a whole sequence, strokes space-separated (e.g. `ctrl+x n`). */
export function sequenceLabel(seq: Sequence): string {
    return seq.map(chordLabel).join(" ");
}

// --- canonical structural chords ------------------------------------------------------------

/**
 * Canonical chords for structural navigation shared across dialogs/config (cursor moves, submit,
 * cancel). Deliberately NOT remappable — conventional and not worth a config surface (the report's
 * inline-`cmd` split: behavior that should not be remapped). Reference these instead of writing
 * `{ key: "up" }` at each site, so the chord — and its derived label — has one source.
 */
export const KEYS = {
    up: { key: "up" },
    down: { key: "down" },
    left: { key: "left" },
    right: { key: "right" },
    enter: { key: "return" },
    escape: { key: "escape" },
    space: { key: "space" },
    pageUp: { key: "pageup" },
    pageDown: { key: "pagedown" },
    q: { key: "q" },
    // Emacs-style cursor alternates, so the list keys work without leaving the home row.
    prevAlt: { key: "p", ctrl: true },
    nextAlt: { key: "n", ctrl: true },
} as const satisfies Record<string, Chord>;

/** Submit the chat message (textarea-level; see TextArea's `keyBindings`). */
export const SUBMIT_CHORD: Chord = { key: "return" };
/**
 * Insert a newline instead of submitting. Ctrl+J — the ASCII linefeed character (0x0A), always
 * distinct from Enter (0x0D) in every terminal, including through tmux. Alt+Enter and Shift+Enter
 * both fail under macOS/tmux (Option is a compose key; tmux strips shift from Enter without kitty
 * protocol). The textarea also binds Shift+Enter as a silent bonus for kitty-capable terminals.
 */
export const NEWLINE_CHORD: Chord = { key: "j", ctrl: true };

/** Pre-derived display label for the newline chord — single source for every footer/hint that shows it. */
export const NEWLINE_LABEL: string = chordLabel(NEWLINE_CHORD);

/**
 * Pre-derived display label for the prompt-history recall chord — single source for the composer
 * placeholder's affordance, so the advertised key can never drift from the one the layer binds.
 */
export const RECALL_LABEL: string = chordLabel(KEYS.up);

// --- remappable app keybindings -------------------------------------------------------------

/**
 * The remappable, app-level keybindings: stable id → default key string. The id is the dispatch
 * target (code references the id, never a key literal); the user remaps the key in their config
 * under `keybinds[id]`. Structural dialog/config keys (see {@link KEYS}) are intentionally absent —
 * only these app-global chords are user-facing enough to remap. `app.leader` seeds every
 * `<leader>` sequence.
 */
export const KEYBIND_DEFAULTS = {
    "app.command-palette": "ctrl+k",
    "app.toggle-sidebar": "ctrl+b",
    "app.abort": "ctrl+c",
    "app.clear-input": "ctrl+u",
    // Double-press interrupt, live only while a turn is busy and the chat is the main focus in NORMAL
    // mode: the first press arms a short window, a second within it fires the turn's abort. Defaults to
    // esc — which is a deliberate no-op in that layer otherwise — so the interrupt claims it without
    // colliding with any other esc owner (dialog dismiss, selection-clear, the composer's INSERT→NORMAL).
    "app.interrupt": "esc",
    "app.leader": "ctrl+x",
    // The activity panel's two actions. Ctrl chords (never Alt — terminals deliver it
    // unreliably) chosen from the keys the composer's textarea does not consume: it claims only
    // enter, ctrl+j, and shift+enter, so neither of these can be swallowed while typing.
    "app.activity-panel-next": "ctrl+n",
    "app.activity-panel-toggle": "ctrl+r",
    // Aborts the run the panel shows. The value is the FINAL stroke after the leader, never the whole
    // sequence (see `session.open-parent`): the binding site composes `<leader> c` with `leaderKeybind`.
    "app.activity-panel-abort": "c",
    // Opens the most recent openable artifact card. A bare printable, so it lives in the NORMAL-mode
    // (scroll-pane-focused) layer only — never active while the composer holds focus.
    "artifact.open-latest": "o",
    "plan.explore-steps": "ctrl+g",
    // Sends a queued message now: the turn stops its model request and takes the message. Ctrl+Enter reaches the TUI
    // only on a terminal with the kitty keyboard protocol, and a different terminal gives a plain Enter, which sends a
    // new message. Thus the same action also has a leader chord whose value is the FINAL stroke (see
    // `session.open-parent`): the binding site composes `<leader> enter` with `leaderKeybind`.
    "chat.send-now": "ctrl+enter",
    "chat.send-now-leader": "enter",
    // Walk between a conversation and the report it spawned: left moves to the parent, right moves to
    // the child. The pair matches the arrow directions of a tree view, so neither id needs a mnemonic.
    //
    // The value is a BARE chord, never `"<leader> left"`. `resolved()` parses a default with
    // `parseChord`, which splits on `+` alone — a value that holds a leader token and a space becomes
    // one key name that no keystroke can ever match, and the binding then silently does nothing. The
    // leader prefix is composed at the binding site instead.
    //
    // A ctrl-arrow is not the default, because macOS binds a ctrl-arrow to its own window control.
    // Thus that chord never reaches the terminal on a stock machine.
    "session.open-parent": "left",
    "session.open-report": "right",
} satisfies Record<string, string>;

/** A remappable keybinding id — a key of {@link KEYBIND_DEFAULTS}. */
export type KeybindId = keyof typeof KEYBIND_DEFAULTS;

// Resolved once: user overrides merged over defaults, each parsed to a chord. Keybinds are
// load-once (a restart applies a config edit) — unlike the live-reactive theme — so resolving on
// first read and caching avoids a disk read (`readConfig`) on every keystroke. An override for an
// unknown id is never read; an unparsable value degrades to a non-matching chord. resolveKeybind
// takes the FIRST alternative only (the app keys are single-stroke); sequences come via parseKeySpec.
let resolvedCache: ReadonlyMap<KeybindId, Chord> | null = null;
let leaderTimeoutCache: number | null = null;
/**
 * Ids this build honours from a config file written against an earlier one.
 *
 * A keybind id is a KEY IN THE USER'S CONFIG (`keybinds` is a record keyed by id), so renaming one
 * without this would make an existing override stop matching and silently fall back to the default —
 * no error, no warning, just a key that quietly stopped doing what its owner set it to. That is the
 * one failure mode remapping must never have, because the user's evidence for it is a chord that
 * "randomly" reverted.
 *
 * A current id always wins; the legacy name is consulted only when the current one is absent, so a
 * config carrying both is unambiguous. Entries may be dropped once configs predating the rename are
 * no longer plausibly in use.
 */
const LEGACY_KEYBIND_IDS: Partial<Record<KeybindId, string>> = {
    "app.activity-panel-next": "app.run-panel-next",
    "app.activity-panel-toggle": "app.run-panel-toggle",
};

function resolved(): ReadonlyMap<KeybindId, Chord> {
    if (!resolvedCache) {
        const overrides = readConfig().keybinds ?? {};
        resolvedCache = new Map(
            keysOf(KEYBIND_DEFAULTS).map((id) => {
                const legacy = LEGACY_KEYBIND_IDS[id];
                return [id, parseChord(overrides[id] ?? (legacy ? overrides[legacy] : undefined) ?? KEYBIND_DEFAULTS[id])];
            }),
        );
    }
    return resolvedCache;
}

/** The resolved chord for a keybinding id (user override over default). */
export function resolveKeybind(id: KeybindId): Chord {
    // The map holds every id of KEYBIND_DEFAULTS, so the fallback is never reached.
    return resolved().get(id) ?? parseChord(KEYBIND_DEFAULTS[id]);
}

/** The lowercase display label for a keybinding id, e.g. `ctrl+k`. */
export function keybindLabel(id: KeybindId): string {
    return chordLabel(resolveKeybind(id));
}

/**
 * The interrupt-hint wording for an already-resolved key label and armed state. The SINGLE source of this
 * phrasing, read by the chat's live footer `interruptHint` derivation (both its NORMAL esc and INSERT
 * abort-chord variants) and the design-gallery exhibit, so they can never drift. `armed` selects the
 * "again to interrupt" confirm form (a second press fires the abort) over the resting "interrupt" form.
 */
export function interruptHintLabel(key: string, armed: boolean): string {
    return armed ? `${key} again to interrupt` : `${key} interrupt`;
}

/** The resolved leader chord — the first stroke of every `<leader>` sequence. */
export function leaderChord(): Chord {
    return resolveKeybind("app.leader");
}

/** Build a leader-prefixed sequence, e.g. `leaderSeq("n")` → `[leader, n]`. */
export function leaderSeq(suffix: string): Sequence {
    return [leaderChord(), parseChord(suffix)];
}

/**
 * Build a leader-prefixed sequence whose second stroke is REMAPPABLE: the resolved chord of `id`. The
 * sibling of {@link leaderSeq}, which takes a literal suffix and so cannot honour a config override.
 *
 * The leader prefix has to be composed HERE rather than stored in {@link KEYBIND_DEFAULTS}. A default
 * is parsed by {@link parseChord}, which splits on `+` alone, so a value carrying the leader token and
 * a space collapses into one key name no keystroke can ever match — a binding that silently does
 * nothing. An id whose reachable key is a leader chord therefore stores its FINAL stroke alone, and
 * its binding site calls this to put the leader back in front.
 */
export function leaderKeybind(id: KeybindId): Sequence {
    return [leaderChord(), resolveKeybind(id)];
}

// How long a half-typed sequence stays pending before it is abandoned (config, load-once).
function leaderTimeoutMs(): number {
    if (leaderTimeoutCache == null) leaderTimeoutCache = readConfig().leaderTimeout;
    return leaderTimeoutCache;
}

/**
 * Test-only: drop the resolved-keybind + leader-timeout caches so the next read re-resolves from the
 * (possibly rewritten) config. Production resolves once at startup and never changes within a run;
 * tests swap the config file and call this to force re-resolution. Not referenced outside *.test.ts.
 */
export function __resetKeybindCache(): void {
    resolvedCache = null;
    leaderTimeoutCache = null;
}

// --- the mode stack -------------------------------------------------------------------------

/** The base mode: layers tagged with it are live only when no modal is on the stack. */
export const MODE_BASE = "base";
/** The modal mode, pushed while a dialog is open — suspends every `MODE_BASE` layer at once. */
export const MODE_MODAL = "modal";

type ModeEntry = { token: string; mode: string };
const [modeStack, setModeStack] = createSignal<ModeEntry[]>([]);

/** The current mode — the top of the stack, or {@link MODE_BASE} when empty. Reactive. */
export function currentMode(): string {
    return modeStack().at(-1)?.mode ?? MODE_BASE;
}

/**
 * Push a mode and return a disposer that pops exactly this entry (by token, so out-of-order pops
 * from nested modals are safe). Typical use: a `createEffect` pushes on open and `onCleanup`s the
 * disposer, so the mode lifetime tracks the modal's.
 */
export function pushMode(mode: string): () => void {
    const token = randomUUIDv7();
    setModeStack((s) => [...s, { token, mode }]);
    return () => setModeStack((s) => s.filter((e) => e.token !== token));
}

// --- focus targets --------------------------------------------------------------------------

// The renderer whose focus state gates `target` layers. Captured by useKeymapRoot (one root per
// renderer) and read at dispatch — a plain var, since there is exactly one live renderer.
let activeRenderer: ReturnType<typeof useRenderer> | null = null;

/** The members of a renderable that the focus filter reads. */
type FocusNode = { readonly id: string; findDescendantById(id: string): unknown };

/** True when `focused` is `target` itself or a descendant of it (the fine-grained focus filter). */
export function isFocusedWithin(target: FocusNode, focused: Pick<FocusNode, "id"> | null): boolean {
    if (!focused) return false;
    if (focused === target) return true;
    return target.findDescendantById(focused.id) !== undefined;
}

// --- the layer registry & dispatcher --------------------------------------------------------

/** A single bound key/sequence within a layer. */
export type BoundBinding = {
    /** A single stroke ({@link Chord}) or a multi-stroke {@link Sequence}. */
    chord: Chord | Sequence;
    /** Run when the chord/sequence matches and the layer is active. */
    run: () => void;
    /** which-key label + footer text for this binding (the "what does this key do" prose). */
    desc?: string;
    /** which-key grouping header. */
    group?: string;
    /**
     * When true (the default), the matched key is `preventDefault`'d so a focused textarea/input
     * does not also consume it. Set false for a binding that should fall through to the editor.
     */
    preventDefault?: boolean;
    /** When true, lower-priority layers keep being considered after this binding runs. */
    fallthrough?: boolean;
};

/** A declarative layer of bindings, self-gated by `enabled`, `mode`, and/or focus `target`. */
export type LayerConfig = {
    /** Inert when false (default true). The gate that replaces `if (someState)`. */
    enabled?: boolean;
    /** Active only when {@link currentMode} equals this. Omit to stay active in every mode. */
    mode?: string;
    /** Active only when this renderable (or a descendant) is focused. The complement to `mode`. */
    target?: Renderable | null;
    /** Conflict resolution across simultaneously-active layers; higher wins (default 0). */
    priority?: number;
    /** The keys/sequences this layer binds. */
    bindings: BoundBinding[];
};

// The thunk is stored (not the resolved config) and re-invoked on every keystroke, so reads of
// `enabled`/`mode`/`target` inside it are always fresh — that lazy re-evaluation IS the layer's
// reactivity, no effect/memo needed. A plain Map suffices: layers mutate only via mount/cleanup.
// Insertion order is the stable tiebreak for equal-priority layers.
const layers = new Map<string, () => LayerConfig>();

/** The normalized stroke sequence of a binding (a single chord becomes a length-1 sequence). */
function seqOf(b: BoundBinding): Sequence {
    return Array.isArray(b.chord) ? b.chord : [b.chord];
}

/**
 * Register a reactive layer for the lifetime of the calling component. Call inside component setup
 * (it relies on `onCleanup` to deregister). The `config` thunk is re-read on each keystroke, so it
 * may freely read signals to drive `enabled`/`mode`/`target` — the declarative replacement for a
 * hand-branched `useKeyboard` handler.
 *
 * **Bare-printable-key rule**: a layer that can be active while a text input/textarea is focused
 * MUST NOT bind unmodified printable keys (bare letters, digits, space) — the engine dispatches
 * BEFORE the focused editor and `preventDefault`s matches, so such a binding steals typed
 * characters from the input. Bare printables are fine in layers that can never coexist with a
 * focused editor: read-only dialogs (`q` to close), focus-`target`-gated NORMAL-mode keys, or
 * dialog-entry-gated screen layers that suspend while a prompt is stacked above
 * (`useDialogBindings`). Layers inside dialogs SHOULD register via `useDialogBindings`
 * (dialog_host.tsx), not this function, so a stacked dialog suspends them.
 */
export function useBindings(config: () => LayerConfig): void {
    const token = randomUUIDv7();
    layers.set(token, config);
    onCleanup(() => layers.delete(token));
}

/** Active layers (enabled + mode + focus-target pass), highest priority first. */
function activeLayers(): LayerConfig[] {
    const focused = activeRenderer?.currentFocusedRenderable ?? null;
    return [...layers.values()]
        .map((get) => get())
        .filter((c) => (c.enabled ?? true) && (c.mode === undefined || c.mode === currentMode()) && (c.target == null || isFocusedWithin(c.target, focused)))
        .sort((a, b) => (b.priority ?? 0) - (a.priority ?? 0));
}

// --- pending-sequence state machine ---------------------------------------------------------

const [pending, setPending] = createSignal<Sequence>([]);
let stopPendingTimer: (() => void) | null = null;

function clearPending(): void {
    if (stopPendingTimer) {
        stopPendingTimer();
        stopPendingTimer = null;
    }
    setPending([]);
}

function armTimer(): void {
    stopPendingTimer?.();
    // Don't let a half-typed chord keep the process alive (matters for tests + clean shutdown).
    stopPendingTimer = runAfter(
        leaderTimeoutMs(),
        () => {
            stopPendingTimer = null;
            setPending([]);
        },
        { unref: true },
    );
}

function popPending(): void {
    const next = pending().slice(0, -1);
    if (next.length === 0) clearPending();
    else {
        setPending(next);
        armTimer();
    }
}

/**
 * Apply `seq` against the active layers: run every full match (stopping at the first non-fallthrough
 * one), else report whether a longer sequence is still reachable.
 */
function tryDispatch(seq: Sequence, ev: KeyEventLike): "handled" | "pending" | "none" {
    const active = activeLayers();
    let handled = false;
    for (const layer of active) {
        for (const b of layer.bindings) {
            if (seqEq(seqOf(b), seq)) {
                if (b.preventDefault ?? true) ev.preventDefault();
                b.run();
                handled = true;
                if (!b.fallthrough) return "handled";
            }
        }
    }
    if (handled) return "handled";
    const reachable = active.some((l) => l.bindings.some((b) => isStrictPrefix(seq, seqOf(b))));
    return reachable ? "pending" : "none";
}

/**
 * Route one keystroke through the engine. Honors a pending multi-stroke sequence (escape aborts it,
 * backspace pops a stroke), runs a full match, or holds the key as a new pending prefix. Returns
 * whether the key was handled. Exposed for the root handler and for tests.
 */
export function dispatchKey(ev: KeyEventLike): boolean {
    if (ev.eventType === "release") return false;
    const k = eventChord(ev);
    const wasPending = pending().length > 0;

    // While a sequence is pending, escape abandons it and backspace pops the last stroke.
    if (wasPending) {
        if (chordEq(KEYS.escape, k)) {
            clearPending();
            ev.preventDefault();
            return true;
        }
        if (k.key === "backspace") {
            popPending();
            ev.preventDefault();
            return true;
        }
    }

    const seq: Sequence = [...pending(), k];
    const result = tryDispatch(seq, ev);
    if (result === "handled") {
        clearPending();
        return true;
    }
    if (result === "pending") {
        setPending(seq);
        armTimer();
        ev.preventDefault();
        return true;
    }

    // No match. If a sequence was pending, this key broke it: abandon and retry the key alone, so a
    // stray key after the leader still triggers its own binding (or starts a new sequence).
    if (wasPending) {
        clearPending();
        const retry = tryDispatch([k], ev);
        if (retry === "handled") return true;
        if (retry === "pending") {
            setPending([k]);
            armTimer();
            ev.preventDefault();
            return true;
        }
    }
    return false;
}

// --- which-key reactive selectors -----------------------------------------------------------

/** The strokes typed so far in an in-progress sequence (empty when none). Reactive. */
export function pendingSequence(): Sequence {
    return pending();
}

/** True while a multi-stroke sequence is half-typed — drives the which-key panel. Reactive. */
export function leaderActive(): boolean {
    return pending().length > 0;
}

/** One reachable next-stroke from the current pending prefix, with its which-key metadata. */
export type NextKey = {
    /** The next stroke's display label (e.g. `n`, `↑`). */
    stroke: string;
    /** What the (completed) binding does. */
    desc: string;
    /** Grouping header. */
    group: string;
    /** True when this stroke leads deeper into a longer sequence rather than completing one. */
    continues: boolean;
};

/**
 * Every next stroke reachable from the current pending prefix, deduped, for the which-key panel.
 * Reactive on the pending signal, so the panel refreshes as the user types into a sequence. Returns
 * `[]` when nothing is pending. This is *free* documentation — the labels come from each binding's
 * `desc`/`group`, no separate table.
 */
export function reachableKeys(): NextKey[] {
    const prefix = pending();
    if (prefix.length === 0) return [];
    const out: NextKey[] = [];
    const seen = new Set<string>();
    for (const layer of activeLayers()) {
        for (const b of layer.bindings) {
            const seq = seqOf(b);
            if (!isStrictPrefix(prefix, seq)) continue;
            const next = seq[prefix.length];
            if (next === undefined) continue;
            const stroke = chordLabel(next);
            const dedupe = `${stroke}|${b.desc ?? ""}`;
            if (seen.has(dedupe)) continue;
            seen.add(dedupe);
            out.push({ stroke, desc: b.desc ?? "", group: b.group ?? "", continues: seq.length > prefix.length + 1 });
        }
    }
    return out;
}

// --- root install ---------------------------------------------------------------------------

/**
 * Install the single root keyboard handler that drives the engine, and capture the renderer for
 * focus-`target` gating. Call ONCE per renderer root (the chat `App`, and standalone `ConfigApp`).
 * Every other component declares bindings via {@link useBindings} instead of its own `useKeyboard` —
 * opentui's keyboard is a global, focus-agnostic bus, so one root handler sees every keystroke.
 */
export function useKeymapRoot(): void {
    activeRenderer = useRenderer();
    onCleanup(() => {
        activeRenderer = null;
        clearPending();
    });
    useKeyboard((key) => {
        dispatchKey(key);
    });
}

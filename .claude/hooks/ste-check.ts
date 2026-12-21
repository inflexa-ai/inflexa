#!/usr/bin/env bun
/**
 * ASD-STE100 Simplified Technical English gate for this repository.
 *
 * Part 2 of the standard (the dictionary) is not redistributable, so nothing here
 * embeds it. Every lexical rule is read at runtime from the `### Word traps` table
 * in CLAUDE.md: one source of truth, and no copy of the standard in a public repo.
 *
 * Findings carry a confidence class because only the commit surface blocks:
 *   hard — deterministic; no part-of-speech or context judgment is possible to get
 *          wrong. Only these can deny a commit.
 *   soft — heuristic (voice, tense, words whose legality depends on part of speech).
 *          Advice only.
 * A gate that denies on a guess teaches people to route around it, so the blocking
 * set is deliberately the narrow one and grows only if a rule proves deterministic.
 *
 * Two entry points share one checker. As a hook it reads a tool event on stdin and
 * gates the payload of the call with the hook protocol. As `ste-check.ts --file
 * <path>` it prints a plain report and exits 1 on a hard finding, so a person and a
 * CI job get the same verdict. CLAUDE.md scopes STE out of a chat reply and out of
 * a file under `openspec/`, thus neither entry point reads them.
 */

type Severity = "hard" | "soft";

type Finding = {
  rule: string;
  severity: Severity;
  where: string;
  quote: string;
  hint: string;
};

type Trap = { pattern: RegExp; replacement: string; severity: Severity };

/** Rule 5.1 (an instruction) and rule 6.3 (a description). */
const MAX_WORDS_PROCEDURAL = 20;
const MAX_WORDS_DESCRIPTIVE = 25;
/** Rule 6.6. */
const MAX_SENTENCES_PER_PARAGRAPH = 6;

/**
 * The document budgets of the shape sections in CLAUDE.md. An author who obeys
 * every sentence cap can still write 775 words. A sentence rule cannot force
 * selection, and only a total budget does that. The numbers are repository
 * policy, not STE.
 */
const MAX_WORDS_GH_PROSE = 300;
const MAX_WORDS_COMMIT_BODY = 300;

/**
 * A word trap whose left cell carries a parenthetical qualifier — `check (verb)`,
 * `follow (a rule)`, `since (a cause)` — is legal in the other reading, and no regex
 * can tell the two apart. The qualifier is therefore the marker for "advise, never
 * deny", which is why CLAUDE.md's notation is load-bearing here.
 */
const QUALIFIED = /\s*\(/;

/**
 * `main` is a branch name, a file name, and an entry point in this repository far
 * more often than it is the adjective the standard rejects. Denying on it would fire
 * on `origin/main` in every other commit message.
 */
const FORCED_SOFT = new Set(["main"]);

function projectDir(): string {
  const fromHarness = process.env.CLAUDE_PROJECT_DIR;
  if (fromHarness) return fromHarness;
  // .claude/hooks/ste-check.ts -> repository root
  return new URL("../..", import.meta.url).pathname;
}

/** Reads the word traps out of CLAUDE.md so the table stays the only place they live. */
async function loadTraps(): Promise<Trap[]> {
  const path = `${projectDir()}/CLAUDE.md`;
  const text = await Bun.file(path).text();
  const section = text.split(/^### Word traps$/m)[1];
  if (!section) throw new Error(`no "### Word traps" table in ${path}`);

  const traps: Trap[] = [];
  for (const line of section.split("\n")) {
    if (!line.startsWith("|")) {
      if (traps.length > 0) break; // the table ended
      continue;
    }
    const cells = line.split("|").slice(1, -1).map((c) => c.trim());
    if (cells.length < 2) continue;
    if (cells[0] === "Do not use" || /^-+$/.test(cells[0])) continue;

    for (const raw of cells[0].split(",")) {
      const entry = raw.trim();
      if (!entry) continue;
      const word = entry.replace(/\s*\(.*$/, "").trim();
      const severity: Severity =
        QUALIFIED.test(entry) || FORCED_SOFT.has(word) ? "soft" : "hard";
      traps.push({
        pattern: new RegExp(`\\b${word.replace(/\s+/g, "\\s+")}\\b`, "gi"),
        replacement: cells[1],
        severity,
      });
    }
  }
  if (traps.length === 0) throw new Error(`empty word-trap table in ${path}`);
  return traps;
}

const OPENSPEC_PATH = /(^|\/)openspec\//;

/** A checkbox line comes from the pull request template, and the author does not write it. */
const CHECKBOX = /^[-*+]\s+\[[ xX]\]/;

/**
 * The total budget of one document surface. The blocks come from `markdownProse`,
 * thus code, tables, and headings are already out of the count.
 */
function budgetFinding(where: string, blocks: string[], cap: number, hint: string): Finding | null {
  const words = blocks.reduce((n, b) => n + countWords(b), 0);
  if (words <= cap) return null;
  return { rule: "document-budget", severity: "hard", where, quote: `${words} words`, hint };
}

const CONTRACTIONS =
  /\b(\w+n['’]t|(?:it|that|there|here|what|who|let|he|she)['’]s|\w+['’](?:ll|ve|re|d|m))\b/gi;
const LATIN = /\b(e\.g\.|i\.e\.|etc\.|viz\.|cf\.|et al\.|vs\.)/gi;
const GENDERED = /\b(he|she|him|her|his|hers|himself|herself)\b/gi;
/**
 * Rule 1.14. British forms only — a word whose American spelling is identical is
 * absent, so a match is always a real violation.
 */
const BRITISH =
  /\b(colour|colours|behaviour|behaviours|favour|favours|centre|centres|metre|metres|fibre|fibres|licence|defence|catalogue|analyse|analysed|organise|organised|initialise|initialised|normalise|normalised|serialise|serialised|grey|labelled|cancelled|travelled)\b/gi;

const PROGRESSIVE = /\b(is|are|was|were|be|been|being)\s+(\w+ing)\b/gi;
const PERFECT = /\b(have|has|had)\s+(\w+(?:ed|en))\b/gi;
/**
 * Rule 3.6 permits the passive in a description when the agent is unknown, and no
 * parser can decide whether an agent is knowable. Only the form that names its agent
 * with `by` is unambiguously rejected, so only that form is reported.
 */
const PASSIVE = /\b(is|are|was|were|be|been)\s+\w+(?:ed|en)\s+by\b/gi;
/** Rule 3.5. Connectives whose `-ing` form is never a technical name. */
const ING_CONNECTIVE =
  /\b(following|regarding|according|concerning|depending|including|using|being|having|ensuring|allowing|providing|containing|requiring)\b/gi;

/**
 * Word count under rules 8.4 thru 8.7: an identifier, a number with its unit, an
 * abbreviation, quoted text, a parenthetical, and a hyphenated group each count as
 * one word. Without this the limits would punish exactly the technical prose the
 * standard exempts.
 */
function countWords(sentence: string): number {
  const collapsed = sentence
    .replace(/`[^`]*`/g, " X ")
    .replace(/\([^)]*\)/g, " X ")
    .replace(/"[^"]*"/g, " X ")
    .replace(/[“][^”]*[”]/g, " X ")
    .replace(/\b\d[\d.,]*\s*[A-Za-z%°]*\b/g, " X ")
    .replace(/\b[A-Z]{2,}(?:-[A-Z0-9]+)*\b/g, " X ")
    .replace(/\b[\w]+(?:-[\w]+)+\b/g, " X ");
  return collapsed.split(/\s+/).filter((w) => /[A-Za-z0-9]/.test(w)).length;
}

/**
 * Strips everything the standard does not govern. Quoted text (rule 8.6), code, and
 * table cells are exempt — and the exemption is not cosmetic: CLAUDE.md's own trap
 * table and its deliberately non-STE example would otherwise report themselves.
 */
function markdownProse(source: string): string[] {
  const body = source.replace(/^---\n[\s\S]*?\n---\n/, "");
  const blocks: string[] = [];
  let current: string[] = [];
  let inFence = false;

  // Inline spans are stripped only after the wrapped lines are joined: a `code span`
  // broken across two source lines has no closing backtick on either one, and a
  // per-line strip would leave its contents exposed as prose.
  const flush = () => {
    if (current.length === 0) return;
    blocks.push(
      current
        .join(" ")
        .replace(/<!--[\s\S]*?-->/g, "")
        // Padded on the left only. A trailing pad would put a space between the
        // placeholder and a sentence-ending period, and the splitter's lookbehind
        // would then miss the terminator and merge two sentences into one count.
        .replace(/`[^`]*`/g, " `X`")
        .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
        .replace(/https?:\/\/\S+/g, "X")
        // The placeholder keeps its quote marks, which the splitter reads as the end
        // of a word before a terminator.
        .replace(/"[^"]*"/g, '"X"')
        .replace(/“[^”]*”/g, "“X”")
        // The standard regulates content, not formatting, so emphasis markers are
        // noise here — and worse, a sentence wrapped as **… .** hides its own
        // terminator behind the asterisks, so two sentences would be counted as one.
        .replace(/\*\*|\*/g, ""),
    );
    current = [];
  };

  for (const raw of body.split("\n")) {
    const line = raw.trim();
    if (/^(```|~~~)/.test(line)) {
      inFence = !inFence;
      flush();
      continue;
    }
    if (inFence) continue;
    if (line === "" || line.startsWith("|") || line.startsWith(">") || line.startsWith("#")) {
      flush();
      continue;
    }
    // A list item is its own unit; a wrapped paragraph line continues the previous one.
    if (/^([-*+]|\d+\.)\s/.test(line)) flush();
    current.push(line);
  }
  flush();
  return blocks;
}

/** Rule 8.4: a colon that introduces a vertical list ends the sentence, like a period. */
function splitSentences(block: string): string[] {
  return block
    .split(/(?<=[a-zA-Z0-9`)\]"'”])[.!?:](?=\s|$)/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

function checkText(where: string, traps: Trap[], maxWords: number, blocks: string[]): Finding[] {
  // Every lexical rule reads the stripped prose, never the raw source. Code, quoted
  // text, and table cells are outside STE, and scanning them would make any document
  // that discusses the rules — CLAUDE.md above all — report itself.
  const text = blocks.join("\n");
  const findings: Finding[] = [];
  const add = (rule: string, severity: Severity, quote: string, hint: string) =>
    findings.push({ rule, severity, where, quote: quote.trim(), hint });

  for (const [re, rule, severity, hint] of [
    [CONTRACTIONS, "contraction", "hard", "Write the words in full (rule 4.2)"],
    [LATIN, "latin-abbreviation", "hard", "Write `for example` or `that is` (GR-6)"],
    [GENDERED, "gendered-pronoun", "hard", "Use a gender-neutral word (GR-7)"],
    [BRITISH, "british-spelling", "hard", "Use American English spelling (rule 1.14)"],
    [PROGRESSIVE, "progressive-tense", "soft", "Use the simple present tense (rule 3.2)"],
    [PERFECT, "perfect-tense", "soft", "Use the simple past tense (rule 3.4)"],
    [PASSIVE, "passive-voice", "soft", "Use the active voice (rule 3.6)"],
    [ING_CONNECTIVE, "ing-form", "soft", "Use a clause with a verb (rule 3.5)"],
  ] as const) {
    for (const m of text.matchAll(re)) add(rule, severity, m[0], hint);
  }

  for (const trap of traps) {
    for (const m of text.matchAll(trap.pattern)) {
      add("word-trap", trap.severity, m[0], `Use \`${trap.replacement}\``);
    }
  }

  if (text.includes(";")) add("semicolon", "hard", ";", "Write two sentences (rule 8.1)");

  for (const block of blocks) {
    const sentences = splitSentences(block);
    if (sentences.length > MAX_SENTENCES_PER_PARAGRAPH) {
      add(
        "paragraph-length",
        "soft",
        `${sentences.length} sentences`,
        `Use a maximum of ${MAX_SENTENCES_PER_PARAGRAPH} sentences (rule 6.6)`,
      );
    }
    for (const sentence of sentences) {
      const n = countWords(sentence);
      if (n > maxWords) {
        add("sentence-length", "hard", `${n} words: ${sentence.slice(0, 60)}…`, `Use a maximum of ${maxWords} words`);
      }
    }
  }
  return findings;
}

/**
 * A word of a shell command. `expands` marks a `$name`, a `$(…)`, or a backtick, which
 * only the shell resolves. The gate must report such a word as unreadable, never guess
 * at the text that it carries. An `operator` ends a command, and a `redirect` takes the
 * next word as its target.
 */
type Word = { text: string; expands: boolean; kind: "word" | "operator" | "redirect" };

/**
 * A shell command split into words. A heredoc holds data, not shell words, thus its body
 * goes to `bodies`, in the order of the openers: a body that contains a line such as
 * `-b something` must not read as a flag and its value. `scripts` holds the text of each
 * command substitution, which the shell runs as a command of its own.
 */
type Shell = { words: Word[]; bodies: Word[]; scripts: string[] };

/** The flags that carry prose directly, across `gh pr` and `gh issue`. */
const TEXT_FLAGS = new Set(["--title", "-t", "--body", "-b"]);
/** The flags that name a file, or `-` for standard input. */
const FILE_FLAGS = new Set(["--body-file", "-F"]);
/** The redirection operators of more than one character, other than a heredoc. */
const REDIRECTIONS = ["<<<", "&>>", "&>", ">>", ">|", ">&", "<&", "<>"];

/** The index of the `)` that closes the `(` at `open`, or the end of the text. */
function closingParen(command: string, open: number): number {
  let depth = 0;
  for (let i = open; i < command.length; i += 1) {
    const c = command[i];
    if (c === "\\") i += 1;
    else if (c === "'") {
      const close = command.indexOf("'", i + 1);
      i = close === -1 ? command.length : close;
    } else if (c === '"') {
      for (i += 1; i < command.length && command[i] !== '"'; i += 1) if (command[i] === "\\") i += 1;
    } else if (c === "(") depth += 1;
    else if (c === ")" && --depth === 0) return i;
  }
  return command.length;
}

/** The index of the backtick that closes the one at `open`, or the end of the text. */
function closingBacktick(command: string, open: number): number {
  for (let i = open + 1; i < command.length; i += 1) {
    if (command[i] === "\\") i += 1;
    else if (command[i] === "`") return i;
  }
  return command.length;
}

/**
 * Splits a command into words under the quoting rules of the shell. A regex on the raw
 * text cannot do this: it misses an unquoted value, it cannot tell `--body` from
 * `--body-file`, which is how a description reached a pull request unchecked, and it
 * cannot tell a heredoc opener from the same text in quotes.
 */
function tokenize(command: string): Shell {
  const words: Word[] = [];
  const bodies: Word[] = [];
  const scripts: string[] = [];
  // The heredocs whose opener is on the current line. Their bodies start on the next line.
  const pending: { delimiter: string; literal: boolean; tabs: boolean }[] = [];
  let heredoc: { tabs: boolean } | undefined;
  let text = "";
  let expands = false;
  let quoted = false;
  let open = false;

  const end = () => {
    if (open && heredoc) pending.push({ delimiter: text, literal: quoted, tabs: heredoc.tabs });
    else if (open) words.push({ text, expands, kind: "word" });
    if (open) heredoc = undefined;
    text = "";
    expands = false;
    quoted = false;
    open = false;
  };
  const push = (op: string, kind: "operator" | "redirect") => {
    end();
    words.push({ text: op, expands: false, kind });
  };
  // Reads the pending bodies from `start`, the first character of a line. Gives the
  // index of the newline that ends the last delimiter line.
  const readBodies = (start: number): number => {
    let i = start;
    for (const { delimiter, literal, tabs } of pending) {
      const lines: string[] = [];
      while (i < command.length) {
        const found = command.indexOf("\n", i);
        const newline = found === -1 ? command.length : found;
        const raw = command.slice(i, newline).replace(/\r$/, "");
        const line = tabs ? raw.replace(/^\t+/, "") : raw;
        i = newline + 1;
        if (line === delimiter) break;
        lines.push(line);
      }
      const body = lines.join("\n");
      // An unquoted delimiter lets the shell expand the body, thus this text is not final.
      bodies.push({ text: body, expands: !literal && /[$`]/.test(body), kind: "word" });
    }
    pending.length = 0;
    return i - 1;
  };
  const substitution = (at: number): number => {
    const backtick = command[at] === "`";
    const close = backtick ? closingBacktick(command, at) : closingParen(command, at + 1);
    scripts.push(command.slice(backtick ? at + 1 : at + 2, close));
    text += command.slice(at, close + 1);
    expands = true;
    return close;
  };

  for (let i = 0; i < command.length; i += 1) {
    const c = command[i] ?? "";
    const next = command[i + 1] ?? "";
    if (c === "\\" && next === "\n") {
      i += 1;
      continue;
    }
    if (c === " " || c === "\t" || c === "\r") {
      end();
      continue;
    }
    if (c === "\n") {
      push("\n", "operator");
      if (pending.length > 0) i = readBodies(i + 1);
      continue;
    }
    if (c === "#" && !open) {
      const newline = command.indexOf("\n", i);
      i = (newline === -1 ? command.length : newline) - 1;
      continue;
    }
    if (c === ";" || c === "(" || c === ")") {
      push(c, "operator");
      continue;
    }
    if (c === "|" || c === "&") {
      const op = [`${c}${c}`, ...REDIRECTIONS].find((r) => command.startsWith(r, i)) ?? c;
      push(op, op.includes(">") ? "redirect" : "operator");
      i += op.length - 1;
      continue;
    }
    if (c === "<" || c === ">") {
      // A file descriptor number before the operator belongs to it, as in `2>`.
      if (!quoted && /^\d+$/.test(text)) open = false;
      if (command.startsWith("<<", i) && !command.startsWith("<<<", i)) {
        end();
        heredoc = { tabs: command[i + 2] === "-" };
        i += heredoc.tabs ? 2 : 1;
        continue;
      }
      const op = REDIRECTIONS.find((r) => command.startsWith(r, i)) ?? c;
      push(op, "redirect");
      i += op.length - 1;
      continue;
    }
    open = true;
    if (c === "'") {
      quoted = true;
      const close = command.indexOf("'", i + 1);
      text += command.slice(i + 1, close === -1 ? undefined : close);
      i = close === -1 ? command.length : close;
      continue;
    }
    if (c === '"') {
      quoted = true;
      let j = i + 1;
      for (; j < command.length && command[j] !== '"'; j += 1) {
        const d = command[j] ?? "";
        const e = command[j + 1] ?? "";
        if (d === "\\" && e === "\n") j += 1;
        else if (d === "\\" && e !== "" && '$`"\\'.includes(e)) text += command[++j];
        else if ((d === "$" && e === "(") || d === "`") j = substitution(j);
        else {
          if (d === "$") expands = true;
          text += d;
        }
      }
      i = j;
      continue;
    }
    if (c === "\\" && next !== "") {
      quoted = true;
      i += 1;
      text += next;
      continue;
    }
    if ((c === "$" && next === "(") || c === "`") {
      i = substitution(i);
      continue;
    }
    if (c === "$") expands = true;
    text += c;
  }
  end();
  return { words, bodies, scripts };
}

const SHELLS = new Set(["sh", "bash", "zsh", "dash", "ksh"]);
/** The depth of command substitutions and shell wrappers that the gate reads. */
const MAX_NESTING = 16;
/** The options of a shell that take the next word as their value. */
const SHELL_VALUE_OPTIONS = new Set(["-o", "+o", "-O", "+O", "--rcfile", "--init-file"]);
/** The reserved words of the shell after which a command starts. */
const RESERVED = new Set(["!", "{", "if", "then", "else", "elif", "do", "while", "until"]);
/** The commands that run their operands as a command, with their options that take a value. */
const LOOKUP_PREFIX = new Set<string>();
const PREFIXES = new Map<string, Set<string>>([
  ["command", LOOKUP_PREFIX],
  ["env", new Set(["-u", "-C", "--unset", "--chdir"])],
  ["exec", new Set(["-a"])],
  ["nice", new Set(["-n", "--adjustment"])],
  ["nohup", new Set()],
  [
    "sudo",
    new Set([
      "-u",
      "-g",
      "-C",
      "-D",
      "-p",
      "-R",
      "-r",
      "-t",
      "-U",
      "-T",
      "--user",
      "--group",
      "--close-from",
      "--chdir",
      "--host",
      "--prompt",
      "--chroot",
      "--role",
      "--type",
      "--other-user",
      "--command-timeout",
    ]),
  ],
  ["time", new Set()],
]);
/** The global options of git that take the next word as their value. */
const GIT_VALUE_OPTIONS = new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--config-env"]);
/** The short options of `git commit` that take a value: the rest of the cluster, or the next word. */
const COMMIT_VALUE_OPTIONS = new Set(["m", "F", "C", "c", "t"]);
/** The long options of `git commit` that take the next word as their value. */
const COMMIT_LONG_VALUE_OPTIONS = new Set([
  "--author",
  "--cleanup",
  "--date",
  "--file",
  "--fixup",
  "--pathspec-from-file",
  "--reedit-message",
  "--reuse-message",
  "--squash",
  "--template",
  "--trailer",
]);

type Commit = { message: string; signoff: boolean };

/**
 * Each `git commit` in a shell command. Only the first word of a command counts, after
 * assignments, reserved words, and the prefix commands above, thus a quoted span, a
 * heredoc, or an operand that mentions a commit is not one. A command substitution and
 * the script of `bash -lc '…'` are commands of their own, and go through the same scan.
 */
function commits(command: string, depth = 0): Commit[] {
  // Each level reads a shorter text, but a deep nesting can still exhaust the stack, and
  // the catch of `main` lets the command run. Past the limit the gate cannot read the
  // command, thus it counts as a commit without a sign-off.
  if (depth > MAX_NESTING) return [{ message: "", signoff: false }];
  const { words, scripts } = tokenize(command);
  const found = scripts.flatMap((script) => commits(script, depth + 1));
  let start = true;
  let prefix: Set<string> | undefined;
  // The next word is the operand of a prefix option. A redirection can come between.
  let operand = false;
  for (let i = 0; i < words.length; i += 1) {
    const word = words[i];
    if (!word) continue;
    if (word.kind === "operator") {
      start = true;
      prefix = undefined;
      operand = false;
      continue;
    }
    if (word.kind === "redirect") {
      i += 1;
      continue;
    }
    if (!start) continue;
    if (operand) {
      operand = false;
      continue;
    }
    if (prefix && word.text.startsWith("-")) {
      operand = prefix.has(word.text);
      // `command -v` and `command -V` only look the name up.
      if (prefix === LOOKUP_PREFIX && (word.text === "-v" || word.text === "-V")) start = false;
      continue;
    }
    if (RESERVED.has(word.text) || /^[A-Za-z_][A-Za-z0-9_]*=/.test(word.text)) continue;
    const name = word.text.slice(word.text.lastIndexOf("/") + 1);
    prefix = PREFIXES.get(name);
    if (prefix) continue;
    start = false;
    if (name === "git") {
      const commit = commitOptions(commandArgs(words, i + 1));
      if (commit) found.push(commit);
    } else if (SHELLS.has(name)) {
      const script = shellScript(commandArgs(words, i + 1));
      // A spread of a long list exceeds the argument limit of the runtime.
      if (script !== undefined) for (const commit of commits(script, depth + 1)) found.push(commit);
    }
  }
  return found;
}

/** The arguments of the command that starts at `start`, without its redirections and their targets. */
function commandArgs(words: Word[], start: number): string[] {
  const args: string[] = [];
  for (let i = start; i < words.length; i += 1) {
    const word = words[i];
    if (!word || word.kind === "operator") break;
    if (word.kind === "redirect") i += 1;
    else args.push(word.text);
  }
  return args;
}

/** The script of a shell that runs with `-c`, which is its first operand. */
function shellScript(args: string[]): string | undefined {
  let c = false;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i] ?? "";
    if (SHELL_VALUE_OPTIONS.has(arg)) {
      i += 1;
      continue;
    }
    if (/^[-+]/.test(arg)) {
      if (/^-[A-Za-z]*c[A-Za-z]*$/.test(arg)) c = true;
      continue;
    }
    return c ? arg : undefined;
  }
  return undefined;
}

/**
 * The message and the sign-off of one `git commit`, from the arguments of `git`.
 * CLAUDE.md requires a sign-off on each commit. Git keeps the last of `--signoff` and
 * `--no-signoff`. `-s` bundles into a short-option cluster such as `-sm`, but uppercase
 * `-S` is GPG signing and takes the rest of its cluster as a key id. `--amend` gets no
 * exemption, because git does not repeat an identical trailer, thus the flag there costs
 * nothing and keeps the sign-off through a rewrite.
 */
function commitOptions(args: string[]): Commit | undefined {
  let i = 0;
  for (; (args[i] ?? "").startsWith("-"); i += 1) {
    if (GIT_VALUE_OPTIONS.has(args[i] ?? "")) i += 1;
  }
  if (args[i] !== "commit") return undefined;

  const messages: string[] = [];
  let signoff = false;
  for (i += 1; i < args.length; i += 1) {
    const arg = args[i] ?? "";
    if (arg === "--") break;
    if (COMMIT_LONG_VALUE_OPTIONS.has(arg)) i += 1;
    else if (arg === "--signoff") signoff = true;
    else if (arg === "--no-signoff") signoff = false;
    else if (arg === "--message") {
      i += 1;
      messages.push(args[i] ?? "");
    } else if (arg.startsWith("--message=")) messages.push(arg.slice("--message=".length));
    else if (/^-[^-]/.test(arg)) {
      for (let j = 1; j < arg.length; j += 1) {
        const option = arg[j] ?? "";
        if (option === "s") signoff = true;
        if (option === "S" || option === "u") break;
        if (!COMMIT_VALUE_OPTIONS.has(option)) continue;
        let value = arg.slice(j + 1);
        if (!value) {
          i += 1;
          value = args[i] ?? "";
        }
        if (option === "m") messages.push(value);
        break;
      }
    }
  }
  const message = messages.join("\n\n");
  return { message, signoff: signoff || signedOffTrailer(message) };
}

/**
 * Git reads trailers only from the last paragraph of a message, and only when that
 * paragraph is not the whole message. With a `Signed-off-by` line in it, git takes the
 * paragraph as trailers when at least a quarter of its lines are trailers. A line that
 * starts with a space continues the trailer above it.
 */
function signedOffTrailer(message: string): boolean {
  const paragraphs = message.trim().split(/\n[ \t]*\n/);
  if (paragraphs.length < 2) return false;
  const lines = (paragraphs.at(-1) ?? "").split("\n").filter((line) => !/^\s/.test(line));
  const trailers = lines.filter((line) => /^[A-Za-z0-9-]+:\s*\S/.test(line)).length;
  return lines.some((line) => /^Signed-off-by:\s*\S/.test(line)) && trailers * 4 >= lines.length;
}

/**
 * Collects each piece of prose that a `gh` command publishes, from whichever flag
 * carries it. A source that the gate cannot resolve goes into `unreadable` and becomes
 * a hard finding. A silent skip of an unknown source is a gate in name only.
 */
async function ghPayload(command: string): Promise<{ texts: string[]; unreadable: string[] }> {
  const { words, bodies } = tokenize(command);
  const texts: string[] = [];
  const unreadable: string[] = [];
  let nextHeredoc = 0;

  for (let i = 0; i < words.length; i += 1) {
    const word = words[i];
    if (!word) continue;
    const split = word.text.indexOf("=");
    const name = split > 0 ? word.text.slice(0, split) : word.text;
    const isText = TEXT_FLAGS.has(name);
    if (!isText && !FILE_FLAGS.has(name)) continue;

    // `--body=text` holds its value inline. `--body text` holds it in the next word.
    // An inline value inherits the mark of its word, because half of a word that the
    // shell expands cannot be separated from the other half.
    const value: Word | undefined =
      split > 0 ? { text: word.text.slice(split + 1), expands: word.expands, kind: "word" } : words[i + 1];

    if (!value) {
      unreadable.push(`${name} has no value`);
      continue;
    }
    if (isText) {
      if (value.expands) unreadable.push(`${name} holds a shell expansion`);
      else texts.push(value.text);
      continue;
    }
    if (value.text === "-") {
      const body = bodies[nextHeredoc];
      nextHeredoc += 1;
      if (!body) unreadable.push(`${name} reads standard input, and no heredoc supplies it`);
      else if (body.expands) unreadable.push(`${name} reads a heredoc that the shell expands`);
      else texts.push(body.text);
      continue;
    }
    if (value.expands) {
      unreadable.push(`${name} holds a shell expansion`);
      continue;
    }
    // The path resolves against the directory of the hook, which is not always the
    // directory of the command. A relative path that misses is reported, not skipped.
    const file = Bun.file(value.text);
    if (!(await file.exists())) {
      unreadable.push(`${name} names ${value.text}, which the gate cannot open`);
      continue;
    }
    texts.push(await file.text());
  }
  return { texts, unreadable };
}

/** The `gh` subcommands that publish prose. `--editor` and `--web` hand the text to a
 * person instead, and a person is outside the reach of a tool hook. */
const GH_TEXT_COMMAND = /\bgh\s+(pr|issue)\s+(create|edit|comment|review)\b/;

function ghSubject(kind: string, action: string): string {
  if (action === "comment") return "the comment";
  if (action === "review") return "the review";
  return kind === "issue" ? "the issue text" : "the pull request text";
}

function report(findings: Finding[], subject: string): string {
  const lines = [`Repository gate — ${subject}:`];
  for (const f of findings) {
    lines.push(`  [${f.severity}] ${f.rule}: "${f.quote}" — ${f.hint}`);
  }
  return lines.join("\n");
}

/**
 * The command entry point. It gives one checker to the hook, to a person, and to a CI
 * job, and it gives a `gh` body the one payload source that the gate always opens.
 *
 * Exit 0 for a clean file or a soft finding. Exit 1 for a hard finding.
 */
async function checkFile(path: string): Promise<number> {
  const where = path.replace(`${projectDir()}/`, "");
  if (OPENSPEC_PATH.test(path)) {
    console.log(`Repository gate — ${where}: outside the scope of STE.`);
    return 0;
  }
  const traps = await loadTraps();
  const source = await Bun.file(path).text();
  const findings = checkText(where, traps, MAX_WORDS_DESCRIPTIVE, markdownProse(source));
  if (findings.length === 0) {
    console.log(`Repository gate — ${where}: no finding.`);
    return 0;
  }
  console.log(report(findings, where));
  return findings.some((f) => f.severity === "hard") ? 1 : 0;
}

async function main() {
  // The command entry point answers before any read of standard input. With no hook to
  // close the stream, a read there waits on a terminal that never sends an end.
  const flag = process.argv[2] ?? "";
  if (flag === "--file" || flag.startsWith("--file=")) {
    const path = flag.startsWith("--file=") ? flag.slice("--file=".length) : process.argv[3];
    if (!path) {
      console.error("usage: ste-check.ts --file <path>");
      process.exit(2);
    }
    process.exit(await checkFile(path));
  }

  const input = JSON.parse((await Bun.stdin.text()) || "{}");
  const tool: string = input.tool_name ?? "";
  const event: string = input.hook_event_name ?? (input.tool_response ? "PostToolUse" : "PreToolUse");

  const traps = await loadTraps();

  let findings: Finding[] = [];
  let subject = "";
  let blocking = false;

  if (tool === "Bash") {
    const command: string = input.tool_input?.command ?? "";

    const found = commits(command);
    if (found.length > 0) {
      subject = "the commit";
      blocking = true;
      // No -m means an editor or a file supplies the message; there is nothing to read.
      // The sign-off is still visible in the command, so that check runs either way.
      for (const { message } of found) {
        if (!message) continue;
        for (const finding of checkText(subject, traps, MAX_WORDS_PROCEDURAL, markdownProse(message))) {
          findings.push(finding);
        }
        // The subject line carries the Conventional Commits form, thus only the
        // body takes the budget.
        const body = budgetFinding(
          subject,
          markdownProse(message.split("\n").slice(1).join("\n")),
          MAX_WORDS_COMMIT_BODY,
          `Write a maximum of ${MAX_WORDS_COMMIT_BODY} words in the body (CLAUDE.md, Commits)`,
        );
        if (body) findings.push(body);
      }
      if (found.some((commit) => !commit.signoff)) {
        findings.push({
          rule: "sign-off",
          severity: "hard",
          where: subject,
          quote: "no Signed-off-by trailer",
          hint: "Use the `-s` option of `git commit` (CLAUDE.md, Commits)",
        });
      }
    } else {
      const gh = GH_TEXT_COMMAND.exec(command);
      if (gh) {
        subject = ghSubject(gh[1] ?? "", gh[2] ?? "");
        // A description and a comment go to other people, and neither one comes back.
        // The commit surface denies for that reason, thus this surface denies too.
        blocking = true;
        const { texts, unreadable } = await ghPayload(command);
        if (texts.length > 0) {
          const blocks = markdownProse(texts.join("\n\n"));
          findings = checkText(subject, traps, MAX_WORDS_DESCRIPTIVE, blocks);
          // A checkbox line belongs to the template, thus it stays out of the budget.
          const budget = budgetFinding(
            subject,
            blocks.filter((b) => !CHECKBOX.test(b)),
            MAX_WORDS_GH_PROSE,
            `Write a maximum of ${MAX_WORDS_GH_PROSE} words (CLAUDE.md, "The shape of a pull request description")`,
          );
          if (budget) findings.push(budget);
        }
        for (const reason of unreadable) {
          findings.push({
            rule: "unreadable-payload",
            severity: "hard",
            where: subject,
            quote: reason,
            hint: "Write the text to a file. Then give `--body-file <absolute path>`",
          });
        }
      }
    }
  } else if (tool === "Write" || tool === "Edit" || tool === "MultiEdit") {
    const file: string = input.tool_input?.file_path ?? "";
    if (file.endsWith(".md") && !OPENSPEC_PATH.test(file)) {
      const source = await Bun.file(file).text();
      subject = file.replace(`${projectDir()}/`, "");
      findings = checkText(subject, traps, MAX_WORDS_DESCRIPTIVE, markdownProse(source));
    }
  }

  if (findings.length === 0) process.exit(0);

  const hard = findings.filter((f) => f.severity === "hard");
  if (blocking && hard.length > 0) {
    console.log(
      JSON.stringify({
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "deny",
          permissionDecisionReason: `${report(hard, subject)}\n\nCLAUDE.md gives these rules. Correct ${subject}, then run the command again.`,
        },
      }),
    );
    process.exit(0);
  }

  console.log(
    JSON.stringify({
      hookSpecificOutput: { hookEventName: event, additionalContext: report(findings, subject) },
      suppressOutput: true,
    }),
  );
  process.exit(0);
}

main().catch((err) => {
  const message = err instanceof Error ? err.message : String(err);
  // Under the command entry point a broken checker must fail loudly, because a CI job
  // that reads exit 0 would call the text clean.
  if (process.argv.includes("--file") || process.argv.some((a) => a.startsWith("--file="))) {
    console.error(`STE check did not run: ${message}`);
    process.exit(2);
  }
  // As a hook it must never stop work, but a silent one is a fake gate: say so.
  console.log(JSON.stringify({ systemMessage: `STE hook did not run: ${message}` }));
  process.exit(0);
});

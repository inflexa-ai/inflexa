/**
 * The command entry point of the STE gate (`ste-check.ts --file <path>`), which a
 * person and a CI job share with the hook. Run it from this directory
 * (`cd .claude/hooks && bun test`): the bunfig of the root refuses each test run
 * there.
 */

import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const HOOK = join(import.meta.dir, "ste-check.ts");
/** The word traps come from the CLAUDE.md of this root. */
const ROOT = join(import.meta.dir, "..", "..");

const dir = mkdtempSync(join(tmpdir(), "ste-check-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

/** Runs the gate on a markdown file that holds `text`. */
function check(name: string, text: string): { exitCode: number; stdout: string } {
  const path = join(dir, `${name}.md`);
  writeFileSync(path, text);
  const run = Bun.spawnSync([process.execPath, HOOK, "--file", path], {
    env: { ...process.env, CLAUDE_PROJECT_DIR: ROOT },
  });
  return { exitCode: run.exitCode, stdout: run.stdout.toString() };
}

/** Runs the gate as the PreToolUse hook of a Bash call, and gives the decision. */
function gate(command: string): { decision: string; reason: string } {
  const run = Bun.spawnSync([process.execPath, HOOK], {
    env: { ...process.env, CLAUDE_PROJECT_DIR: ROOT },
    stdin: Buffer.from(JSON.stringify({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command } })),
  });
  expect(run.exitCode).toBe(0);
  const stdout = run.stdout.toString().trim();
  if (!stdout) return { decision: "allow", reason: "" };
  const output = JSON.parse(stdout).hookSpecificOutput ?? {};
  return { decision: output.permissionDecision ?? "advice", reason: output.permissionDecisionReason ?? stdout };
}

describe("commit sign-off", () => {
  const signOffDenial = (command: string) => {
    const { decision, reason } = gate(command);
    return decision === "deny" && reason.includes("no Signed-off-by trailer");
  };

  test.each([
    ["a plain commit", 'git commit -m "Repair parser"'],
    ["an unsigned commit in a bash wrapper", `bash -lc 'git commit -m "Repair parser"'`],
    ["an unsigned commit in an sh wrapper", `sh -c 'git commit -m "Repair parser"'`],
    ["a wrapper with an option value", `bash -o pipefail -c 'git commit -m "Repair parser"'`],
    ["a global option before the subcommand", 'git -C repo commit -m "Repair parser"'],
    ["a git path", '/usr/bin/git commit -m "Repair parser"'],
    [
      "a commit after an assignment and prefix commands",
      'GIT_EDITOR=true env -u HOME sudo -u me git commit -m "Repair parser"',
    ],
    ["a commit in a subshell", '(cd repo && git commit -m "Repair parser")'],
    ["a commit in a command substitution", 'sha=$(git commit -m "Repair parser")'],
    ["a commit in backticks", 'echo "`git commit -m Repair`"'],
    ["a commit with an attached redirection", 'git commit>/dev/null -m "Repair parser"'],
    ["a commit after a heredoc opener", "cat <<'EOF' > notes.md && git commit -m \"Repair parser\"\nText\nEOF"],
    ["flag text inside the message", 'git commit -m "Use -s to sign off"'],
    ["a flag of a later command", 'git commit -m "Repair parser" && ls -s'],
    ["a second commit without a sign-off", 'git commit -s -m "Repair parser" && git commit -m "Repair lexer"'],
    ["a sign-off that a later option cancels", 'git commit -s --no-signoff -m "Repair parser"'],
    ["a GPG key in a cluster", 'git commit -Sskey -m "Repair parser"'],
    ["a long option operand that looks like a flag", 'git commit --template -s -m "Repair parser"'],
    ["a file operand that looks like a flag", "git commit --file -s"],
    ["an unsigned commit in an array substitution", "out=($(git commit -m x))"],
    ["a commit after a long sudo option", 'sudo --user me git commit -m "Repair parser"'],
    ["a nesting deeper than the gate reads", `${"echo $(".repeat(20000)}git commit -m x${")".repeat(20000)}`],
    [
      "a trailer line outside the last paragraph",
      'git commit -m "Repair parser" -m "Signed-off-by: A <a@example.com>" -m "More text."',
    ],
  ])("denies %s", (_name, command) => {
    expect(signOffDenial(command)).toBe(true);
  });

  test.each([
    ["a signed commit", 'git commit -s -m "Repair parser"'],
    ["a sign-off in a cluster", 'git commit -sm "Repair parser"'],
    ["a sign-off trailer in the last paragraph", 'git commit -m "Repair parser" -m "Signed-off-by: A <a@example.com>"'],
    ["a signed commit in a bash wrapper", `bash -lc 'git commit -s -m "Repair parser"'`],
    ["a signed commit in a wrapper with escaped quotes", `sh -c "git commit --signoff -m \\"Repair parser\\""`],
    ["a signed commit on a continued line", 'git commit \\\n  -s -m "Repair parser"'],
    ["a heredoc that quotes a signed commit", "cat > body.md <<'EOF'\n- [x] Each commit has a sign-off (`git commit -s`).\nEOF"],
    ["a heredoc with a redirect after the opener", "cat <<'EOF' > body.md\n- [ ] Each git commit has a sign-off\nEOF"],
    ["a Python heredoc that quotes a commit", "python3 - <<'EOF'\nprint('git commit -s')\nEOF"],
    ["a quoted heredoc that holds a substitution", "cat <<'EOF'\n$(git commit -m x)\nEOF"],
    ["an escaped digit before a redirection", "git commit -m \\2>/dev/null -s"],
    ["two heredocs on one line", "cat <<'A' <<'B'\nfirst\nA\ngit commit -m text\nB"],
    ["a quoted argument that mentions a commit", 'echo "run git commit -s"'],
    ["quoted words that spell a commit", "printf '%s\\n' 'git' 'commit'"],
    ["a wrapper name as an argument", "echo bash -c 'git commit'"],
    ["a command lookup", "command -v git commit"],
    ["GitHub text that mentions a commit", 'gh pr create --title "Repair parser" --body "Run git commit with a sign-off."'],
    ["many signed commits in one wrapper", `bash -c '${"git commit -s -m x; ".repeat(150000)}'`],
  ])("accepts %s", (_name, command) => {
    expect(gate(command).decision).toBe("allow");
  });
});

describe("quoted text", () => {
  test("the gate reports a contraction and a word trap in prose", () => {
    const result = check("prose", "Don't utilize the cache.\n");

    expect(result.stdout).toContain('[hard] contraction: "Don\'t"');
    expect(result.stdout).toContain('[hard] word-trap: "utilize"');
    expect(result.exitCode).toBe(1);
  });

  test("the gate skips text in straight double quotes", () => {
    const result = check("straight", 'The log shows "Don\'t utilize the cache".\n');

    expect(result.stdout).toContain("no finding");
    expect(result.exitCode).toBe(0);
  });

  test("the gate skips text in curly double quotes", () => {
    const result = check("curly", "The log shows “Don't utilize the cache”.\n");

    expect(result.stdout).toContain("no finding");
    expect(result.exitCode).toBe(0);
  });

  test("the gate skips a markdown blockquote", () => {
    const result = check("blockquote", "The log shows this line:\n\n> Don't utilize the cache.\n");

    expect(result.stdout).toContain("no finding");
    expect(result.exitCode).toBe(0);
  });
});

describe("sentence split", () => {
  // Each sentence is under the cap of 25 words, and the two together are over it.
  const first = "The first sentence of this paragraph gives a fact and then it cites a source";
  const second = "The second sentence of this paragraph gives a fact and it cites no source.";

  test("a citation before the period ends the sentence", () => {
    const result = check("citation", `${first} [20]. ${second}\n`);

    expect(result.stdout).toContain("no finding");
    expect(result.exitCode).toBe(0);
  });

  test("the cap applies to one sentence with no split", () => {
    const result = check("joined", `${first} and ${second}\n`);

    expect(result.stdout).toContain('[hard] sentence-length: "30 words:');
    expect(result.exitCode).toBe(1);
  });
});

describe("scope", () => {
  test("the gate skips a file under openspec/", () => {
    mkdirSync(join(dir, "openspec"), { recursive: true });
    const result = check("openspec/spec", "Don't utilize the cache.\n");

    expect(result.stdout).toContain("outside the scope of STE");
    expect(result.exitCode).toBe(0);
  });
});

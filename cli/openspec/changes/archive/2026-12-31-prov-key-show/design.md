# Design

## Context

`signing.ts` owns the file `prov_key.json`. PR #1140 made its reader strict: only `ENOENT` means "no key", and a damaged file is refused and kept. The kernel owns `publicKeySchema` and `keyIdOf`.

## Goals / Non-Goals

**Goals:**

- One read path for the key file, with a bound and with the key rules of the log.
- A command that shows which key this machine signs with.

**Non-Goals:**

- `prov key init` and `prov key trust` (out of scope for this change). A bind of the key into the log (inflexa#1108, inflexa#1110).
- A promise of no network access: only `prov verify-file` makes it. A change of the first write of the key.

## Decisions

1. **The schema of the stored pair uses `publicKeySchema`.** `readKeypair` stays the one read path. A check only in `prov key show` would let the recorder sign with a key that the log cannot name. Members such as `key_ops` in the file are ignored: `publicKeySchema` drops them.
2. **The imported pair carries its public JWK.** `loadPublicJwk` returns it. The command derives the id with `keyIdOf` (M9 of `prov-verify-bundle` put it into `signing.ts`, but only the command uses it) and stores no id: a stored id can disagree with the key.
3. **The bounded reader of `verify_file.ts` moves to `lib/fs.ts`, and the key reader uses it.** `readRegularFileBounded` opens with no wait, examines the open file, bounds the size, reads to the end, and names the reason of a refusal. It follows a link, because the key file can be a link of the person (a folder of dotfiles).
4. **An absent key is an error of the command (exit 1, stderr).** The command has nothing to show, and a script must not read an empty result as an id. The text says that Inflexa makes the key when it records provenance.
5. **The action is in `verify.ts`**, beside the other standalone actions of `prov`. `auto` with `safeFlags: ["json"]`, because `--json` changes only the output.

## Risks / Trade-offs

- [A person edited `prov_key.json`, and its `x` has padding] → The key was accepted and is now refused. The file stays, and the message names the file but not the field. No version of Inflexa wrote such a file. The log would refuse each entry of such a key.

## Responsibility map

| Id | Rule | Enforced at | Test | Findings |
| --- | --- | --- | --- | --- |
| K1 | The public key of the file goes through `publicKeySchema`: a second text of `x`, a key of small order (the kernel tests it), another key type, and a file with a byte that is not UTF-8 are `keypair_corrupt`, for each caller. A member that the schema does not name is ignored | `cli/src/modules/prov/signing.ts:44`, `cli/src/modules/prov/signing.ts:123` | `signing.test.ts` | P2-K5, VF-175 |
| K2 | A key file has at most 64 KiB (the reader takes one byte more, to find a file that grows), and a FIFO or a folder is refused with no wait. The read buffers hold at most that, also when each read is short, and the result is one more copy. No test covers a file that grows between the look at its size and the read | `cli/src/modules/prov/signing.ts:121`, `cli/src/lib/fs.ts:75`, `cli/src/lib/fs.ts:109` | `signing.test.ts`, `fs.test.ts` | P2-K9, P2-T2, P2-K25, P2-K27, VF-171, VF-174, VF-176 |
| K3 | A refused file keeps its bytes, and only a name that is not there means "no key": a link that leads nowhere is refused. The limit: a config folder that is itself such a link reads as "no key", and then the first write fails (`keypair_generation_failed`), thus no key is lost, and the provenance is not saved until the folder is back | `cli/src/modules/prov/signing.ts:94` | `signing.test.ts` | P2-K6, P2-K14, P2-K17 |
| K8 | A good key file is never refused: the form of a released version (with `alg`, `key_ops`, and `ext`) loads and stays as it is, and the read goes to the end of the file | `cli/src/modules/prov/signing.ts:44`, `cli/src/lib/fs.ts:61` | `signing.test.ts`, `fs.test.ts` | VF-168, P2-K1, P2-K2 |
| K9 | A refusal gives its reason (a code of the system, not a regular file, or too large), and no path in a text for a person has a control character. The JSON gives the exact path, because a program reads it | `cli/src/modules/prov/signing.ts:94`, `cli/src/modules/prov/signing.ts:135`, `cli/src/modules/prov/verify.ts:162`, `cli/src/modules/prov/verify.ts:169` | `signing.test.ts`, `verify.test.ts` | VF-170, VF-173, P2-K4, P2-K7, P2-K23, P2-T1, P2-T3, P2-T5 |
| K4 | `prov key show` never makes or changes the key file, also when it is absent or damaged | `cli/src/modules/prov/verify.ts:155` (it reads only through `loadPublicJwk`) | `verify.test.ts` | — |
| K5 | `prov key show` never prints `d`, as text or as JSON, on stdout or on stderr | `cli/src/modules/prov/verify.ts:166` | `verify.test.ts` | — |
| K6 | The id is `keyIdOf` of the key that signs | `cli/src/modules/prov/verify.ts:164` | `verify.test.ts` | — |
| K7 | The command needs no server and no approval | `cli/src/cli/index.ts:1461` | `agent_policy_tree.test.ts` | — |

**Access.** The one reader is the user of the machine, or an agent of that user through `run_inflexa`. The output holds the public key and a path. No other actor gets the file.

**Copies.** `cached` in `signing.ts` holds the imported pair and its public JWK. Key: the process. Writer: `readKeypair` and `loadOrGenerateKeypair`. It has no invalidation, by the rule "a process that holds the good key signs on". `prov key show` is a new process, thus it reads the file each time.

**Concurrency.** `prov key show` beside a first start: it finds no file, or the complete file, because a link gives the file its name. Two shows: two reads.

**Questions for the user.** None.

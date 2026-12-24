# Design

## Context

The mapping of an event to its statements is format. A log refuses a second delta for one event, thus a repair after the first entry needs a new fold. No log has an entry today, and the documents of the CLI are the only stored output of these rules.

Two readers use `inflexa:args`: the summary of a run in the CLI shows it to a person, and the PHI audit looks for a label and its value in it.

## Goals / Non-Goals

**Goals:**

- Two different facts never give one record.
- The kernel has no field for personal data of an actor.
- Each stored document of an earlier kernel stays readable, with the same lineage.

**Non-Goals:**

- The identity of a call, a script, and a download, the version and the ranges of a read, and new events. They are additions, and they come in the next change.
- The recorder.
- A migration of a stored document. Its text is signed.

## Decisions

### The arguments are shell text, and not JSON text

`["--mrn", "12345"]` was measured with the audit of today:

| Text | `--mrn 12345` | `--dob 1980-01-02` | `--phone 5551234567` |
| --- | --- | --- | --- |
| Joined with a space (today) | found | found | found |
| JSON | not found | not found | not found |
| Shell | found | found | found |

- JSON text puts `","` between a label and its value. Thus the audit passes a document that it refuses today, with no sign of it.
- Shell text keeps the bytes of today for a plain vector. A recovery that sends a command again across the upgrade gives the same record, and the CLI shows the same line.
- A list of values is not correct, because a PROV attribute holds a set: `tsprov` drops a repeated value from the delta, thus `x a a` and `x a` give one record. When two entries of one command have two different lists, the fold gives their sorted union.
- An element is plain when it is not empty and has only the characters `A-Z a-z 0-9 _ @ % + = : , . / -`. Each other element is in single quotes, and a single quote in it is `'\''`. The mapping is injective, thus two vectors never give one text.
- `inflexa:args` keeps its name. An old text with a quote or a space stays ambiguous, because its writer lost the fact.

The audit runs each rule on the text, on the elements with one space between them, and on each element alone. The second form is the text of today. The first one stays, because an old text can hold a quote of its own. The third one is for a pattern of the caller that names a whole value, for example `^[0-9]{6}$`.

### The derivation holds the source

`inflexa:deriv-source-{fileDigest}-{digest(sourceKey)}`. `sourceKey` is the QName of the source. For a repository it is the QName of the commit, `|`, and the path in the repository, because the derivation carries that path as an attribute. Thus two derivations with one id never differ.

A document of the CLI can hold the old id for a file, and a later read of that file adds the new id. The two say the same fact. Thus the lineage model gives one `derived` edge for two derivations with the same ends, with the id of the last one. No document of today has two such derivations with a difference that an edge shows.

The digest of a source joins its fields with `|`. Thus the name `a|b` with the version `c` gave the entity of the name `a` with the version `b|c`. Each field before the last one now gets a `\` before its own `|` and `\`. The QName of each source with no such character stays, thus no source of a stored document gets a new name. An error for a `|` was the alternative, but it loses the event of the whole download.

### Two persons never have one agent

The QName of a person replaced each character outside `[A-Za-z0-9_-]` with `_`. Thus `auth0|a.b` and `auth0_a_b` gave byte-equal deltas. An id with such a character now also gets its digest: `auth0_a_b-{digest}`.

- An id with safe characters only keeps its QName. The CLI gives only such ids.
- An error for such an id was the alternative. The form of the ids is a fact of the identity provider of the host, thus an error can lose each event of a person.
- The digest alone was also possible, but then the audit cannot find an email that a host gives as the id by mistake.

### The old forms stay only where a stored document has them

- The lineage model, the audit, and the de-identification keep the input nodes, `inflexa:email`, and the old action types. A signed document of a user holds them.
- The golden document of the kernel 0.12.0 moves to `stored-document-0.12.0.json`. The tests of the readers use it, thus they test real stored bytes and not a document that the new kernel cannot make.
- The old cases of `fold.json` stay, because a published case does not change. Two new cases hold the deltas of this kernel.

## The rules of this change

| Rule | Place | Test |
| --- | --- | --- |
| P1. The `user` actor has exactly `kind` and `id`, and no delta has an email | `src/types.ts` | A type test on the keys. The agent of a person in each delta of the corpus has `prov:type` only |
| P2. Two argument vectors never give one text | `src/shell_text.ts` | `x "A B"` and `x A B`, an empty element, a quote, a line break, each ASCII character against the plain set, and a real shell that gives the vector back |
| P2b. The encoding hides nothing from the audit | `src/phi_audit.ts` | `--mrn 12345`, `--phone '+1 555 123 4567'`, a pattern with a quote, and a pattern for a whole value |
| P3. Two sources of one file give two derivations, and one source gives one | `appendDownloadSource` in `src/document.ts` | One file with two URLs, one file with two paths of one commit, a download and a read of one source |
| P3b. One source under the old and the new id is one edge, with the new id | `modelOf` in `src/lineage.ts` | A read of a downloaded file after a load of the document of the kernel 0.12.0 |
| P3c. Two relations of another kind with the same ends stay two edges | `modelOf` in `src/lineage.ts` | Two attributions with two ids |
| P4. Two sources never give one entity | `digestField` in `src/document.ts` | A `\|` and a `\` in a field of a dataset, a GEO record, and a repository |
| P5. Two persons never have one agent | `appendAgent` in `src/document.ts` | `auth0\|a.b`, `auth0_a_b`, `auth0\|a_b`, and `auth0\|a\|b` |
| P6. An old document gives the same lineage | `src/lineage.ts` | The stored documents of tsprov 0.6.0 and of the kernel 0.12.0 give the lineage model that tsprov 0.6.0 gave |

## Risks / Trade-offs

- [A host reads `inflexa:args` as a list with spaces] → It was never correct for an element with a space. The PR names the change.
- [An old CLI writes a document that a new CLI continues] → The records merge for a plain vector. For another vector, a command that a recovery sends again gets the two texts. Nothing in such a document tells which form a text has, and `SPEC.md` says it.
- [A host with an id outside `[A-Za-z0-9_-]` continues an old document] → The person gets a second agent in that document. Each document that starts after the change has one.
- [A caller gives the audit an anchored pattern] → The pattern now also matches one argument. Thus `^[0-9]{6}$` finds `--seed 123456`, also in a stored document that passed before.

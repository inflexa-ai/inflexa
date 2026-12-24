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

- The version and the ranges of a read, and new events. They are additions, and they come in the next change.
- The key of a command, a call, a script, and a download. Two commands of one step with one set of outputs still give one activity with two texts, and two calls with one id in two turns give one activity. That is a repair, and it comes in the next change, before the first log entry.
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

### An ambiguous source is refused

The digest of a source joins its fields with `|`, and an absent field is the empty text. Thus the name `a|b` with the version `c` gave the entity of the name `a` with the version `b|c`, and a dataset with an empty name gave the entity of its URL. The kernel now refuses a download with a field before the last one that is empty or holds a `|`.

- Each stored source keeps its QName. An encoding of the `|` gives a stored source with a `|` a second name, thus a read of its file gives two edges.
- No producer makes such a field: the harness checks the accession of a Series, its catalog holds the names of the datasets, and the host is a constant. Thus the refusal loses no event of today. A log gets no part of a refused event, because `applyProvEventDelta` uses a document of its own. A live document can keep a part of it, and `SPEC.md` says so.

### Two persons never have one agent

The QName of a person replaced each character outside `[A-Za-z0-9_-]` with `_`. Thus `auth0|a.b` and `auth0_a_b` gave byte-equal deltas. An id with such a character now also gets a dot and its digest: `auth0_a_b.{digest}`.

- An id with safe characters only keeps its QName. The CLI gives only such ids.
- A safe id has no dot, thus the literal id `auth0_a_b-{digest}` of another person cannot be equal to this name. With a `-` in place of the dot, it can.
- The audit cuts the digest at the dot, and it reads the id with the rule of the kernel 0.12.0. Thus its own rules accept each opaque id that they accepted before. A pattern of a caller also reads the digest.
- An error for such an id was the alternative. The form of the ids is a fact of the identity provider of the host, thus an error can lose each event of a person.
- The digest alone was also possible, but then the audit cannot find an email that a host gives as the id by mistake.

### The other names hold under a condition

A file, a step, and a call also join fields. Their names stay, because the stored documents hold them, and `SPEC.md` names the condition of each one (P7 to P9). A search over each combination of some short texts is a test of the kernel, and a new name gets a part in it.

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
| P4. Two sources never give one entity. A field before the last one is not empty and has no `\|` | `sourceField` in `src/document.ts` | `names.test.ts`: each combination of some short texts, with an injective digest. An empty text and a `\|` in each field |
| P5. Two persons never have one agent | `appendAgent` in `src/document.ts` | `names.test.ts`: the same texts, and each id that is equal to the name of another person |
| P5b. The audit reads the id of a person without the digest | `personForms` in `src/phi_audit.ts` | `acme_site_uk-12` passes. A pattern of the caller with `^` and `$` finds the id. An email as the id |
| P6. An old document gives the same lineage | `src/lineage.ts` | The stored documents of tsprov 0.6.0 and of the kernel 0.12.0 give the lineage model that tsprov 0.6.0 gave |
| P7. Two files never give one entity: a hash has no `\|` | The host: a hash is `sha256:{hex}`, or `version:{version}` with the text of the host. No code refuses a `\|` in a version. The next change gives the log another identity | `names.test.ts`: a `\|` in the path |
| P8. Two steps never give one activity: a run id is a UUID | The harness: the launch makes the run id. The recorder refuses another one (a later change) | `names.test.ts`: each text as the step id |
| P9. Two calls never give one activity: a thread id has no `\|` | The harness: it refuses such a thread id in the scope. The next change gives a call its own key | `names.test.ts`: each text as the call id |
| P10. The program is one agent for all its versions | A limit that stays. Each log entry holds the version of its own event | None |

A command, a script, a download, and each relation have a name that holds the names or the ids above. The next change gives them a new key and a part in the search.

## Risks / Trade-offs

- [A host reads `inflexa:args` as a list with spaces] → It was never correct for an element with a space. The PR names the change.
- [An old CLI writes a document that a new CLI continues] → The records merge for a plain vector. For another vector, a command that a recovery sends again gets the two texts. Nothing in such a document tells which form a text has, and `SPEC.md` says it.
- [A host with an id outside `[A-Za-z0-9_-]` continues an old document] → The person gets a second agent in that document. Each document that starts after the change has one.
- [A caller gives the audit an anchored pattern] → The pattern now also matches one argument. Thus `^[0-9]{6}$` finds `--seed 123456`, also in a stored document that passed before.

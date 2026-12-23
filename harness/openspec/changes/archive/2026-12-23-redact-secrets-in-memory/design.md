# Design

## Context

`createPostgresMemory` has one write function. The tool `remember`, the observer, and the end of a run call it. `redactSecrets` finds a key by its prefix and its characters, thus one space inside a key hides it. Scientific text has many short names with digits and capitals (`DESeq2`, `GRCh38`), and sequences in blocks. A rule that only deletes spaces would mark them.

## Decisions

1. **The memory removes secrets in its write function, before the row and the embedding.** A caller cannot forget it. The title and the text go through it. A link target and the step of a finding do not, because a changed value breaks the link. In a chat, the store accepts only a target that exists. The synthesis of a run accepts only a step of its input and a file of the run, before it is stored (`checkSynthesis`). Thus a target is a name that the system has already, and no free text.
2. **A split key is found by its shape.** The scan reads the visible characters, and it notes the gaps between them. From a known prefix it takes the pieces until the least length of the format. The text is a key when at least 40 % of the neighbors inside the pieces change between a small letter, a capital, and a digit. A random key changes at about 60 %. Words and gene names stay below 40 %. A pair of characters over a gap does not count. After the least length, normal text can come. Thus a next piece goes with the key only when it is long and changes often, or when it has the size of the groups before it. Groups that look like words go only when two groups that do not come after them. The loss of normal text is worse than a short rest of a key, which is useless without its start.
3. **An AWS key has one alphabet of capitals and digits, thus it has its own rule:** 16 characters after `AKIA` that end at a gap, with at least one digit. The blocks of a protein sequence have no digit. A split AWS key with no digit stays (about 3.6 % of the keys).
4. **The split form is its own function, `redactSplitSecrets`.** `redactSecrets` also refuses an identity field of a reference, and it cleans each line of a tool. A rule about shape does not belong there.
5. **A `Bearer` value is a token when it has a digit and 8 characters, or 20 characters.** A bearer of a mutation is normal text in genetics. A split token needs 16 characters, and its first piece is no ordinary word, because a list of gene names after `bearer` has the form of a shorter one. The case of the word does not matter.
6. **A connection string is matched over the visible characters, with one space for each gap.** Thus a hidden character does not hide it. The spec of `memory-module` lists the recognized forms and what is a port. A form that is not on that list is a limit, and it gets no pattern of its own.
7. **No change of the stored entries.** The log is append-only, and nobody asked for a rewrite.

## Measurement

3,000 random keys of each format, split by one gap, in groups of 4, and in groups of 10, with a space, a line end, U+200B, U+2800, U+1D159, and U+00A0. Less than 1 % of the keys of a format stay, and about 3.6 % of the AWS keys (decision 3). Of a found key, 0 to 5 % of the characters stay on average after one split, and 0 to 9 % in groups. In 36.7 million characters of the skills, the specs, and the source, the rule marks only sample secrets of tests and two templates of a connection string in the source. The cost grows with the length of the text and not with its square: each start reads a bounded count of characters.

## Risks / Trade-offs

- [A password with a space in a connection string looks like normal text] → the rule takes at most three gaps before the `@`, or a quoted password. `redis://cache:6379 bob@lab.org` counts as a password, and `redis://u:12345/x y@h` counts as a port and a database.
- [A secret with no known prefix stays] → the same limit as `redactSecrets`.
- [The end of a key in groups can look like a word] → a last group of letters of one case can stay, because the next word of the text has the same form.
- [A split `Bearer` token of small letters only stays] → its pieces are words.

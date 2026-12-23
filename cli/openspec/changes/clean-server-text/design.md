# Design

## Context

Each answer of the local server passes one function of the client, `parseJson` in `src/client/api.ts`: the body of a success, the body of an error, and each frame of a stream. The screens and the commands get their data only there.

## Decisions

**One filter in `parseJson`, not one at each render.** The run detail alone draws more than ten texts of a model or of a step. A filter at each of them is a rule that the next screen forgets.

**The rule is the one of a project name (`isRemovedCodePoint`), for a text of more than one line.** The control characters and the bidi control characters go, and the line break and the tab stay. A bidi override shows a file name in a false order. `visibleText` also removes each other format character. That is right for a version or a model id, and wrong here: a zero-width joiner is a part of an emoji and of a Persian word. The other format characters stay with it. A terminal does not act on them, and some are visible, for example the Arabic number sign.

**A carriage return and the two Unicode separators become a line break.** A program writes its progress with a carriage return, and without a break the words join.

**The rest of a sequence stays as text.** `Bun.stripANSI` removes a whole sequence, but a sequence with no end then takes all the text after it, and a name could hide text that way.

**The names of the properties are cleaned too.** A record can have a step id or a path as its key, and the same value can be a text in the same answer. The two must stay equal. When two names become equal, the client refuses the answer, because it cannot keep both values.

**The walk has its own stack and changes the parsed value in place.** `JSON.parse` reads a depth at which a recursion overflows. A walk in place makes no copy of a clean answer.

## Risks

- A path or an id that holds a removed character does not open from a client, because the client sends back the clean text. The server answers that it does not exist. If a second file has the clean name, the client opens that file. A project source cannot hold such a path (`breaksPathRule`). The file of a skill or of a template can, because the server does not refuse its name.
- The `--json` output of a command, and the text of an agent, a skill, or a template file, are clean too: a file with `CR LF` shows with `LF`. The client writes none of these texts to a disk, and the server verifies a signature on its own data.
- A place that shows one row still needs `visibleRow`, because line breaks stay.
- The walk costs time on each answer. Measured for a whole `request`, against `JSON.parse` alone: 0.6 ms and 0.1 ms for 0.2 MB, 5 ms and 2 ms for 2.1 MB, 55 ms and 13 ms for 21.6 MB.

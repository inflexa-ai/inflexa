# Design

## Context

`inflexa gui` first shipped in v0.24.2. `inflexa upgrade` exists in 0.24.0. It reads the newest release with a 3 s timeout, replaces an install.sh copy, and only prints the command for Homebrew (`brew upgrade inflexa`) or npm (cli/src/modules/update/channel.ts).

## Decisions

### The check runs only after a failed gui

A normal open runs `inflexa gui` and nothing else. Only a failed `gui` leads to the check. Thus a current install pays nothing, and the app needs no version compare.

### The check reads the command list of the help

`inflexa --help` lists each command at the start of a line with an indent of two spaces. In 0.24.0 the list is under "Commands:". In 0.27.0 it is under group headings ("Analyses:" and others), measured with the release binary. Thus the app looks for a line that starts with `  gui ` and reads no heading. The error text of an unknown command ("too many arguments ...") comes from the argument parser and can change with a new version of the parser, and an error text does not separate "no such command" from a failure of `gui` itself. An unreadable help counts as "has gui", so that only a readable help without `gui` leads to an upgrade.

### The app runs the upgrade once, and no package manager

`inflexa upgrade` decides by the channel of the install. The app ignores its exit status and runs `gui` again. A `brew` call from a GUI app is slow, needs the PATH of Homebrew, and decides for the person. Thus the dialog shows the output of the upgrade, which names the command. A run with Homebrew inflexa 0.24.0 showed that the app ran the upgrade, the error of `gui`, and `brew upgrade inflexa`. The message says "This Inflexa had no gui command. The app ran inflexa upgrade, but Inflexa could not open Inflexa Pro:", which stays true also when the upgrade added `gui` and `gui` failed for another reason.

### Escape sequences

The prompts library of inflexa writes colors and cursor moves also when stdout is a file. The dialog text drops each CSI sequence (ESC, `[`, parameter bytes, a final byte in 0x40–0x7E) and each other escape (ESC and one printable character). The escapes go before the cut of the final newlines and of the last 20 lines, because the prompts library ends its output with an escape after the last newline. A spinner redraws its line with ESC [ G or a lone "\r". Each of them drops the text after the last newline, as a terminal shows it, so that only the last frame stays.

## Risks / Trade-offs

- A failed `gui` of a current install costs one more process, `inflexa --help`.
- An upgrade of an old install.sh copy needs the network. Offline, the upgrade fails, and the dialog shows its output.

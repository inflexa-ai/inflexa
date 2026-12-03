# Design

## Context

`inflexa gui` (`src/client/commands/gui.ts`) starts the server if none answers, prints the sign-in link, opens the browser, and exits. The server runs detached. Thus the app can exit after `inflexa gui` exits.

An app that Finder opens gets `PATH=/usr/bin:/bin:/usr/sbin:/sbin`. The server finds `docker` and `podman` with `Bun.which` (`src/lib/container.ts`), thus a server that the app starts with that `PATH` finds no container runtime of Docker Desktop (`/usr/local/bin`) or of Homebrew.

## Goals / Non-Goals

**Goals:**
- One click opens Inflexa Pro, also on a Mac without `inflexa`.
- A failure shows its cause to a person who does not use a terminal.

**Non-Goals:**
- Windows and Linux launchers. Signing and notarization.
- A live log of the install.

## Decisions

- **The app is a bash script and an `Info.plist`.** `Contents/MacOS/inflexa-pro` is `CFBundleExecutable`. The dialogs use `osascript`, which every Mac has. An AppleScript applet would need `osacompile` and a binary file in the repository.
- **One `PATH` finds inflexa and serves the server.** The script sets `PATH=$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:$PATH` and uses `command -v inflexa`. The order is the order of the issue. `inflexa gui` and the server that it starts inherit the same `PATH`, thus the server finds `docker`.
- **The app runs its own copy of `install.sh`.** The release copies the `install.sh` of the release commit into `Contents/Resources/`. The app does not download a script at run time. `install.sh` itself gets the binary of the latest release and checks it against `SHA256SUMS`. A download of a script from `main` at run time is the other choice, but then the app runs text that the release did not ship.
- **The progress window is a dialog with one button, Hide.** The script starts the dialog in the background at the start, and closes it when `inflexa gui` ends or before an error dialog. `inflexa gui` can wait some seconds for the server, thus the window stays open for that step too. Hide closes only the window. The issue asks for no Cancel, and a Cancel needs a poll loop and a stop of the process tree of `install.sh`. After Hide, bash reaps the dialog, thus the script sends the kill only to a pid that `jobs -pr` shows as running. A live log needs a Cocoa window, which a shell script cannot make in a small size.
- **The error text goes to `osascript` as an argument.** `on run argv` reads it as data, thus a quote in the output cannot change the script. The dialog shows the last 20 lines, because a dialog does not scroll. The text is also cut to the last 4 KiB, because an argument near the argv limit stops the exec of `osascript`. `iconv -c` drops the bytes that are not UTF-8, because `osascript` refuses such an argument with error -1700.
- **The test sources the script.** The script calls `main` only when bash executes it, not when a test sources it. The test replaces the dialog functions and the list of folders, and runs `main`. The production script has no test variable.
- **The release ships a DMG.** A person on macOS expects to open a DMG and drag the app to Applications, thus the volume holds the app and a link to `/Applications`. `hdiutil` exists only on macOS, thus a job on `macos-latest` builds the DMG, and the release job on Linux downloads it as an artifact. The repository is public, thus the GitHub-hosted macOS runner costs nothing. A Linux tool for DMG files is not in the runner image and would be a new dependency.
- **The DMG is in `SHA256SUMS` and the provenance attestation.** The app is not signed, thus the checksum and `gh attestation verify` are the only proof of its origin. Each reader of `SHA256SUMS` in the repository looks up a name, thus a new line is safe.
- **The test is in `src/client/commands/test/`.** `cli/tsconfig.json` includes only `src/` and `scripts/`, and the type-aware lint covers all of `cli/`. Thus a test file beside the launcher fails the lint. The launcher is the macOS entry to `inflexa gui`, thus its test is beside `gui.test.ts`.

## Risks / Trade-offs

- [Gatekeeper blocks the app at the first open] → The download page tells the person to use Open Anyway (decision 18 of nexus#263).
- [The person has the container runtime in a folder that is not in the list, for example `~/.docker/bin`, `/opt/podman/bin` (the podman installer adds it only through `/etc/paths.d`), `~/.orbstack/bin`, or `~/.rd/bin`] → `inflexa gui` starts the server and exits 0 before the boot needs the runtime. Thus the app shows no dialog. The boot state in Inflexa Pro shows the failure, and the server log records it.
- [The browser does not open] → This occurs when the browser setting is `never`, or when `open` starts but cannot show the page. `inflexa gui` writes the sign-in link, and a hint when the setting is `never`. Then it exits 0. The app shows no dialog, and the link is only in the log, which the app deletes.
- [The installed `inflexa` is older than `inflexa gui` or than Inflexa Pro at `/gui/`] → The app runs it as it is. An old `inflexa` without `gui` fails, and the dialog shows its output. The app does not update `inflexa`.

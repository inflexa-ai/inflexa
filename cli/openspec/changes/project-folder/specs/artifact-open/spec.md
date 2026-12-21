## MODIFIED Requirements

### Requirement: One shared external-opener helper

The CLI MUST give one shared helper that opens a document or a URL in the default application of the OS, and one shared helper that reveals an item in the file manager. Each folder opener of the CLI MUST use the reveal: the folder reveal of the local server, `inflexa open`, the palette command "Open output folder", and the key `o` of the file picker. The open helper MUST accept only an absolute path or a URL whose scheme is `http:` or `https:`, MUST refuse a target that holds U+0000 or a path that is a folder at its `stat`, and MUST give `open_failed` for each refused target, because the handler of another scheme (`file:`, `ms-msdt:`, `search-ms:`) is not a browser, and a NUL cuts the wide string of Windows. The reveal shares the argv of each platform below, and it takes a folder. Neither helper MUST pass a target through a shell. The open of each platform:

- darwin: the argv `open <target>`
- linux: the argv `xdg-open <target>`
- win32: `ShellExecuteW` of `shell32.dll` with the verb `open`, through `bun:ffi`, for a path and for a URL. The helper MUST NOT run `cmd /c start`, because `cmd` reads `&`, `|`, `^`, and `%` in a path as commands. `ShellExecuteW` returns only after the shell started the handler, thus the helper MUST make the call in a worker thread, after `CoInitializeEx`, and never on the thread of the TUI. When the symbol does not load, the helper MUST give `open_failed`.
- WSL: the argv `explorer.exe` with the path that `wslpath -w` translates, or with the URL. The helper MUST NOT run `wslview`, because it gives its argument to PowerShell.

A reveal shows an item and runs nothing. On darwin, it MUST be the argv `open -R <item>`. On Linux, it MUST open the pinned folder of the item with the open above, because Linux has no reveal of an item with no new dependency. On win32 and WSL, `explorer /select,` reads the path after the decision, thus a swapped folder moves the selection, and a `,` of a base name breaks its parser. Explorer also reads the entries of the folder that it shows, and fetches the icon that a `.url`, `.lnk`, or `.scf` file names, also from `\\host\share`. Thus on win32 and WSL, each reveal MUST show the path of the item in the notice and open nothing: the client cannot tell each folder that an agent writes (the workspace root, which `write_file` of the conversation agent reaches, a step folder, the download folder that `download` writes) from another folder. In the workspace of an analysis, the tree that an agent writes, the pinned folder of a path is the step folder `runs/{runId}/{stepId}` at or above it, else the workspace root. Each is inside the read-only mount of the tree at `/{resourceId}`, and the one read-write mount of a step is the folder `work` under its step folder (`harness/src/sandbox/mount-plan.ts:155-162`), thus no sandbox can replace either. An item under the read-write tail of a session sandbox pins to the workspace root. The names of the two folders are safe ids. Outside a workspace, the pinned folder of a folder is the folder itself, and of a file the folder that holds it. Thus a folder that an agent swaps for a link cannot move a reveal to another item. The local server computes the pinned folder, because it knows the workspace root.

Each helper starts its process detached, and it ignores the output. On win32 it starts no process: it calls the function, and a result of `ShellExecuteW` of 32 or less is a failure. It gives a `Result`, with `ENOENT`, each spawn failure, and each failed call on the error channel, and it never throws.

The helper MUST NOT start an opener when the session has no display. A session has no display when `SSH_CONNECTION` is set, or on Linux (not WSL) when `DISPLAY` and `WAYLAND_DISPLAY` are not set. Over SSH, `xdg-open` can start and exit 0, but no browser shows on the computer of the person. The helper then MUST give a `no_display` error. The notice of the caller MUST show the URL or the path. Over SSH, for a URL of a loopback port, the notice MUST also give the `ssh -L` command that forwards the port.

The browser setting MUST be able to stop each launch. The environment variable `INFLEXA_BROWSER` and the config key `browser` take the values `auto` (the default) and `never`. The variable MUST win over the key. A variable that is not one of the two values MUST be ignored. With `never`, the helper MUST NOT start an opener on any platform, and it MUST give a `no_display` error. The notice of the caller MUST show the URL or the path, and it MUST NOT say that the target opened. A person who works through SSH or on a server sets `never`.

Setup MUST tell the user when no browser can open and the session does not show why. That is a Linux session (not WSL) with no display and no `SSH_CONNECTION`, for example `docker exec`, `kubectl exec`, a reattached tmux, or VS Code Remote. Setup tells it only when `INFLEXA_BROWSER` and the key `browser` are not set. The message MUST name both settings. An interactive setup MUST then ask one confirmation, and a yes writes `"browser": "never"` to config.json. A run with no terminal MUST write nothing.

The helper detects WSL one time, for example from `microsoft` in `/proc/version`. Under WSL, the helper MUST use `explorer.exe` with the path that `wslpath -w` translates.

Each opener of the CLI MUST use these helpers: the auth login, the `inflexa open` command, the open affordances of the TUI, and the folder reveal of the local server (`POST /api/v1/open-directory`). The helper MUST run in the client process, because the desktop of the user belongs to the client.

The folder reveal of the local server is the one exception. A browser page cannot reveal a folder. The server listens on the loopback address only, thus the desktop of the server is the desktop of the page. The folder reveal of the local server reveals directories only, and the endpoint refuses a body that names a file.

In a client, a failed open MUST show a notice with the resolved path. It MUST NOT crash, and it MUST NOT block a turn. In the server, a failed open MUST give the answer `{ "opened": false }`.

#### Scenario: Opener binary missing

- **WHEN** the user opens a card on a headless machine with no `xdg-open`
- **THEN** a notice shows the resolved path for a manual open, and the session continues

#### Scenario: A session through SSH

- **GIVEN** the CLI runs in a session where `SSH_CONNECTION` is set
- **WHEN** the user opens a report page
- **THEN** no opener starts, and the warning shows the URL and the `ssh -L` command for its port

#### Scenario: The browser setting is never

- **GIVEN** `INFLEXA_BROWSER=never`, or `"browser": "never"` in config.json
- **WHEN** the user opens an artifact, a report page, or a sign-in URL
- **THEN** no opener starts, and the notice shows the path or the URL and names the setting

#### Scenario: Setup offers the browser setting where no browser can open

- **GIVEN** a Linux session with no display, no `SSH_CONNECTION`, and no browser setting
- **WHEN** the user runs an interactive setup and confirms
- **THEN** setup says that no browser can open, names `INFLEXA_BROWSER=never` and the key `browser`, and writes `"browser": "never"` to config.json

#### Scenario: WSL opens via Windows

- **GIVEN** the CLI runs under WSL
- **WHEN** the user opens an artifact
- **THEN** the helper starts `explorer.exe` with a path that `wslpath -w` translates, not `wslview` and not `xdg-open`

#### Scenario: The server opens a folder for a page

- **WHEN** a browser page sends `POST /api/v1/open-directory` with `{ "target": "data_dir" }`
- **THEN** the local server reveals the data folder through the shared helper
- **AND** a TUI open and an `inflexa open` still run the helper in their own process

#### Scenario: Windows opens with no shell

- **GIVEN** the CLI runs on Windows
- **WHEN** the user opens the file `C:\data\x&calc&y.pdf`
- **THEN** the helper calls `ShellExecuteW` with that path, no `cmd` process starts, and no program `calc` starts

#### Scenario: A Linux reveal is not moved by a swapped folder

- **GIVEN** the CLI runs on Linux, and a step that wrote `runs/r1/s1/work/out/x.command`
- **WHEN** the user reveals that file, and the step swaps `runs/r1/s1/work/out` for a link to another folder
- **THEN** the helper opens the step folder `runs/r1/s1` with `xdg-open`, and no program starts

#### Scenario: A URL of another scheme is refused

- **WHEN** the authorization metadata of an MCP server names the URL `search-ms:query=x&crumb=location:\\host\share`, and the CLI opens it
- **THEN** the helper gives `open_failed`, starts no handler, and the notice shows the URL

#### Scenario: A Windows reveal of an agent file opens no Explorer view

- **GIVEN** the CLI runs on Windows, and a step that wrote `runs/r1/s1/work/x.url`
- **WHEN** the user reveals that file
- **THEN** the notice shows the path of `runs/r1/s1`, and no Explorer window opens

#### Scenario: The picker reveals a package folder

- **GIVEN** a macOS session, and the file picker on `~/Downloads` with the cursor on `Tool.app`
- **WHEN** the user presses `o`
- **THEN** the TUI runs `open -R` on `Tool.app`, and no program of `Tool.app` starts

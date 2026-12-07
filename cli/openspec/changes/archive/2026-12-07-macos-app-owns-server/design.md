# Design

## Context

The app (`launcher/macos`) finds `inflexa` in fixed folders (`Launcher.swift:23-25`), runs `inflexa gui`, and exits (`main.swift:21-29`). The output of each step goes to a temporary file, and the app reads it only on a failure (`Launcher.swift:56-65`). User decision D1 asks for one installation, found through the login shell, upgraded when it is lower than the app. User decision D2 asks that the app owns the server: it stays open, a click opens a tab, and Quit stops the server and the containers.

## Goals / Non-Goals

Goals:

- One `inflexa` for each Mac, also for a Homebrew in a prefix that is not standard, for example `~/homebrew`.
- A normal open makes no network call and no upgrade.
- The window shows what the app does while it does it.
- Quit leaves no server and no containers.

Non-goals:

- The setup routes, the wizard, and the ports (issues #971, #972, #973).
- The favicon inside the bundle of Inflexa Pro. The bundle comes from himmel. The server answers `/favicon.ico` for each page of its origin, thus a bundle without its own icon gets the Inflexa icon.

## Decisions

### The login shell gives the PATH, not only the path of inflexa

The app runs the login shell of the user from the user database (`getpwuid`), with `-l -c` and the command `exec /bin/sh -c 'printf %s "$PATH" >| "$INFLEXA_PRO_PATH_FILE"'`. The app makes that file with mode 0600 and a random name, and names it in the environment of the shell. The output of a profile script goes to the log, not into the file, thus it cannot change the result. A profile script can read the name of the file from the environment. Thus the file is no boundary against a process of the same user. The command has no positional parameter, thus it parses in zsh, bash, and fish. `>|` writes also under `noclobber`. The time limit is 5 s. After it, the app sends SIGTERM to the shell and continues with the fixed folders and the inherited `PATH`. The app keeps only the absolute entries of the login `PATH`, because a relative or empty entry names the working folder of the app.

The search `PATH` is the login `PATH`, then the fixed folders, then the inherited `PATH`. Each child gets the same `PATH`, and `INFLEXA_NO_UPDATE_NOTIFIER=1`. Each run of the compiled CLI reads the newest release from GitHub (`src/index.ts:89`). The variable stops that read (`src/lib/env.ts:1160`), thus a normal open makes no network call. The variable does not change `inflexa upgrade`. Thus the server finds `docker` in `~/homebrew/bin` too.

Alternative: `command -v inflexa` in the login shell. It gives only one path, and the server still would not find the tools of that prefix. Rejected.

The login shell reads `.zprofile` and `.bash_profile`, not `.zshrc`. The Homebrew installer writes its `shellenv` line into `.zprofile`, thus a standard setup works.

### The version comparison is local, and only a lower version changes

The app reads its version from `CFBundleShortVersionString` and the version of `inflexa` from the stdout of `inflexa --version`. The app compares the two by SemVer 2.0.0 precedence (https://semver.org/spec/v2.0.0.html, section 11): the core numbers, then a pre-release is lower than its release, then the pre-release identifiers one by one. Build metadata does not count.

A value that is not a valid SemVer version stops the comparison, and the app does not upgrade. A failed `inflexa --version`, or one that does not end within 10 s, counts as a value that is not SemVer. The source `Info.plist` holds `1.0`, which is not valid SemVer. Thus a development build never upgrades. The release writes the real version (`release.yml:108-109`).

### The upgrade obeys the install channel

The app resolves the symbolic links of the found path, with the same rule as `installChannel` of the CLI (`src/modules/update/channel.ts`):

- `Cellar/inflexa` in the resolved path is Homebrew. The prefix is the folder before `Cellar`. The app runs `<prefix>/bin/brew upgrade inflexa-ai/tap/inflexa`. A probe on Homebrew 7.0.19 gave `Would upgrade ... inflexa-ai/tap/inflexa 0.24.0 -> 0.27.0` for `brew upgrade --dry-run inflexa-ai/tap/inflexa`. The `brew` of the prefix works for `/opt/homebrew`, `/usr/local`, and `~/homebrew`. The auto-update of `brew` reads the tap first.
- `<prefix>/lib/node_modules/@inflexa-ai` in the resolved path is npm, in its global layout. The app runs `npm install --global --prefix <prefix> @inflexa-ai/inflexa@latest` with the `npm` of the search PATH. `--prefix` keeps the upgrade in the folder of the found install, also when that `npm` belongs to a different Node.js, thus no second copy appears. A probe with npm 12.2.0 in a scratch prefix took `@inflexa-ai/inflexa@0.27.0` to `0.28.0`, and `bin/inflexa` links to `../lib/node_modules/@inflexa-ai/inflexa/bin/inflexa.js`. An npm path in a different layout gets no upgrade. A pnpm or Volta global command is a shim, not a link, thus its resolved path names no `node_modules`, and the app runs `inflexa upgrade`. The CLI sees its own npm channel there, prints the npm command, and exits 0 with no change.
- Each other path is an install of `install.sh`. The app runs `inflexa upgrade`, which replaces the binary and stops an old server.

A failed upgrade does not stop the open, because the installed `inflexa` can work, for example on a Mac that is offline. When the open then fails, its dialog shows the output of the upgrade too. An `inflexa` without `gui` (0.24.1 or older) fails there. If the tap does not yet have the version of the app, `brew` succeeds with no change. The next open then runs `brew` again. This costs one `brew` call for each open until the tap gets the release.

### The --help read goes

An `inflexa` without a `gui` command is 0.24.1 or older. Each app with a release version is 0.28.0 or newer, thus the comparison upgrades such an `inflexa` before `inflexa gui`. The `--help` read and its second `inflexa gui` have no case left, and the code goes.

### The progress is the last output line, read by a poll

Each child still writes to the temporary file. While the child runs, the app reads the tail of the file each 250 ms through a second file handle. It sends the step and the last line to the window. The second handle has its own offset. A seek on the handle of the child would move the write offset of the child.

The last line comes from the same escape filter as the error dialog, which applies a carriage return as a terminal does. Thus a progress bar of `curl`, of `brew`, or of `inflexa upgrade` shows its current state. `install.sh` gets a progress bar for the binary download (`curl -#` in place of `curl -s`).

Alternative: a pipe with a `readabilityHandler`. The handler runs on a different queue, and the read of the tail after the exit must then wait for the end of the stream. Rejected: the poll is simpler and the cost is small.

### The app owns the server through one serial queue

`Session` of `LauncherCore` runs the start, each Dock click, and Quit on one serial queue. Thus Quit during the start waits for the start to end, and then stops what the start started. A Quit sets a flag under a lock first. The start reads the flag under the same lock before `inflexa gui`. Thus a Quit before that read opens no tab. A Quit after it waits on the queue, and stops the server after the open. `AppDelegate` keeps only the window and the calls of AppKit.

- After `inflexa gui` exits 0, the app hides the window and stays open.
- A Dock click (`applicationShouldHandleReopen`) runs `inflexa gui` again. `inflexa gui` starts a server when none runs.
- A failed first `inflexa gui` runs the stop, because `inflexa gui` can start the server before it fails, and the app ends after the dialog.
- Quit (`applicationShouldTerminate`) answers `terminateLater`, shows the window, and runs `inflexa server stop --drain`, then `inflexa down`. `inflexa down` refuses while a server answers (`src/cli/index.ts:1458-1460`), thus the order is fixed. When a step fails, the app shows the error dialog, then exits. A failed stop does not run `inflexa down`, because `down` refuses while the server answers.

### The icons lose their 1x 16 px and 32 px entries

`iconutil` makes `ic04` and `ic05` (ARGB) from `icon_16x16.png` and `icon_32x32.png`. macOS 26 decodes them with yellow pixels. An iconset without those two files gives only PNG entries. The two icon files are made again from their own iconsets without those two files. A Swift test reads the table of contents of each `.icns` and fails on `ic04`, `ic05`, or an entry that is not PNG.

### The server writes the path and the channel of its binary

The discovery file gets `install: { path, channel } | null`. `path` is `process.execPath`, and `channel` is `installChannel()`. A file of an older server reads with `install: null`. The client takes its own values from the same functions. The type `InstallChannel` moves to `src/api/server.ts`, because the discovery file is a wire contract, and `src/api/` imports no module.

### The favicon is one PNG route

`GET /favicon.ico` answers the 64 px PNG of the app icon (`icon_32x32@2x.png` of the iconset of `AppIcon.icns`). The bytes are a base64 constant in `routes/gui.ts`, thus the compiled binary carries them with no asset step. A test compares the constant with the `ic12` entry of `AppIcon.icns`. The route answers with `image/png` and a cache of one day. It needs no credential. The activation page links it, and its CSP gets `img-src 'self'`. A browser asks for `/favicon.ico` at the root for a page with no link, thus a bundle page with no icon gets it too.

## Risks / Trade-offs

- A login shell that hangs costs 5 s at each open.
- A login shell that fails or hangs gives no login PATH. With no `inflexa` in the fixed folders, the app then installs a second copy in `~/.local/bin`.
- On a Mac with no ready container runtime, `inflexa down` fails, and each Quit shows a dialog for the stop step.
- A failed upgrade before a good open shows nothing, and each open runs the upgrade again. A Homebrew prefix that a different user owns thus costs a `brew` run at each open, and the version stays lower.
- An npm install outside the global layout of npm stays lower, and the app opens it.
- The upgrade and the install can take up to 900 s, each `inflexa gui` up to 300 s, and each command of the stop up to 180 s. After its limit, a child gets SIGTERM and 2 s. A child that ignores SIGTERM stays behind, so that the queue continues. The app sends no SIGKILL by pid, because Foundation reaps the child on its own thread, and the pid can then belong to a different process.
- `Process.terminate()` sends SIGTERM by pid inside Foundation. The same reap race applies to it, in the window between the timeout and the signal. This is accepted: the alternative is an own `posix_spawn` and `waitpid` in place of `Process`.
- tcsh and csh refuse `-l` together with `-c`. For a user with such a login shell, the shell fails, and the app searches only the fixed folders and the inherited PATH.
- Quit runs `inflexa down`, also for containers that a terminal command started before the app.
- The window and the delegate calls live in AppKit code, and no unit test reaches them. The serial queue, the Quit flag, the click gate, and the command order are in `Session` of `LauncherCore`, and the unit tests reach them.

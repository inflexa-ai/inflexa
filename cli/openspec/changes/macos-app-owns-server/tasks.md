# Tasks

## 1. The icons

- [x] 1.1 Make `AppIcon.icns` and `VolumeIcon.icns` again from their iconsets without `icon_16x16.png` and `icon_32x32.png`. Make sure that the table of contents of each file holds no `ic04` or `ic05` entry.
- [x] 1.2 Add a Swift test that reads the entries of each `.icns`. It fails on `ic04`, `ic05`, or an image entry that is not PNG. Make sure that it fails on the old files and passes on the new files.

## 2. The launcher core

- [x] 2.1 Read the login `PATH` through the shell of the user database, into a 0600 file, with a limit of 5 s. Put it before the fixed folders in the search `PATH` and the `PATH` of each child. Give each child `INFLEXA_NO_UPDATE_NOTIFIER=1`. Make sure with `swift test`.
- [x] 2.2 Add the SemVer 2.0.0 parse and precedence, and the read of `inflexa --version` with a limit of 10 s. Make sure with `swift test`.
- [x] 2.3 Upgrade a lower `inflexa` by its channel: `<prefix>/bin/brew upgrade inflexa-ai/tap/inflexa`, `inflexa upgrade`, or `npm install --global --prefix <prefix> @inflexa-ai/inflexa@latest`. Make sure with `swift test` on the command order.
- [x] 2.4 Delete the `--help` read and the second `inflexa gui`. Make sure with `swift test`.
- [x] 2.5 Report the step and the last output line each 250 ms through a second file handle. Make sure with `swift test`.
- [x] 2.6 Add the open of a tab and the stop (`inflexa server stop --drain`, then `inflexa down`). Make sure with `swift test` on the command order.
- [x] 2.7 Add the spec scenarios of `macos-launcher` as Swift tests, through the test agent.

## 3. The app

- [x] 3.1 Run the start, the Dock click, and Quit on one serial queue in `Session` of `LauncherCore`, with unit tests. A Quit before the open skips `inflexa gui`. Show the step and the last line in the window. Keep the app open after `inflexa gui`. Make sure with `swift test`. A run of the app on a Mac with a real `inflexa` changes the server and the containers of that Mac. Thus it waits for the consent of the user.
- [x] 3.2 Give `install.sh` a progress bar for the binary download. Make sure with `bash -n install.sh`.

## 4. The CLI

- [x] 4.1 Move `InstallChannel` to `src/api/server.ts`. Add `install` to the discovery file and its schema. Make sure with `bun run typecheck`.
- [x] 4.2 Name the path and the channel of each binary in the API-version mismatch message and in `inflexa server status`. Make sure with the tests of `src/client`.
- [x] 4.3 Serve `/favicon.ico`, link it on the activation page, and add `img-src 'self'` to its CSP. Make sure with the tests of `src/server/routes`.
- [x] 4.4 Add the spec scenarios of `local-server` as tests, through the test agent. Run `bun run lint`, `bun run typecheck`, and the changed tests.
- [x] 4.5 Clear the timer of the start wait in `startDetachedServer` when `inflexa server start` ends first, so that a client exits after its work. Make sure with a test that runs the start wait in a child process, and with `inflexa gui` on a Mac.

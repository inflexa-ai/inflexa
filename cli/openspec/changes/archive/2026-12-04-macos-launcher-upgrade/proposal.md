# Proposal

## Why

A person with Homebrew inflexa 0.24.0 opened the app and got "too many arguments ... gui" (PR #962, #961). The `gui` command first shipped in v0.24.2. The person did not learn how to fix it.

## What Changes

- The open stays the same: find `inflexa`, install it with the bundled `install.sh` when it is missing, run `inflexa gui`. A normal open makes no upgrade and no network call.
- Only when `inflexa gui` fails and `inflexa --help` lists no `gui` command, the app runs `inflexa upgrade` once and `inflexa gui` again.
- `inflexa upgrade` replaces an install.sh copy, and only names the command for Homebrew or npm. The app does not run that command. The dialog shows it.
- The dialog removes terminal escape sequences, because the prompts library of inflexa writes them also into a file.

## Capabilities

### New Capabilities

### Modified Capabilities
- `macos-launcher`: the app upgrades an `inflexa` that has no `gui` command, and the dialog shows no escape sequences.

## Impact

- `cli/launcher/macos/Sources/LauncherCore/Launcher.swift` and its tests.

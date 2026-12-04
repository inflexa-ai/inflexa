## ADDED Requirements

### Requirement: The app upgrades an inflexa that has no gui command

When `inflexa gui` fails, the app SHALL read `inflexa --help`. When the help lists no `gui` command, the app SHALL run `inflexa upgrade` once and then `inflexa gui` again, with the same `inflexa`. The app SHALL NOT run `inflexa upgrade` on another path, and SHALL NOT run a package manager itself. When the second `inflexa gui` fails, the dialog SHALL show the output of that `inflexa gui`, then the output of `inflexa upgrade`. When the help lists `gui`, or cannot be read whole (64 KiB or more), the dialog SHALL show the output of the first `inflexa gui` and the app SHALL NOT upgrade.

#### Scenario: A current inflexa
- **WHEN** a folder holds an `inflexa` with a `gui` command and `inflexa gui` exits 0
- **THEN** the app runs only `inflexa gui`, and not `inflexa --help` or `inflexa upgrade`

#### Scenario: An old inflexa that the upgrade fixes
- **WHEN** `inflexa gui` fails, the help lists no `gui`, and `inflexa upgrade` replaces the binary with one that has `gui`
- **THEN** the app runs `inflexa upgrade`, then `inflexa gui` again, and exits 0

#### Scenario: An old Homebrew inflexa
- **WHEN** `inflexa gui` fails, the help lists no `gui`, and `inflexa upgrade` prints `brew upgrade inflexa`
- **THEN** the app does not run `brew`
- **AND** the dialog of the open step shows the output of `inflexa gui`, then the output of `inflexa upgrade` with `brew upgrade inflexa`

#### Scenario: A current inflexa whose gui fails
- **WHEN** `inflexa gui` fails and the help lists `gui`
- **THEN** the app does not run `inflexa upgrade`
- **AND** the dialog shows the output of `inflexa gui`

### Requirement: The dialog shows no terminal escape sequences

The text of an error dialog SHALL NOT hold terminal escape sequences of the output of a step.

#### Scenario: The output holds escape sequences
- **WHEN** the output of a failed step holds color or cursor escape sequences
- **THEN** the dialog shows the text without them

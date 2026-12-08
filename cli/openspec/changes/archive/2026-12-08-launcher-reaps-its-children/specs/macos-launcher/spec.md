## MODIFIED Requirements

### Requirement: The app owns the server while it runs

After `inflexa gui` exits 0, the app SHALL stay open. A click on the Dock icon of the app SHALL run `inflexa gui` again, which opens a new tab. Quit SHALL run `inflexa server stop --drain`, then `inflexa down`, then end the app. The app SHALL run the start, each click, and Quit one after the other, never at the same time. When a Quit comes before the open of the start, the app SHALL NOT run `inflexa gui`. When the first `inflexa gui` fails, the app SHALL run the stop before it ends. The app SHALL wait at most 180 s for each command of the stop, and at most 300 s for each `inflexa gui`. After the limit of each child (the login shell, `inflexa --version`, the install, the upgrade, `inflexa gui`, and each command of the stop), the app SHALL send SIGTERM to the child. When the child still runs 2 s later, the app SHALL send SIGKILL to it, and continue at most 2 s after the SIGKILL. The app SHALL send a signal only to a child whose exit status it did not collect yet, so that no signal reaches a different process that got the pid of an ended child.

#### Scenario: A click opens a tab
- **GIVEN** the app runs after `inflexa gui` exited 0
- **WHEN** the person clicks the Dock icon of the app
- **THEN** the app runs `inflexa gui` again

#### Scenario: Quit stops the server and the containers
- **WHEN** the person quits the app
- **THEN** the app runs `inflexa server stop --drain`, then `inflexa down`, and then ends

#### Scenario: Quit while the start runs
- **WHEN** the person quits the app while the install runs
- **THEN** the app runs no `inflexa gui`, and it ends after the install, `inflexa server stop --drain`, and `inflexa down`

#### Scenario: The first open fails
- **WHEN** the first `inflexa gui` exits with a status that is not 0
- **THEN** the app runs `inflexa server stop --drain` and `inflexa down`, shows the dialog of the open step, and ends
- **AND** when that stop fails, the dialog of the open step also shows the output of the stop

#### Scenario: A click before the first open
- **WHEN** the person clicks the Dock icon while the start runs
- **THEN** the app shows its window and runs no `inflexa gui` for the click

#### Scenario: inflexa gui hangs
- **WHEN** `inflexa gui` does not end within 300 s
- **THEN** the app sends SIGTERM to the command and shows a dialog for the open step

#### Scenario: A click fails after a Quit
- **WHEN** the person quits the app while the `inflexa gui` of a click runs, and it fails
- **THEN** the app shows no dialog of the open, runs the stop, and ends

#### Scenario: The start fails after a Quit
- **WHEN** the person quits the app while the install runs, and the install fails
- **THEN** the app shows no dialog of the install, runs no stop, and ends

#### Scenario: The first open fails after a Quit
- **WHEN** the person quits the app while the first `inflexa gui` runs, and it fails
- **THEN** the app shows no dialog of the open, runs `inflexa server stop --drain` and `inflexa down` one time, and ends

#### Scenario: A Quit during the stop after a failed first open
- **WHEN** the first `inflexa gui` fails, and the person quits the app while the stop after it runs
- **THEN** the app shows no dialog of the open, runs no second stop, and ends
- **AND** the app shows the dialog of the stop when that stop fails

#### Scenario: A child ignores SIGTERM
- **WHEN** `inflexa gui` does not end within 300 s, and it ignores SIGTERM
- **THEN** the app sends SIGTERM to the command, then SIGKILL 2 s later, and shows a dialog for the open step
- **AND** the command ended before the dialog shows

#### Scenario: A child stops
- **WHEN** `inflexa gui` stops itself, ignores SIGTERM, and does not end within 300 s
- **THEN** the app sends SIGTERM to the command, then SIGKILL 2 s later, and shows a dialog for the open step
- **AND** the command ended before the dialog shows

#### Scenario: A child ends at its limit
- **WHEN** a child ends at the moment of its limit
- **THEN** the app sends no signal to the pid of that child after it collects the exit status of the child

#### Scenario: A second Quit during the stop
- **WHEN** the person quits the app, and quits it again while `inflexa server stop --drain` runs
- **THEN** the app runs no second stop, and it ends after the first stop

#### Scenario: The stop hangs
- **WHEN** `inflexa server stop --drain` does not end within 180 s
- **THEN** the app sends SIGTERM to the command, shows a dialog for the stop step, and ends

#### Scenario: The stop fails
- **WHEN** `inflexa server stop --drain` exits with a status that is not 0
- **THEN** the app shows a dialog for the stop step with its output, does not run `inflexa down`, and ends

#### Scenario: inflexa down fails
- **WHEN** `inflexa down` exits with a status that is not 0
- **THEN** the app shows a dialog for the stop step with its output, and ends

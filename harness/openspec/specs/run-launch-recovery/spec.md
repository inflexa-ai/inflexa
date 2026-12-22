# run-launch-recovery Specification

## Purpose
What happens to a plan run whose process stops between its reservation and its workflow start: the run starts at the next boot of the same executor, or it fails. It never starts two times, and it never stays `running` with no owner.

## Requirements

### Requirement: A launch intent exists from before the start until the workflow exists

A launch of a plan run MUST store a launch intent before it starts the workflow. The intent MUST hold the workflow input, the dispatch token of the launch, and the id of the executor that runs the launch. The input holds the authorized `RunSession`. An intent MUST NOT hold a `RequestSession`.

The store MUST succeed only while the run is `running` under the dispatch token of the launch. When it does not succeed, the launch MUST NOT start the workflow, and it MUST fail with an error that tells the caller that this dispatch started no workflow. The caller MUST then revoke the `RunSession` of the launch. The same MUST hold when a newer dispatch already started the workflow of the run.

The store and the orphan repair of one run MUST be serial. A repair that ends first makes the store fail, and a store that ends first makes the repair leave the run.

After the workflow exists, the launch MUST delete the intent. A delete that fails MUST NOT fail the launch. A run MUST have at most one intent, and the intent of a newer dispatch replaces the intent of an older one. A delete of an intent MUST name its dispatch token, thus it never deletes the intent of a newer dispatch. The delete of a run MUST delete its intent.

A launch that names no dispatch token MUST store no intent.

#### Scenario: A launch leaves no intent

- **WHEN** a plan run launches and its workflow starts
- **THEN** no launch intent of the run exists after the launch

#### Scenario: A replaced dispatch does not start the workflow

- **GIVEN** a dispatch of a run that a newer dispatch replaced
- **WHEN** the older dispatch launches
- **THEN** the launch fails, no workflow of the run exists, and the intent of the newer dispatch stays

#### Scenario: The repair fails the run during a slow authorization

- **GIVEN** a launch whose authorization takes longer than the repair grace
- **WHEN** the repair fails the run, and then the authorization succeeds
- **THEN** no workflow of the run exists, no intent exists, the run stays `failed`, and the `RunSession` of the launch is revoked

#### Scenario: A launch with no dispatch token keeps no intent

- **WHEN** a data profile workflow launches
- **THEN** no launch intent exists at any time

### Requirement: The boot of the owner starts or fails the run of each intent

At its boot, after the recovery of the engine starts, an executor MUST resolve each launch intent that it wrote:

- A run that is `running` under the token of the intent, and that has no workflow, MUST be claimed under that token, and its workflow MUST start with the input of the intent under the original run id.
- When that start fails and no workflow of the run exists, the run MUST become `failed`, and its `RunSession` MUST be revoked.
- In each other case (the run ended, a newer dispatch holds it, its workflow exists) the boot MUST start nothing.

The intent MUST be deleted after each of these outcomes. When the store does not answer, the intent MUST stay for the next boot. No outcome for one intent MUST stop the others or the boot.

The claim MUST be one atomic write. After it, a rerun of the launch call and a retry replay MUST refuse the run, and so MUST the boot repair while no workflow of the run exists, thus exactly one dispatch starts the workflow.

#### Scenario: A process stops after the intent and before the start

- **GIVEN** a process that stops with `SIGKILL` after it stored the intent and before the workflow exists
- **WHEN** the same executor boots
- **THEN** the workflow starts one time under the original run id with the stored input, and no intent stays

#### Scenario: The start fails at the boot

- **GIVEN** an intent of a `running` run whose workflow does not start at the boot
- **WHEN** the executor boots
- **THEN** the run is `failed`, its session is revoked, its plan can start a new run, no intent stays, and a replay of its retry attempt can start the run

#### Scenario: A process stops after the start and before the delete

- **GIVEN** an intent of a run whose workflow exists
- **WHEN** the executor boots
- **THEN** the boot starts nothing and changes no run row, and no intent stays

#### Scenario: The run ended before the boot

- **GIVEN** an intent of a run that a person canceled
- **WHEN** the executor boots
- **THEN** the run stays `canceled`, no workflow starts, and no intent stays

#### Scenario: A rerun of the launch call meets the boot

- **GIVEN** a run that the boot claimed from its intent
- **WHEN** a recovered chat turn runs the launch call again
- **THEN** the call gives the same run, and it authorizes nothing and revokes no mandate

#### Scenario: The rerun is first

- **GIVEN** an intent whose run a rerun of the launch call gave a new dispatch token
- **WHEN** the boot resolves the intent
- **THEN** the boot starts nothing, and the intent of the rerun stays

### Requirement: Only the executor that wrote an intent resolves it

An executor MUST NOT start, fail, or delete the run of an intent of a different executor. The boot repair of each executor MUST leave a run with a current intent and no workflow as it is. An intent is current when it holds the dispatch token of its run.

#### Scenario: A different executor boots

- **GIVEN** an intent of executor A, older than the repair grace
- **WHEN** executor B boots
- **THEN** the run stays `running`, the intent stays, and the next boot of executor A starts the workflow

### Requirement: A run that stops before its intent fails without another boot

A `running` run with no current intent, no claim, and no workflow MUST become `failed` after the repair grace. A host that stays up MUST do this repair on a timer, not only at its boot.

#### Scenario: A process stops before the intent

- **GIVEN** a process that stops with `SIGKILL` after the reservation and before the intent
- **WHEN** the same executor boots inside the repair grace, and the grace ends
- **THEN** the run is `failed` with no other boot, and its plan can start a new run

# sandbox-read-volume Specification

## Purpose

Define the read volume: a Kubernetes volume that a host gives to one sandbox machine for its read-only trees. A host
that keeps the files of a project in its own store shows them through this volume, in place of a copy on the session volume.

## Requirements

### Requirement: A host can give the volume of the read-only trees of a machine

The sandbox part of `assembleCoreRuntime` MUST take an optional gate `resolveReadVolume`. The harness MUST call it in the step that spawns a machine, before it asks the backend for the machine, with the spawn session, the lease key, and the name of the machine. A rerun of that step MUST call it again with the same key and the same name. When the gate is absent, the trees of a machine MUST come from the session volume.

#### Scenario: The gate gets the machine

- **GIVEN** a runtime with `resolveReadVolume`
- **WHEN** a step acquires a sandbox
- **THEN** the gate gets the session of the step, its lease key, and the name of the machine that the backend then makes

#### Scenario: A host stops during the spawn

- **GIVEN** a spawn step that called the gate, and a host that stops before the step ends
- **WHEN** the engine runs the step again
- **THEN** the gate gets the same lease key and the same machine name

#### Scenario: A refusal with the suspend flag

- **GIVEN** a gate that gives `err({ reason: "r", suspend: true })` and then `ok`
- **WHEN** a step of a run acquires a sandbox
- **THEN** the start of the machine pauses under the run, and after a resume the gate gets a call again and the machine starts

#### Scenario: A refusal with no suspend flag

- **GIVEN** a gate that gives `err({ reason: "r", suspend: false })`
- **WHEN** a step acquires a sandbox
- **THEN** `acquire` gives `refused` with the reason `r`, and the backend makes no machine

#### Scenario: A transient refusal

- **GIVEN** a gate that gives `err({ reason: "r", suspend: false, transient: true })` and then `ok`
- **WHEN** a step of a run acquires a sandbox
- **THEN** the start of the machine waits in `retrying` with the cause `host`, and after the timer the gate gets a call again and the machine starts

### Requirement: The shape of a read volume

`SandboxReadVolume` MUST be `{ volume: Omit<V1Volume, "name">, mounts: { mountPath: string; subPath: string }[], localFolders: string[] }`. Each field is necessary, and a list can be empty. `subPath` is relative to the root of the volume, and a local folder is relative to the root of the own tree. The harness MUST give the volume its name.

#### Scenario: A volume of a CSI driver

- **GIVEN** a gate that gives `{ volume: { csi }, mounts: [], localFolders: [] }`
- **WHEN** the backend makes the pod
- **THEN** the pod has that volume, with a name from the harness

### Requirement: The pod mounts the volume below the writable folder

The pod MUST mount in this order: the own tree from the session volume, each entry of `mounts` from the volume of the host, each local folder from the session volume, and the writable folder of the step from the session volume. Each one but the writable folder MUST be read-only.

#### Scenario: A step writes over the volume of the host

- **GIVEN** a volume with a mount at `/{analysisId}/runs`, and the local folder `runs/r1/s0`
- **WHEN** the backend makes the pod of the step `s1` of the run `r1`
- **THEN** `/{analysisId}/runs` comes from the volume of the host, read-only
- **AND** `/{analysisId}/runs/r1/s0` comes from the session volume, read-only
- **AND** `/{analysisId}/runs/r1/s1/work` comes from the session volume, and it is the one writable folder of the tree

#### Scenario: No read volume

- **WHEN** a runtime has no `resolveReadVolume`
- **THEN** the pod has no volume of the host

### Requirement: The volume of the host takes the place of the index roots and the siblings

With a read volume, the pod MUST NOT mount an index root or a sibling from the session volume, and the harness MUST NOT resolve the project view for the machine. The volume is read-only, thus the host MUST give a directory in it for each local folder and for the writable folder that lies below one of its mounts. The host MUST NOT show a `.sandbox` folder of an analysis.

#### Scenario: A project with an index root and a sibling

- **GIVEN** a project view with one index root and one sibling, and a read volume with no mount
- **WHEN** a step acquires a sandbox
- **THEN** the pod has no mount below `/project` and no mount of the sibling

### Requirement: The harness refuses a read volume that breaks the layout

The harness MUST refuse the spawn, and it MUST make no pod, when one of these conditions is true:

- a `mountPath` is not absolute, a path is empty, or a segment is `.sandbox` or no safe id
- a `mountPath` lies in a top-level entry of the image, for example `/mnt`
- a `mountPath` is the root of the own tree
- a `mountPath` or a local folder is at or below the writable folder
- a `mountPath` is below a local folder
- two entries have the same container path.

#### Scenario: A mount over the writable folder

- **GIVEN** a volume with a mount at the writable folder of the step
- **WHEN** a step acquires a sandbox
- **THEN** the acquire fails, and the backend makes no pod

#### Scenario: A mount over the package store

- **GIVEN** a volume with a mount at `/mnt/libs`
- **WHEN** a step acquires a sandbox
- **THEN** the acquire fails, and the backend makes no pod

### Requirement: A client that cannot mount a read volume refuses it

Docker cannot mount a Kubernetes volume, and a pod with no session volume has no own tree. In each of these cases the sandbox client MUST refuse a read volume, before the label gate and before it makes a directory. It MUST NOT start a machine with missing files.

#### Scenario: The Docker backend

- **GIVEN** a runtime with the Docker backend and `resolveReadVolume`
- **WHEN** a step acquires a sandbox
- **THEN** the acquire fails, the label gate gets no call, and no container starts

### Requirement: The host can end the start of a machine

The sandbox part of `assembleCoreRuntime` MUST take an optional gate `confirmStart`, with the same input as `resolveReadVolume`. While a machine starts on Kubernetes, the harness MUST ask it at once and then each 2 seconds, until the machine runs. A failure MUST end the start: the harness MUST remove the machine, and the start MUST end as at the same failure of `resolveReadVolume`. The harness MUST NOT ask the gate about a machine that runs. A gate that is absent MUST change nothing.

#### Scenario: A refusal during the start

- **GIVEN** a machine that does not run yet, and a gate that gives `err({ reason: "r", suspend: false })`
- **WHEN** a step acquires a sandbox
- **THEN** `acquire` gives `refused` with the reason `r`, and the machine is removed

#### Scenario: The interval of the question

- **GIVEN** a machine that does not run, and a gate that gives `ok`, `ok`, and then a failure
- **WHEN** the harness waits for the machine
- **THEN** the wait ends 4 seconds after its start

#### Scenario: An outage during the start

- **GIVEN** a gate that gives `err({ reason: "r", suspend: false, transient: true })` and then `ok`
- **WHEN** a step acquires a sandbox
- **THEN** the machine goes, the start waits for the end of the outage, and a machine of the same name starts

#### Scenario: A machine that is being deleted

- **GIVEN** a start that finds a machine of its own name with a deletion time
- **WHEN** the backend makes the machine
- **THEN** it waits until the old machine is gone, and it makes a new one

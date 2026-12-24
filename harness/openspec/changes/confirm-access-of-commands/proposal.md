## Why

A command in a sandbox can run for hours. The harness asks the host for a permission at each model request, but not while a command runs. Thus a command goes on for hours after the host refused the work, and its output still reaches the agent and the clients. A failure text also says that the model gave a bad reply when in fact the host refused the request, and a file read that the host refuses reaches the model as an error of the tool.

## What Changes

- New optional gate `confirmAccess` on the sandbox part of `assembleCoreRuntime`. The harness calls it before a command starts, and each 30 s while the command runs.
- A refusal ends the command: its machine goes away, and the work pauses or fails as the flags of the refusal say.
- An outage of the host does not stop a command that runs. The command goes on to its own time limit, and the harness holds its events and its result until the host answers. This is the one exception to the rule that work goes on only with a new confirmation.
- A model request that the host refuses with no flag has its own text.
- A failure of the host in the cause of an error is a failure of the host. Thus a file read that the host refuses pauses the work, also from a script.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `host-hooks`: the gate `confirmAccess`, and the text of a refused model request.
- `sandbox-leases`: a command needs the confirmation of the host.
- `harness-sandbox-exec`: an exec with no confirmation holds its output.
- `work-pause`: a failure of the host counts also as the cause of an error.
- `script-tools`: a failure of the host at a nested call ends the script.

## Impact

- `src/sandbox/leases.ts`, `src/sandbox/exec.ts`, `src/sandbox/client.ts`, `src/catalog/sign-in.ts`, `src/providers`, `src/tools/script/run-script.ts`, `src/runtime/assemble.ts`. No migration.
- `LeaseBinding` gets the necessary field `pause`. `SandboxClient.exec` gets an optional last parameter.
- A host that gives no `confirmAccess` sees no change for a command.

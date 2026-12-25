# Proposal

## Why

A save of an agent file, a skill file, or a template file sends only the new text, and the server writes it over the file. If the file changed after the client read it, for example in a second window, through the chat, or in a text editor, the save removes that change with no message. The store keeps no old version of an agent or a skill, thus the change is lost.

## What Changes

- Each read of an agent file, a skill file, and a template file gives a `digest` of the file. The detail of a custom agent gives it too.
- **BREAKING**: each save names the digest that it builds on in `baseDigest`, or `null` for a new file. A change of the prompt or the description of an agent names it too.
- A save whose base is not the file on the disk gets 409 `stale_revision`, and the server writes nothing.
- `inflexa agent set` takes `--base-digest <digest>`, and `inflexa agent show` prints the digest. Without the option, the command writes as before.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `custom-agents`: the save of the file, the prompt, and the description.
- `custom-skills`: the save of one file.
- `custom-templates`: the save of one file.

## Impact

- `cli/src/modules/customization/service.ts`, `agent_files.ts`, `catalog.ts`, `cli/src/lib/hash.ts`.
- `cli/src/api/customization.ts`, `cli/src/server/routes/customization.ts`, `cli/src/client/commands/customization.ts`, `cli/src/cli/index.ts`.
- The browser app must send `baseDigest`. It ships with the CLI.
- `API_VERSION` stays 17, because no released CLI has 17.
- No migration and no new dependency.

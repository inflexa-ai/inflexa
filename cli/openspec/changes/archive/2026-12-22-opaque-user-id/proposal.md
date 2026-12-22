## Why

The cli writes the email of the user as the key of the user agent and as `inflexa:email` (issue #1101). A document is signed and append-only, thus an export gives the email to each reader, and nobody can remove it without a new signature. The format of the kernel permits only an opaque stable id as the key (`prov-kernel/SPEC.md`, "Agents").

## What Changes

- The user agent is `u-` plus 16 hexadecimal digits of the SHA-256 of the OIDC subject. The cli passes no email.
- A session with an email and no subject gives the anonymous agent.
- A stored document keeps the agent that an email keys. There is no rewrite.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `prov-run-events`: the identity of the user agent.
- `tui-harness-chat`: the author of a chat turn stays the email, and it is no longer the same value as the user agent.

## Impact

- `currentUserActor` in `cli/src/modules/prov/prov.ts`, and `cli/src/modules/auth/whoami.ts`.
- An analysis that has a document from before this change shows more than one user agent for one person after the next user action.

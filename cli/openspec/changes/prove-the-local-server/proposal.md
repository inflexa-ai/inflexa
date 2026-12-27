# Proposal

## Why

A client finds the server through the discovery file, and it must be sure that the listener on the port is that server before it sends anything.

## What Changes

- The server proves that it holds the secret of the discovery file, on a new route with no credential.
- A client asks for the proof before each request. It sends the token, a chat, or a sign-in only after the proof.
- `inflexa server stop` stops a server that cannot prove itself with a signal to its process.

## Capabilities

### Modified Capabilities

- `local-server`: the proof of the server, and the stop of a server that has none.

## Impact

- `src/client/`, `src/server/app.ts`, and `src/lib/server_proof.ts`.
- A server of an older version has no proof. The client says to stop it and to start it again.
- `API_VERSION` stays, because the route is new.

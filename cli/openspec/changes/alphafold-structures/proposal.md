# Proposal

## Why

A chat can show a card with a protein structure of AlphaFold DB. The page of the licensed app connects to its own server only, thus the card cannot load the model. The server can fetch it for the page, and the policy of the page stays strict.

## What Changes

- A new route `GET /api/v1/structures/alphafold/:name` gives one model file of AlphaFold DB. The client sends the name of the file, never a URL.

## Capabilities

### Modified Capabilities

- `local-server`: the server gives a model of AlphaFold DB.

## Impact

- `cli/src/server/routes/structures.ts` (new) and `cli/src/server/app.ts`.
- The route is additive, thus `API_VERSION` stays.
- The server sends one request to `alphafold.ebi.ac.uk` for each model that a person opens.

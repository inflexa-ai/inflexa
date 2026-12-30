## Context

The local chat server uses the schemas and parts of the harness. The previous pin change supplies a data reader image and removes the reader capability flag.

## Decisions

- Keep the schemas of the harness as the source for view fields. Exercise the HTTP route with a comparison and a chart that uses the new roles.
- Use the existing digest pin for the reader. Its container test covers the reader result directly.
- Keep the local API at version 21 under `/api/v1`. The view fields are additions to the harness contract.

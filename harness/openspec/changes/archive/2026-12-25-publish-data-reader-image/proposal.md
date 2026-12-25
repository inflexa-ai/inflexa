# Proposal

## Why

Nothing publishes the image of the data reader, thus no host can run it without a build of its own. AWS Lambda also gives a call to a program through its own interface, and the image does not speak it.

## What Changes

- A workflow that a person starts publishes the image for amd64 and arm64, with a provenance for each digest.
- The image holds the AWS Lambda Web Adapter. It gives the calls of a function to the port of the reader. Outside of Lambda, nothing starts it.
- `dev.sh image` starts the image as a service and as a function, with the emulator of AWS Lambda.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `data-reader-access`: the same image also answers as a function of AWS Lambda.

## Impact

- `images/data-reader`: `Dockerfile`, `dev.sh`, `README.md`, and one fixture. No code of the reader changes.
- A new dependency of the image: the adapter, 3 MB, with a digest pin. Without it, the reader needs its own client for the interface of Lambda, or a second image.
- The target `function` of the Dockerfile takes the emulator from `public.ecr.aws/lambda/provided:al2023`, with a digest pin. Nothing ships it.
- `.github/workflows/data-reader-publish.yml`.
- The CLI does not change. Its pin needs the digest of the first publish.

# Design

## Decisions

**One wrapper around `fetch` holds the bounds of the wire.** The client of the endpoint gets a `fetch` that refuses a redirect and counts the bytes of the body. The count is of the bytes after the decompression.

**The limit is fixed.** 32 MiB holds about 1,000 vectors of 1536 numbers, and the largest batch of the harness that has a limit is 32 texts. No host needs to set it.

**A wrong width is an error with a value.** The provider declares its width, and the index of a host has that width, thus a vector of another width has no use. `vectorWidth` on the error lets a host measure a model with the same call. A second function for that would send the same request in a second way.

**The signal is optional.** Most callers have no signal, and a call with none behaves as before.

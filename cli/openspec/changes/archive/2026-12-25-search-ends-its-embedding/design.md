# Design

## Decisions

**The wait keeps its own deadline beside the signal.** The local embedder starts its server before the request, and the signal does not end that start. With the signal only, a slow start would hold the answer. This is the pattern of the embedding probe at the boot.

**A client that leaves does not end the request.** The deadline already bounds it.

# Design

## Decisions

**The body holds the exact stored text.** The chain hash covers these bytes, thus the server does not parse the document and does not write it again.

**The body does not let a client verify the document.** The signature signs the chain hash, and the chain hash also covers the chain hash before it. The managed host leaves that earlier hash out of this body, and the local server does the same. `GET {A}/provenance/verify` does the check.

**The body has no time of the last change.** The managed host gives `updatedAt`. SQLite does not hold this time, and `updated_at` of the analysis is the time of a different change. A false time is worse than no time, and no page reads it.

**A document with no signature has an empty `signature` and an empty `chainHash`.** The managed host gives an empty text for such a document, and the shared page needs a text.

**404 for an analysis with no record.** The managed host answers the same, and the page shows its empty state.

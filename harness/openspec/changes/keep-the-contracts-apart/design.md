# Design

## Decisions

**The contract parses the records itself.** It needs a schema of a record and one of an empty record, and `zod` is there already. The alternative, a move of `lib/unknown-containers` into `contracts/`, changes each module that imports it, and it makes a helper of the harness a part of the contracts.

**The test reads the runtime imports.** An import of a type is not in the published module, thus it can come from outside. No other contract can load the import pipeline, because the pipeline brings the code of the catalog with it. The test names the pipeline as the exception, and it fails when the exception has no reason any more.

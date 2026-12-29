# report-value-resolution Specification

## Purpose

Define the production realization of the value tier. The grounding contract declares
the resolver seam, and the fixture realization serves the tests. This capability is
the realization that reads real artifacts: the identity compare, the host fast path
under a cap, and the sandbox fall-through for everything else.

The host arm is a fast path only, and correctness never depends on it. Any doubt —
an over-cap file, an unknown format, a parse fault — takes the sandbox arm. That arm
runs one fixed harness-authored script in an ephemeral container, on the rails of
the data profile. Thus no agent sits between the data and the proof, and no standing
machine exists.

## Requirements

### Requirement: One production resolver behind the one seam
The harness MUST give one production `ReferenceResolver` realization. The preview and the record gate MUST resolve through the same realization. The realization MUST select its read strategy internally, thus a caller never names a strategy.

#### Scenario: One seam serves the preview and the gate
- **WHEN** the preview and the record gate each resolve the same reference
- **THEN** each gets the value from the same realization, and the answers agree

### Requirement: The identity compare runs at every size
The realization MUST compare membership and the content hash before any read of cells. The hash compare MUST use a streamed read, and it MUST run for a file of any size. A mismatch MUST fail with `hash-mismatch` before any parse.

#### Scenario: A drifted file fails before a parse
- **WHEN** the bytes at a pinned path hash to a different value than the pin
- **THEN** resolution fails with `hash-mismatch`, and no parser runs

### Requirement: The host fast path under the cap
The realization MUST parse CSV, TSV, MAF, JSON, and parquet on the host for a file at or under the cap, in a bounded decode worker. The parquet read MUST use a pure-JavaScript reader, thus no native library enters the package. It MUST read pages that are uncompressed or use snappy, gzip, brotli, or zstd. The cap MUST be a composition-root value with a 16 MiB default. The host arm MUST parse a strict dialect only. A table whose cells pass 1,000,000 MUST NOT decode on the host.

#### Scenario: A small CSV resolves in process
- **WHEN** a reference addresses a cell in a 2 MiB CSV
- **THEN** the host arm gives the cell, and no sandbox starts

#### Scenario: The embedder tunes the cap
- **WHEN** the composition root sets a 4 MiB cap
- **THEN** a 10 MiB file takes the fall-through

#### Scenario: A parquet file with zstd pages resolves in process

- **WHEN** a reference addresses a cell of a parquet file with zstd pages, under the cap
- **THEN** the host arm gives the cell

### Requirement: The fall-through takes every doubt
An over-cap file, a table over the cell budget, a decode that ran out of memory, an unknown format, and a host parse fault MUST take the fall-through. The host arm MUST NOT give a partial or guessed answer. Thus correctness never depends on the host parser. The realization has no sandbox arm, thus the fall-through gives a typed failure and no value.

#### Scenario: A parse fault falls through
- **WHEN** the host parser fails on an odd CSV dialect
- **THEN** the reference fails with `extraction-unavailable`, and the failure gives no guessed value from the host fault

#### Scenario: A table over the cell budget falls through
- **WHEN** a reference addresses a cell of a parquet file of 2,000,000 cells
- **THEN** the reference fails with `extraction-unavailable`, and the file is not decoded

### Requirement: One assert semantics for each realization
The assert rules MUST live in shared functions, and both realizations MUST call them. The rules are the tolerance compare, the percent-fraction rule, and the citation assert. Thus the fixture stays the executable specification of the value tier.

#### Scenario: The two realizations agree on a tolerance
- **WHEN** the fixture and the production realization match one assert with one tolerance
- **THEN** the two give the same outcome

### Requirement: The production realization batches in prepare
When the validator calls `prepare`, the realization MUST group the references by artifact, read each file one time, and fill a cache. After a prepare, `resolve` MUST answer from the cache. A resolve with no prior prepare MUST still answer, at the cost of a per-reference read.

#### Scenario: One file read serves many references
- **WHEN** ten references address one artifact and the validator runs prepare
- **THEN** the realization reads the artifact one time

### Requirement: A chart resolves each of its references
The resolution pass MUST resolve each reference of a chart block: the binding, the track, the tree of each axis, and each statistic. The block walk MUST give each reference of a chart a slot: `binding`, `track`, `tree:x`, `tree:y`, or `statistic:N`, where N is the place of the statistic in the block. The walk gives the slots in this order. The preview and the record gate MUST share this one pass, thus the two refuse the same references.

A failure MUST name the block and the slot, thus the agent repairs one reference of one block. The pass MUST keep the value of the binding under the block id. It MUST keep the value of each other slot under the block id and the slot.

The track and each tree MUST resolve as a binding does: the pin, the row bound, the column subset, and the column match apply. The column match of the track MUST read the track table, and the column match of a tree MUST read its tree table. Neither match reads the bound table. A statistic MUST resolve as a metric value does, and the same assert rules apply.

The value bridge MUST map the resolved values onto the render value of the chart. The render value holds the rows of the binding, the rows of the track, and the rows of the tree of each axis. It also holds each statistic with its label, in block order. A track that resolves to no table MUST give a bridge mismatch that names the `track` slot. A tree that resolves to no table MUST give a bridge mismatch that names the slot of its axis. A statistic that resolves to no scalar MUST give a bridge mismatch that names its slot.

#### Scenario: Each slot of a chart resolves
- **WHEN** the pass resolves a chart with a track and two statistics against the fixture resolver
- **THEN** the binding value sits under the block id, and the track and each statistic sit under their slots

#### Scenario: A failed statistic names its slot
- **WHEN** the locator of the first statistic addresses a row that its table does not hold
- **THEN** the pass fails with `locator-out-of-range`, and the failure names the block and `statistic:0`

#### Scenario: An absent track column refuses
- **WHEN** the `end` of a track names a column that the track table does not hold
- **THEN** the pass fails, and the failure names the block, the `track` slot, and the absent column

#### Scenario: The record gate refuses the same statistic
- **WHEN** the record gate validates a chart whose statistic pins a stale hash
- **THEN** the gate refuses with `hash-mismatch`, and the failure names the slot of the statistic

#### Scenario: The render value carries the track and the statistics
- **WHEN** the bridge maps a chart with a resolved track and two resolved statistics
- **THEN** the render value holds the rows of the track and the two values with their labels, in block order

#### Scenario: A statistic of the wrong type is a mismatch
- **WHEN** a statistic of a chart resolves to a table
- **THEN** the bridge refuses, and the mismatch names the block and the slot of the statistic

#### Scenario: Each tree resolves under the slot of its axis
- **WHEN** the pass resolves a heatmap with a tree on `x` and a tree on `y` against the fixture resolver
- **THEN** each tree table sits under `tree:x` or `tree:y`, and the binding value sits under the block id

#### Scenario: An absent tree column names its slot
- **WHEN** the `height` of the tree of `y` names a column that the tree table does not hold
- **THEN** the pass fails, and the failure names the block, the `tree:y` slot, and the absent column

#### Scenario: The record gate refuses a stale tree
- **WHEN** the record gate validates a chart whose tree of `x` pins a stale hash
- **THEN** the gate refuses with `hash-mismatch`, and the failure names the `tree:x` slot

#### Scenario: The render value carries the trees
- **WHEN** the bridge maps a chart with a resolved tree on each axis
- **THEN** the render value holds the rows of each tree under its axis

### Requirement: A reference on the fall-through is a typed failure
A reference on the fall-through path MUST fail with the reason `extraction-unavailable`. The detail MUST state that the realization reads no file outside the host arm. The host arm MUST keep serving the under-cap files. No sandbox starts for a reference.

#### Scenario: The under-cap majority survives the fall-through
- **WHEN** a document holds one over-cap reference and nine under-cap references
- **THEN** the nine resolve, and the one fails with `extraction-unavailable`
- **AND** no sandbox starts

### Requirement: The read cache of the process is bounded by cells
The read store of the report path MUST hold one bounded cache for the process. It MUST drop the least recently used entry while the cells of the held rows pass 2,000,000, or while the entries pass 128. A dropped entry costs one read again, and it is never wrong.

#### Scenario: Large tables of two analyses
- **GIVEN** a cache that holds the rows of two tables of 900,000 cells each, of two analyses
- **WHEN** a pass of a third analysis reads a table of 500,000 cells
- **THEN** the cache drops the rows of the older table, and it holds the rows of the other two

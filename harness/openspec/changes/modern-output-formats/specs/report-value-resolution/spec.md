# Spec Delta

## MODIFIED Requirements

### Requirement: The host fast path under the cap
The realization MUST parse CSV, TSV, JSON, and parquet on the host for a file at or under the cap, in a bounded decode worker. The parquet read MUST use a pure-JavaScript reader, thus no native library enters the package. It MUST read pages that are uncompressed or use snappy, gzip, brotli, or zstd. The cap MUST be a composition-root value with a 16 MiB default. The host arm MUST parse a strict dialect only. A table whose cells pass 1,000,000 MUST NOT decode on the host.

#### Scenario: A small CSV resolves in process
- **WHEN** a reference addresses a cell in a 2 MiB CSV
- **THEN** the host arm gives the cell, and no sandbox starts

#### Scenario: The embedder tunes the cap
- **WHEN** the composition root sets a 4 MiB cap
- **THEN** a 10 MiB file takes the fall-through

#### Scenario: A parquet file with zstd pages resolves in process

- **WHEN** a reference addresses a cell of a parquet file with zstd pages, under the cap
- **THEN** the host arm gives the cell

## ADDED Requirements

### Requirement: The decoder of the sandbox readouts is in the code of the package
The published package MUST hold the text of the sandbox decoder in one of its JavaScript modules. A host that bundles the package into one file MUST get each sandbox readout with no more files and no wiring.

The Python file stays the one source of that text. The build of the package writes the module from the file.

#### Scenario: A compiled host reads an h5ad file

- **GIVEN** a host that is compiled into one executable, with no file of the package beside it
- **WHEN** the scan reads the structure of an h5ad file with a sandbox
- **THEN** the sandbox runs the decoder of the package
- **AND** the readout carries the root keys of the file

#### Scenario: The module of the package holds the Python file

- **WHEN** the build of the package ends
- **THEN** the module gives the text of `container_readout.py`, byte for byte
- **AND** the module loads with no other file of the package

## MODIFIED Requirements

### Requirement: A deterministic scan enumerates the staged input tree

The harness SHALL provide an input scan that walks a staged input tree and returns a
structured manifest without invoking a language model. Per file the manifest SHALL carry
the path relative to the analysis root, the byte size, the extension chain, and a format
identified from magic bytes where the scan reads the file, else from its set or its extension.
The names and the sizes SHALL come from the listing. The scan SHALL read the first bytes of one
member for each format and wrapper that the names of a set show, up to 16 for one set, and of each file of no
set, up to the bound of the leftovers. The other members with the same names of format and wrapper SHALL take
what the read member is. A file that no read speaks for SHALL keep the format and the wrapper of its name. For formats the scan recognises
it SHALL additionally carry a header readout obtained by reading a bounded prefix or a
bounded document — never by decoding a file in full.

Decoding SHALL be split by what it needs. Prefix-sufficient readouts — magic-byte
identification, delimiter sniffing, compressed-prefix peeks, text header lines — SHALL run
in the harness process over the workspace read seam, as ordinary linted TypeScript.
The Parquet readout, which reads the footer under a cap of 16 MiB, and the DOCX and XLSX readouts, which read a document under a byte cap and a zip
entry under a cap, SHALL run in a decode worker of the host (see the host-memory-bounds
spec). The HDF5 family (HDF5, h5ad, h5mu, h5Seurat, loom, cool, mcool) and PDF SHALL decode in the sandbox. The source of that decoder SHALL be a linted, test-covered Python
file — not a string written by hand in a module, which is unlintable, untestable, and
invisible to review. A wrapped container SHALL read as a prefix. With a lease
that holds no sandbox, a sandbox readout SHALL carry a reason that names the missing sandbox.

Header readout SHALL be performed per set, not per file: a bounded number of members per
set, plus the leftover and singleton files individually, up to a bound of their own. A
scan that decoded every file would make enrichment cost scale with input size, which is the
cost this capability exists to remove — and leftovers are not bounded by the menu, so a
tree of one-off files would restore that cost through them. Leftovers past the bound SHALL
be counted and the count surfaced on the menu, so an agent shown a header for some
leftovers and not others is told which. The reads SHALL run at bounded concurrency.

The sandbox decoder SHALL report per path and survive its batch: one unreadable container
SHALL NOT cost the readouts of the files beside it. A path the decoder produced nothing
for SHALL carry a diagnosable reason drawn from the exec's own outcome — its exit status,
its stderr, or its timeout — because "reported nothing" alone names no fault a reader can
act on.

The scan SHALL be the sole enumeration pass. The profiler agent SHALL NOT be required to
issue one command per input file to discover structure.

#### Scenario: The scan reports format from content, not extension

- **WHEN** the scan encounters a gzip-compressed VCF whose name ends `.vcf.gz`
- **THEN** the manifest entry SHALL name the format and the wrapper from the first bytes of one file of its set
- **AND** SHALL carry the header fields read from a bounded prefix of the decompressed stream

#### Scenario: A prefix-decodable format needs no sandbox

- **WHEN** the scan reads the header of a delimited text file or a gzip-wrapped text format
- **THEN** the readout SHALL run in the harness over the workspace read seam
- **AND** SHALL NOT require a sandbox round trip

#### Scenario: A Parquet schema reads in the host

- **WHEN** the scan reads the schema of a Parquet file whose footer is at most 16 MiB
- **THEN** the readout SHALL run in a decode worker of the host, with no row decoded
- **AND** SHALL carry the column names and the row count
- **AND** SHALL NOT require a sandbox round trip

#### Scenario: A binary container decodes in the sandbox via the packaged decoder

- **WHEN** the scan reads the structure of an h5ad file
- **THEN** the readout SHALL run in the sandbox through the Python decoder of the package
- **AND** the source of that decoder SHALL be a reviewable Python file

#### Scenario: An HDF5 readout with no sandbox names the missing sandbox

- **GIVEN** a lease that holds no sandbox
- **WHEN** the scan reads the structure of an HDF5 file
- **THEN** the readout SHALL carry a reason that tells the agent to acquire a sandbox
- **AND** the host SHALL NOT parse the HDF5 bytes

#### Scenario: Header decode does not scale with file count

- **GIVEN** a tree of thousands of files forming a handful of sets
- **WHEN** the scan runs
- **THEN** it SHALL decode headers for a bounded number of files per set plus the leftovers
- **AND** SHALL NOT decode a header per file

#### Scenario: Leftover readouts are bounded and the bound is visible

- **GIVEN** a tree whose leftovers outnumber the readout bound
- **WHEN** the scan runs
- **THEN** it SHALL open at most that many leftovers
- **AND** the menu SHALL say how many it left unopened

#### Scenario: One corrupt container does not cost its batch

- **GIVEN** a batch of containers in which one is unreadable
- **WHEN** the decoder runs
- **THEN** every other container in the batch SHALL still carry its readout
- **AND** the unreadable one SHALL carry a reason naming what failed

#### Scenario: The reads of a scan do not grow with the count of the files

- **GIVEN** a drive with 3,000 files of one set and a sample sheet
- **WHEN** the scan runs
- **THEN** it reads the first bytes of at most two files
- **AND** each of the 3,000 files has the format and the wrapper of the member that was read

#### Scenario: Files with no extension

- **GIVEN** a folder with 200 gzip files whose names have no extension and form one set
- **WHEN** the scan runs
- **THEN** it reads one of them, and each one has the wrapper `gzip`

#### Scenario: Compressed and plain members in one set

- **GIVEN** a set whose members end in `.csv` and in `.csv.gz`
- **WHEN** the scan runs
- **THEN** it reads one member of each, and only the `.csv.gz` members have the wrapper `gzip`

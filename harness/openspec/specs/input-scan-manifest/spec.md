# input-scan-manifest Specification

## Purpose
The deterministic scan of the staged input tree that the data profile runs before the profiler agent. The scan reports observable facts, for example the sets of files that share a name template and the slots that vary. The profiler agent decides the groups and their meaning, because the scan cannot know what a set means.

## Requirements

### Requirement: The scan reports observations; the agent decides the grouping

The scan SHALL report **what is observable** about the staged input tree and SHALL NOT decide
how the tree is grouped. The scan reports `sets` — files matching one mined name template —
and, per set, its `slots`: the template positions whose token varies, each with a
distinct-value count and a bounded sample of observed values. Deciding which files
constitute a *group*, which slots show a *variation*, and what any of them mean is the
profiler agent's responsibility (see the data-profile-init spec). This is the governing
constraint of this capability, and every requirement below is subordinate to it.

The two SHALL NOT share vocabulary. The manifest SHALL NOT emit a field named `groups` or
`dimensions`, and its output SHALL NOT be shaped so that copying it constitutes a valid
profile. A set is a mechanical fact: these names instantiate one template. A group is a
claim about meaning: these files are the same sort of thing. The scan can establish the
first and cannot establish the second.

The agent's groups SHALL NOT be required to correspond one-to-one with detected sets. The
targets of a note (see the file-notes spec) exist precisely because they do not: the agent MAY
make several groups of one set, one group of several sets, or a group of explicit paths.

#### Scenario: The manifest carries no groups or dimensions

- **WHEN** the scan returns a manifest
- **THEN** it SHALL NOT contain a field named `groups` or `dimensions`
- **AND** its sets SHALL be presented as observations of name structure, not as a grouping of the dataset

#### Scenario: The agent splits one set into two groups

- **GIVEN** a manifest reporting one set whose slot takes the values `treated` and `control`
- **WHEN** the agent determines these are two arms rather than members of one collection
- **THEN** it SHALL be able to author two groups over the one set

#### Scenario: The agent merges two sets into one group

- **GIVEN** a manifest reporting two sets whose files serve the same analytical role
- **WHEN** the agent determines they are one group
- **THEN** it SHALL be able to author one group covering both sets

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

### Requirement: A decoder line that is not complete JSON costs only its own readout
The input scan MUST skip a decoder output line that is not complete JSON. It MUST keep each readout that a complete line gives.

The sandbox keeps a bounded part of the decoder output, and a timeout can stop the decoder in the middle of a write. Thus the last line of the output can be cut. A cut line names no path that the scan can trust. A path that only a cut line names gets the reason from the outcome of the exec. A path that the decoder reported nothing for gets the same reason. When the sandbox cut the output at its byte cap, that reason MUST name the cut output.

#### Scenario: A cut last line keeps the readouts before it
- **GIVEN** a decoder output that holds two complete readout lines and then the start of a third line
- **WHEN** the scan reads the output
- **THEN** the paths of the two complete lines carry their readouts
- **AND** the scan gives a result, not an error

#### Scenario: A path that only the cut line names carries a reason
- **GIVEN** a decoder output whose only line for a path is cut
- **WHEN** the scan reads the output
- **THEN** that path carries a reason from the outcome of the exec

#### Scenario: A path lost to the output cap names the cut output
- **GIVEN** a decoder output that the sandbox cut at its byte cap, and a path that only the cut line names
- **WHEN** the scan reads the output
- **THEN** that path carries a reason that names the cut output

### Requirement: The scan recognises the bioinformatics formats the platform accepts

The scan SHALL identify, at minimum, the formats the platform's agents are equipped to
analyse, so that a file's `format` is a fact rather than an extension guess:

- **Variants** — VCF, BCF, and their tabix/CSI indexes
- **Alignments** — SAM, BAM, CRAM, and their indexes
- **Sequence** — FASTA, FASTQ, and their bgzip-compressed forms, GenBank
- **Intervals and annotation** — BED, narrowPeak, broadPeak, bedGraph, GFF/GFF3, GTF, WIG, bigWig, bigBed, chain
- **Matrices and containers** — HDF5, h5ad, h5mu, h5Seurat, loom, cool and mcool, Matrix Market with its barcode and
  feature sidecars, Zarr, RDS
- **Tabular** — CSV, TSV, and other delimited text with the delimiter sniffed, Parquet, Arrow, Feather, Excel, MAF, GMT,
  BIOM, SQLite
- **Genotype** — PLINK bed/bim/fam and pgen/pvar/psam
- **Chemistry and structure** — SDF, MOL/MOL2, SMILES, PDB, mmCIF, BinaryCIF
- **Trees** — Newick, Nexus
- **Mass spectrometry** — mzML, mzXML, mzIdentML, MGF, mzTab, imzML
- **Cytometry** — FCS
- **Arrays** — IDAT, CEL
- **Imaging** — DICOM, NIfTI, NRRD, OME-TIFF, SVS, NDPI, MRXS, iSyntax, CZI, ND2, LIF, PNG, JPEG, GIF, WebP, SVG
- **Documents, code, and config** — PDF, DOCX, HTML, Markdown, notebooks, Python, R, JSON, YAML
- **Archives** — ZIP, tar

Where the first bytes give a wider format, for example HDF5 or TIFF, the extension SHALL name the special one. An
extension of another format SHALL NOT win over the bytes. A BIOM file is JSON or HDF5, thus one with the bytes of HDF5
SHALL report HDF5, which gives it the readout of its container.

Compression wrappers (gzip, bgzip, zstd, bzip2) SHALL be reported alongside the inner format
rather than in place of it, because `.vcf.gz` is a VCF and a shape observed on the wrapper
would present unrelated data as mechanically alike.

An unrecognised format SHALL be reported as unknown with its extension chain preserved. The
list is a floor, not a closed set, and an unknown format SHALL NOT prevent a file from joining
a shape — shape observation depends on names and sizes, which are always available.

#### Scenario: A compressed format reports its inner type

- **WHEN** the scan encounters `sample.vcf.gz`
- **THEN** it SHALL report the format as VCF with a gzip wrapper
- **AND** SHALL NOT report the format as gzip

#### Scenario: An extension that contradicts the bytes

- **WHEN** the scan reads `counts.csv`, and its first bytes are those of HDF5
- **THEN** it SHALL report the format as HDF5

#### Scenario: An unknown format still joins a shape

- **GIVEN** 200 files of a format the scan does not recognise, sharing a name structure
- **WHEN** the scan runs
- **THEN** it SHALL report the format as unknown with the extension chain preserved
- **AND** SHALL still report them as one shape with its variable position

### Requirement: Files with no shared name structure are reported in aggregate

Files whose name matches no mined template SHALL be reported as leftovers in a single
aggregate carrying a count and a bounded sample of paths. The scan SHALL NOT report one
set per such file: a tree of arbitrarily named files would otherwise produce a set count
proportional to the file count, which is the unbounded output this capability exists to
prevent.

The aggregate is an observation like any other. Whether those files are notable singletons
worth individual description, an explicit group gathered by path, or an unclassified
remainder is the agent's determination.

#### Scenario: Arbitrary filenames collapse into one aggregate

- **GIVEN** many files whose names share no structure with any other file
- **WHEN** the scan runs
- **THEN** the manifest SHALL report one aggregate with their count and a bounded path sample
- **AND** SHALL NOT report one set per file

### Requirement: The scan mines templates over the full relative path

The scan SHALL mine name templates over the **whole relative path** — directory segments,
stem, and dotted suffix chain — deciding per position whether the token is a literal or a
slot. Identity that lives in a directory segment SHALL be a slot like any other: a tree
whose per-entity variation is expressed as one directory per entity is structure, not
absence of structure.

The token classes SHALL include an opaque-identifier class: long, high-entropy tokens
(machine-issued upload and object identifiers) SHALL be recognised as identifiers and
matched as a class, not treated as distinct literals that fragment the template space.
Dotted suffix chains SHALL be minable as slots — a categorical token inside the chain is a
varying position, not part of the file extension.

Template proliferation SHALL be bounded by a description-length criterion: a split into
more templates must pay for itself in shorter member descriptions, so near-identical
templates collapse rather than multiply.

Per slot the scan SHALL report the number of distinct values and a bounded sample of those
values. The value sample is normative and is the material the agent's decision rests on: a
count alone cannot distinguish an entity identifier from a categorical label from a shard
index, and those readings imply entirely different groups. Where more than one slot varies,
the scan SHALL report the per-slot structure and their co-occurrence, never a single flat
file count.

#### Scenario: Identity in a directory segment forms a cross-directory set

- **GIVEN** files laid out as `cohort/<subject>/<sample>/<sample>__calls.vcf.gz` across many subjects
- **WHEN** the scan runs
- **THEN** it SHALL report one set spanning those directories with subject and sample slots
- **AND** SHALL NOT report the files as unstructured because no single directory holds them all

#### Scenario: Opaque identifiers do not fragment the template

- **GIVEN** files whose stems embed long machine-issued identifiers unique per file
- **WHEN** the scan runs
- **THEN** those tokens SHALL be classed as one identifier slot
- **AND** the files SHALL join one set rather than one set each

#### Scenario: A categorical suffix chain is a slot, not an extension

- **GIVEN** files named `<sample>__calls.<class>.<caller>.vcf.gz` where `<class>` and `<caller>` each take a few values
- **WHEN** the scan runs
- **THEN** `<class>` and `<caller>` SHALL be reported as slots with their value sets
- **AND** the format SHALL be reported as VCF, not as an unknown compound extension

#### Scenario: Nested variation is reported per slot

- **GIVEN** a set whose template carries subject, timepoint, and replicate slots
- **WHEN** the scan runs
- **THEN** the manifest SHALL report the three slots with their distinct-value counts
- **AND** SHALL NOT report only the set's total file count

#### Scenario: Slot co-occurrence distinguishes a full crossing from a partial one

- **GIVEN** a set whose two slots take 8 and 3 values
- **WHEN** the menu renders it
- **THEN** it SHALL report how many combinations were observed against the full cross product
- **AND** an incomplete crossing SHALL be named as one

### Requirement: Token correspondence across sets is reported with evidence

The manifest SHALL report slot correspondence across sets with its evidence and SHALL NOT
assume it. Where two sets' slots draw on overlapping value sets, the manifest SHALL report
each set's observed values and the overlap between them, and SHALL NOT present the sets as
sharing one variation — whether they do is the agent's determination, recorded as the
places of a variation (see the data-profile-init spec).

Where the same token appears in both a directory segment and the stem of one path, the
scan SHALL cross-check the two positions and report them as one identity slot rather than
two independent slots.

#### Scenario: Overlap is reported, including its gaps

- **GIVEN** two sets whose identity slots overlap on most but not all values
- **WHEN** the scan runs
- **THEN** the manifest SHALL report the overlap and name the values present in one set and absent from the other

#### Scenario: A repeated token is one slot

- **GIVEN** paths where the sample token appears as both a directory segment and a stem prefix
- **WHEN** the scan runs
- **THEN** the manifest SHALL report one identity slot spanning both positions

#### Scenario: Non-overlapping value sets are not presented as one variation

- **GIVEN** two sets whose slot values do not overlap
- **WHEN** the scan runs
- **THEN** the manifest SHALL report them as unrelated value sets rather than asserting a shared variation

### Requirement: The menu is both injected and callable

The data-profile body SHALL run the scan before the profiler agent loop and place the
resulting menu — the detected sets with their slots, the quarantine summary, and the
leftover aggregate — in the agent's briefing, in place of an enumeration of input paths.
The scan is always required and its result does not depend on agent judgement, so spending
an agent turn to request it is waste, and a briefing carrying thousands of bare paths
consumes context that carries no structure.

The menu SHALL be bounded. Its set list SHALL carry at most a fixed number of entries;
beyond the bound the remainder is aggregated with an explicit overflow note, so an elided
tail is a fact the agent can see and act on rather than a silent truncation. A walk that
stopped at its own file ceiling SHALL be stated on the menu prominently: every count on it
is then a count over part of the tree, and a grouping authored as though it were complete
is wrong in a way nothing later reveals.

A set small enough to describe member by member SHALL be listed member by member. A note on
a file is keyed by path, so an agent shown one example of five cannot write a note on
the other four — the bound is on the listing, not on the set.

The menu SHALL nudge toward several groups on any set that is residue rather than structure: one
no sharper template explained, or one whose format census says its members are not a single
substrate.

The harness SHALL additionally expose the scan as a `scan_inputs` tool accepting a path,
so the agent can re-scan a subtree. A re-scan is informational: it refines what the agent
knows, and the targets of the notes still address the menu the body rendered (see the
data-profile-init spec).

#### Scenario: The briefing carries the menu, not an enumeration

- **GIVEN** an analysis with thousands of staged input files
- **WHEN** the profiler's briefing is assembled
- **THEN** it SHALL carry the detected sets with their slots and value samples
- **AND** SHALL NOT carry one line per input file

#### Scenario: A menu past its bound says so

- **GIVEN** a tree producing more sets than the menu bound
- **WHEN** the briefing is assembled
- **THEN** the menu SHALL carry the bounded list plus an aggregate naming how many sets were elided

#### Scenario: A truncated walk says so before anything else

- **GIVEN** a tree larger than the walk's file ceiling
- **WHEN** the briefing is assembled
- **THEN** the menu SHALL state that it describes part of the tree
- **AND** the persisted accounting and the rendered orientation SHALL carry the same fact

#### Scenario: A small set is listed member by member

- **GIVEN** a set of a handful of members
- **WHEN** the menu renders it
- **THEN** it SHALL list every member's path rather than one example

#### Scenario: The agent re-scans a subtree

- **WHEN** the agent calls `scan_inputs` with a path beneath the analysis root
- **THEN** it SHALL receive a manifest scoped to that subtree

### Requirement: Junk and partial artifacts are quarantined before structure is observed

Before template mining, the scan SHALL quarantine files matching a curated junk list
(operating-system and sync-tool droppings), atomic-write temp idioms, and partial-download
temp patterns. Quarantined files SHALL NOT join sets, SHALL NOT count toward membership,
and SHALL NOT enter the input signature (see the index-root-data-profile spec).

Quarantine SHALL be visible, never silent: the manifest SHALL carry a quarantine summary
with counts per reason and a bounded path sample, so a wrongly quarantined file is
discoverable by the agent and the user.

#### Scenario: A partial-download twin is quarantined

- **GIVEN** a completed data file beside a partial-download temp file of the same stem
- **WHEN** the scan runs
- **THEN** the completed file SHALL join its set and the temp file SHALL be quarantined
- **AND** the temp file SHALL NOT appear as a member or distort the set's template

#### Scenario: Quarantine is reported, not hidden

- **WHEN** the scan quarantines any file
- **THEN** the manifest SHALL carry a quarantine summary naming the reasons and counts

### Requirement: Known dataset markers claim their subtree

The scan SHALL recognise a curated list of dataset marker files — a feature-barcode matrix
triplet, a study metadata manifest, a dataset descriptor — and a recognised marker SHALL
claim its subtree as one set carrying the marker's identification. A claimed subtree SHALL
NOT be re-mined into name-template sets, because the marker identifies the collection more
precisely than its filenames can.

The marker list is a floor, not a closed set; growth of the catalogue is additive.

#### Scenario: A matrix triplet claims its directory

- **GIVEN** a directory holding a matrix file with its barcode and feature sidecars
- **WHEN** the scan runs
- **THEN** it SHALL report the directory as one marker-identified set
- **AND** SHALL NOT mine the three filenames into templates

### Requirement: Sets may span sibling directories

The scan SHALL cluster sibling directories whose contents agree on name template and
format census into one set rooted at their common parent, so a per-entity directory layout
is one set with the entity as a slot, not one observation per directory. Clustering SHALL
require strong agreement and a majority of siblings; a sibling that does not agree stays
outside the cluster. The agreement computation SHALL be extensible to content-schema
evidence when header readouts are available. The number of clusters that a sibling is
compared with SHALL have a fixed limit, thus the cost grows linearly with the siblings; a
sibling past the limit that joins no cluster SHALL stay on its own.

#### Scenario: Per-entity directories form one set

- **GIVEN** dozens of sibling directories, one per sample, each holding the same file layout
- **WHEN** the scan runs
- **THEN** it SHALL report one set rooted at the parent with a sample slot
- **AND** SHALL NOT report one observation per directory

#### Scenario: A disagreeing sibling stays out

- **GIVEN** sibling directories that agree except one holding unrelated content
- **WHEN** the scan runs
- **THEN** the agreeing siblings SHALL form the set and the outlier SHALL be reported separately

#### Scenario: Thousands of unlike siblings

- **GIVEN** a directory with more unlike subdirectories than the limit
- **WHEN** the scan runs
- **THEN** it SHALL keep each subdirectory past the limit on its own, and SHALL still form the set of the siblings that agree

### Requirement: Wrapper and companion variance is carried on the set, not split

Files differing only in compression wrapper SHALL be one set with the wrapper disagreement
recorded as a set property, not two sets. Companion files — same-stem helpers such as
indexes, checksums, and the spectra of an imzML file — SHALL attach to their data file: a member is the logical unit of a
data file plus its companions, membership counts logical units, and the scan SHALL compute
per-member completeness so a member missing an expected companion is visible.

#### Scenario: Mixed wrappers stay one set

- **GIVEN** a set where some members are gzip-compressed and some are not
- **WHEN** the scan runs
- **THEN** it SHALL report one set carrying the wrapper variance
- **AND** SHALL NOT split the set on compression

#### Scenario: A companion attaches to its member

- **GIVEN** a variant file beside its tabix index
- **WHEN** the scan runs
- **THEN** the two SHALL form one member and the set's count SHALL count them once

#### Scenario: The two uses of one extension

- **GIVEN** `tissue.imzML` beside `tissue.ibd`, and `hap.vcf` beside `hap.vcf.ibd`
- **WHEN** the scan runs
- **THEN** the first two SHALL form one member, and the last two SHALL stay two members

#### Scenario: A missing companion is visible

- **GIVEN** a set where most members carry an index companion and one does not
- **WHEN** the scan runs
- **THEN** the manifest SHALL report that member as incomplete rather than averaging the difference away

### Requirement: A host container readout reads a bounded part of the file

A container readout in the host MUST read only a bounded part of its file. A Parquet readout MUST read only the footer of its file, up to the table cap of `read_table`, and a DOCX or XLSX readout only up to a byte cap. A zip entry MUST decompress to at most a cap. The readouts of one scan MUST hold at most one decode slot. A readout past a bound MUST give a reason and MUST NOT fail the scan. The reason of a file past its byte cap MUST tell the agent to acquire a sandbox to read the file.

#### Scenario: A zip bomb in a document

- **GIVEN** a DOCX file whose entry declares more bytes than the entry cap, or declares fewer bytes than its compressed data holds, or whose index names the entry twice
- **WHEN** the scan reads its header
- **THEN** the readout opens no entry past the cap, and the entry gives a reason
- **AND** the host process continues

#### Scenario: A zip index with too many entries

- **GIVEN** a zip whose index declares more entries than its bytes can hold
- **WHEN** the host lists the zip
- **THEN** the list gives a refusal and no entries

#### Scenario: The readouts of one scan hold one decode slot

- **GIVEN** a scan with many DOCX targets
- **WHEN** the scan reads their headers
- **THEN** at most one decode slot is in use for them at a time

#### Scenario: The schema of a large Parquet file

- **GIVEN** a Parquet file of 2 GB with a footer of 40 KB
- **WHEN** the scan reads its header
- **THEN** the readout gives the columns and the row count, and it reads no row group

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

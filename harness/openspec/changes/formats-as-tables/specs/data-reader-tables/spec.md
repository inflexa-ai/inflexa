# Spec Delta

## ADDED Requirements

### Requirement: Scientific files give named tables

The reader SHALL give the existing table facts, rows, and aggregate answers for GMT, BIOM 1.0 JSON, and FASTQ. It SHALL refuse an invalid layout with `unsupported`. It SHALL bound each read and report `too-large` when a GMT or BIOM file exceeds its limit.

#### Scenario: GMT memberships
- **WHEN** a client opens a GMT file
- **THEN** the Sets table has one row per distinct pair of set and gene
- **AND** the reader skips empty gene fields

#### Scenario: BIOM abundances
- **WHEN** a client opens a BIOM 1.0 JSON matrix
- **THEN** Abundance gives the nonzero taxon, sample, and count rows, and Taxa and Samples give all IDs

#### Scenario: An invalid file
- **WHEN** the reader finds an invalid GMT, BIOM, or FASTQ record in the data it reads
- **THEN** it gives `unsupported`

### Requirement: The named tables have stable schemas

The reader SHALL give the columns in the listed order and types.

#### Scenario: The column definitions of the named tables
- **WHEN** a client asks for the facts of a supported file
- **THEN** the facts give these tables and columns in order

| File | Table name | Columns in order (`t` text, `i` integer, `n` number) |
| --- | --- | --- |
| `.gmt` | Sets | set (t), gene (t) |
| `.biom` (BIOM 1.0 JSON) | Abundance | taxon (t), sample (t), count (n) |
| | Taxa | taxon (t) |
| | Samples | sample (t) |
| `.fastq`, `.fq`, or either with `.gz` | Quality by position | position (i), reads (i), mean (n), q1 (n), median (n), q3 (n) |
| | Read length | length (i), reads (i) |
| | GC | gc_percent (i), reads (i) |
| | Duplicates | copies (i), sequences (i) |

### Requirement: GMT and BIOM reads have limits

GMT and BIOM SHALL refuse a source over 16 MiB or a table with more than 250,000 rows. A dense BIOM matrix SHALL have at most 250,000 cells. A sparse matrix SHALL have at most 250,000 entries. The reader SHALL reject negative or nonfinite abundances and duplicate IDs or sparse coordinates.

#### Scenario: A file over the bound
- **WHEN** a GMT or BIOM file exceeds its source or table limit
- **THEN** the reader gives `too-large`

### Requirement: FASTQ reads give a bounded sample

The reader SHALL process plain and gzip four-line records with Phred+33. It SHALL stop at the first read or decoded byte limit.

#### Scenario: FASTQ from a trimming tool
- **WHEN** a FASTQ file contains zero-length reads, dots for uncalled bases, or blank lines at the end
- **THEN** the reader counts the zero-length reads at length zero, excludes dots from the GC denominator, and skips the final blank lines

#### Scenario: FASTQ reaches the read limit
- **WHEN** the file has more than 100,000 reads
- **THEN** the tables describe at most the first 100,000 reads and the facts say that the sample is truncated

The reader SHALL stop after 100,000 reads or a decoded prefix of 64 MiB, whichever comes first. If the decoded prefix ends within a record, the reader SHALL discard the incomplete record and mark the sample truncated. The source reads have the existing 512 MiB byte budget. Exceeding that budget or the limit of 10,000 bytes for a record line within the prefix SHALL return `too-large`. A malformed complete record or unexpected EOF within a record SHALL return `unsupported`. The reader uses a lookahead to tell a sample at the exact limit from one with more data.

### Requirement: FASTQ statistics describe the sampled reads

The facts SHALL give `readSample: {count: number, truncated: boolean}`. The FASTQ statistics SHALL use the rules in the quality table scenario.

#### Scenario: FASTQ quality tables
- **WHEN** a client opens a plain or gzip FASTQ file
- **THEN** it gets Quality by position, Read length, GC, and Duplicates
- **AND** the facts give the read sample count and whether it is truncated

Positions start at 1. Quality is Phred+33. Quartiles use linear interpolation of sorted scores at zero-based ranks `(reads - 1) × p`. GC is the nearest integer percentage of called A, C, G, and T bases, with ties rounded up. Reads with no called bases do not enter the GC table. Duplicates count distinct full sequences at each copy count.

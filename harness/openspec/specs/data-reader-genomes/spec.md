# data-reader-genomes Specification

## Purpose
The data reader tells how many reads cover some places of a genome, and which variants a file lists there, from a place near the data. It calls no variant itself.

## Requirements

### Requirement: The facts of a genome file

For a BAM file, the reader SHALL name the viewer `alignments`, and for a VCF file, as plain text or in BGZF, the viewer `variants`. The facts SHALL have the sequences with their lengths, the samples, and whether the grant has an index. The reader SHALL find the format from the content.

#### Scenario: A file with its index
- **WHEN** a grant has a BAM or a VCF file and then its index
- **THEN** the facts have the sequences and the samples of the file, and `indexed` is true

### Requirement: The coverage of some places

A read `coverage` SHALL name 1 to 100 places with at most 10,000,000 bases together, the least mapping quality, and the depth that is enough. For each place, the answer SHALL have the count of the reads, the mean, the lowest, the median, and the highest depth, the count of the bases with a read and with enough reads, and the first 20 parts with fewer. The depth SHALL be the one of `samtools depth`. The answer SHALL say how many reads did not count, and why.

#### Scenario: A real exome
- **WHEN** a client asks for exon 2 of TP53 and for places beside it
- **THEN** each number is equal to the one of `samtools depth`, with the index and without it

#### Scenario: An index reads only its part
- **WHEN** a grant has an index, and the place is short
- **THEN** the reader takes only the part of the file around the place

#### Scenario: A deletion and an intron
- **WHEN** a read has a deletion or an intron over a base
- **THEN** it does not cover this base

#### Scenario: A place that the file does not have
- **WHEN** a place names an unknown sequence, or ends after its sequence
- **THEN** the answer is 404 `not_found`, or 400 `bad_request`

### Requirement: The variants at some places

A read `variants` SHALL name 1 to 100 places and 0 to 50 samples. For each place, the answer SHALL have the count of the listed variants, how many passed the filters of the caller, their kinds, and the count of the lines that say that the place is as in the reference. The answer SHALL list variants up to the limit of the request, with the genotypes of the asked samples. The reader SHALL call no variant itself.

#### Scenario: The variants of a real file
- **WHEN** a client asks for a gene in a VCF file of one sample
- **THEN** the variants, their filters, and their genotypes are the ones that `bcftools` gives

#### Scenario: A head that names no sequence
- **WHEN** a VCF file has no line for its sequences
- **THEN** the facts have the names of its index or of its lines, with no length

#### Scenario: More variants than the limit
- **WHEN** a place has 14 variants, and the limit is 2
- **THEN** the count is 14, and the answer lists 2

### Requirement: A damaged genome file gives no answer

A file that is cut, a block with a wrong checksum, and a line that does not have the form of the format SHALL give 422 `unsupported`, and never fewer reads or variants. An index SHALL give 422 `unsupported` when it has another count of sequences than its BAM file, when it names a place outside of a block, or when it does not end at the last record that has a place. Such an index is of another file, or older than its file, and its places would look empty.

#### Scenario: A file that is cut
- **WHEN** a BAM file has no end block
- **THEN** each read gives 422 `unsupported`

#### Scenario: An index of another file
- **WHEN** a file got more variants after its index, or the index is of another file
- **THEN** each read of a place gives 422 `unsupported`

#### Scenario: A damaged line that the answer does not list
- **WHEN** the quality of a variant is no number, and the limit leaves this variant out of the list
- **THEN** the read gives 422 `unsupported`

#### Scenario: Wrong bytes
- **WHEN** bytes of a BAM file, a VCF file in BGZF, or a CSI are wrong
- **THEN** the answer is the one of the good file or a refusal

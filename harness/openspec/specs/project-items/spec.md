# project-items Specification

## Purpose
Define the item: the one record of the facts of a file or a dataset. The items of an index root are its listing (`cortex_listed_files`), and the items of an analysis are its outputs (`cortex_outputs`). This spec gives the writers of each one, and the record of the stored copy of an output.

## Requirements

### Requirement: The items of a drive follow its listing

The workflow of a profile and a refresh of the facts SHALL list the index root through the port of the host. A trigger SHALL list nothing, because an embedder can trigger many index roots in one request. The workflow and the refresh SHALL write only the difference between the listing and the items, by path, version, and key: a new item, a changed item, and the delete of an item that the listing does not name. An embedder SHALL record no file. Only a complete listing with no error that names a file SHALL delete an item. A listing that stopped at its ceiling SHALL delete no item. An empty listing of a drive that has items SHALL fail, and no item SHALL change. When the host refuses or fails a page of the listing, the first one or a later one, no item SHALL change, and the profile SHALL fail. A stored dataset whose metadata did not read SHALL stay one dataset, with the members that the listing names. A stored dataset below a folder whose metadata did not read SHALL stay too. When a listing gives no proof of a stored dataset that stays, a dataset below it SHALL be a part of it. When a listing that stopped at its ceiling names fewer members than the item of a dataset holds, the item SHALL not change. This rule covers a data file with its index: the listed one of the two SHALL get no other item. The data file of an index SHALL be the one that a whole listing of the listed files and the stored items gives.

#### Scenario: A listing that takes minutes
- **GIVEN** a host whose listing of `src1` does not end
- **WHEN** the embedder triggers the profile of `src1`
- **THEN** the trigger gives `started`, and a second trigger gives `requested`

#### Scenario: A host that gives no listing
- **GIVEN** a drive with items, and a host whose listing fails
- **WHEN** the embedder triggers its profile
- **THEN** the profile fails with a reason, and each item stays

#### Scenario: A drive that only the host files give
- **GIVEN** a host that serves the drive `src1` from a storage and stages nothing
- **WHEN** it triggers the profile of `src1`
- **THEN** each file of `src1` has an item, and the profile holds items

#### Scenario: No change writes no item
- **GIVEN** a drive with 2,500 items and no change
- **WHEN** the embedder triggers its profile again
- **THEN** no item is written or deleted

#### Scenario: A changed, a new, and a deleted file
- **GIVEN** the items `a.csv`, `b.csv`, and `c.csv` of a drive
- **WHEN** `a.csv` gets a new version, `c.csv` goes, and `d.csv` comes, and a trigger runs
- **THEN** the items are `a.csv` with the new version and no columns, `b.csv` with no change, and `d.csv`

#### Scenario: A cut listing deletes nothing
- **GIVEN** a drive past the ceiling of the listing
- **WHEN** a trigger runs
- **THEN** no item is deleted, and a warning names the drive

#### Scenario: A host that refuses the second page
- **GIVEN** a drive with items, and a host that gives the first page of its listing and refuses the second one
- **WHEN** the embedder refreshes the facts or triggers the profile
- **THEN** the call fails, and each item stays

#### Scenario: The metadata of a dataset does not read
- **GIVEN** the item `cells` of a Zarr store, and a host whose read of `cells/zarr.json` fails
- **WHEN** the harness lists the drive
- **THEN** the item `cells` stays with its note, and no file below `cells` gets an item

#### Scenario: A cut inside a dataset
- **GIVEN** the item `cells` of a Zarr store with 3 members, and a listing that stops at its ceiling after 1 of them
- **WHEN** a refresh runs
- **THEN** the item `cells` still has 3 members and its note

#### Scenario: A cut inside a dataset with a nested store
- **GIVEN** the item `cells` of a Zarr store, and a listing that stops at its ceiling after `cells/counts/zarr.json` and before `cells/zarr.json`
- **WHEN** the embedder refreshes the facts, and triggers the profile
- **THEN** `cells` stays one dataset with its members and its note, `cells/counts` gets no item, and no model call occurs

#### Scenario: The metadata of a folder above a dataset does not read
- **GIVEN** the item `a/cells` of a Zarr store with a note, a new file `a/zarr.json`, and a host whose reads fail
- **WHEN** the harness lists the drive
- **THEN** the item `a/cells` stays with its members and its note

#### Scenario: A cut between a data file and its index
- **GIVEN** the item `s1.bam` of a data file with its index, and a listing that stops at its ceiling after one of the two files
- **WHEN** a refresh runs
- **THEN** the item `s1.bam` still has 2 members, and the index gets no item

### Requirement: A dataset of a drive is one item

The harness SHALL record a Zarr store, a 10x folder, a data file with its index, and a DICOM series of an index root as one item with the count of its members, and SHALL record no item for a member. It SHALL prove each one from its names and from bounded reads of metadata, never from a folder name alone. The metadata of a Zarr store SHALL name `zarr_format` 2 or 3 at its top level, as a whole value. In a folder with two or more `.dcm` files, these SHALL be the slices of a series, and no other file. In each other folder, the slices SHALL be the `.dcm` files, the `.ima` files, and the files with no `.` in their names, but not `DICOMDIR` and `README`, whatever the case of the letters. The harness SHALL read at most four slices of a folder, and it SHALL read the folders with the other names of slices after each other candidate. The item of a series SHALL say whether its slices are only `.dcm` files. That fact and the names of the files SHALL decide which files are its members, also for a file that no read covered, for a listing that does not prove the folder, for the version of a read, and for the origin of a file. A listing that stops SHALL NOT turn a series of only `.dcm` slices into one with other names, and SHALL NOT change a series with other names that it does not prove. A lookup of a file by its path SHALL take the item of the file before the item of its folder, and a file that is no member SHALL get nothing from the item of the folder. A candidate with no proof SHALL stay files. The version of a dataset SHALL change when a member comes, goes, or changes.

#### Scenario: A Zarr store with no suffix
- **GIVEN** a folder `cells` with a `zarr.json` of `zarr_format` 3 and 500 chunk files
- **WHEN** the harness lists the drive
- **THEN** one item `cells` of the kind `zarr` stands for the 501 files

#### Scenario: A folder that only has the name of a store
- **GIVEN** a folder `old.zarr` with two CSV files and no metadata
- **THEN** each CSV file has an item, and no dataset exists

#### Scenario: A 10x folder with another file
- **GIVEN** a folder with `matrix.mtx.gz`, `barcodes.tsv.gz`, `features.tsv.gz`, and `web_summary.html`
- **THEN** the folder is one item of the kind `10x` with 3 members, and `web_summary.html` has its own item

#### Scenario: A BAM file with its index
- **GIVEN** `s1.bam` with `s1.bam.bai`, and `s2.bam` with no index
- **THEN** `s1.bam` is an item of the kind `indexed` with 2 members, `s2.bam` is a file, and `s1.bam.bai` has no item

#### Scenario: Two series in one DICOM folder
- **GIVEN** a folder of `.dcm` files whose sampled files name two series
- **THEN** each file has its own item

#### Scenario: A changed chunk changes the dataset
- **WHEN** one chunk of a store gets a new version, and a trigger runs
- **THEN** the item of the store has another version

#### Scenario: Slices with no extension
- **GIVEN** a folder with `I10` and `I20` of one series, and a `README`
- **THEN** the folder is one item of the kind `dicom` with 2 members, and `README` has its own item

#### Scenario: Files with no extension that are no slices
- **GIVEN** a folder with the text files `chr1` and `chr2`
- **THEN** each file has its own item

#### Scenario: One slice beside other data
- **GIVEN** a folder with the slice `I1` and two CSV files
- **THEN** each file has its own item

#### Scenario: Slices of the two kinds of names
- **GIVEN** a folder with `1.dcm` and `2.dcm` of one series, and `I10`
- **THEN** the item of the folder has 2 members, and `I10` has its own item

#### Scenario: The slices of a folder do not read
- **GIVEN** an item `ct` of the kind `dicom`, with the Zarr store `ct/seg2` below it and the file `ct/I10` beside its `.dcm` slices
- **WHEN** a listing cannot read the slices
- **THEN** the items `ct`, `ct/seg2`, and `ct/I10` stay

#### Scenario: A listing stops inside a series
- **GIVEN** an item `ct` of the kind `dicom` with the slices `ct/1.dcm` and `ct/2.dcm`, and `ct/I10` with its own item
- **WHEN** a listing stops after `ct/1.dcm`, or after `ct/I10`
- **THEN** the items `ct` and `ct/I10` stay

#### Scenario: A new file beside the slices of a series
- **GIVEN** an item `ct` of the kind `dicom` with the slices `ct/1.dcm` and `ct/2.dcm`
- **WHEN** a listing stops after `ct/1.dcm` and the new file `ct/I10`
- **THEN** the item `ct` keeps its version and its 2 members, and `ct/I10` has its own item

#### Scenario: A listing stops inside a series with no extension in its names
- **GIVEN** an item `ct` of the kind `dicom` with the slices `ct/I10`, `ct/I20`, and `ct/I30`
- **WHEN** a listing stops after `ct/I10`
- **THEN** the item `ct` keeps its version and its 3 members

#### Scenario: A listing stops after two `.dcm` files of a series with other names
- **GIVEN** an item `ct` of the kind `dicom` with the slices `ct/I10`, `ct/I20`, and `ct/I30`
- **WHEN** a listing stops after the new slices `ct/1.dcm` and `ct/2.dcm`, and `ct/I10`
- **THEN** the item `ct` has 2 members, and `ct/I10` has its own item

#### Scenario: A read of a file that is no member
- **GIVEN** an item `ct` of the kind `dicom` with only `.dcm` slices, and no item for `ct/I10`
- **WHEN** a step reads `ct/I10`
- **THEN** the lineage has no edge for that read, and never one with the version of `ct`

### Requirement: A dataset that a step wrote is one item

The harness SHALL record a Zarr store, a 10x folder, and a DICOM series below the `output/` directory of a step as one item with the count of its members, and SHALL record no item for a member. The proof SHALL be that of a dataset of a drive. The hash of the item SHALL change when a member comes, goes, or changes. The registry of the host SHALL get each file, because the provenance names files.

#### Scenario: A step writes a store
- **WHEN** a step writes `output/cells.zarr` with a `zarr.json` of `zarr_format` 3 and 20 chunk files
- **THEN** the step has one item `output/cells.zarr` of the kind `zarr` with 21 members, and the registry got 21 files

#### Scenario: A 10x folder of a step with another file
- **WHEN** a step writes the three files of a 10x matrix and a `README.md` into `output/sample1/`
- **THEN** `output/sample1` is one item of the kind `10x` with 3 members, and `output/sample1/README.md` has its own item

#### Scenario: A 10x matrix directly in the output directory
- **WHEN** a step writes the three files of a 10x matrix directly into `output/`
- **THEN** each file has its own item, because `output/` itself is no dataset

### Requirement: A step has the items of its last registration

A registration can run again for one step, and find a dataset that the first one did not. Thus a registration SHALL delete each item of its step that it does not give. It SHALL delete no item of another step, of a chat, or of a listing.

#### Scenario: A registration that runs again
- **GIVEN** a first registration that did not read the metadata of a store, thus each file has its own item
- **WHEN** the registration of the step runs again and reads it
- **THEN** the store is one item, and no item of its files stays

### Requirement: A host reads the datasets of a list of paths

`queryDatasets` SHALL take an analysis or an index root and a list of paths below it. It SHALL give, for each path that is a Zarr store, a 10x folder, or a DICOM series, its kind, the count of its files, its size, and `otherFiles`, which is true when the owner has another item below the folder. Each other path SHALL have no answer.

#### Scenario: A data file with its index
- **WHEN** a host asks for the path of a `.bam` file that is one item with its index
- **THEN** the answer does not hold the path

#### Scenario: The cost of a list
- **WHEN** a host asks for a list of paths
- **THEN** the read sends one statement for each page of at most 1000 paths, and none for an empty list

#### Scenario: The access
- **WHEN** a host asks for a path that the person cannot read
- **THEN** the read answers as for each other path, thus the host asks only for the paths that the person can read

#### Scenario: A page of a folder
- **GIVEN** an index root with the store `cells.zarr` of 501 files, the folder `raw/` of FASTQ files, and `counts.csv`
- **WHEN** a host asks for the three paths
- **THEN** the answer holds only `cells.zarr`, with the kind `zarr`, 501 files, its size, and `otherFiles` false

#### Scenario: A 10x folder with other files of a person
- **GIVEN** the 10x folder `s1` that also holds `README.md`
- **WHEN** a host asks for `s1`
- **THEN** the answer has 3 files and `otherFiles` true, and a search for `README.md` finds that file

#### Scenario: A folder with a similar name
- **GIVEN** the 10x folder `s1` with no other file, and the file `s1-old/a.csv`
- **WHEN** a host asks for `s1`
- **THEN** `otherFiles` is false

### Requirement: The columns of a table come from its header, for delimited text and for Parquet

The columns of an item SHALL be the names in the header line of a delimited table, or the names of the top-level fields of the schema of a Parquet table. The harness SHALL read only the footer of a Parquet file, up to the table cap of `read_table`, and SHALL decode it in a decode worker.

#### Scenario: A step writes a Parquet table
- **WHEN** a step writes `output/de.parquet` with the columns `gene`, `score`, and `rank`
- **THEN** its item holds these columns, and a search for `score` gives the file, with the place `column` in `why`

#### Scenario: A group of Parquet tables
- **GIVEN** a step with 12 Parquet tables of one schema and one note on their group
- **WHEN** an agent searches for a column of them
- **THEN** a hit gives the group, with the columns of its first table

### Requirement: The columns of an item have a bound, and a header that does not read costs only them

An item SHALL hold at most 200 names, and at most 256 KiB of names, whatever the format. A header that does not read SHALL cost only the columns of its item, with a warning, and SHALL NOT fail the step or the profile.

#### Scenario: A very wide Parquet table
- **WHEN** a step writes a Parquet table with 1,000 columns
- **THEN** its item holds the first 200 names

#### Scenario: A file that is no Parquet
- **WHEN** a step writes text into `output/broken.parquet`, beside a correct table
- **THEN** the step completes, the item of the broken file has no columns, the item of the correct table has its columns, and a warning names the broken file

### Requirement: The reads of many Parquet headers have one bound

The Parquet headers of one registration, and those of the notes of one profile, SHALL hold at most one decode slot, and SHALL share one limit of time. Past the limit, the harness SHALL read no more Parquet headers, the other tables SHALL have no columns, and the harness SHALL log it one time.

#### Scenario: The limit of time ends
- **GIVEN** a step with many Parquet tables, whose headers take more time than the limit
- **WHEN** the step registers its files
- **THEN** each file has its item, the tables past the limit have no columns, and one warning gives their count

### Requirement: The read of a Parquet header has a memory bound that no footer passes

The harness SHALL read the columns and the row count of a Parquet header in one pass over the bytes of the footer. It SHALL keep the count of all columns and the first names, at most 10,000 names and at most 256 KiB, and SHALL build no object for another element. A row count that is negative or past the safe integers SHALL make the file no Parquet. Thus a step or a profile that runs again after a restart can read the same file again.

#### Scenario: A profile of a drive with a Parquet table
- **GIVEN** a drive with the described table `tables/counts.parquet`
- **WHEN** the profile completes
- **THEN** the item and the embedded text of the note name its columns

#### Scenario: A footer whose groups nest deep
- **GIVEN** a step with a file whose footer of 1 MiB nests 500 groups above some hundred thousand leaves
- **WHEN** the step registers its files
- **THEN** the item holds the one top-level name, and the decode stays inside the memory of its worker

#### Scenario: A nested column
- **WHEN** a step writes a Parquet table whose column `s` holds the fields `a` and `b`
- **THEN** the item holds the name `s`, and no name of a field below it

### Requirement: A host reads the count of the dataset files of a list of analyses
The harness SHALL give, for a list of analyses, the count of the folder datasets (a Zarr store, a 10x folder, a DICOM series) that the steps of each analysis wrote, and the count of the files of those datasets. The read SHALL send one statement for the list, and none for an empty list. An analysis with no such dataset SHALL have no entry. The count covers what the steps registered, also a dataset whose files the host did not store yet.

#### Scenario: A Zarr store beside tables
- **GIVEN** an analysis with one Zarr store of 1,000 files and three tables
- **WHEN** a host reads the counts
- **THEN** the entry has 1 dataset and 1,000 files, thus a host that holds 1,003 files shows 4 items

#### Scenario: A list of analyses
- **GIVEN** two analyses with datasets and one with none
- **WHEN** a host reads the counts of the three
- **THEN** one statement gives an entry for each of the two, and none for the third

#### Scenario: A dataset that no step wrote
- **GIVEN** a drive with a Zarr store
- **WHEN** a host reads the counts of an analysis of the project
- **THEN** the store of the drive is not in the counts

### Requirement: An index root keeps the time of its last listing

Each write of a complete listing of an index root MUST set the time when the listing began on the row of the index root, after the items. The time MUST NOT move back. A listing that fails, and a listing that stopped before its end, MUST NOT change it. A versioned migration MUST add the value, and a row that the migration finds MUST keep none.

#### Scenario: A profile and a refresh of the facts
- **WHEN** a profile saves a listing, and later a refresh of the facts saves one
- **THEN** the row has the time of the second listing

#### Scenario: A listing that ends after a newer attempt started
- **GIVEN** a listing that began before a new index of the same index root
- **WHEN** the new index fails before its listing, and then the older listing is saved
- **THEN** the index root still counts as one whose last index failed before its listing

#### Scenario: The host refuses the listing
- **GIVEN** an index root with the time of a listing
- **WHEN** the host refuses the next listing
- **THEN** the time does not change

### Requirement: The item of a link names its target

The item of a result that is a link SHALL hold the path of its target below the analysis, and each other item SHALL hold none. The page of the files of an analysis and the output part of a step SHALL give the target. A migration SHALL add the column to an existing database, and each earlier item SHALL have no target.

#### Scenario: A link in the page of the files

- **GIVEN** a step whose result `work/latest.csv` is a link to `work/results.csv`
- **WHEN** a host reads the page of the files
- **THEN** the entry of `latest.csv` has the target `runs/{runId}/{stepId}/work/results.csv`, and the entry of `results.csv` has none

#### Scenario: A database from before the column

- **GIVEN** a database with items from before the migration
- **WHEN** the migrator runs
- **THEN** each item stays as it is, with no target

### Requirement: The listing and the outputs are apart

An item is a listed file or an output. A LISTED FILE is a file or a dataset of an index root as the last look saw it: the path, the key or null, the version and the time of the host, the size, the format, the columns of a header that the host read, the shape, and the group. It SHALL hold no fact of a run. An OUTPUT is a file or a dataset that a step, a run, or a chat wrote: the path at that time below the analysis, the origin, the size, the format, the columns, the shape, and the SHA-256 of its bytes, except for a synthesis. It SHALL also hold the key and the version of its stored copy, when it has one. No other record SHALL refer to a listed file by its path. A move of a file SHALL NOT change an output. When a person deletes a thread, its outputs SHALL stay with the analysis as their origin. No tool of an agent SHALL write an item.

#### Scenario: An item needs no embedding
- **GIVEN** an embedding provider that fails
- **WHEN** step `de` of run `r1` writes `output/de.csv` with the header `gene,padj`
- **THEN** the output `runs/r1/de/output/de.csv` lands with its size, its format, and its columns, and the step completes

#### Scenario: Columns that nobody read are absent
- **WHEN** the harness lists a drive with 3,000 tables and no profile ran
- **THEN** each table is a listed file with no columns

#### Scenario: A row of the wrong kind is refused
- **WHEN** a writer gives an output of a step no run
- **THEN** the database refuses the row

#### Scenario: An output that moved
- **GIVEN** the output `runs/r1/de/output/de.csv` with the key `k1`
- **WHEN** the file gets another name in its drive, and a look runs
- **THEN** the output has the same path, hash, step, and key

### Requirement: An embedder records the key and the version of a stored output

`recordStoredFiles` SHALL take the place of the outputs of an analysis (the index root and the folder of the analysis in it), and the paths of files that the harness wrote for the analysis, each with the version, the size, and the key of its stored copy, or null for no key. It SHALL write the key and the version to the output of the path when the size of the output is equal. A null key SHALL remove no key. A write of new bytes SHALL remove the version, because the stored copy holds the bytes from before. A dataset of a step SHALL get the key of its entry file: the file that holds its regions, else its first file by name.

The words of an output SHALL go to its key when it gets one.

It SHALL also list each such file at its place in the index root, with the columns of the output, thus a search finds the output with its words before the next look. The next look SHALL replace that row. An index root with no profile row SHALL get no listed file.

#### Scenario: A stored output of a step
- **GIVEN** the output `runs/r1/de/output/de.csv` with 120 bytes and words
- **WHEN** the embedder stores the file in the index root `src1` and records the version `v3` and the key `k1` with 120 bytes
- **THEN** the output holds `k1` and `v3`, its words hang on `k1`, and a search gives it with its words before a look

#### Scenario: A file that changed after its copy
- **WHEN** the embedder records a version with another size than that of the output
- **THEN** the output holds no stored version

#### Scenario: The listing and the record come in each order
- **GIVEN** an output of the analysis `A` with columns, stored as `out/A/runs/r1/de/output/de.csv` of the index root `src1`
- **WHEN** a look lists the file and the embedder records its key, in one order or in the other
- **THEN** a search for a column gives the output one time

#### Scenario: A Zarr store of a step
- **GIVEN** the output `runs/r1/s1/output/cells.zarr` with words
- **WHEN** the embedder records each file of the store with its key
- **THEN** the output has the key of `zarr.json`, and a look at the drive changes nothing of the output

### Requirement: A listed file that changes keeps its group

A new version of a listed file SHALL replace its facts, and SHALL keep the name of its group. A new file that joins a known group SHALL be a listed file of its own, with its own words when an agent writes some.

#### Scenario: A new sample joins a group
- **GIVEN** a described group over `raw/{sample}.fastq`
- **WHEN** `raw/s9.fastq` comes, and the profile absorbs it with no model
- **THEN** the listed file `raw/s9.fastq` names the group

### Requirement: The removal of a drive deletes its listing and its words

`removeIndexRootProfiles` SHALL delete, in one transaction with the profile of each index root, its listed files, the words about its groups and its variations, and the words that a profile wrote and the download rows of the files that it lists or that it was written for. The words and the download row of a file that another index root lists SHALL stay. The words of a step SHALL stay, because a new mount gives the drive another index root id. A writer of a removed index root SHALL write nothing.

#### Scenario: A late sync of a removed drive
- **GIVEN** a listing of `src2` that started before its removal
- **WHEN** the listing ends after the removal
- **THEN** `src2` has no listed file

#### Scenario: A file that is in another drive now
- **GIVEN** a file with words from the profile of `src1`, which moved to `src2`, and a look at each drive
- **WHEN** the embedder removes `src1`
- **THEN** the words are on the file of `src2`, and each other word of the profile of `src1` is gone

#### Scenario: A new mount of the same drive
- **GIVEN** a stored output of a step with words
- **WHEN** the embedder removes `src1`, and the drive comes back as `src9` with the same keys and a look
- **THEN** the output has its words again

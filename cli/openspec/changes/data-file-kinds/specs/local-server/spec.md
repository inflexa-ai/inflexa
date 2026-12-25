## MODIFIED Requirements

### Requirement: The file system routes take the kind of a file from its extension

The server MUST hold one map from the extension or the name of a file to the kind and the highlighter language of the file. Each route that gives the kind or the language of a file MUST use this map, thus a client keeps no map of its own. Each language MUST be a language id of the shiki highlighter, or `text`. The map is:

| Kind | Language | Extensions and names |
| --- | --- | --- |
| `table` | `text` | `xlsx`, `xls`, `parquet` |
| `table` | `csv` | `csv` |
| `table` | `tsv` | `tsv`, `tab` |
| `figure` | `text` | `png`, `jpg`, `jpeg`, `gif`, `webp` |
| `figure` | `xml` | `svg` |
| `code` | `python` | `py`, `smk`, the name `Snakefile` |
| `code` | `r` | `r` |
| `code` | `json` | `ipynb` |
| `code` | `bash` | `sh`, `bash`, `zsh`, `sbatch`, `slurm` |
| `code` | `awk` | `awk` |
| `code` | `perl` | `pl`, `pm`, `t` |
| `code` | `julia` | `jl` |
| `code` | `matlab` | `m` |
| `code` | `sql` | `sql` |
| `code` | `nextflow` | `nf`, the name `nextflow.config` |
| `code` | `groovy` | `groovy` |
| `code` | `text` | `wdl`, `mod`, `pro`, `v` |
| `code` | `yaml` | `cwl`, `yaml`, `yml` |
| `code` | `stata` | `do` |
| `code` | `sas` | `sas` |
| `code` | `jinja` | `j2`, `jinja` |
| `code` | `make` | `mk`, the name `Makefile` |
| `code` | `docker` | the names `Dockerfile` and `Containerfile` |
| `code` | `toml` | `toml` |
| `code` | `ini` | `ini`, `cfg` |
| `code` | `dotenv` | the name `.env` |
| `code` | `gnuplot` | `gp` |
| `code` | `c` | `c`, `h` |
| `code` | `cpp` | `cpp`, `cc`, `hpp` |
| `code` | `rust` | `rs` |
| `code` | `go` | `go` |
| `code` | `java` | `java` |
| `code` | `javascript` | `js`, `mjs`, `cjs` |
| `code` | `jsx` | `jsx` |
| `code` | `typescript` | `ts`, `mts`, `cts` |
| `code` | `tsx` | `tsx` |
| `code` | `fortran-fixed-form` | `f` |
| `code` | `fortran-free-form` | `f90` |
| `code` | `diff` | `diff`, `patch` |
| `log` | `log` | `log` |
| `data` | `json` | `json` |
| `data` | `jsonl` | `jsonl` |
| `data` | `xml` | `xml` |
| `data` | `text` | `h5ad`, `h5mu`, `h5seurat`, `h5`, `hdf5`, `loom`, `rds`, `rdata`, `rda`, `npy`, `npz`, `pkl`, `feather`, `arrow`, `sqlite`, `db`, `mtx`, `gmt`, `bam`, `sam`, `cram`, `bai`, `vcf`, `bcf`, `bed`, `bb`, `bigbed`, `narrowpeak`, `broadpeak`, `gff`, `gff3`, `gtf`, `fa`, `fasta`, `fna`, `faa`, `fastq`, `fq`, `bw`, `bigwig`, `bedgraph`, `fai`, `nwk`, `newick`, `sdf`, `mol2`, `tif`, `tiff`, `svs`, `zip`, `tar`, `bz2`, `xz`, `zst` |
| `doc` | `markdown` | `md`, `rmd`, `qmd` |
| `doc` | `html` | `html`, `htm` |
| `doc` | `latex` | `tex`, `cls`, `sty` |
| `doc` | `bibtex` | `bib` |
| `doc` | `rst` | `rst` |
| `doc` | `text` | `txt`, `docx`, `pdf` |
| `structure` | `text` | `pdb`, `ent`, `cif`, `mmcif`, `bcif` |

The extension of a file name is the text after its last dot. A file name has no extension in each of these cases:

- It has no dot.
- Its only dot is its first character.
- It ends with a dot.

A name entry of the map MUST match the whole file name, and it wins over the extension. The match of an extension and of a name MUST have no regard to case.

For a file name that the table does not know, the server MUST use the language data of GitHub Linguist. The order of the lookup is:

1. A name entry of the table.
2. A Linguist language with a grammar whose file names hold the whole file name.
3. The extension in the table.
4. A Linguist language whose extensions hold the extension.
5. A Linguist language with no grammar whose file names hold the whole file name.

The language of a Linguist language is its language id in the highlighter, or `text` when the highlighter has no grammar for it. A Linguist language with a grammar is a language whose id is not `text`. The language id comes from the name or an alias of the Linguist language. FreeMarker and CQL have no language id, because their aliases name the grammars of Fluent and of Cypher.

When an extension has more than one Linguist language, a language with a grammar wins. Then the language whose primary extension it is wins. The primary extension is the first extension of the Linguist language. Otherwise the first language in the order of the Linguist names wins. When a file name has more than one Linguist language with a grammar, the first language in the order of the Linguist names wins.

The kind of a Linguist language comes from its type:

| Linguist type | Kind |
| --- | --- |
| `programming` | `code` |
| `markup` | `code` |
| `prose` | `doc` |
| `data` | `data` |

The language ids of the highlighter are the ids and the aliases of shiki 4.5.0, the highlighter of Flamme. A Linguist alias of an id gives the id, not the alias.

A file name that the table and the Linguist data do not know MUST give the kind `null` and the language `text`.

A file name whose extension is `gz` MUST take the kind of the extension before `.gz`, when the table knows that extension. Otherwise it MUST take the kind `data`. Its language MUST be `text`.

The kind and the language MUST come from the file name only. The folder of the file does not change them. Thus the kind can differ from the `fileType` of the artifact ledger, which comes from the folder.

#### Scenario: A table

- **WHEN** the server takes the kind of `counts.csv` and of `Counts.CSV`
- **THEN** each kind is `table`, and each language is `csv`

#### Scenario: A compressed table

- **WHEN** the server takes the kind of `counts.csv.gz`
- **THEN** the kind is `table`, and the language is `text`

#### Scenario: A compressed file of an unknown kind

- **WHEN** the server takes the kind of `reads.gz` and of `archive.tar.gz`
- **THEN** each kind is `data`

#### Scenario: An R script

- **WHEN** the server takes the kind of `analysis.R`
- **THEN** the kind is `code`, and the language is `r`

#### Scenario: A workflow file with no extension

- **WHEN** the server takes the kind of `Snakefile` and of `Dockerfile`
- **THEN** each kind is `code`, and the languages are `python` and `docker`

#### Scenario: A protein structure

- **WHEN** the server takes the kind of `1abc.cif`
- **THEN** the kind is `structure`

#### Scenario: A script of run_script

- **WHEN** the server takes the kind of `call_1.js` and of `plot.tsx`
- **THEN** each kind is `code`, and the languages are `javascript` and `tsx`

#### Scenario: A text note

- **WHEN** the server takes the kind of `README.txt`
- **THEN** the kind is `doc`, and the language is `text`

#### Scenario: A language that only Linguist knows

- **WHEN** the server takes the kind of `build.kts`, `main.swift`, and `Gemfile`
- **THEN** each kind is `code`, and the languages are `kotlin`, `swift`, and `ruby`

#### Scenario: A Linguist file name

- **WHEN** the server takes the kind of `.bashrc`
- **THEN** the kind is `code`, and the language is `shellscript`

#### Scenario: A Linguist file name wins over the extension in the table

- **WHEN** the server takes the kind of `CMakeLists.txt`
- **THEN** the kind is `code`, and the language is `cmake`

#### Scenario: A Linguist alias that names a different grammar

- **WHEN** the server takes the kind of `query.cql`
- **THEN** the kind is `code`, and the language is `text`

#### Scenario: A Linguist language with no grammar

- **WHEN** the server takes the kind of `model.stan`
- **THEN** the kind is `code`, and the language is `text`

#### Scenario: A Linguist file name with no grammar

- **WHEN** the server takes the kind of `BUILD` and of `pom.xml`
- **THEN** the kinds are `code` and `data`, and the languages are `text` and `xml`

#### Scenario: A grammar wins a tie in the Linguist data

- **WHEN** the server takes the kind of `pom.xml` and of `boot.s`
- **THEN** the languages are `xml` and `asm`

#### Scenario: The reading of an analyst

- **WHEN** the server takes the kind of `cad.mod`, `fit.pro`, `run.t`, and `paper.cls`
- **THEN** the kinds are `code`, `code`, `code`, and `doc`, and the languages are `text`, `text`, `perl`, and `latex`

#### Scenario: The table wins over Linguist

- **WHEN** the server takes the kind of `fit.m` and of `run.do`
- **THEN** the languages are `matlab` and `stata`

#### Scenario: A name with no known kind

- **WHEN** the server takes the kind of `notes.xyz`, `README`, and `draft.`
- **THEN** each kind is `null`, and each language is `text`

#### Scenario: A file of data

- **WHEN** a client lists a folder with `cells.h5mu`, `slide.svs`, `peaks.narrowPeak`, and `genes.bb`
- **THEN** the kind of each file is `data`, and its language is `text`

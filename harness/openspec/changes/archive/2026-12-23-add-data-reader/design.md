# Design

## Context

See `proposal.md` for the reason. The constraints:

- One container image, one code source. It runs as a function in a cloud (a container Lambda with the AWS Lambda Web Adapter), and as a small service beside the data in each other place: a laptop, a cluster, or an HPC system.
- The host only authorizes and signs. The bytes never pass through it.
- No cache and no preprocessing until the metrics show a slowdown.
- A person can open each type of data, because nobody knows the inputs before. Inflexa is selective only about the outputs that it makes.

### Measured on a laptop, 2026-12-23

An invented H5AD with 1,000,000 cells and 2,000 genes, 100 million numbers stored by cell. The storage was simulated with 20 ms for each request and 625 Mbit/s, which is the default bandwidth of one Lambda. Each value is one cold run on a machine with other load. No real S3 and no real Lambda ran.

| Read | Time | From the storage | Answer |
| --- | --- | --- | --- |
| facts (gzip file) | 0.4 s (0.8 s) | 8 MB | small |
| map and one column, 500,000 cells (gzip file) | 0.8 s (1.0 s) | 17 MB | 4.5 MB |
| map and one column of a region with 17,689 cells (gzip file) | 0.6 s (1.0 s) | 17 MB | 0.16 MB |
| one gene, in one read | **24 s** | 965 MB | 4 MB |
| one gene, in 8 parallel parts, each with its own bandwidth | **2.4 to 6.2 s** for a part | 112 to 145 MB each | 0.5 MB each |

- The decoder needs 0.5 s for the whole gene, or 2.8 s with gzip. The rest is the network.
- A later part is slower only because it finds its place in the index of the file with one request at a time: 0.6 s for the first part and 4.4 s for the last one.
- HDF5 can name other files. With no lock, a file of 2 kB made the decoder give the text of `/etc/passwd`. With the process of decision 4 this failed. In the same process, an open file, a network connection, a new program, and the environment of the parent were refused, and a crash and 4 GiB of memory stayed inside of it. The process costs about 4 ms for each read on an idle machine.

### The vendor formats, tried on 2026-12-23

Real files, most of them public and small, read inside of the locked process of decision 4. The process got its bytes only over the pipe.

| Files | Result |
| --- | --- |
| CZI, LIF, two ND2, SVS, RDS, two RData, Thermo `.raw` | each opens. One read takes 11 to 180 ms |
| Waters `.raw` and Agilent `.d`, which are folders | open through the path shim of decision 4. One spectrum and one picture of a run of 5.9 MB needed 0.2 MB |
| iSyntax, a slide of 495 MB on a public server | the facts and one tile needed 12 MB with `pyisyntax`. OpenReadout gave no answer in 100 s |
| NDPI, a slide of 82 MB on a public server | the facts and one tile in full size needed 8 MB with OpenReadout |
| MRXS, Bruker, Sciex, Shimadzu, H5Seurat, `.mcool`, BCF | **not tried.** The public server of the MRXS slides did not answer |

I compared OpenReadout with a second library for the same file. The pixels of CZI, LIF, and ND2 are equal, and so are the masses of 41 of 48 Thermo scans. The other 7 are profile scans, which the second library gives through another call; the one that I compared has the same count of points. Two differences matter:

- For a color ND2 file, one of the two libraries exchanges red and blue. No error shows it. Each image format thus needs a test with a known color.
- The pixels of a JPEG tile differ by up to 3 of 255, because the JPEG decoders differ.

An R file has no index. A read must go through the whole file: a table of 80 MB took 0.4 s, without the download.

### Facts that shape the design

- AWS: a Lambda has 625 Mbit/s. Outside of a VPC it can get up to 3,000 Mbit/s with more memory, after a quota request. The first 6 MB of a streamed answer go at full speed, and the rest at 2 MB/s. A function URL cannot stream from inside a VPC. ([limits](https://docs.aws.amazon.com/lambda/latest/dg/gettingstarted-limits.html), [streaming](https://docs.aws.amazon.com/lambda/latest/dg/configuration-response-streaming.html), [bandwidth](https://aws.amazon.com/blogs/compute/improving-lambda-function-latency-with-scalable-network-bandwidth/))
- S3 and Google Cloud Storage can sign a download of one exact version of a file. The signature needs no key in the reader.
- A bucket of another person often has no CORS rule for the app, thus a browser cannot read there directly.

## Goals / Non-Goals

**Goals:** a first map in about one second for 1,000,000 cells, one implementation of each format, and no authority in the process that decodes.

**Non-Goals:** a change of a file, a stored copy or index, a format that the browser reads well alone, a conversion of a file, the deployment, and the billing.

## Decisions

### 1. The browser reads what is made for ranges, and the reader reads the rest

**The browser alone:**

- By range: Parquet, OME-Zarr, AnnData-Zarr, tiled TIFF and SVS with JPEG, LZW, or Deflate, BAM, CRAM, VCF, bigWig, bigBed, and DICOM slides by frame.
- The whole file up to a limit: CSV, TSV, Excel, BED, GTF, MGF, mzML, mzXML, imzML, NIfTI, NRRD, a CT or MR series, FASTA, structures, reports, and the counts of a 10x matrix folder.

**The reader:** each other format. "Step" is the order of the work below.

| Format | Library, license | What a person sees | Step |
| --- | --- | --- | --- |
| H5AD | `h5py`, BSD-3 | cell map, columns, genes, regions | **1** |
| H5MU, Loom, 10x HDF5 | `h5py` | the same. 10x HDF5 has no map, thus the counts and the features | 1 |
| H5Seurat | `h5py`, it is HDF5 | cell map, columns, genes | 2 |
| RDS, RData | `rdata`, MIT | a Seurat or SingleCellExperiment object: cell map. A data frame: table. Another object: a summary of its names, types, and sizes | 2 |
| NDPI, and TIFF and SVS that the browser cannot read | OpenReadout, MIT or Apache-2.0 | image tiles | 3 |
| CZI, LIF, ND2 | OpenReadout | image tiles with channels, planes, time, and scenes | 3 |
| MRXS | OpenReadout | image tiles, the label | 3 |
| iSyntax | `pyisyntax`, MIT, with `libisyntax`, BSD-2 | image tiles, the label | 3 |
| Thermo `.raw` | OpenReadout | the chromatogram and each spectrum | 4 |
| Waters `.raw`, Agilent `.d`, Bruker `.d`, Shimadzu `.lcd` and `.qgd` | OpenReadout | the same | 4 |
| Sciex `.wiff` with its `.wiff.scan` | OpenReadout | the same for the common scan types. Others: the list of the scans | 4 |
| `.mcool` | `h5py` | contact map | 5 |
| BCF | `pysam`, MIT | genome tracks | 5 |
| **Each other file** | OpenReadout, for the 122 formats that it knows | the summary: format, instrument, sizes, date, and a picture if it can draw one | 3 |

**Formats with no free reader, in full or in part:**

| Format | Why | The best that a person gets |
| --- | --- | --- |
| Sciex `.wiff2` | encrypted by the vendor, and no free reader exists | the name, the size, and the date, with the text that SCIEX OS can export it as mzML |
| iSyntax of newer scanners (data model 100 and later) | no public file and no free reader that proves it | the same, and the label if it reads |
| ND2 with lossy compression, some camera formats in CZI | the free readers do not decode them | the summary: channels, sizes, and pixel size |
| Thermo file versions 58, 59, and 65 | they can give wrong numbers | the summary, and no spectrum |

The libraries that we do not take: `readlif` (GPL-3) and `pyreadr` (AGPL-3), because of their licenses. Also not the closed libraries of Thermo, Sciex, Waters, and Agilent: they have license terms of their own, and most need .NET or Windows. `pylibCZIrw` of ZEISS is free (LGPL-3), but it takes only a path.

AnnData-Zarr stored by cell has the same problem with one gene as H5AD. It stays in the browser until the metrics of the viewer show it. The reader can take it later, because Zarr and HDF5 have the same tree of arrays.

#### The order of the work

1. **HDF5 with cells** (this change): H5AD stays the first. This step also brings the service, the lock, and the grant.
2. **R:** H5Seurat needs only one more layout. RDS and RData feed the same viewer.
3. **Images and the summary of each other file.** The first of these: NDPI, CZI, and MRXS, then ND2, LIF, and iSyntax.
4. **Mass spectrometry:** Thermo first, then the folders.
5. **Contact maps and BCF.**

Each step is one pull request with its own specs, its real files, and a comparison with a second library.

### 2. One route and one small binary answer

`POST /read`, with the exact types in `images/data-reader/CONTRACT.md`. A client first asks for the facts. They name the viewer that fits (`cells` now, later `tiles`, `spectra`, `contacts`, `table`, and `summary`) and what the file has for it. Thus the app knows only the types that the browser reads alone, and sends each other file to the reader. The host knows no format. A new format in an existing viewer changes only the reader. For cells, the other reads are `map`, `column`, `feature`, and `features`. The grant is in the body, thus it is in no access log, and the browser asks one time for the permission of one address (CORS preflight).

The answer is a length of 4 bytes, a JSON header, and the arrays, each aligned to 8 bytes. The browser makes typed arrays from it with no copy and no library. An index of a group takes 1, 2, or 4 bytes, a coordinate 4, and a number the size that it has in the file. The error answers are JSON.

- Alternative: Arrow. It adds a library to both sides for a list of arrays with one length.
- Alternative: JSON. 500,000 points take 10 to 20 MB.

**The reader has no state between two reads.** A sample is spread evenly over the order of the file by one formula, and a region is a rectangle that the reader applies again. Thus a second read finds the same cells, on any machine.

### 3. A gene is read in parts at the same time

Most H5AD files store the numbers by cell. One gene then needs the whole matrix. The facts give a count of parts, at most 16. A part has about 128 MiB of the file, and up to 256 MiB in a file that needs all 16. The client asks for all parts at once. Each part runs in its own Lambda with its own bandwidth, and the client joins them. A file stored by gene needs one small part.

The bound is about 4 GiB of stored matrix. Above it, the maps, the columns, and the regions still work, and a gene is refused with a reason. The log line counts these refusals. They are the measure for the next step, for example a copy by gene that an agent writes with its H5AD.

- Alternative: one read of the whole matrix. 24 s for this file.
- Alternative: a stored index by gene now. This is the preprocessing that waits for the metrics.

HDF5 reads the index of the chunks one node at a time, from everywhere in the file. This was most of the time of the last part. Thus the file object of the decoder watches for a node of the index, and gets all its children at the same time.

### 4. A process with no rights decodes, and another one fetches

```
browser ── grant + read ──▶ service ── signed ranges ──▶ storage
                              │  ▲
                        bytes ▼  │ "I need bytes 100 to 200"
                            decoder: one process for each read, then gone
```

The service checks the grant, fetches ranges, and sends the answer. It never looks into a file. The decoder is a fork of a warm process that has the libraries loaded. Before it sees one byte, it drops its environment, gets limits for memory and processor time, and locks its system calls (seccomp) to a short list: use its pipe, use memory, and end. It has no file, no network, and no new program. If the platform refuses the lock, the service does not start.

Two more things make this work for each library, and both are tried:

- **Threads are permitted, and new processes are not.** Some libraries decode with threads. Libraries also load parts of themselves late, thus the warm process does each kind of read of each layout one time before the first fork.
- **A path shim for formats of many files.** The readers of MRXS, of the mass spectrometry folders, and of BCF take only a path. A small C library in the decoder answers `open`, `read`, `stat`, and the list of a folder for paths below `/input` from the same pipe. The files exist nowhere on a disk, and only the bytes that the library reads are fetched. A copy of the whole slide for each tile would be the alternative, and it takes a minute for 4 GB.

The parent also hides its own memory and environment from processes of the same user. In a cloud, the role of the function can only write its log.

Limits, as constants in one place and not as settings:

| Limit | Value |
| --- | --- |
| source bytes of one read | 512 MiB. A part of a gene has at most about 256 MiB, because the cells of a file do not have equal sizes |
| body of a request | 1 MB, which holds the grant of 200 files |
| answer | 5 MB |
| time of one read | 20 s, then the process is killed |
| memory of the decoder | 1 GiB, and 3 GiB for an R file |
| size of an R file, which has no index | 512 MB |
| requests to the storage at the same time, for one read | 16 |
| cells | 500,000, the limit of the viewer |

- Alternative: the decoder in the service, with checks of the file first. HDF5 is a large C library, and no check of ours covers it.
- Alternative: only the machine of the Lambda as the wall. The next read runs on the same machine, and a service elsewhere has no such wall.
- Alternative: gVisor or a container for each read. It costs far more than 4 ms, and a Lambda cannot start one.

### 5. The access is a grant that the host signs

| | A. The browser hands a signed URL to the reader | B. The reader asks the host for each read | **C. The host signs a grant** |
| --- | --- | --- | --- |
| Who can use the reader | anyone with any URL, also one of their own bucket | a person with the right | a person with the right |
| The reader can be sent to another address | yes, only a list of names stops it | no | no |
| A secret in the reader | none | an identity at the host | none, only public keys |
| Reader to host | none | one call for each read | only the public keys |
| End of an access | the life of the URL | at once | up to 5 minutes |

**C.** The host checks the right of the person one time, and signs a token for the audience `data-reader`. The token has, for each file of the artifact: its path, the signed download of the exact version, its headers, and its size. It ends in 5 minutes. A dataset of many files is one grant with at most 200 files. The exact form is in `images/data-reader/CONTRACT.md`.

The app asks for a new grant before the old one ends, and names the version. The host checks the right again. If the file changed, the app starts again with the new version, and never mixes two.

A person who loses the access can thus read this one version for up to 5 minutes more. This is accepted. The person can also read the signed URL in the grant. It gives nothing more than the download of the same file.

The keys of the grant sign nothing else, because a browser holds these tokens. A host can change its key at any time: the reader fetches the set again for a key that it does not know.

### 6. One small interface for each viewer, with a library behind it

The kind of the viewer has an interface in the reader (`cells`: facts, map, column, feature). A format is one module that implements it. Thus a library can be exchanged for one format, and nothing else changes.

- **HDF5 with cells: `h5py`, and not `anndata`.** `anndata` loads pandas and SciPy, and its reads take whole columns through its own model. The reader needs the places of the chunks, to fetch them at the same time. The known layouts are small: groups, arrays, CSR, CSC, and dense.
- **Vendor images and mass spectrometry: OpenReadout.** One library in Rust with only NumPy as a dependency. It reads from an object, reads one region of one level, has fuzz tests, and says for each format how sure it is. The alternative is one library for each format: `nd2` alone brings `dask`, `ome-types`, and `pydantic`.
- **The price of OpenReadout:** it is from October 2026, and one person wrote nearly all of it. Thus the version is fixed, the tests compare each format with a second library (`czifile`, `liffile`, `nd2`, `tifffile`, OpenTFRaw), and that library is the replacement. Where the second library was better, we take it: `pyisyntax` for iSyntax.
- **OpenSlide (LGPL-2.1)** stays the second library for MRXS. It runs behind the path shim.

A decoder of a hostile file can still give wrong pixels or numbers. It cannot reach anything.

### 7. The log line is the metric

One JSON line for each read. It goes to the log of the container, in each place. Nobody can ask a function in a cloud for `/metrics`, thus the service has no such route. The line answers: how long does a first map take, how much of it is the storage, which layouts come, and how many genes are refused.

### 8. The CLI runs the same image, later

Inflexa needs Docker or Podman already. The CLI can start the image on the first file that needs it, bound to `127.0.0.1`, with the project files mounted read-only. The CLI then signs the grant with a key of its own, with an address in this folder in place of a signed URL. The same addition serves an HPC system with a shared disk. It is a later change.

- Alternative: the Python code beside the CLI. It needs a Python installation on each computer, and macOS and Windows have no such lock for the process.
- Alternative: a decoder in the browser for the CLI. It would be a second implementation of each format.

### 9. The image is in `images/data-reader/`

A person who runs Inflexa on their computer must be able to download the image and to read its code. The folder has its own Dockerfile, dependencies, tests, and workflow. It shares nothing with the sandbox images: those run the code of an agent, and this one decodes files. Its specs are in `harness/openspec`, as the specs of the other images.

## Risks / Trade-offs

- [OpenReadout is young and has one author] → Fixed version, a second library in the tests, and one module for each format.
- [A free reader of a vendor format can give a wrong number, because the vendor publishes no description] → The viewer names the format as read by a free reader. For a decision, the person uses the software of the vendor.
- [The free readers come from the study of the files] → The licenses permit the use. Each step names the license of its library.
- [MRXS, Bruker, Sciex, Shimadzu, H5Seurat, `.mcool`, and BCF are not tried] → The first task of their step is a real file in the locked process.
- [An R object of a large study is above 512 MB] → A summary of the first names, and the hint that the agent can write it as H5AD.
- [The signed addresses of 200 files make a request of 400 to 550 kB, by estimate] → One request asks for more than one tile. If a measurement shows a problem, the reader can keep a grant and give a short handle.
- [Nobody measured the lock on a real Lambda] → It is the first check of the deployment step. The service refuses to start without it. If AWS refuses it, decision 4 needs a new answer before anyone uses the reader there.
- [The times are from a simulated storage] → The first deployment measures the cold start, the storage, and the parts.
- [A browser opens few connections to one address at the same time with HTTP/1.1] → Measure the 16 parts through a real function URL. If they queue, fewer parts or a proxy with HTTP/2 is the fix.
- [An access can live 5 minutes after its end] → The time is short, and one grant is for one version of a few files.
- [A person with the right can start many reads] → A limit of parallel Lambdas, and a fixed count of places in the service. A read that finds no place gets `busy`.
- [A drive in another region or cloud is slower, and its owner pays for the transfer] → The log line shows it. The bytes of one read have a bound.
- [A file above about 4 GiB of matrix shows no gene] → The viewer says so, and the metrics count it.

## Migration Plan

Nothing uses the reader after this change, thus there is nothing to migrate. The publication of the image, a deployment, and the client of an app are later changes.

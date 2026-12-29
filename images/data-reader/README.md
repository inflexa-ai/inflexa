# Data reader

The data reader is a small service that runs beside the data. It reads a part of a
large scientific file, and it sends only what a viewer draws. A browser that reads
such a file directly sends many small requests over a slow link.

| Viewer | Formats |
| --- | --- |
| Cells | H5AD (also from before AnnData 0.7), H5MU, Loom, 10x as HDF5 and as a folder, H5Seurat, the Seurat and SingleCellExperiment objects in RDS and RData files, and FCS |
| Tables | the tables of RDS and RData files, XLSX, XLSB, XLS, ODS, SAS (SAS7BDAT and XPT), SPSS (SAV and ZSAV), and Stata (DTA) |
| Images | OME-TIFF, TIFF, Aperio SVS, Hamamatsu NDPI, Leica SCN, PerkinElmer QPTIFF, Zeiss LSM and CZI, Nikon ND2, Leica LIF, the slides of 3DHISTECH (MRXS), and the gels of Bio-Rad (SCN) |
| Spectra | mzML, mzXML, Thermo `.raw`, and MGF |
| Contacts | COOL and MCOOL |

A page reads these files itself, and the reader only answers questions about their numbers:

| Numbers of | Formats |
| --- | --- |
| Places of a genome | BAM, and VCF as plain text or in BGZF |
| Volumes | NIfTI and DICOM series, inside of a shape or of a mask |

It gives a summary of each other object of R. An image can have no tiles and no small copy. The
reader finds the format from the content of the file, but a file of R, an MRXS slide, and a
folder of 10x also need their name. [`CONTRACT.md`](./CONTRACT.md) gives the requests, the
answers, the errors, and the grant.

## Start it on a laptop

You need Docker. This command starts the reader at `127.0.0.1:8080`, and a host for
tests at `127.0.0.1:8081`. The host signs a grant for each file of the folder.

```sh
images/data-reader/dev.sh serve <folder>

grant="$(curl -s '127.0.0.1:8081/grant?path=study.h5ad' | jq -r .grant)"
curl -s 127.0.0.1:8080/read -H 'Content-Type: application/json' \
  -d "{\"grant\": \"$grant\", \"limit\": 500000, \"read\": {\"kind\": \"facts\"}}"
```

To call the reader from a page, set the origin of the page, for example
`ORIGINS=http://localhost:3000`. The options `--delay <ms>` and `--mbit <n>` after the
folder make the storage as slow as a real one.

`dev.sh` has the other commands too: `lint`, `format`, `test`, and `image`.

## Settings

| Variable | Meaning |
| --- | --- |
| `GRANT_KEYS_URL` | The address of the key set of the host. The service does not start without it. `http` works only in a private network of IPv4 or on the machine of the reader. A storage on the machine of the reader works only with `http`, at the same host and port as this address. |
| `ORIGINS` | The origins that can call the reader from a browser, with a comma between them. Empty: none. |
| `PORT` | The port of the service. 8080 if it is not set. |
| `HOST` | The IP address that the service listens on. Each address if it is not set. With `127.0.0.1`, only the same machine reaches the service. Use it with the network of the host. In a network of its own, a container with `127.0.0.1` gets nothing through a published port. |
| `LOCK` | With `required`, the service does not start on a platform that refuses the lock of the decoders. Without this setting it starts, see "A platform without the lock". It has no other value. |

The bounds are constants in [`limits.py`](./data_reader/limits.py). They are not
settings.

## How a read works

1. The service checks the grant with the public keys of the host.
2. It starts a decoder: a new process for this read, which a warm process forks.
3. The decoder closes its files, sets its limits, and locks itself. Only then does it see a
   byte of the file.
4. The decoder asks for ranges. The service fetches them from the signed address of the
   grant, and it makes sure that each one is of the same version.
5. The decoder sends the answer and ends.

The decoder has no file, no network, no environment, and no new process. A hostile
file that controls it can thus only give a wrong answer for itself.

### A platform without the lock

The lock is a filter of system calls (seccomp). Some platforms refuse it. The service makes
a check at its start. When the platform refuses the lock, the service writes one line to its
log, and it starts. With `LOCK=required`, it does not start. Without the lock, this is true:

- Each read still has a process of its own, with an empty environment. The limits of its
  memory and of its time stay. They are limits of one process.
- The decoder keeps the other rights of the service: the network, the files, and the other
  processes of the same user. A hostile file that takes control of a decoder can use them. It
  can thus see the grants of other reads on the same machine, and change their answers. It
  can also start more processes, and these can stay after the read.

Such a file needs a defect in a library that reads files. Thus keep the libraries of the image
up to date, and give the service no credentials and no other work. Where the platform permits
the lock, the service does not start with a lock that does not hold.

`warm.py` does each kind of read one time before the first fork, because a library
loads parts of itself at their first use. If you add a kind of read or a layout, add it
there too. Without this, the read fails only in the locked process.

Do not read pixels of an image there. The library of the images starts its threads at the
first pixels, and a fork has no threads. A decoder would then wait without end.

### A known limit

A read of a gene can need more memory than its decoder has. The answer is then
`too-large` or `unsupported`, although the file is correct and the facts give parts for
the gene. The library that reads HDF5 gives the same error for a broken file, thus the
service cannot always select the correct word. No answer has a wrong number, and the maps
and the columns of the file still open.

## The log

The service writes one JSON line for each read. The line holds sizes, times, and the
result. It holds no address, no grant, and no name from the file. These fields need an
explanation:

- `format` is the format that the decoder found. When a read is `too-large` before that, it is the format of the
  file name.
- `needed_bytes` is the count of bytes that a refused read asked for.
- `storage_ms` is the time in which the decoder waited for the storage. `decoder_ms` is
  the other time of the decoder.

## Publish the image

Start the workflow
[`data-reader-publish.yml`](../../.github/workflows/data-reader-publish.yml) on `main` by
hand. It runs the tests on amd64 and on arm64, and pushes the image of each one to
`ghcr.io/inflexa-ai/data-reader`. Then it joins them under one tag, `<date>-<commit>`. The
summary of the run gives each digest. To prove where a digest comes from:

```sh
gh attestation verify oci://ghcr.io/inflexa-ai/data-reader@<digest> --repo inflexa-ai/inflexa \
  --signer-workflow inflexa-ai/inflexa/.github/workflows/data-reader-publish.yml --source-ref refs/heads/main
```

AWS Lambda reads an image only from a private Amazon Elastic Container Registry (ECR). If the
repository has the variables `DATA_READER_ECR_REPOSITORY` and `DATA_READER_ECR_ROLE`, the
workflow also copies the arm64 image there, by its digest, with the tag `sha-<commit>`. If
one of the variables is not there, the workflow skips the copy.

## Before a deployment

Do a check of these points first:

- The platform permits the lock. If it does not, the log says so at the start. Read "A platform without the lock".
- No other program runs with the user of the service on its machine or in its container. Such a
  program can see the grants, also where the platform permits the lock.
- `/tmp` is writable. The rest of the file system can be read-only.
- The memory of the machine gives the count of the reads at the same time. See the table below.
- A storage outside of a private network of IPv4 has `https`. The reader refuses `http` there. The one exception is a host on the machine of the reader, see `GRANT_KEYS_URL`.
- The storage is near. The limit of one read is 20 seconds.
- A browser opens few connections to one address with HTTP/1.1, and a feature can have
  16 parts. Measure the parts through the real address.
- A proxy before the reader permits a request of 6 MB and an answer of 5 MB. The grant of a DICOM series
  has an address for each slice, thus its request is the largest one. The reader takes 8 requests
  above 1 MB at the same time, and each one must come in 20 seconds.

### A function of AWS Lambda

The image holds the [AWS Lambda Web Adapter](https://github.com/aws/aws-lambda-web-adapter),
thus the same image runs as a function with a function URL. Elsewhere, nothing starts the
adapter.

The Dockerfile takes the adapter from an image that we published before. The registry of the
adapter, `public.ecr.aws`, limits the downloads of each address, and the runners of GitHub
share their addresses. To upgrade the adapter:

1. Take the new version from `public.ecr.aws/awsguru/aws-lambda-adapter`, by digest. Change
   the two checksums of the file in the Dockerfile, and publish the image.
2. Change the Dockerfile to take the adapter from that published image, by the digest of the
   joined tag.

No tool tells about a new version of the adapter. Do not delete a published image that the
Dockerfile names.

For the function:

- Use the image of one architecture, `<date>-<commit>-arm64` for example. Lambda refuses the
  tag that joins them. The registry must be a private ECR in the region of the function.
- Set `AWS_LWA_INVOKE_MODE=response_stream`, and `RESPONSE_STREAM` in the function URL. An
  answer that is not a stream has a limit of 6 MB in base64, and an answer of the reader can
  be larger.
- Set no CORS in the function URL. The reader gives these headers from `ORIGINS`, and a
  browser refuses two of them.
- A function gets one read at a time. Its memory gives the largest file of R, see below.
- Set a time limit of 60 seconds. A read can take 20 seconds, and the keys of the host and a
  slow connection need the rest.
- Do not set `HOST`. The adapter reads this variable too.
- Give the function no right to the storage. The grant has all that a read needs.

### The memory

One decoder can take 1 GiB. For a file with a name of R (`.rds`, `.rda`, or `.RData`) it can
take 3 GiB, because such a file has no index. The same is true for a table that DuckDB scans
(`.parquet`, `.csv`, `.tsv`, `.tab`, `.txt`, `.maf`, also with `.gz`). The service takes 512 MiB, and 128 MiB
more for each read. It reads the limit of its container, and it starts only the reads that fit. On a
machine below 3,712 MiB, such a decoder gets what the machine has. A file that needs more
gets `too-large`.

The library of the images starts one thread for each processor, and each thread takes 2 MiB of
the limit of a decoder. A machine with hundreds of processors leaves little room for an image.

| Memory of the container | Reads at the same time |
| --- | --- |
| 2 GiB | 1 small read, or 1 of a file of R with 1.4 GiB |
| 4 GiB | 3 small reads, or 1 of a file of R or of a table |
| 16 GiB | 8 small reads, or 4 of a file of R or of a table |

A read that finds no room waits in the order of its arrival. After 5 seconds it gets 503
`busy`. A read that the machine can never hold gets `too-large` at once.

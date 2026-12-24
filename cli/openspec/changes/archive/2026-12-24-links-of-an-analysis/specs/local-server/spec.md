# local-server

## ADDED Requirements

### Requirement: A preview and a read of an analysis keep the links of an agent inside the project

An agent can write into the workspace of its analysis and into the download folder of the project. `GET /api/v1/fs/preview` and `GET /api/v1/fs/read` with an `analysisId` MUST follow the path link by link. A link that one of these folders holds MUST end in the workspace, in the download folder, or in the Local files of the project. Otherwise the server MUST answer 403 `forbidden` with `details.code` `outside_project`, and the response holds no byte of the target.

The folder that holds the link decides, not the start of the path. Thus a link of the person into the workspace does not open a link of the workspace that leads outside. The download folder counts as a folder of the agent, also when it is inside a folder of the Local files.

When the disk does not show one of these folders now, the rule MUST apply to each link, because the link can be in that folder.

A link in each other folder is the work of the person, and it MUST open as before. A path with no link MUST open as before. The server looks for the target before it applies the rule, thus a link to an absent path MUST answer 404 `not_found`, also when that path is outside the project. A request with no `analysisId` MUST NOT get this rule, thus the file picker can open each place on the machine. The routes `list` and `search` do not get this rule, because they take an `analysisId` for the origin of the entries only.

The server MUST open the path that it checked. A link that comes into this path after the check MUST NOT give a byte of its target.

#### Scenario: A link of the workspace that leads outside

- **GIVEN** a link in the workspace of analysis `a1` to a file outside the project
- **WHEN** a client asks for the preview or the bytes of the link with `analysisId=a1`
- **THEN** the server answers 403 `forbidden` with `details.code` `outside_project`

#### Scenario: A link of the download folder

- **GIVEN** a link in the download folder of the project to a file outside the project
- **WHEN** a client asks for the preview or the bytes of the link with the `analysisId`
- **THEN** the server answers 403 `forbidden` with `details.code` `outside_project`

#### Scenario: A link inside the project

- **GIVEN** a link in the workspace to a file of the Local files of the project
- **WHEN** a client asks for the preview or the bytes of the link with the `analysisId`
- **THEN** the server gives the file

#### Scenario: A link of the person

- **GIVEN** a link to a file outside the project, in a folder of the Local files that is not the download folder
- **WHEN** a client asks for the preview or the bytes of the link with the `analysisId`
- **THEN** the server gives the file

#### Scenario: A link that comes after the check

- **GIVEN** a file of the workspace that becomes a link to outside after the server checked the path
- **WHEN** the server opens the path
- **THEN** the open fails, and the response holds no byte of the target

#### Scenario: The folder of the analysis is not on the disk

- **GIVEN** an analysis whose folder the disk does not show now
- **WHEN** a client asks for the bytes of a link that leads outside the project, with the `analysisId`
- **THEN** the server answers 403 `forbidden` with `details.code` `outside_project`

#### Scenario: A link with no analysis

- **WHEN** a client asks for the preview or the bytes of a link with no `analysisId`
- **THEN** the server gives the target of the link

## MODIFIED Requirements

### Requirement: The file system routes read each path with no root limit

Each route under `/api/v1/fs` MUST take each path as an absolute path. The client MUST expand `~` with the home path before it sends a path. The server MUST remove each `.` and `..` segment of a path as text, before it resolves a symbolic link. Each path that a route gives MUST be absolute, with each symbolic link of its folders resolved. The one exception is `link.target` of a list entry, because it is the text that the link stores. The server MUST change a path to a relative path only inside its own code.

The routes MUST NOT limit a path to a root. One rule for the links of an analysis applies to a preview and to a read with an `analysisId`. A person can browse and preview each place on the machine. The routes give what the same OS user can read with `ls -l` and `cat`. The routes MUST NOT write to the disk, with three exceptions. The guard of `analysisId` writes the lock file of the instance lock. The routes of the pins and of the recent files write their rows in the database of the server. `POST /api/v1/fs/folders` makes one empty folder for the picker. This write is permitted because it cannot change or remove data. The folder list, the recent-file read, and the input entries of the places read read the artifact ledger through the harness runtime for `origin` only. The places read also reads the run ledger, for the runs of an analysis only. Each route MUST answer while the boot of the runtime is not ready.

#### Scenario: A folder outside each analysis

- **WHEN** a client lists `/` before the runtime boot is ready
- **THEN** the server answers 200 with the entries of `/`, and no entry carries the content of a file

#### Scenario: A file outside each analysis

- **GIVEN** a file outside each workspace and outside each declared input
- **WHEN** a client reads the absolute path of the file before the runtime boot is ready
- **THEN** the server answers 200 with the bytes of the file

#### Scenario: A path with a parent segment

- **GIVEN** the file `/data/study/counts.csv`
- **WHEN** a client reads `/data/study/raw/../counts.csv`
- **THEN** the server answers 200 with the bytes of `/data/study/counts.csv`

#### Scenario: A pin writes a row and no file

- **WHEN** a client pins the folder `/data/study`
- **THEN** the database of the server holds the pin, and no file or folder on the disk changes

### Requirement: The server gives the bytes of a file at an absolute path

`GET /api/v1/fs/read?path=<absolute path>` MUST give the bytes of the file at the path. The path can name each file of the machine: a file of a workspace, a file of a declared input, or a file outside each analysis. The query value `analysisId` MUST NOT change which file the route reads. It adds only the rule for the links of an analysis.

The server MUST do these steps:

- It removes each `.` and `..` segment of the path as text.
- It resolves each symbolic link of the path, and gets the real path of the file. Thus a link gives the bytes of its target.
- It reads the bytes from the real path. A symbolic link that replaces the last part of the real path after this resolve MUST NOT give the bytes of its target.

The response MUST have these headers:

- `Content-Type` from the extension of the last part of the requested path, or `application/octet-stream` for an extension that the server does not know
- `X-Content-Type-Options: nosniff`
- `Accept-Ranges: bytes`
- `ETag`: a tag that changes when the size or the time of the last change of the file changes
- `Cache-Control: no-cache`, thus a browser asks again with the tag before it uses a copy
- `Content-Length`

The server MUST give a protein structure file a type of its format, thus a client can tell a structure from other data. A text format MUST get a `text/` type, thus a browser can show it. The types are:

| Extension | `Content-Type` |
| --- | --- |
| `.pdb`, `.ent` | `text/x-pdb; charset=utf-8` |
| `.cif`, `.mmcif` | `text/x-mmcif; charset=utf-8` |
| `.bcif` | `application/x-bcif` |

A type that a browser runs as a document with script MUST also get `Content-Security-Policy: sandbox`. These types are HTML, XHTML, SVG, and XML. Thus a script in such a file cannot use the session of the browser on the origin of the server. Without this header, a script in a file can read each file on the machine through this route.

The query value `download=1` MUST add `Content-Disposition: attachment` with the last part of the requested path as the file name.

A request whose `If-None-Match` names the current tag, or `*`, MUST get 304 with no body.

A `Range` header with one range of the unit `bytes` MUST give that part of the file with 206 and `Content-Range`. The forms are `bytes=<first>-<last>`, `bytes=<first>-`, and `bytes=-<count of last bytes>`. A `<last>` past the end of the file means the end of the file.

A range that starts at or after the size of the file MUST get 416 `range_not_satisfiable` with `Content-Range: bytes */<size>`. The server MUST ignore a `Range` header that holds more than one range, a different unit, or a bad form. It then gives the full file with 200. An `If-Range` header that does not name the current tag MUST also make the server ignore the `Range` header.

A `HEAD` request MUST get the same status and headers as the `GET`, and no body.

The server MUST stream the body from the open file, and it MUST NOT read a whole file into memory. It MUST run each disk operation of the route off the event loop. A file on a hung mount MUST stop only its own request. The route MUST lift the idle timeout of its connection. This rule does not cover the guard of `analysisId`. That guard reads the database and takes the lock as the guard of each `{A}` route does.

A read that fails after the server sent the status MUST end the body with an error, and the server MUST close the file. The client then gets fewer bytes than `Content-Length`, and it cannot read the cut body as complete.

The route accepts the bearer token or the session cookie of a browser sign-in, as each route under `/api/` does.

#### Scenario: A figure of a run

- **GIVEN** a browser that signed in, and the file `runs/R/A/figures/volcano.png` in the workspace `<W>` of analysis `a1`
- **WHEN** the browser sends `GET /api/v1/fs/read?path=<W>/runs/R/A/figures/volcano.png&analysisId=a1` with its session cookie
- **THEN** the server answers 200 with the bytes of the file, `Content-Type: image/png`, `X-Content-Type-Options: nosniff`, and an `ETag`

#### Scenario: A file of a declared input

- **GIVEN** a declared input folder `/data/study`, outside the workspace, that holds `counts.csv`
- **WHEN** a client reads the absolute path `/data/study/counts.csv`
- **THEN** the server answers 200 with the bytes of the file

#### Scenario: A file outside the analysis

- **GIVEN** analysis `a1`, and the file `/tmp/notes.txt` outside its workspace and outside each of its declared inputs
- **WHEN** a client sends `GET /api/v1/fs/read?path=/tmp/notes.txt&analysisId=a1`
- **THEN** the server answers 200 with the bytes of the file

#### Scenario: A link gives the bytes of its target

- **GIVEN** a symbolic link `/data/latest.csv` to the file `/data/run7.csv`
- **WHEN** a client reads `/data/latest.csv`
- **THEN** the server answers 200 with the bytes of `/data/run7.csv` and `Content-Type: text/csv`

#### Scenario: A part of a file

- **GIVEN** a file of 1000 bytes
- **WHEN** a client reads it with `Range: bytes=0-99`
- **THEN** the server answers 206 with `Content-Range: bytes 0-99/1000` and the first 100 bytes

#### Scenario: A range past the end of the file

- **GIVEN** a file of 1000 bytes
- **WHEN** a client reads it with `Range: bytes=1000-`
- **THEN** the server answers 416 `range_not_satisfiable` with `Content-Range: bytes */1000`

#### Scenario: An unchanged file

- **GIVEN** a client that got a file and its `ETag`
- **WHEN** the client reads the same file with `If-None-Match` set to that tag, and the file did not change
- **THEN** the server answers 304 with no body

#### Scenario: A changed file

- **GIVEN** a client that got a file and its `ETag`
- **WHEN** a run writes the file again with a different size, and the client reads it with `If-None-Match` set to the old tag
- **THEN** the server answers 200 with the new bytes and a different `ETag`

#### Scenario: A download

- **WHEN** a client reads `<W>/runs/R/A/output/de.csv` with `download=1`
- **THEN** the response has `Content-Disposition: attachment` with the file name `de.csv`

#### Scenario: An HTML file runs in a sandbox

- **WHEN** a client reads an HTML file
- **THEN** the response has a `text/html` content type and `Content-Security-Policy: sandbox`

#### Scenario: An SVG file runs in a sandbox

- **WHEN** a client reads an SVG file
- **THEN** the response has an `image/svg+xml` content type and `Content-Security-Policy: sandbox`

#### Scenario: A HEAD request

- **WHEN** a client sends `HEAD` for a file
- **THEN** the server answers 200 with the headers of the `GET`, and no body

#### Scenario: A protein structure file gets the type of its format

- **WHEN** a client reads a file with each of the extensions `.pdb`, `.ent`, `.cif`, `.mmcif`, and `.bcif`
- **THEN** each response has the `Content-Type` that the table gives for the extension, and no `Content-Security-Policy`

### Requirement: The server gives a preview of a file or a folder

`GET /api/v1/fs/preview?path=<absolute path>` MUST give one member of the preview union for the file or the folder at the path. The path can name each file and each folder of the machine. The query value `analysisId` MUST NOT change the content of the preview. It adds only the rule for the links of an analysis.

The server MUST remove each `.` and `..` segment of the path as text. It MUST resolve each symbolic link of the path, and preview the real path. Thus a link gives the preview of its target. A symbolic link that replaces the last part of the real path after this resolve MUST NOT give a preview of its target. For a folder, the server MUST make sure after the read that the real path is still the folder that it opened. Otherwise it MUST answer 403 `forbidden`.

The kind of a file comes from the name of the real path, through the kind map of the file system routes. The members are:

- `figure`, for a regular file of the kind `figure`: `{kind, src, alt}`. `src` is the URL of the read route for the real path, `/api/v1/fs/read?path=<the encoded real path>`, relative to the origin of the server. `alt` is the name of the file. The server MUST NOT read the bytes of a figure.
- `folder`, for a folder: `{kind, items, kinds, names}`. `items` is the count of the entries that are not hidden, in one level of the folder. `kinds` gives `{kind, count}` for each kind with a count above 0: `folder` first, then the order of the kind map. An entry whose name has no kind counts in `items` only. `names` gives `{name, dir, kind}` for the first 10 entries in the order of the folder list. `dir` is true for a folder, and `kind` is `null` for a folder. The kind and `dir` come from the folder read. Thus the server takes no `stat` of an entry, and a link to a folder counts as a file.
- `table`, for a delimited file: `{kind, text, separator, columnCount, rowCount}`. A delimited file has the kind `table`, or it has the kind `doc` and the extension `txt`. Its head holds the full header record, and its header holds a tab or a comma. The header record is the text before the first line end outside double quotes. `text` is the text of the head. `separator` is a tab when the header holds one, and a comma otherwise. `columnCount` is the count of the fields of the header. A separator inside double quotes does not split a field. `rowCount` is the count of the records after the header when the head holds the full file, and `null` otherwise. A line end inside double quotes does not end a record. An empty last line does not count.
- `text`, for each other file whose head is text: `{kind, language, code}`. `code` is the text of the head. `language` comes from the map of the file system routes. It is `text` for a name that the map does not know.
- `card`, for a file whose head holds a NUL byte, or a byte sequence that is not UTF-8: `{kind, format, mediaType}`. `format` is the extension of the name in lower case, or `null` for a name with no extension. `mediaType` is the `Content-Type` that `GET /api/v1/fs/read` gives for the name. Thus a client can select a renderer, for example for a PDF file, with no map of its own.

The server MUST read at most a fixed maximum count of bytes from the start of a file, the head. When the file is longer than the head, the text of the head MUST end at its last line end. A head with no line end keeps its text, and it ends at its last whole character. A head holds the full header record when it holds the full file, or when it holds a line end outside double quotes. A head that does not hold the full header record never gives `table`.

The server MUST read one level of a folder, with no `stat` for an entry. Its memory MUST NOT grow with the count of the entries.

The server MUST run each disk operation of the route off the event loop. A file or a folder on a hung mount MUST stop only its own request. The route MUST lift the idle timeout of its connection.

#### Scenario: A table

- **GIVEN** the file `counts.csv` with the text `gene,"a,b",c\nTP53,1,2\nEGFR,3,4\n`
- **WHEN** a client asks for the preview of the file
- **THEN** the server answers 200 with `kind` `table`, the full text, the separator `,`, `columnCount` 3, and `rowCount` 2

#### Scenario: A table longer than the head

- **GIVEN** a TSV file that is longer than the head
- **WHEN** a client asks for its preview
- **THEN** the member is `table` with the separator tab, the text ends with a line end, and `rowCount` is `null`

#### Scenario: A text file

- **GIVEN** the file `analysis.py`
- **WHEN** a client asks for its preview
- **THEN** the member is `text` with the language `python` and the text of the file

#### Scenario: A table file with no separator

- **GIVEN** the file `counts.tsv` whose first line holds no tab and no comma
- **WHEN** a client asks for its preview
- **THEN** the member is `text` with the language `tsv`

#### Scenario: A text note

- **GIVEN** the file `notes.txt` whose first line holds no tab and no comma
- **WHEN** a client asks for its preview
- **THEN** the member is `text` with the language `text`

#### Scenario: A code file with the extension txt

- **GIVEN** the file `CMakeLists.txt` whose first line holds a comma
- **WHEN** a client asks for its preview
- **THEN** the member is `text` with the language `cmake`

#### Scenario: A delimited text file

- **GIVEN** the file `GSE78220_counts.txt` with the text `gene\tS1\tS2\nTP53\t1\t2\n`
- **WHEN** a client asks for its preview
- **THEN** the member is `table` with the separator tab, `columnCount` 3, and `rowCount` 1

#### Scenario: A binary file

- **GIVEN** the file `matrix.h5ad`, whose head holds a NUL byte
- **WHEN** a client asks for its preview
- **THEN** the member is `card` with the format `h5ad` and the media type `application/octet-stream`

#### Scenario: A figure

- **GIVEN** the file `<P>/volcano.png`
- **WHEN** a client asks for its preview
- **THEN** the member is `figure` with `src` `/api/v1/fs/read?path=<the encoded path of the file>` and `alt` `volcano.png`

#### Scenario: A folder

- **GIVEN** a folder that holds the folder `raw`, the files `a.csv`, `b.csv`, `plot.png`, and `README`, and the file `.cache`
- **WHEN** a client asks for its preview
- **THEN** the member is `folder` with `items` 5
- **AND** `kinds` is `[{kind: "folder", count: 1}, {kind: "table", count: 2}, {kind: "figure", count: 1}]`
- **AND** `names` starts with `raw`, with `dir` true

#### Scenario: A link to a file

- **GIVEN** a symbolic link `latest.csv` to the file `run7.csv`
- **WHEN** a client asks for the preview of the link
- **THEN** the member is the preview of `run7.csv`

#### Scenario: A folder that is not the opened folder after the read

- **GIVEN** a folder whose real path names a different folder after the server opened it
- **WHEN** the server ends the read of the folder
- **THEN** the server answers 403 `forbidden`

#### Scenario: A link that replaces the file after the resolve

- **GIVEN** a file whose last part becomes a symbolic link after the server resolved the path
- **WHEN** the server opens the real path
- **THEN** the server answers 403 `forbidden`, and the response holds no byte of the target

#### Scenario: A PDF file

- **GIVEN** the file `paper.pdf`, whose head holds a byte sequence that is not UTF-8
- **WHEN** a client asks for its preview
- **THEN** the member is `card` with the format `pdf` and the media type `application/pdf`

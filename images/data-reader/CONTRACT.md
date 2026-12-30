# Contract of the data reader

The read is between an app and the reader. The grant is between a host and the reader. All numbers are little-endian.

## The read: app to reader

`POST /read`, `Content-Type: application/json`, with a body of at most 6 MB and no `Content-Encoding`

```ts
type ReadRequest = {
  grant: string
  /** The most cells, the most points of a spectrum, or the most listed variants, 1 to 500,000. An answer lists at most 500 variants. The other reads do not use it. */
  limit: number
  /** Only the cells inside of the rectangle, with its edges. */
  region?: { map: string; x: [number, number]; y: [number, number] }
  read:
    | { kind: 'facts' }
    | { kind: 'map'; map: string }
    | { kind: 'column'; column: string }
    | { kind: 'feature'; feature: string; part: number } // 0 to featureParts - 1
    | { kind: 'features'; text: string } // 1 to 200 characters
    | { kind: 'rows'; table: string; columns: number[]; from: number; count: number } // columns × count: 1 to 200,000
    | {
        kind: 'tiles'
        image: string
        level: number // the place in `levels`, from 0
        plane: number
        time: number
        channels: number[] // places in `channels`, 1 to 100, and none for an image of colors
        tiles: [column: number, row: number][] // 1 to 100
      }
    | { kind: 'scans'; from: number; count: number } // the scans in the order of the file, from 0. count: 1 to 170,000
    | { kind: 'spectrum'; scan: number; mz: [number, number] | null } // scan: its place in the file, from 0
    | { kind: 'ion'; mz: [number, number]; level: number } // level: 1 to 127
    | {
        kind: 'aggregate'
        table: string | null // the name of the table in the facts, or null for a file of cells
        by: string | null // a column of groups or of whole numbers, or null for one group with all rows
        measures: string[] // 0 to 50 different names: a column of values, or else a feature
        filters: CellFilter[] // 0 to 33, and a row passes each one
        part: number // 0 to parts - 1
      }
    | {
        kind: 'alterations'
        table: '' // the one table of a Parquet or of a text file
        sample: string // a column, as the next two
        gene: string
        value: string // the class of an alteration, for example Missense_Mutation
        tracks: string[] // 0 to 4 columns with one value for each sample
        genes: string[] | null // 1 to 60 different names, or null for the `most` genes with the most altered samples
        most: number // 1 to 60
        filters: CellFilter[] // as in `aggregate`
      }
    // The place in `resolutions`, and the bins of the columns and of the rows, from 0 and without the last number.
    | { kind: 'contacts'; resolution: number; x: [number, number]; y: [number, number]; balanced: boolean }
    | {
        kind: 'trace'
        ranges: [number, number][] // 0 to 50 ranges of m/z
        level: number // 0 to 127
        time: [number, number] | null // in seconds, or null for the whole run
        precursor: [number, number] | null // only the scans whose precursor is in this range of m/z
        windows: number // 1 to 200
      }
    // 1 to 50 parts, with the bins of a read of `contacts`
    | { kind: 'pairs'; resolution: number; parts: { x: [number, number]; y: [number, number] }[] }
    // quality: the least mapping quality of a read, 0 to 255. depth: the reads that are enough for a base, 1 to 1,000,000
    | { kind: 'coverage'; places: Place[]; quality: number; depth: number }
    | { kind: 'variants'; places: Place[]; samples: string[] } // 0 to 50 samples. None: the first 50 of the file
    | {
        kind: 'volume'
        mask: boolean // the last file of the grant is a mask
        shape: VolumeShape | null // null with a mask. With neither, the answer has only the facts
        by: 'label' | 'piece'
        labels: number[] // 0 to 500 labels of the mask, 1 to 65,535. None: each label
      }
    | {
        kind: 'measure'
        image: string
        plane: number
        time: number
        channels: number[] // places in `channels`, 1 to 50 different ones. An image of colors has no numbers
        shape: Shape // in pixels of the full image
        exclude: boolean // true: the image without the shape
        // The separate objects of one channel, for example nuclei. The widths are in pixels of the full image, the smallest one first
        objects: { channel: number; width: [number, number]; dark: boolean } | null
        part: number // 0 to parts - 1
      }
    | {
        kind: 'picture'
        image: string
        plane: number
        time: number
        box: { x: [number, number]; y: [number, number] } | null // in pixels of the full image. null: the whole image
        channels: Light[] // 1 to 8 different ones, and none for an image of colors
      }
    | {
        kind: 'slice' // of a volume
        plane: 'axial' | 'coronal' | 'sagittal'
        // The number of the slice, from 0 at the left, the back, or the feet of the patient, or a point on it in mm (RAS). null: the middle one
        at: number | [number, number, number] | null
        window: [number, number] | null // the values that draw as black and as white
      }
}

type Light = {
  channel: number // its place in `channels`
  color: string // '#rrggbb', in small letters
  range: [number, number] | null // the values that draw as black and in the full color. null: from the smallest level
  ground: boolean // true: a stain of the nuclei, which gives way to the light of the other channels
}
type Place = { sequence: string; from: number; to: number } // bases from 1, and both ends are in it. A read has 1 to 100 places
type VolumeShape = {
  plane: 'axial' | 'coronal' | 'sagittal'
  corners: Point[] // 3 to 64, all on one slice of this plane
  through: Point | null // a point on the last slice, or null for one slice
}
type Point = [right: number, front: number, head: number] // mm of the patient (RAS)

type CellFilter =
  | { kind: 'region'; map: string; region: Shape; exclude: boolean }
  | { kind: 'region'; region: Plane; exclude: boolean }
  | { kind: 'set'; column: string; values: string[]; group?: Group; exclude: boolean } // 1 to 1,000 values
  | { kind: 'range'; column: string; from: number; to: number; group?: Group; exclude: boolean }
  | { kind: 'number'; column: string; test: NumberTest; value: number }
  | { kind: 'text'; column: string; test: TextTest; value: string }
  | { kind: 'blank'; column: string; exclude: boolean }
type Shape = { kind: 'box'; x: [number, number]; y: [number, number] } | { kind: 'lasso'; corners: [number, number][] } // 3 to 64 corners
// A shape on two columns or features, for example a gate of a cytometer. It has the numbers of the columns.
type Plane =
  | { kind: 'box'; x: { column: string; from: number; to: number }; y: { column: string; from: number; to: number } }
  | { kind: 'lasso'; x: Axis; y: Axis; corners: [number, number][] } // 3 to 64 corners. Their lines are straight on the axes
type Axis = { column: string; log: boolean; zero: number | null } // zero: the value at whose place a logarithm draws a 0
type Group = { column: string; value: string | null } // null: the cells with no group
type NumberTest = 'equals' | 'notEqual' | 'lessThan' | 'lessThanOrEqual' | 'greaterThan' | 'greaterThanOrEqual' | 'absGreaterThan' | 'absLessThan'
type TextTest = 'contains' | 'notContains' | 'equals' | 'notEqual' | 'startsWith' | 'endsWith'
```

### The answers

`facts`, `features`, `rows`, `aggregate`, `alterations`, `trace`, `pairs`, `coverage`, `variants`, `volume`, and `measure` are `application/json`. The facts name the viewer, and each viewer has its own facts and reads:

```ts
type Facts = Cells | Tables | Tiles | Spectra | Contacts | Alignments | Variants | Volume | Summary
type Cells = {
  viewer: 'cells'
  cells: number    // in the file
  matching: number // in the region, or equal to cells
  shown: number    // min(matching, limit)
  features: number
  featureParts: number // 0: a gene of this file is too large to read
  index: string | null // the column with the name of each cell. It is not in `columns`
  maps: { name: string; axes: { x: string; y: string } }[]
  // `cofactor`: the values are best drawn as asinh(value / cofactor). Only a channel of a cytometer has it.
  columns: { name: string; kind: 'groups' | 'values'; cofactor?: number }[]
}
type Features = { names: string[] } // at most 50

type Aggregate = {
  rows: number // in the file. In a file of cells, each cell is one row
  matching: number // the rows of this part that pass the filters
  parts: number
  groups: {
    name: string | null // null: the cells with no group, or the one group of `by: null`
    count: number
    // One for each asked name, in its order. `count` has the rows with a number, and `above` the ones with a number above 0.
    // A number that is not finite is null. `spread` is null for a group with no number, and for an answer with more than one part.
    measures: { count: number; sum: number | null; above: number; spread: { min: number | null; median: number | null; max: number | null } | null }[]
  }[] // only the groups with a row
}

type Alterations = {
  rows: number // in the file
  matching: number // the rows that pass the filters. All that follows is about them
  geneCount: number // the different genes
  genes: { name: string | null; samples: number }[] // the drawn ones, in the asked order or the most altered first, with their altered samples
  samples: (string | null)[] // each sample, in the order of its first row
  classes: string[] // in the order of their first row
  cells: number[][] // [gene, sample, class, ...]: the places in the lists, for each altered pair of a drawn gene, with each of its classes
  counts: [sample: number, class: number, rows: number][] // the altered rows of all genes, not only of the drawn ones
  tracks: (string | null)[][] // for each track, the value of each sample
}

type Measure = {
  parts: number
  pixel: number  // the width of a counted pixel, in pixels of the full image
  pixels: number // the counted pixels of this part
  // One for each asked channel. `count` has the pixels with a number. A sum that is not finite is null, and `min` and `max` of no number too
  channels: { count: number; sum: number | null; min: number | null; max: number | null }[]
  objects: {
    method: string  // the name and the version of the method
    smaller: number // objects that are narrower than the range, and they are not in `each`
    larger: number
    // The middle and the area in pixels of the full image, then the mean of each asked channel in the object, then the mean of each one in
    // the ring around it. A mean of no pixel is null
    each: (number | null)[][]
  } | null
}

type Tables = {
  viewer: 'table'
  readSample?: { count: number; truncated: boolean; qualityPositions?: number } // FASTQ only
  tables: {
    name: string
    rows: number
    columns: {
      name: string
      kind: 'text' | 'number' | 'integer'
      label?: string // what the column is, in words
      labels?: { value: string | number; label: string }[] // what some of its values mean
    }[]
  }[]
}
type Rows = { from: number; count: number; columns: (string | number | null)[][] } // one list for each asked column

type Tiles = {
  viewer: 'tiles'
  images: {
    name: string // no other image of the file has it
    kind: 'image'
    levels: { width: number; height: number }[] // the full image first, and the smallest one last
    tileSize: number
    micrometers: number | null // the size of a pixel of the full image
    planes: number
    times: number
    pixels:
      | { kind: 'color' }
      | { kind: 'channels'; type: 'u1' | 'u2' | 'f4'; channels: { name: string; range: [number, number] | null }[] }
  }[]
}

type Spectra = { viewer: 'spectra'; scans: number }

type Contacts = {
  viewer: 'contacts'
  resolutions: { size: number; bins: number; balanced: boolean }[] // size: the bases of a bin. The smallest size first
  sequences: { name: string; length: number }[]
}

type Alignments = { viewer: 'alignments'; sequences: { name: string; length: number }[]; samples: string[]; indexed: boolean }
type Variants = { viewer: 'variants'; sequences: { name: string; length: number | null }[]; samples: string[]; indexed: boolean }
type Volume = {
  viewer: 'volume'
  size: [number, number, number] // voxels to the next column, to the next row, and to the next slice
  voxel: [number, number, number] // mm, in the same order
  unit: string | null // of the values, for example HU
}

type Summary = {
  viewer: 'summary'
  format: string
  total: number // the count of all parts
  entries: { path: string; type: string; size: number | null }[] // at most 1,000. The size is in bytes, unpacked
}
```

A read that the viewer of the file does not have gives 404. The `path` of a summary is only text, and no read takes it.

A read of the `index` gives a column of groups. Its `names` are the names of the shown cells only, and two cells can have the same one. Nearly each cell has its own name, thus the names of many cells are larger than an answer of 5 MB, and the read gives `too-large`. For names with 18 characters, this occurs at about 190,000 cells. Then ask for fewer cells. `index` is `null` when the file has no such names.

`map`, `column`, `feature`, `tiles`, `picture`, `slice`, `scans`, `spectrum`, `ion`, and `contacts` are `application/octet-stream`: the length of the header (`uint32`), the header (UTF-8 JSON), zeros up to a multiple of 8 bytes, and then each array at the next multiple of 8 bytes.

```ts
type Header = {
  cells: number; matching: number; shown: number
  names?: string[] // a column of groups
  arrays: { name: string; type: 'i1' | 'i2' | 'i4' | 'f4' | 'f8'; length: number }[]
}
type TilesHeader = {
  tiles: { width: number; height: number }[] // the first of the asked tiles, in their order
  arrays: { name: string; type: 'u1' | 'u2' | 'f4'; length: number }[]
}
// Each of these also has `arrays`, as the first header.
type ScansHeader = { scans: number; from: number; count: number } // scans: all of the file. count: the ones of this answer
type SpectrumHeader = { points: number; shown: number; isProfile: boolean } // points: the ones in the range
type IonHeader = {}
// box: the part that shows. pixel: the pixels of the full image across one pixel of the picture. ranges: one for each channel
type PictureHeader = { width: number; height: number; box: { x: [number, number]; y: [number, number] }; pixel: number; ranges: [number, number][] }
// place: the middle of the slice in mm of the patient (RAS)
type SliceHeader = { width: number; height: number; slice: number; slices: number; place: [number, number, number]; window: [number, number]; unit: string | null }
type ContactsHeader = { columns: number; rows: number }
```

| Read | Arrays |
| --- | --- |
| `map` | `x`, `y`: `f4`, `shown` entries |
| `column` of groups | `codes`: `i1`, `i2`, or `i4`, with -1 for no group. The names are in the header |
| `column` of values | `values`: `i1`, `i2`, `i4`, `f4`, or `f8`. A type that does not fit goes to `f8`, thus an integer above 2^53 is the nearest `f8`. A missing number is `NaN`, thus `f4` or `f8` |
| `feature` | `values`, as for a column, only the entries of the part |
| `tiles` of an image with channels | `<tile>/<channel>`, both by their place in the read. The values of the tile, row by row, in the type of the facts |
| `tiles` of an image of colors | `<tile>/0`: `u1`, a JPEG picture |
| `picture` and `slice` | `png`: `u1`, a PNG of at most 1,024 × 768 pixels |
| `scans` | `number`: `f8`, `level`: `i1`, `time`: `f4`, `total`: `f4`, `highest`: `f4`, `precursor`: `f8`, `count` entries |
| `spectrum` | `mz`: `f8`, `intensity`: `f4`, `shown` entries |
| `ion` | `scan`: `i4`, `time`: `f4`, `intensity`: `f4`, one entry for each scan of the level |
| `contacts` | `values`: `f4`, row by row, `columns` × `rows` entries |

### The cells

The files with cells are H5AD, H5MU, Loom, the HDF5 file and the matrix folder of 10x, H5Seurat, the RDS and RData files with a Seurat or a SingleCellExperiment object, and the FCS files of a cytometer.

- All reads with one `limit` and one `region` give the same cells in the same order. Thus an app can draw each column of values against each other one.
- When an axis of a map has the name of a column, it has the values and the `cofactor` of this column.
- **A matrix of 10x has no map of its own.** The reader makes one, `Counts and genes`, and its two columns, `Counts` and `Genes`: the sum of the numbers of a cell, and how many genes it has with a number that is not 0. When the file tells the types of its features, only the ones of the type `Gene Expression` count. A file with no such type has `Counts and features`. The map reads the whole matrix, thus it can give `too-large`.
- **The matrix folder of 10x** is a grant of three files, and the matrix is the first one: `matrix.mtx`, `barcodes.tsv`, and `features.tsv` or `genes.tsv`. Each can be in gzip. A name can have more in front, for example `GSM1_matrix.mtx.gz`, and the three names then have the same text there. The matrix is text with no index, thus each read of a gene goes through all of it, and a large one gives `too-large`. Without one of the files, or with another count of names than the matrix has, each read gives `unsupported`. With a place that comes two times, or with numbers that are in the order neither of the cells nor of the features, the map, its columns, and a gene give `unsupported`.
- **An FCS file** has one event for each cell, and one column for each channel, with the marker and the detector in its name: `CD20 (FITC-A)`. It has no features and no names of the cells. Its map is the forward against the side scatter, or the first two channels of a file with no scatter.
- The values of an FCS file are the linear ones. The reader undoes the logarithm of an old instrument (`$PnE`). When the file has a matrix of its spillover, the reader takes the spillover away, as the usual programs do. When the matrix names none of the channels, the values are already without it, and they stay as they are. A matrix that the reader cannot use gives `unsupported`. It does not use the gain (`$PnG`). Values can be negative.
- `cofactor` is 5 for the channels of a mass cytometer, and 150 for the fluorescence of each other one. A scatter and a time have none.
- When an FCS file has more than one data set, the reader shows the first one. FCS 1.0, FCS 4.0, a file with histograms in the place of events, and numbers that do not fill whole bytes give `unsupported`.

### The answers over groups

An `aggregate` counts all rows of a table or all cells of a file of cells. For FASTQ, those rows summarize the reads identified by `readSample` in the facts. An aggregate ignores `limit` and `region`.

- A feature of a large file needs more than one read. Ask for part 0, and then for the other parts that its answer names. A client adds the counts and the sums of all parts, by the name of the group. All parts of one question on one version of the file have the same `parts`.
- A mean is `sum / count`, and the share of the cells above 0 is `above / count`. A cell that a modality does not have has no number.
- The numbers of a feature are the stored ones. The file does not say whether they are counts or logarithms.
- The filters are the ones of a `View` of cells in the contracts of the harness, and they keep the same cells as a page does. The filter `rows` is not one of them. `exclude` takes out the cells that pass.
- A cell with no value passes only `blank`. Thus it also stays when a filter with `exclude` takes the cells with a value.
- A condition of texts ignores the case. A `set` and a `group` on a column of numbers compare numbers.
- In a table, a text such as `NA` is a missing entry. The rule is `contracts/table-cell.ts` of the harness. A table has no `map` and no `features`.
- A data file of SAS, SPSS, or Stata does not have this read yet, and gives 404.
- An answer has at most 100,000 groups. An answer above 5 MB gives `too-large`: ask for fewer measures.
- A name that two columns of a table have gives 400.
- A name of a column wins over a feature with the same name.
- A filter that the reader does not know, a condition that does not fit the kind of its column, and a `part` after the last one give 400. A name that the file does not have gives 404.

### The altered samples of genes

`alterations` counts all rows of a table with one alteration in each row, for example a MAF file. It does not use `limit` and `region` of the request.

- A row is an alteration when its class is not missing, and not only spaces. A row with no class names a sample with no alteration. This sample is in `samples`, because a share needs it: `genes[i].samples / samples.length`.
- A missing sample or gene has the name `null`. Genes with the same count of altered samples are in the order of their names.
- A name in `genes` that the table does not have comes back with 0 samples.
- A track with two values for one sample gives 400.
- More than 100,000 samples, more than 50 classes, and an answer above 5 MB give `too-large`.
- Only a Parquet file and a text file have this read. Each other file and each other `table` give 404.

### The tables

The files with a table are RDS and RData files with a data frame or a matrix, workbooks (XLSX, XLSM, XLSB, XLS, and ODS), Parquet files, text files (CSV, TSV, and MAF), and the data files of SAS (SAS7BDAT and XPT), SPSS (SAV and ZSAV), and Stata (DTA).

- In a table of R, the names of the rows are the first column, with the name `""`. Rows without names have no such column. Two columns can have one name, thus a read names a column by its place, from 0. A read names each place one time.
- `from` is the first row, from 0. The answer has at most 5 MB, thus `count` of the answer can be smaller than the asked one. The next read starts at `from + count`. A row that alone is larger than 5 MB gives `too-large`. A `from` after the last row gives 0 rows.
- A missing entry is `null`. A column of numbers can have the texts `Infinity`, `-Infinity`, and `NaN`, because JSON has no such numbers.
- In a table of R, a column with an integer above 2^53 is text, thus each digit is exact. A flag is the text `true` or `false`. A date is `2026-01-31`. A time of R is in UTC: `2026-01-31T12:00:00Z`.
- An entry of a type that the reader does not know is the name of the type, for example `<list>`. It is never a number.
- Each read unpacks the whole file, which can take seconds. Read only the rows that a person sees.

A Parquet file and a text file have one table with the name `""`. They have the facts, `aggregate`, and `alterations`, and no `rows`, because a page reads their rows itself.

- The first record of a text file has the names of the columns, below the comments. Lines that start with `#` can be above the table, with empty lines between them. The ones right above the first line with no `#` belong to the table when they have as many entries as that line, and the first of these has the names, for example `#chrom`. Each other one is a comment, for example `#version 2.4`. A `#` in a later line is data.
- A comment with a quote at the start of an entry, and a comment whose line has another end than the line of the names, give `unsupported`. A line with another quote does too when it has as many entries as the names, because it can be a row. The same is true for comments that take the first 4 MiB of the text.
- Each record has the same count of entries. The text is UTF-8, plain or in gzip. The letter between the columns is a comma for `.csv`, and a tab for `.tsv`, `.tab`, `.txt`, and `.maf`. Another form gives `unsupported`.
- A column of a text file is one of numbers only when each entry is a number or missing. A question looks at each entry of its columns. The facts look at the first 4 MiB of the text. Thus a text further down makes a question about numbers `bad_request`, and the facts then have the kind `number` or `integer`. A text file of 512 MiB or more gives `too-large`.
- A Parquet file keeps its types, and a text there stays text. A question takes a column with an integer above 2^53 as text, and the facts tell only its type, `integer`. A date and a time are `2026-01-31T12:00:00.000Z`. A list, a record, and bytes are missing entries. A question reads only the columns that it names, at most 512 MiB of them.

The tables of a workbook are its sheets, also the hidden ones. A chart and a sheet with no cell are not there, thus `tables` can be empty.

- The first row with a cell gives the names of the columns when each of its cells is text or empty, and more than half of them are text. A column with no text there has its letter as its name, for example `B`. In each other case, for example with a title above the table, all columns have their letters, and the first row is data.
- `from` counts the rows of data, from 0. The row of the names is not one of them.
- A column is `number` or `integer` only when all its cells with a value are numbers. In a column of texts, a number is a text with all its digits. The numbers are the stored ones. A percent of 25 is `0.25`. A workbook has no more than 64 bits for a number, thus a whole number above 2^53 is in a column of the kind `number`.
- A time has no zone, because a workbook stores none: `2026-01-31T12:00:05`. A time of a day is `08:30:00`, and a duration is in hours: `30:00:00`. In an ODS file, a duration of a day or more is the text of the file: `PT30H00M00S`. The times of an Excel file are rounded to a millisecond. **A negative time in an Excel file comes without its sign or as another time, because the library gives no more.** Excel shows `####` for most of them.
- An empty cell, an error such as `#N/A`, and a formula with no stored result are `null`. Rows and columns with only such cells at the edge of a sheet are not there.
- A workbook above 128 MiB, or with a part that unpacks to more than 256 MiB, gives `too-large`. A text file with the name `.xls` gives `unsupported`.

GMT, BIOM 1.0 JSON, and FASTQ files use the same named table requests.

| Format | Table | Columns in order |
| --- | --- | --- |
| GMT | Sets | `set`, `gene` (text) |
| BIOM | Abundance | `taxon`, `sample` (text), `count` (number) |
| BIOM | Taxa | `taxon` (text) |
| BIOM | Samples | `sample` (text) |
| FASTQ | Quality by position | `position`, `reads` (integer), `mean`, `q1`, `median`, `q3` (number) |
| FASTQ | Read length | `length`, `reads` (integer) |
| FASTQ | GC | `gc_percent`, `reads` (integer) |
| FASTQ | Duplicates | `copies`, `sequences` (integer) |

- GMT gives each distinct set and gene pair and skips empty gene fields. GMT accepts up to 1,000,000 memberships.
- BIOM 1.0 JSON gives the nonzero entries of a dense or sparse matrix and lists all taxa and samples. BIOM accepts at most 250,000 rows per table, dense cells, or sparse entries.
- GMT and BIOM accept up to 16 MiB of source data.
- If a GMT collection exceeds either limit, the reader refuses facts, rows, and aggregates.
- FASTQ takes plain or gzip four-line records, with Phred+33. The reader samples at most 100,000 reads or 64 MiB of decoded data. It discards a record cut by the decoded byte limit. `readSample.count` gives the number of complete reads used. The `truncated` flag shows whether the file has more reads.
- The quality table gives the first 10,000 positions at most. When a read has more positions, `readSample.qualityPositions` gives the number of positions in the quality table. The other tables use each complete read.
- FASTQ counts an empty sequence with empty quality at length zero. A dot is an uncalled base. The reader skips final blank lines.
- Quality positions start at 1. Quartiles use linear interpolation of sorted scores. GC rounds the proportion of G and C among called A, C, G, T, and U bases to a whole percent. Records with no called bases do not enter the GC table. Duplicates count distinct full sequences at each copy count.

A data file of SAS, SPSS, or Stata has one table, with the name `""`.

- `label` is the long name of the column. `labels` says what values of the column mean, for example `1` is `Male`. The rows have the values and not these texts, and a value can have no text. The texts of SAS are in another file (SAS7BCAT), which the reader does not use.
- A missing value is `null`, also one that the file declares missing with a number, for example 999, and an empty text.
- A date is `2026-01-31`, a time is `2026-01-31T12:00:05` with no zone, and a time of a day or a duration is in hours: `30:00:00`. The reader finds them by the format of the column. A column with another format of a date, for example a quarter, has the stored numbers.
- A clock of Stata (`%tcHH:MM:SS`) is the time of the day of its moment.
- The numbers of SAS and SPSS are `number`. The whole numbers of Stata are `integer`.
- An XPT file with more than one table gives `unsupported`. An XPT file does not tell how many rows it has, thus a file that is cut can open with fewer rows. The facts of each other file that is cut give `unsupported`.

### The images

The files with an image are OME-TIFF, plain TIFF, BigTIFF, TIFF of ImageJ, the slide of an Aperio SVS, a Hamamatsu NDPI, a Leica SCN, or a PerkinElmer QPTIFF file, Zeiss LSM and CZI, Nikon ND2, Leica LIF, the gels of Bio-Rad (SCN), and the slide of a 3DHISTECH scanner (MRXS). The reader finds them by their content, except for MRXS.

- Each scene of a CZI, each position of an ND2, and each image of a LIF is one entry of `images`. The facts have each one, also when it cannot open. A read of such an image then gives `too-large` or `unsupported`, and the other images open. When no image can open, the facts give this error.
- An ND2 and a LIF store whole planes. A plane with more than 128 MiB of pixels gives `too-large`. The channels of an ND2 are in one plane, thus they count together.
- A place of a CZI where the microscope stored no block is 0. A block that is smaller than the file says is filled up with 0, as Zeiss gives the rule.
- The colors of a LIF are the channels `Red`, `Green`, and `Blue`.
- **The label of a slide is in no answer**, because it can have the name of a patient. The same is true for the photo of the whole slide. The reader leaves such an image out by its name, for example `label image` or `macro image`, by the mark of a photo in a TIFF, and by what the file of a Leica slide tells. An image of colors is also left out when its pixel is not known or larger than 5 µm, and the file has a scan or a larger image beside it. A file with only such images gives `unsupported`. In each file, a smaller level counts only with the proportions of the full image. In a TIFF, it must also have no mark of a photo, and tiles when the full image has them. Each plane can have its own page for a level. When the page of the asked plane is such a photo, the read gives `unsupported`. A DICOM file gives `unsupported` when its image type is `LABEL` or `OVERVIEW`, or when it says that the label is in the image.
- An MRXS slide is an `.mrxs` file and a folder with the same name. The grant has all these files. Without a file that a read needs, the answer is `unsupported`.
- The photos of an MRXS slide overlap. The stored picture that comes later in the grid is on top. A place with no photo has the background color of the file. In a smaller level, a pixel is the nearest stored one, thus it can be half a pixel away from its place.
- A fluorescence slide of MRXS has one channel of 8 bits for each filter. More than three filters, or pictures in JPEG XR, give `unsupported`.
- An NDPI above 4 GiB, a CZI with its blocks in more than one file, an ND2 with lossy compression or in the old form of JPEG 2000, the raw photon times of a LIF, and channels of different types in one image give `unsupported`. More than one channel of floats in an image of a LIF gives it too.

- `levels` has the levels of the file. When the smallest one is larger than one tile, the reader adds levels with half of the size, rounded up, until one tile holds the last one. A pixel of an added level is the mean of the pixels that it covers. A read of the last level can thus go through a whole plane, which can take seconds.
- When this plane has more than 480 MiB of pixels, or when a compressed strip of the image unpacks to more than 64 MiB, the facts give `too-large`. One row of the image, or one tile with all numbers of its pixels, has the same bound of 64 MiB. A file whose pages need more than 600 waits for the storage gives it too.
- A tile at the right or at the bottom edge has its real size.
- An answer has at most 5 MB, thus `tiles` of the header can be shorter than the asked list. Ask again for the rest. One tile that alone is larger gives `too-large`. One tile with one channel of 16 bits has 0.5 MB.
- Each read opens the file again. Thus ask for the tiles of one view in one read.
- `range` is `null` when the file does not give it. The first tile of the last level then shows the whole image, and its values give the range.
- Integers of 8 and 16 bits without a sign are the ones of the file. Each other type is the nearest `f4`.
- An image is `color` when it has 8-bit red, green, and blue in each pixel. Its transparency is left out. An image with these colors in another type has the channels `Red`, `Green`, `Blue`, and `Alpha`.
- `micrometers` is `null` when the file does not give a size, or gives sizes for the width and the height that differ by more than 1 %.
- The reader refuses inverted gray, colors through a table, CMYK, and CIELAB with `unsupported`. When a plane is in another file, a read of it is `unsupported`, and the other planes open.
- A tile shows the pixels in the order of the file. The reader does not turn an image whose file asks for it.

### The pictures for an agent

A `picture` draws the shown channels of an image, or a part of it, as one PNG. A `slice` draws one slice of a volume. No tile and no voxel leaves the reader for them, and the request names no size.

- The channels add up on black, as the app mixes them. A channel with `ground` shows only where no other one is bright.
- With no range, a channel goes from 1 % to 99.8 % of the values of the smallest level. An image with 16-bit red, green, and blue has one range for the three, thus the colors keep their balance. `ranges` tells the ones that drew.
- The picture comes from the coarsest level that is fine enough. A small part shows each pixel as a square of the same size.
- A `box` that goes over the edge of the image ends there, and one beside the image gives 400. An image that the facts do not name, for example the label of a slide, gives 404.
- In an axial and a coronal slice, the right of the patient is at the left of the picture. In a sagittal slice, the back is at the left. A volume at an angle draws along its own axes.
- With no window, a slice takes the one of the file, else -160 to 240 for a CT, else 1 % to 99.8 % of its values.
- A series whose file says that a text is in its pixels (`BurnedInAnnotation` is `YES`) has no slice, and it gives `unsupported`: the text can be the name of the patient, and a slice goes to an agent.
- A slice of a series needs each file of the series in the grant. A number after the last slice, and a point outside of the volume, give 400.

### The numbers of an image

A `measure` gives the numbers of the pixels in a shape. With `objects`, it also finds the separate objects of one channel and measures each asked channel in them. It does not use `limit` and `region` of the request.

- Ask for part 0, and then for the other parts that its answer names. The counts and the sums add up. An answer with a part missing is not a count.
- An object belongs to the shape and to a part by its middle. Thus it is in one part only, also when it is on a border.
- The width of an object is the one of a circle with the same area. The range of the widths is the choice of the caller, and it changes the count. On images with nuclei that people outlined, a range that was 30 % too small gave 13 to 48 % more objects than the people counted, because it cuts them. A range that was 40 % too large gave from 24 % fewer to 10 % more.
- The count is an estimate by a fixed method, with no learned weights. It is for separate round objects, for example nuclei. It does not find whole cells that touch, and it cuts small nuclei with bright spots in two.
- An empty list does not prove that nothing is there. `smaller` and `larger` tell of objects with another width.
- The ring has about a quarter of the typical width. A stain on the skin of a cell is brighter in the ring than in a nucleus. An object that others enclose has no ring.
- With `objects`, the reader takes the coarsest pixels that still give about 24 pixels to the typical width. A typical width below 6 pixels of the full image gives `unsupported`. Without `objects`, it takes the finest level with at most 64 parts, thus the numbers of a large part of a slide come from a coarser level.
- An image with red, green, and blue in each pixel gives `unsupported`, also with 16 bits.
- The pixels of a shape and of the rest of the image can come from two levels, because the rest is larger. `pixel` tells the level. Their means compare, and their counts and sums do not add up to the ones of the whole image.
- A shape outside of the image, also with `exclude`, and a `part` after the last one, give 400.

### The runs of a mass spectrometer

The files with spectra are mzML, mzXML, Thermo `.raw`, and MGF. The reader finds them by their content.

- Entry `i` of an answer to `scans` is the scan at the place `from + i`. The reads and `scan` of an ion use this place. `number` is the number that the instrument gave, and it is the one for a person. It can start at another number, and two scans can have the same one.
- `level` is 1 for a full scan, and 2 or more for fragments. It is 0 when the file does not tell it. `time` is in seconds. `total` and `highest` are the total intensity and the one of the highest peak, as the file has them. `precursor` is an m/z. A value that the file does not have is `NaN`.
- A `from` after the last scan gives 0 scans. A `scan` after the last one gives `not_found`. A `level` that the run does not have gives an ion with no entry.
- A range of m/z has both its edges.
- **A `trace` follows ranges of m/z over a run.** It takes the scans of one `level` whose time and precursor are in the asked ranges:

```ts
type TraceAnswer = {
  scans: number // the ones that it took
  levelScans: number // all scans of the level
  levelTime: [number, number] | null // from the first to the last scan of the level. null: a scan has no time
  isProfile: boolean // a scan has no peaks, only a line. A sum then grows with the count of its points
  windows: { from: number | null; to: number | null; scans: number }[] // equal parts of the time of the scans that it took
  total: Trace // all peaks together
  ranges: (Trace & { beside: [mz: number, intensity: number] | null })[] // in the order of the read
  loudest: { scan: number; time: number | null; peaks: [mz: number, intensity: number][] } | null // the 20 highest peaks of the scan with the highest total
}
type Trace = {
  scans: number // the ones with a signal in the range
  sum: number
  highest: { scan: number; time: number | null; intensity: number } | null
  area: number | null // intensity × seconds. null: no signal, or scans with no time or not in the order of their time
  half: [number, number] | null // the time around the highest scan with at least half of its intensity
  windows: (number | null)[] // the mean of the scans of each window. null: the window has no scan
}
```

- `scan` of a trace is the number of the instrument. `beside` is the highest peak near a range with no signal, at most ten times the width of the range away.
- `isProfile` is `true` when the points are a line, and `false` when each one is a peak. A Thermo scan can have both, and the spectrum then has the profile.
- A spectrum with more points than `limit`, or than 400,000, comes in this many parts with an equal count of points, and each part gives its highest point. `shown` is then smaller than `points`. Ask for a smaller range to see each point.
- An `ion` is the sum of the intensity in the range. For a scan with a profile and peaks, it is the sum of the peaks. For a scan with only a profile, it is the sum of its points, which grows with their count.
- In an mzML and an mzXML, the list of the scans takes the whole file, and an ion takes it two times. Thus the list can give `too-large` for a file above 512 MiB, and an ion for a file above 256 MiB. The facts and a spectrum still open when the file has an index.
- An MGF file is text with no index, thus each read goes through all of it. Its spectra are the scans. `level` is 2 when the file does not tell it, `total` and `highest` come from the points, and `number` is the place from 1 when the file has no `SCANS`. The file does not tell how many spectra it has. A file that is cut inside of a spectrum gives `unsupported`, and one that is cut between two opens with fewer.
- An imaging run (imzML), a file that is cut, a file in gzip, a file whose index leaves scans out, a file that does not have its count of scans (`count` of `spectrumList`, `scanCount` of `msRun`) and the first points in its first 4 MiB, a spectrum of an optical detector, and a spectrum that lost its points give `unsupported`.

**A selection.** When a person asks about a spectrum or a part of it, the app records:

```ts
type SpectrumSelection = {
  scan: number // the place in the file, for a read
  number: number // the number of the instrument, for a person and for other programs
  mz: [number, number] | null // the selected range, or null for the whole spectrum
}
```

The version of the file belongs to the record too, as for each other viewer, because a place is only right for one version.

### The maps of contacts

The files with contacts are COOL and MCOOL. HIC is not here, because a browser reads it in parts.

- A bin has a place in the whole genome, from 0. The bins of the first sequence come first. In a resolution of `size` bases, a sequence has `ceil(length / size)` bins, and its last one can be shorter. Thus the first bin of a sequence is the sum of these counts of the sequences before it.
- `x` gives the columns, and `y` gives the rows. Both can go over more than one sequence. An end after the last bin gives `not_found`.
- A value is the count of the contacts of two bins, or 0. With `balanced`, it is the count with the weights of both bins, and `NaN` for a bin that the file leaves out. `balanced` of the resolution says if the file has such weights. Without them, the read gives `not_found`.
- A map is symmetric, and each half gives the values of the other one. A file can also say that its map is not, and it then has the values of the file.
- An answer has at most 1,000,000 values, and a larger one gives `too-large`. Ask for a smaller part, or for a larger `size`.
- **`pairs` measures parts of a map**, each one for all its bins. A contact counts one time, also when both halves of the map have it in the part. A part has at most 1,000,000 values.

```ts
type PairsAnswer = {
  parts: {
    values: number // pairs of bins
    filled: number // the ones with a contact
    sum: number // the contacts
    highest: Highest | null
    // With the weights of the file, over the pairs of two bins that have a weight. null: the file has no weights
    balanced: { values: number; mean: number | null; highest: Highest | null } | null
  }[]
}
type Highest = { column: number; row: number; value: number } // the bins in the whole genome
```

- Bins with different sizes, and a file with the maps of single cells (SCOOL), give `unsupported`.

### The genomes

The files of a genome are BAM, and VCF as plain text or in BGZF. A page reads them itself, thus the reader answers only questions about places. The grant has the file, and then its index: BAI or CSI for BAM, and TBI or CSI for VCF. Without an index, a read goes through the whole file, and a large one gives `too-large`.

```ts
type CoverageAnswer = {
  places: {
    bases: number
    reads: number // the ones that count and touch the place
    leftOut: number // not mapped, a second place of a read, a copy of a molecule, or refused by the instrument
    lowQuality: number // below `quality`
    mean: number; min: number; median: number; max: number // the reads over a base
    covered: number // the bases with a read
    enough: number // the bases with `depth` reads or more
    gapCount: number
    gaps: [from: number, to: number][] // the first 20 ranges of bases below `depth`
  }[]
}
type VariantsAnswer = {
  // `passing` and `refused` are the variants with a filter. referenceRecords: the lines that name no other allele, as in a gVCF
  places: { variants: number; passing: number; refused: number; snvs: number; indels: number; others: number; referenceRecords: number }[]
  variants: { // at most `limit` and at most 500, in the order of the file
    places: number[] // the asked places that it touches
    sequence: string; position: number; id: string | null; ref: string
    alts: string[]; altCount: number // the first 10, and the count of all
    kind: 'snv' | 'indel' | 'other'
    quality: number | null; filter: string | null
    genotypes: { reference: number; one: number; all: number; missing: number } // samples, by how many of their alleles are not the one of the reference
    samples: Record<string, { genotype: string | null; depth: number | null; quality: number | null; alleleDepths: number[] | null }>
  }[]
}
```

- `coverage` counts as `samtools depth` does: a read covers its own bases, and not the ones of a deletion or of an intron. The two reads of one pair that overlap count two times. All places together have at most 10,000,000 bases.
- A text of an allele, an ID, a filter, or a genotype has at most 100 characters. A longer one ends with `… (cut)`, and the name of a segment too.
- A place gets each line whose bases touch it, from `POS` to the end of `REF` or to `END`.
- A sequence that a BAM file does not have, and a sample that a VCF file does not have, give `not_found`. A VCF file does not name each of its sequences, thus a place there with no line has zeros. When its head names none, the facts have the ones of its index or of its lines, with a `length` of `null`. A place after the end of a sequence of a BAM file gives 400.
- A file with no end block (one that is cut), a block with a wrong checksum, an index that does not end at the last record of the file, a quality that is no number, a CRAM file, and a read with its steps in a tag give `unsupported`.
- Nothing in the reader calls a variant.

### The volumes

The files with a volume are NIfTI (`.nii` and `.nii.gz`, version 1 and 2) and DICOM: a series with one file for each slice, or one file with all of them. A page reads them itself, thus the reader answers only `facts` and `volume`. The grant has the volume or each slice, in any order, and a mask as the last file: a NIfTI with labels, or a DICOM segmentation (SEG).

```ts
type VolumeAnswer = Volume & {
  maskVoxel: [number, number, number]
  isSameGrid: boolean // the voxels of the mask lie on the ones of the volume
  found: number // the labels, or the pieces
  parts: { // the largest first. `piece` gives at most 50
    label: number // 1 for a shape
    name: string | null // from a segmentation
    voxels: number // of the mask
    volume: number // mm³
    box: [right: number, front: number, head: number] // the sides of the smallest box around the part, in mm
    middle: Point // the middle of this box
    pieces: number | null // the separate pieces of the label. null: the part is too large for this count
    measured: number // the voxels of the volume in the part with a number
    noNumber: number
    mean: number | null; deviation: number | null; min: number | null; median: number | null; max: number | null
  }[]
}
```

- The numbers are the ones of the file with its slope and its intercept.
- A mask can have other voxels than the volume. A voxel of the volume then belongs to the voxel of the mask that has its middle, and the size of a part comes from the mask.
- `measured` of 0 means that the mask lies beside the volume.
- Two voxels that share a side, an edge, or a corner are in one piece. The search for pieces goes through the box around each label, the small boxes first: at most 60,000,000 voxels for one label, and 400,000,000 for all. A label after that has `pieces` of `null`, and `piece` gives `too-large`. The medians use at most 120 MB of the values of all parts together, for example 60,000,000 voxels with 2 bytes each. Above that, the largest parts have a `median` of `null`.
- The box around the asked labels has at most 256 MiB, with one byte for each voxel when no label is above 255, and else two. A larger one gives `too-large`: ask for fewer labels.
- A mask with numbers that are no labels, a NIfTI with more than one volume or with no place in the patient, slices of more than one series or with uneven gaps, a segmentation with another frame of reference than the series or with frames that do not fit the step between its slices, colors, and DICOM pixels in a packed form other than RLE give `unsupported`.

### Which cells

1. `rows` is the list of the cells in the order of the file that are inside of the region, or all cells. A cell whose coordinate is `NaN` is in no region.
2. `m` is the length of `rows`, and `s` is `min(m, limit)`. Entry `i` of an answer is the cell `rows[floor(i * m / s)]`, for `i` from 0 to `s - 1`. Thus an answer has exactly `s` entries, spread over the whole file.
3. Part `p` of `k` of a feature has the entries from `floor(p * s / k)` up to and without `floor((p + 1) * s / k)`.

`featureParts` is for the limit and the region of its own request. The client sends the same two with each part.

### The errors

JSON `{ "error": string }`. Only the marked ones are worth a new try.

| Status | `error` | Meaning |
| --- | --- | --- |
| 400, 413 | `bad_request` | the request does not have this form or this `Content-Type`, or it is larger than 6 MB |
| 401 | `grant_expired` | **again**, with a new grant. A grant can also end during a read. See "The end of a grant" |
| 401 | `grant_invalid` | the grant is missing or not valid |
| 404 | `not_found` | no such map, column, feature, table, image, level, plane, time, channel, tile, scan, resolution, bin, sequence, or sample, or a read of another viewer |
| 409 | `file_changed` | open the file again |
| 422 | `too-large`, `unsupported` | the reader cannot show this file, and a new try gives the same answer |
| 502 | `storage_failed` | **again** |
| 503 | `busy` | **again**, after `Retry-After`. Also for a grant whose key the reader does not know yet, and for a request above 1 MB while 8 others come |

### The end of a grant

A read starts only with a grant that has not ended. The reader stops the read 1 second before the grant ends. A piece of the answer that waits at that moment can still leave. The reader cancels pending storage work when it enforces the deadline. If the grant deadline interrupts the read before the reader prepares the success response, it returns 401 `grant_expired`. After preparation, it aborts the connection. A body shorter than its `Content-Length` is incomplete. To retry, obtain a new grant.

The property has these limits. The system can stop the service for a moment, and it can correct the clock. Event-loop delays, decoder cleanup, and forward clock corrections can delay completion past grant expiry. Data leaves the reader when the socket of the system takes it. Thus data that the socket has before the end can arrive later.

## The grant: host to app to reader

A host signs the grant after it checked the right of the person. It is a JWT, signed with RS256, with a `kid` of a key set that the host publishes only for this purpose:

```json
{
  "aud": "data-reader",
  "iat": 1798000000,
  "exp": 1798000300,
  "files": [
    {
      "path": "study.h5ad",
      "url": "https://storage.example/study.h5ad?signature=...",
      "headers": { "If-Match": "\"9b2c...\"" },
      "size": 802000000
    }
  ]
}
```

- `exp` is at most 300 seconds after `iat`. The reader refuses a longer grant. The signed download ends at `exp` or later.
- `files` has 1 to 1,000 entries: one for a file, and all members for a dataset. `path` is relative to the artifact, with no `..`, no backslash, and no control character. The first entry is the file that the person opened, or the entry point of the dataset. The reader uses only this file, except for these kinds. For a file of a genome, the second entry is its index. For a DICOM series, each entry is a slice. For a volume with a mask, the last entry is the mask. For a matrix folder of 10x, it is the `.mtx` file, and the other entries are the two tables beside it. For an MRXS slide, it is the `.mrxs` file, and the other entries are the files of its folder, for example `scan/slide.mrxs` and then `scan/slide/Slidedat.ini`. The letters of a name can be small or large, but two files with one name give `unsupported`.
- **The count of the files does not bound the size of the grant.** Each address of a cloud holds the session token of the host, which has no fixed length. For 1,000 files with a path of 100 characters, a request has 3.8 MB with a token of 2,000 characters, and 6.7 MB with one of 4,096. A host must thus refuse a grant that gives a request above 6 MB. The client then asks for fewer files.
- `url` and `headers` are a signed download of one exact version. The host is responsible for the address. An `http` address must be in a private network of IPv4 (10.0.0.0/8, 172.16.0.0/12, or 192.168.0.0/16). It can also be on the machine of the reader (loopback or 0.0.0.0/8), but only at the origin of `GRANT_KEYS_URL`: `http`, the same port, and the host in exactly the same text. `localhost` and `127.0.0.1` are two hosts. `https` never goes to this machine. Each other storage needs `https`, with a certificate that proves its name. The reader connects to no link-local address. The reader sends exactly these headers and `Range`.
- The grant names no format. The reader finds it from the content. Only some kinds of files need their name. For a file of R, `path` ends with `.rds`, `.rda`, or `.RData`, in small or large letters. When the name is of R and the content is not, or the other way around, the answer is `unsupported`. For a text file, `path` ends with `.csv`, `.tsv`, `.tab`, `.txt`, or `.maf`, also with `.gz` after it. A large Parquet file needs the memory that a `path` with `.parquet` gets. For an MRXS slide, `path` ends with `.mrxs`, because this file itself is only a small JPEG picture. For a matrix folder of 10x, `path` ends with `matrix.mtx` or `matrix.mtx.gz`.
- The reader knows the key set from the setting `GRANT_KEYS_URL`. For a `kid` that it does not know, it fetches the set again, at most one time in 10 seconds. A new key can thus sign at once. It also fetches a set again that is older than 300 seconds. A key that the host removed thus opens nothing after this time.

A range must give 206 with a `Content-Range` that is exactly the asked range of `size` bytes. A 404 or a 412, or another full size, is `file_changed`. Each other answer is `storage_failed`.

A platform can refuse the lock of the decoders. A hostile file can then see the other grants that this reader gets. [`README.md`](./README.md), "A platform without the lock", says what still holds. The host decides if that is enough for its files.

[`tests/fixtures`](./tests/fixtures) holds one grant that a test key signed, and its key set. A host can use the same two files in its own tests.

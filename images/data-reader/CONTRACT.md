# Contract of the data reader

The read is between an app and the reader. The grant is between a host and the reader. All numbers are little-endian.

## The read: app to reader

`POST /read`, `Content-Type: application/json`, with a body of at most 1 MB

```ts
type ReadRequest = {
  grant: string
  /** The most cells, or the most points of a spectrum, 1 to 500,000. The other reads do not use it. */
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
    // The place in `resolutions`, and the bins of the columns and of the rows, from 0 and without the last number.
    | { kind: 'contacts'; resolution: number; x: [number, number]; y: [number, number]; balanced: boolean }
}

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

`facts`, `features`, `rows`, and `aggregate` are `application/json`. The facts name the viewer, and each viewer has its own facts and reads:

```ts
type Facts = Cells | Tables | Tiles | Spectra | Contacts | Summary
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

type Tables = {
  viewer: 'table'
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
    kind: 'image' | 'label' | 'overview'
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

type Summary = {
  viewer: 'summary'
  format: string
  total: number // the count of all parts
  entries: { path: string; type: string; size: number | null }[] // at most 1,000. The size is in bytes, unpacked
}
```

A read that the viewer of the file does not have gives 404. The `path` of a summary is only text, and no read takes it.

A read of the `index` gives a column of groups. Its `names` are the names of the shown cells only, and two cells can have the same one. Nearly each cell has its own name, thus the names of many cells are larger than an answer of 5 MB, and the read gives `too-large`. For names with 18 characters, this occurs at about 190,000 cells. Then ask for fewer cells. `index` is `null` when the file has no such names.

`map`, `column`, `feature`, `tiles`, `scans`, `spectrum`, `ion`, and `contacts` are `application/octet-stream`: the length of the header (`uint32`), the header (UTF-8 JSON), zeros up to a multiple of 8 bytes, and then each array at the next multiple of 8 bytes.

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

An `aggregate` counts all rows of a table, or all cells of a file of cells, and never a sample. It does not use `limit` and `region` of the request.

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

### The tables

The files with a table are RDS and RData files with a data frame or a matrix, workbooks (XLSX, XLSM, XLSB, XLS, and ODS), Parquet files, text files (CSV and TSV), and the data files of SAS (SAS7BDAT and XPT), SPSS (SAV and ZSAV), and Stata (DTA).

- In a table of R, the names of the rows are the first column, with the name `""`. Rows without names have no such column. Two columns can have one name, thus a read names a column by its place, from 0. A read names each place one time.
- `from` is the first row, from 0. The answer has at most 5 MB, thus `count` of the answer can be smaller than the asked one. The next read starts at `from + count`. A row that alone is larger than 5 MB gives `too-large`. A `from` after the last row gives 0 rows.
- A missing entry is `null`. A column of numbers can have the texts `Infinity`, `-Infinity`, and `NaN`, because JSON has no such numbers.
- In a table of R, a column with an integer above 2^53 is text, thus each digit is exact. A flag is the text `true` or `false`. A date is `2026-01-31`. A time of R is in UTC: `2026-01-31T12:00:00Z`.
- An entry of a type that the reader does not know is the name of the type, for example `<list>`. It is never a number.
- Each read unpacks the whole file, which can take seconds. Read only the rows that a person sees.

A Parquet file and a text file have one table with the name `""`. They have the facts and `aggregate`, and no `rows`, because a page reads their rows itself.

- The first record of a text file has the names of the columns. Each record has the same count of entries. The text is UTF-8, plain or in gzip. The letter between the columns is a comma for `.csv`, and a tab for `.tsv`, `.tab`, and `.txt`. Another form gives `unsupported`.
- A column of a text file is one of numbers only when each entry is a number or missing. A question looks at each entry of its columns. The facts look at the first 4 MiB of the text. Thus a text further down makes a question about numbers `bad_request`, and the facts then have the kind `number` or `integer`. A text file of 512 MiB or more gives `too-large`.
- A Parquet file keeps its types, and a text there stays text. A question takes a column with an integer above 2^53 as text, and the facts tell only its type, `integer`. A date and a time are `2026-01-31T12:00:00.000Z`. A list, a record, and bytes are missing entries. A question reads only the columns that it names, at most 512 MiB of them.

The tables of a workbook are its sheets, also the hidden ones. A chart and a sheet with no cell are not there, thus `tables` can be empty.

- The first row with a cell gives the names of the columns when each of its cells is text or empty, and more than half of them are text. A column with no text there has its letter as its name, for example `B`. In each other case, for example with a title above the table, all columns have their letters, and the first row is data.
- `from` counts the rows of data, from 0. The row of the names is not one of them.
- A column is `number` or `integer` only when all its cells with a value are numbers. In a column of texts, a number is a text with all its digits. The numbers are the stored ones. A percent of 25 is `0.25`. A workbook has no more than 64 bits for a number, thus a whole number above 2^53 is in a column of the kind `number`.
- A time has no zone, because a workbook stores none: `2026-01-31T12:00:05`. A time of a day is `08:30:00`, and a duration is in hours: `30:00:00`. In an ODS file, a duration of a day or more is the text of the file: `PT30H00M00S`. The times of an Excel file are rounded to a millisecond. **A negative time in an Excel file comes without its sign or as another time, because the library gives no more.** Excel shows `####` for most of them.
- An empty cell, an error such as `#N/A`, and a formula with no stored result are `null`. Rows and columns with only such cells at the edge of a sheet are not there.
- A workbook above 128 MiB, or with a part that unpacks to more than 256 MiB, gives `too-large`. A text file with the name `.xls` gives `unsupported`.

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

### The runs of a mass spectrometer

The files with spectra are mzML, mzXML, Thermo `.raw`, and MGF. The reader finds them by their content.

- Entry `i` of an answer to `scans` is the scan at the place `from + i`. The reads and `scan` of an ion use this place. `number` is the number that the instrument gave, and it is the one for a person. It can start at another number, and two scans can have the same one.
- `level` is 1 for a full scan, and 2 or more for fragments. It is 0 when the file does not tell it. `time` is in seconds. `total` and `highest` are the total intensity and the one of the highest peak, as the file has them. `precursor` is an m/z. A value that the file does not have is `NaN`.
- A `from` after the last scan gives 0 scans. A `scan` after the last one gives `not_found`. A `level` that the run does not have gives an ion with no entry.
- A range of m/z has both its edges.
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
- Bins with different sizes, and a file with the maps of single cells (SCOOL), give `unsupported`.

### Which cells

1. `rows` is the list of the cells in the order of the file that are inside of the region, or all cells. A cell whose coordinate is `NaN` is in no region.
2. `m` is the length of `rows`, and `s` is `min(m, limit)`. Entry `i` of an answer is the cell `rows[floor(i * m / s)]`, for `i` from 0 to `s - 1`. Thus an answer has exactly `s` entries, spread over the whole file.
3. Part `p` of `k` of a feature has the entries from `floor(p * s / k)` up to and without `floor((p + 1) * s / k)`.

`featureParts` is for the limit and the region of its own request. The client sends the same two with each part.

### The errors

JSON `{ "error": string }`. Only the marked ones are worth a new try.

| Status | `error` | Meaning |
| --- | --- | --- |
| 400, 413 | `bad_request` | the request does not have this form or this `Content-Type`, or it is larger than 1 MB |
| 401 | `grant_expired` | **again**, with a new grant. A grant can also end during a read. See "The end of a grant" |
| 401 | `grant_invalid` | the grant is missing or not valid |
| 404 | `not_found` | no such map, column, feature, table, image, level, plane, time, channel, tile, scan, resolution, or bin, or a read of another viewer |
| 409 | `file_changed` | open the file again |
| 422 | `too-large`, `unsupported` | the reader cannot show this file, and a new try gives the same answer |
| 502 | `storage_failed` | **again** |
| 503 | `busy` | **again**, after `Retry-After`. Also for a grant whose key the reader does not know yet |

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
- `files` has 1 to 200 entries: one for a file, and all members for a dataset. `path` is relative to the artifact, with no `..`, no backslash, and no control character. The first entry is the file that the person opened, or the entry point of the dataset. The reader uses only this file, except for two kinds. For a matrix folder of 10x, it is the `.mtx` file, and the other entries are the two tables beside it. For an MRXS slide, it is the `.mrxs` file, and the other entries are the files of its folder, for example `scan/slide.mrxs` and then `scan/slide/Slidedat.ini`. The letters of a name can be small or large, but two files with one name give `unsupported`.
- `url` and `headers` are a signed download of one exact version. The host is responsible for the address. An `http` address must be in a private network of IPv4 (10.0.0.0/8, 172.16.0.0/12, or 192.168.0.0/16). It can also be on the machine of the reader (loopback or 0.0.0.0/8), but only at the origin of `GRANT_KEYS_URL`: `http`, the same port, and the host in exactly the same text. `localhost` and `127.0.0.1` are two hosts. `https` never goes to this machine. Each other storage needs `https`, with a certificate that proves its name. The reader connects to no link-local address. The reader sends exactly these headers and `Range`.
- The grant names no format. The reader finds it from the content. Only some kinds of files need their name. For a file of R, `path` ends with `.rds`, `.rda`, or `.RData`, in small or large letters. When the name is of R and the content is not, or the other way around, the answer is `unsupported`. For a text file, `path` ends with `.csv`, `.tsv`, `.tab`, or `.txt`, also with `.gz` after it. A large Parquet file needs the memory that a `path` with `.parquet` gets. For an MRXS slide, `path` ends with `.mrxs`, because this file itself is only a small JPEG picture. For a matrix folder of 10x, `path` ends with `matrix.mtx` or `matrix.mtx.gz`.
- The reader knows the key set from the setting `GRANT_KEYS_URL`. For a `kid` that it does not know, it fetches the set again, at most one time in 10 seconds. A new key can thus sign at once. It also fetches a set again that is older than 300 seconds. A key that the host removed thus opens nothing after this time.

A range must give 206 with a `Content-Range` that is exactly the asked range of `size` bytes. A 404 or a 412, or another full size, is `file_changed`. Each other answer is `storage_failed`.

A platform can refuse the lock of the decoders. A hostile file can then see the other grants that this reader gets. [`README.md`](./README.md), "A platform without the lock", says what still holds. The host decides if that is enough for its files.

[`tests/fixtures`](./tests/fixtures) holds one grant that a test key signed, and its key set. A host can use the same two files in its own tests.

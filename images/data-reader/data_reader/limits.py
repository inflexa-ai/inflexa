"""The bounds of one read and of the service."""

KIB = 1 << 10
MIB = 1 << 20
GIB = 1 << 30

BODY_BYTES = 1_000_000
ANSWER_BYTES = 5_000_000
ANSWER_PIECE_BYTES = 128 * KIB
CELLS = 500_000
FEATURE_NAMES = 50
FEATURE_TEXT = 200
ROWS_CELLS = 200_000
SUMMARY_ENTRIES = 1_000
TILE = 512
# The most tiles, and the most channels, of one read.
TILES = 100

# The most scans of one read. Each takes 29 bytes of the answer. The level of a scan is one byte with a sign.
SCANS = 170_000
LEVELS = 127
# A point of a spectrum, and a scan of an ion, takes 12 bytes of the answer.
SPECTRUM_POINTS = 400_000

# The most values of one part of a map of contacts. Each takes 4 bytes of the answer.
CONTACTS = 1_000_000

READ_SECONDS = 20
READ_BYTES = 512 * MIB
DECODER_MEMORY = 1 * GIB
# A file of R has no index, thus its decoder unpacks all of it. The engine that scans a table has memory of its own beside the text.
LARGE_DECODER_MEMORY = 3 * GIB
# What the code of the engine takes of the addresses of each decoder: 485 MiB are in use before the first byte, and 397 MiB without it.
# All decoders share this memory, thus the room of the machine does not count it, and a file gets no more memory than before.
SHARED_CODE = 88 * MIB
SCAN_MEMORY = 2 * GIB

# The parts of a feature are small while their count permits it. The largest mean part is half of the bound of a read, because the
# cells of a file do not have equal sizes.
PARTS = 16
PART_BYTES = 128 * MIB
LARGEST_PART_BYTES = 256 * MIB

# The parts of one answer over groups: the filters of a view with its selection, the columns and the features, and the names and the corners
# of one filter.
FILTERS = 33
MEASURES = 50
SET_VALUES = 1_000
CORNERS = 64
# The groups of one answer, each counted one time for each of its measures. A measure takes at least 50 bytes of the answer.
GROUPS = 100_000
# The start of a text file, which tells the names and the kinds of its columns.
HEAD_BYTES = 4 * MIB
# The numbers of the features that one read holds at the same time, each with at most 8 bytes.
MEASURED_NUMBERS = 16_000_000

RANGES_AT_ONCE = 16
RANGE_BYTES = 8 * MIB

READS_AT_ONCE = 8
PLACE_SECONDS = 5
# What the service itself takes, and what it takes more for the ranges of one read.
SERVICE_MEMORY = 512 * MIB
READ_SERVICE_MEMORY = 128 * MIB

GRANT_SECONDS = 300
# A read ends this time before its grant. The service can be late by a moment, and what waits for a socket can go out in that moment.
GRANT_MARGIN_SECONDS = 1
GRANT_FILES = 200
CLOCK_SKEW_SECONDS = 30
KEYS_SECONDS = 10
# A key that the host removed can open a file for this time.
KEYS_LIFE_SECONDS = 300
KEYS_BYTES = 1 * MIB
KEYS_FETCH_SECONDS = 5

# The bounds of an image. A warm decoder has 414 MiB of its address space in use before the first byte, next to SHARED_CODE. The library
# decodes a compressed strip as a whole, and one call can touch two strips. Thus the packed and the unpacked strips, the blocks of the
# file, and the pixels of the call must fit into the rest.
# The bytes of a plane with no compression, with its pages and the blocks around it, must fit into READ_BYTES.
PLANE_BYTES = 480 * MIB
STRIP_BYTES = 64 * MIB
BAND_BYTES = 64 * MIB
# The library reads an ND2 and a LIF by whole planes. The packed plane, the plane, and its channels are in memory at the same time.
WHOLE_PLANE_BYTES = 128 * MIB
# The list of the parts of a file: the directory of a CZI, and the map of an ND2. 100,000 blocks of a CZI take 23 MB.
DIRECTORY_BYTES = 32 * MIB
# A chain of pages needs one wait for each page. More waits than this do not fit into the time of a read, and a new try cannot help.
STORAGE_WAITS = 600

# The bounds of a workbook. The library holds the file, and the cells of a sheet, which take up to 5 times the bytes of their part.
WORKBOOK_BYTES = 128 * MIB
WORKBOOK_PART_BYTES = 256 * MIB

# The bounds of a file of R. An array that a read does not need is not kept.
UNPACKED_BYTES = 8 * GIB
KEPT_BYTES = 2 * GIB
R_PARTS = 2_000_000
R_DEPTH = 200

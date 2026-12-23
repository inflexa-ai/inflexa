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

READ_SECONDS = 20
READ_BYTES = 512 * MIB
DECODER_MEMORY = 1 * GIB
# A file of R has no index, thus its decoder unpacks all of it.
R_DECODER_MEMORY = 3 * GIB

# The parts of a feature are small while their count permits it. The largest mean part is half of the bound of a read, because the
# cells of a file do not have equal sizes.
PARTS = 16
PART_BYTES = 128 * MIB
LARGEST_PART_BYTES = 256 * MIB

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

# The bounds of a file of R. An array that a read does not need is not kept.
UNPACKED_BYTES = 8 * GIB
KEPT_BYTES = 2 * GIB
R_PARTS = 2_000_000
R_DEPTH = 200

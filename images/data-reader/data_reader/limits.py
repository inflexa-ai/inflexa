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

READ_SECONDS = 20
READ_BYTES = 512 * MIB
DECODER_MEMORY = 1 * GIB

# The parts of a feature are small while their count permits it. The largest mean part is half of the bound of a read, because the
# cells of a file do not have equal sizes.
PARTS = 16
PART_BYTES = 128 * MIB
LARGEST_PART_BYTES = 256 * MIB

RANGES_AT_ONCE = 16
RANGE_BYTES = 8 * MIB

READS_AT_ONCE = 8
PLACE_SECONDS = 5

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

# A file of R has no index, thus a read unpacks all of it. An array that a read does not need is not kept.
UNPACKED_BYTES = 8 * GIB
KEPT_BYTES = 2 * GIB
R_PARTS = 2_000_000
R_DEPTH = 200

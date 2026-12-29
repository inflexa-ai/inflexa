"""What a text of a table is: missing, a number, or text. The rule is the one of `contracts/table-cell.ts` in the harness, thus an answer
counts the rows that a page shows."""

import math
import re

MISSING = ("", "NA", "NaN", "nan", "N/A", "NULL", "null")
INFINITE = {**dict.fromkeys(("Inf", "inf", "Infinity"), math.inf), **dict.fromkeys(("-Inf", "-inf", "-Infinity"), -math.inf)}
# `007` is an identifier, and a number would lose its zeros.
NUMERAL = r" *[+-]?(0|[1-9][0-9]*)(\.[0-9]+)?([eE][+-]?[0-9]+)? *"
INTEGER = r" *[+-]?[0-9]+ *"
# The part of a numeral before its exponent, when it is not 0.
NOT_ZERO = r"^[^eE]*[1-9]"
# The letters that `trim` of a page takes from the ends of a text.
SPACES = "\t\n\v\f\r \u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff"
# The largest integer below which a double holds each integer.
EXACT = 1 << 53


def number_of(text: str) -> float | None:
    if not re.fullmatch(NUMERAL, text):
        return INFINITE.get(text.strip(" "))
    if re.fullmatch(INTEGER, text) and (len(text.strip(" +-")) > 16 or abs(int(text)) > EXACT):
        return None
    value = float(text)
    # A p value below the smallest number is not 0.
    return math.copysign(math.ulp(0), value) if value == 0 and re.search(NOT_ZERO, text) else value

"""A text of a file in an answer, with a bound, because an allele can have a million bases.

A model completes a cut name with no sign to a wrong one, thus the end says that it is cut."""

_MOST, _MARK = 100, "… (cut)"


def short(text: str) -> str:
    """The rule of `cutText` in the harness: a cut goes to a space when one is in the last half, and the mark counts too."""
    if len(text) <= _MOST:
        return text
    head = text[: _MOST - len(_MARK)]
    space = len(head) if text[len(head)] == " " else head.rfind(" ")
    return (head[:space] if space >= len(head) // 2 else head).rstrip() + _MARK

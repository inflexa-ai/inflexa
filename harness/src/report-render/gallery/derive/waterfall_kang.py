# /// script
# dependencies = ["pandas"]
# [tool.uv]
# exclude-newer = "2026-09-25T00:00:00Z"
# ///
"""Build derived/singlecell/monocyte_change.csv: the change of the share of the
CD14+ monocytes of each Kang donor after the IFN-beta stimulation.

Usage: uv run waterfall_kang.py <gallery-data work dir>

Reads derived/singlecell/composition.csv, the output of kang_composition.py.

change_percent is 100 * (stimulated - control) / control, with one decimal,
where each side is the share of the CD14+ monocytes in the cells of the donor.

Deterministic: one row for each donor, in the order of the donor id.
"""

import pathlib
import sys

import pandas as pd

DERIVED = pathlib.Path(sys.argv[1]) / "derived" / "singlecell"

CELL_TYPE = "CD14+ Monocytes"


def main() -> None:
    composition = pd.read_csv(DERIVED / "composition.csv", dtype={"sample": str})
    cells = composition[composition["cell_type"] == CELL_TYPE]
    shares = cells.pivot(index="sample", columns="condition", values="proportion").sort_index()
    donors = composition["sample"].nunique()
    if len(shares) != donors or shares[["control", "stimulated"]].isna().any().any():
        raise RuntimeError(f"{CELL_TYPE} is not in both conditions of each of the {donors} donors")

    change = (100 * (shares["stimulated"] - shares["control"]) / shares["control"]).round(1)
    table = change.rename("change_percent").reset_index()

    out_path = DERIVED / "monocyte_change.csv"
    table.to_csv(out_path, index=False)
    print(table.to_string(index=False))
    print(f"monocyte_change.csv: {len(table)} rows, {out_path.stat().st_size} bytes")


if __name__ == "__main__":
    main()

# /// script
# dependencies = ["pandas"]
# [tool.uv]
# exclude-newer = "2026-09-25T00:00:00Z"
# ///
"""Build derived/cancer_mut/followup_m3.csv: the follow-up of each TCGA LAML
patient with the FAB subtype M3, as the rows of a swimmer plot.

Usage: uv run swimmer_cancer_mut.py <gallery-data work dir>

Reads raw/cancer_mut/tcga_laml_annot.tsv (FAB_classification,
days_to_last_followup, Overall_Survival_Status), which
scripts/gallery-data.sh downloads.

Each patient has one row for the follow-up, from day 0 to the last follow-up.
A deceased patient has a second row for the death, with no end. A patient who
is alive has goes_on 1. Overall_Survival_Status is read as in
sankey_cancer_mut.py: 1 = deceased, 0 = alive. A patient with no positive
follow-up time is left out, and the script prints the count.

Deterministic: the longest follow-up is first, and ties break by barcode.
"""

import pathlib
import sys

import pandas as pd

BASE = pathlib.Path(sys.argv[1])
DERIVED = BASE / "derived" / "cancer_mut"
DERIVED.mkdir(parents=True, exist_ok=True)

SUBTYPE = "M3"


def main() -> None:
    annot = pd.read_csv(BASE / "raw" / "cancer_mut" / "tcga_laml_annot.tsv", sep="\t", dtype=str)
    cohort = annot[annot["FAB_classification"] == SUBTYPE].copy()
    status = set(cohort["Overall_Survival_Status"].dropna())
    if not status <= {"0", "1"}:
        raise RuntimeError(f"Overall_Survival_Status has values outside {{0,1}}: {sorted(status)}")

    cohort["days"] = pd.to_numeric(cohort["days_to_last_followup"], errors="coerce")
    kept = cohort[cohort["days"].between(1, 100_000) & cohort["Overall_Survival_Status"].notna()]
    kept = kept.sort_values(["days", "Tumor_Sample_Barcode"], ascending=[False, True])

    rows = []
    for sample, days, vital in zip(kept["Tumor_Sample_Barcode"], kept["days"].astype(int), kept["Overall_Survival_Status"]):
        rows.append((sample, "Follow-up", 0, str(days), int(vital == "0")))
        if vital == "1":
            rows.append((sample, "Death", days, "", 0))
    followup = pd.DataFrame(rows, columns=["sample", "event", "start", "end", "goes_on"])

    out_path = DERIVED / "followup_m3.csv"
    followup.to_csv(out_path, index=False)
    print(f"{SUBTYPE} patients: {len(cohort)}; with a follow-up time and a vital status: {len(kept)}")
    print(f"followup_m3.csv: {len(followup)} rows, {out_path.stat().st_size} bytes")


if __name__ == "__main__":
    main()

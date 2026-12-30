# Design

## Context

The workbench and the agent picture use the same table view builder. The ROC and QQ renderers take coordinates. The line renderer groups and orders the supplied points.

## Goals / Non-Goals

**Goals:** Calculate at the filtered view boundary, keep the same renderer for each plot, and preserve source row selection.

**Non-Goals:** A confidence band, model fitting, automatic choice of the positive class, and app panel work.

## Decisions

- A raw view names the source roles. The schema requires either raw fields or finished coordinates for ROC and QQ. A numeric class uses the existing value matching, so `positive: "1.0"` matches the number 1. Text classes use exact matches. Exclude missing classes and unusable scores before checking which classes occur. A line opts into means because repeated x values can also describe a finished path.
- Calculate before rendering, as for Kaplan–Meier. Send coordinates through the existing renderers. Keep the coordinate-to-source row mapping for QQ and use the existing group selection for a line.
- Serialize `facts.statistics` with `kind`, `used`, and `leftOut` for every raw calculation and also `positive` and `auc` for ROC. Use the ROC figure's statistics label to put the AUC in the rendered chart.
- Follow scikit-learn's binary ROC threshold rule and qqman's p-value range and plotting positions. Reference data will establish the points independently.

## Risks / Trade-offs

- A plausible curve can use the wrong class. Require the exact positive value and two complete classes.
- Excluding rows changes the statistic. Calculate the counts after filters and expose them with the result.
- Sorting and drawing grow with the number of rows. Apply the 200,000-row limit before the calculation.

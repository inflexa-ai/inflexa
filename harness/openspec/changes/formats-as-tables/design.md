# Design

## Context

The data reader already offers facts, rows, and aggregates for named tables. The chart worker already accepts typed rows after a file has been decoded.

## Goals / Non-Goals

Use the named table protocol for GMT, BIOM 1.0 JSON, and FASTQ. Use the existing chart types. The app supplies its own table picker and default chart.

## Decisions

- Decode each supported file into named tables with stable column names. Use the existing table row encoder and aggregation engine.
- Bound source bytes, the number of derived rows, and the length of records. Scan at most the first 100,000 FASTQ reads and report the size of the sample.
- Select a named table with `View.sheet`. Page for all the typed rows that the chart uses before it takes a drawing slot. Refuse an incomplete input or an input that exceeds the drawing budgets.
- Carry the FASTQ sample metadata in the chart facts and the output of `measure_rows`. The app lane reads the same optional field in the reader facts.

## Risks / Trade-offs

Each request decodes the source again. The reader bounds the FASTQ scan and rejects GMT and BIOM files above its limits. The quality chart uses a median line. The accompanying table also gives the quartiles.

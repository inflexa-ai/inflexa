# Proposal

## Why

Scientists need to see the membership, abundance, and read quality in their files. The app and the assistant need the same data for their charts.

## What Changes

- Give named tables for GMT, BIOM 1.0 JSON, and plain or gzip FASTQ.
- Report the number of reads that contribute to the FASTQ tables and whether the reader stopped early.
- Let the assistant inspect and chart the reader's named tables.

## Capabilities

### Modified Capabilities

- `data-reader-tables`: Named science tables and bounded reads.
- `view-look`: Draw a chart from the reader's named rows.
- `script-tools`: Report the read sample in FASTQ measurements.

## Impact

The data reader answers the existing table requests. The harness uses the existing view contract for named tables.

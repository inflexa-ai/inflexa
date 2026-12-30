## 1. Shared chart builder

- [x] 1.1 Make Value optional for count charts and derive counts, facts, and source row lists.
- [x] 1.2 Refuse the same Kaplan-Meier time and event column.

## 2. Proof

- [x] 2.1 Do tests of each chart with repeated rows, blank cells, limits, and source row lists.
- [x] 2.2 Do evals that observe a calculated view with the patient identifier and a matched time and event pair.

`claude-opus-5-5`, prompt `c13a20797b758e55`:

- `chart-km-patients`, `chart-km-patients-held-out`, and `chart-km-matched-endpoint`: 5 pass, 0 fail each. Report: `tmp/codex/counts-km-evals.json`.
- `chart-km-matched-endpoint-held-out`: 5 pass, 0 fail. Report: `tmp/codex/counts-km-evals-2.json`.

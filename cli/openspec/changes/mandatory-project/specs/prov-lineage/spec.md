## MODIFIED Requirements

### Requirement: Forward lineage is the reversed walk

With `--forward`, the traversal SHALL walk from each resolved entity to the
activities that `used` it, then to the entities those activities generated,
recursing — answering "what was derived from this file?".

#### Scenario: Forward from a staged input reaches the outputs

- **WHEN** `/project/s1/counts.csv` was read by command A which wrote `de_results.csv`, later read by command B which wrote `heatmap.png`, and forward lineage is asked for `counts.csv`
- **THEN** the walk shows A among its readers, `de_results.csv` beneath A, B beneath that, and `heatmap.png` at the leaf

#### Scenario: A step-level reader surfaces only step-grain outputs

- **WHEN** the step-level registry also recorded the read (the deliberate step-scope redundancy) and forward lineage is asked for the input
- **THEN** the step appears among the readers marked step-grain, carrying only the step's own (leaf) generations — command outputs stay attributed to their commands — and a step with no leaf outputs renders "no step-grain outputs", never a global absence claim

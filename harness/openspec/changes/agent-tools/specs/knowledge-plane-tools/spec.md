## MODIFIED Requirements

### Requirement: A plan after a recommend answer waits for a check

After a `knowledge_recommend` answer in one plan generation, `submit` MUST refuse a plan until a `knowledge_check` of the draft ran after that answer. A later recommend answer MUST reset the state. `knowledge_check` MUST record its run in the call record of its result, thus a replay of the generation restores the state. A plan generation with no recommend answer MUST submit as before.

#### Scenario: A submit with no check refuses

- **GIVEN** a plan generation in which `knowledge_recommend` answered
- **WHEN** the planner calls `submit` before any `knowledge_check`
- **THEN** the submit is refused, and the issue tells the planner to check the draft first

#### Scenario: A submit after a check passes

- **GIVEN** a plan generation in which `knowledge_check` ran after the last `knowledge_recommend` answer
- **WHEN** the planner calls `submit`
- **THEN** the gate does not refuse the plan

#### Scenario: No knowledge client

- **GIVEN** an embedder that binds no knowledge client
- **WHEN** the planner calls `submit`
- **THEN** the gate does not refuse the plan

### Requirement: The plan step carries an optional grounding

`AnalysisStepSchema` and `PlanStepSchema` MUST carry an optional `grounding` object with `status` (`grounded`, `ungrounded`, `flagged`), `snapshot`, `claims`, an optional `template`, an optional `settings` list, and `reason`. The object MUST also carry an optional `departures` list. Each entry of `settings` MUST carry the procedure step, the name, the value, an optional source, and an optional `rule`. The `rule` is the claim id of the rule that gives the value. A setting of a plan that the harness stored before the field has no `rule`, and the harness MUST NOT derive one. The value is a string, a number, a boolean, or a list of strings. A step that keeps the id of a skeleton step takes the settings of that skeleton step from `submit`. A plan without the field MUST validate as before. The briefing MUST render the field beside the task fields. The briefing MUST render the template only for a template step.

A departure states where a grounded step keeps its method and departs from a rule that it cites. Each entry of `departures` MUST carry the claim id of the rule and the reason. An entry MUST name the setting that it changes, unless it leaves out a part of the rule that no setting carries. An entry MUST carry the value of the plan, unless the plan does not apply the setting. The Grounding section of the briefing MUST render each departure with its rule, its setting, the value of the plan, and the reason.

The validation of the plan MUST refuse a departure in these conditions:

- its rule is not a claim of the grounding of the step
- its setting is not the name of a setting of the step
- it carries a value and no setting
- a second departure names the same setting.

A departure can name a rule id in place of a claim id. If exactly one claim of the step has that rule id, `submit` MUST give the departure that claim id before the validation.

#### Scenario: A stored plan without grounding loads

- **GIVEN** a plan persisted before the field existed
- **WHEN** it is loaded and validated
- **THEN** validation passes

#### Scenario: A grounded step keeps its settings

- **GIVEN** a skeleton step whose grounding holds the alpha of the test with its step and source
- **WHEN** the planner submits the plan with the step copied as it is
- **THEN** the plan validates, and the stored step carries the setting with its step, name, value, and source

#### Scenario: A setting names its rule

- **GIVEN** a recommend answer whose differential expression step gives `alpha = 0.05` with the rule `R-0001@e7d0`, and whose adjustment step gives `adjust_method = BH` with no rule
- **WHEN** the planner submits the plan with no `grounding.settings` on the skeleton step
- **THEN** the stored step carries `alpha` with the rule `R-0001@e7d0`, and it carries `adjust_method` with no `rule`

#### Scenario: A grounded step reaches its agent

- **GIVEN** a template step with a grounding that names a template
- **WHEN** the briefing composes
- **THEN** the seed carries the status, the template, the snapshot, the claims, and the reason

#### Scenario: A departure names a rule id

- **GIVEN** a recommend answer that holds `R-0001@e7d0`
- **WHEN** the planner submits a step that cites `R-0001@e7d0` and departs from `R-0001` for the setting `lfc_shrink`
- **THEN** the stored departure names `R-0001@e7d0`

#### Scenario: A departure from a rule that the step does not cite

- **WHEN** the planner submits a step whose departure names `R-0010@2b3c`, and the step does not cite `R-0010@2b3c`
- **THEN** `submit` refuses the plan, and the issue names the claims of the step

#### Scenario: A step with a departure reaches its agent

- **GIVEN** a step with a departure from `R-0001@e7d0` that gives `min_count = 5`
- **WHEN** the briefing composes
- **THEN** the Grounding section lists the departure with `R-0001@e7d0`, `min_count`, the value 5, and the reason

### Requirement: The planner restores the template of a skeleton step

The recommend tool MUST give each answer to the planner invocation that holds it. `submit` MUST restore an absent `grounding.template` of a candidate step from the skeleton step with the same id. The restore applies only when the snapshot of the candidate step is not `none`. The restore MUST NOT change these steps:

- a step that carries a template
- a step whose status is `ungrounded`
- a step that the model made open
- a step that the skeleton does not hold.

`submit` MUST stamp the snapshot digest of the answer on a skeleton step, and on a step the skeleton does not hold when one of its claims is a claim of the answer. A step with no claim of the answer keeps the digest it carries. A step whose snapshot is `none` is never stamped. The tool MUST log the ids of the restored steps and of the stamped steps.

A candidate step can keep the id of a skeleton step and give no settings. `submit` MUST then write the `grounding.settings` of the skeleton step on it, unless its status is `ungrounded` or its snapshot is `none`. Settings that the model wrote MUST stay as they are. A step under another id can name the template of a skeleton step that has settings. `submit` MUST refuse such a step when it gives no settings, unless its status is `ungrounded`.

`submit` MUST stamp `kind: template` on a skeleton step that names a template and has no kind. A step that the model made open MUST stay open.

#### Scenario: The model drops the template

- **GIVEN** a recommend answer whose differential expression skeleton step names `tpl-deseq2-two-group@1.0.0`
- **WHEN** the planner submits that step with the claims, the snapshot, and no `template`
- **THEN** the stored step carries `grounding.template: tpl-deseq2-two-group@1.0.0` and `kind: template`

#### Scenario: A snapshot of none is left as it is

- **GIVEN** the same answer
- **WHEN** the planner submits a step with the same id and a snapshot of `none`
- **THEN** the stored step carries no template

#### Scenario: The model makes a skeleton step open

- **GIVEN** the same answer
- **WHEN** the planner submits that step with `kind: open` and no `template`
- **THEN** the stored step stays open and carries no template

#### Scenario: The host writes the settings of a skeleton step

- **GIVEN** a recommend answer whose skeleton step `T1S2` holds the alpha of the test
- **WHEN** the planner submits `T1S2` with no `grounding.settings`
- **THEN** the stored step carries the settings of the skeleton step

#### Scenario: A step outside the skeleton cites a claim of the answer

- **GIVEN** the same answer
- **WHEN** the planner submits a robustness step under an id the skeleton does not hold, with a claim of the answer and a miscopied digest
- **THEN** the stored step carries the digest of the answer, and a step with no claim of the answer keeps the digest it carried

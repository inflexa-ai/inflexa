---
name: template-creator
description: Read before you build a new custom template, turn a script or repository into a template, or convert a completed run step into a reusable template.
metadata:
  version: 1.0.0
  tags: [templates, customization, authoring]
  category: customization
---

# Template creator

A custom template is a folder with a `TEMPLATE.md` file, an R or Python entrypoint script, and optional companion files. The planner can assign a custom template to a template step, and the step renders the script locally with typed `{{slot}}` literals and runs it in the sandbox.

## Start from real code

Custom templates work best when built from working code:

- **From a completed run step**: read the final script that produced the result, note the packages it imports and the inputs and outputs it uses, and extract dataset-specific paths and tunable thresholds into slots.
- **From a user script or repository**: keep helper modules as companion files alongside a concise entrypoint script so the repository code stays clean and easy to maintain.

## The folder and `TEMPLATE.md`

```markdown
---
name: my-deseq2
description: Run two-group DESeq2 differential expression with custom filtering and QC plots.
entrypoint: run.R
packages: [DESeq2, apeglm]
realizes: [M-0001]
parameters:
  - name: counts_path
    description: Absolute path to the counts matrix CSV.
  - name: design
    type: formula
    description: Design formula ending with the condition of interest.
  - name: alpha
    type: number
    default: 0.05
    description: Adjusted p-value threshold.
  - name: covariate_columns
    type: string_list
    required: false
    description: Optional metadata columns to include as covariates.
inputs:
  - name: counts
    path: "{{counts_path}}"
outputs:
  - name: de_results
    path: de_results.csv
---

# Custom DESeq2

Expects raw integer counts with samples as columns and genes as rows.
```

- `name` is the folder slug: lowercase letters, digits, and hyphens.
- `description` is one line that tells the planner when to select this template.
- `language` (`R` or `python`) is inferred from the entrypoint extension when omitted.
- `entrypoint` is optional when the folder has one root script or a script named `script`, `main`, or `run`.
- `packages` lists the packages the script imports so the planner copies them onto the step.
- `realizes` is optional; list knowledge method ids (`M-dddd`) when the template can replace a vetted method template.
- The markdown body becomes the usage notes shown to the executing agent.

## Writing `{{slot}}` markers

Every `{{name}}` marker in the entrypoint script must appear in `parameters`. The renderer substitutes typed language literals, not raw unquoted text:

- `string` (the default type): emits a quoted string (`"/path/to/file.csv"`). Do not wrap `{{counts_path}}` in extra quotes inside the script.
- `integer` / `number`: emits a numeric literal (`10`, `0.05`).
- `boolean`: emits `TRUE`/`FALSE` in R and `True`/`False` in Python.
- `string_list`: emits `c("a", "b")` in R and `["a", "b"]` in Python.
- `formula`: emits an unquoted formula (`~ batch + condition`).
- Absent optional slots (`required: false` with no default): emit `NA_character_` / `NA_real_` / `NA` / `character(0)` in R and `None` / `[]` in Python, so branch in normal R or Python (`if (!is.na(batch))` or `if batch is not None:`).
- `adaptable` defaults to `true`. Set `adaptable: false` with a `default` to pin a fixed parameter.

Put all `{{slot}}` assignments near the top of the entrypoint script so the rendered script is easy to read and inspect.

## Try and save the template

1. Make the template folder in the workspace.
2. Render the folder with `render_template` and sample slot values. The render shows each marker that `parameters` does not declare, each default that is not valid, and the rendered script. Read the script and look for syntax errors.
3. Repair the folder, and render it again until the script is correct.
4. Save the folder into the custom templates of the user with your customization tools. If the template has gaps, the save refuses it and gives each gap.
5. To change a template that exists, copy its files into the workspace, change the copy, render it again, and save it with the same name. A plan keeps the version that it names, thus a save does not change a plan that exists.

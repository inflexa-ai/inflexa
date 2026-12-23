# Spec Delta

## MODIFIED Requirements

### Requirement: The methods of a step are built on read

The host MUST build the methods of a step when a reader asks for them. The inputs are the grounding of the plan step, the claim views of the stored plan, and the items of the step whose `template` is set. The methods MUST hold these items:

- the grounding status, and the snapshot digest of the grounding, else of the first template row
- one template entry for each template row, in path order, with the method, the environment match, and the script path relative to the step directory
- the claims of the grounding, with the title and the strength of a view whose claim id and snapshot digest match
- one source for each DOI, PubMed id, or URL of the evidence of those views
- the departures of the grounding
- the license of the rule text.

The claim list, the source list, and the departure list MUST be bounded, and each MUST count its tail. The read MUST also give the full list of the sources, for the citation evidence. A step with no grounding and no template row MUST have no methods. The host MUST NOT write the methods into the summary of a step, and no chat part carries them. The handoff of an upstream step in a seed MUST carry no methods.

#### Scenario: A template step after its run

- **GIVEN** a step whose grounding cites `R-0028@d560` with a view that holds one DOI, and a template row of `tpl-edger-ql@1.8.0`
- **WHEN** a reader reads the methods of the step
- **THEN** the methods name the template, its method, the title of `R-0028@d560`, and the DOI

#### Scenario: A step with no grounding and no template row

- **WHEN** a reader reads the methods of a step with no grounding and no template row
- **THEN** the step has no methods

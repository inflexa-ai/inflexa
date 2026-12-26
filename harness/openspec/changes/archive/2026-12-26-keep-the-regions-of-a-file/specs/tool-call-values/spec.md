## MODIFIED Requirements

### Requirement: The root tools of the chat agents declare their views

These tools MUST declare these views. Each is a root tool of the conversation agent or of the report-session agent, except `scan_inputs`, a sandbox tool that the user put in the set:

- `run_script`: the view of "run_script shows its code, its output, and its value" in `script-tools`
- `write_file`, `edit_file`, `update_working_memory`, `workspace_search`, `list_files`, `file_stat`, `scan_inputs`, `inspect_run`, `inspect_data_profile`, `list_available_packages`, `look_at_block`, `list_pinned_artifacts`, and `draw_file_region`: the input, the result, and the error
- `read_file`, `grep`, `read_file_regions`, `read_tool_output`, `read_plan`, `start_agent`, `send_to_agent`, and `execute_analysis`: the input and the error. The result of each holds workspace bytes or shows in its own card, thus it does not show
- `draw_chart`, `show_user`, `show_plan`, `show_file`, `start_report_session`, `preview_report`, and `record_report_version`: `"none"`

Each other tool of the harness MUST declare `"none"`.

#### Scenario: A read shows its input and not the file

- **GIVEN** a `read_file` call of a root agent that reads a file
- **WHEN** the loop emits the `tool-finished` of the call
- **THEN** the event carries the `input` with the path, and no `result`

#### Scenario: A write shows its input and its result

- **GIVEN** a `write_file` call of a root agent that succeeds
- **WHEN** the loop emits the `tool-finished` of the call
- **THEN** the event carries the `input` with the path and the content, and the `result`

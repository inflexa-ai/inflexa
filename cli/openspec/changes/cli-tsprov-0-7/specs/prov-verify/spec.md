## MODIFIED Requirements

### Requirement: The export runs in the local server after a recorder flush

`inflexa prov export` and the export entries of the TUI palette SHALL be clients of `POST {A}/provenance/export`. The server SHALL flush the in-memory appends of the provenance recorder into the signed chain before it serializes the document, thus each export holds each event that the server recorded. A flush that fails SHALL NOT stop the export: the export then holds the last stored chain. The command SHALL resolve `--output` against its own working folder and send the absolute path. Without `--output`, the server SHALL write into the output folder of the analysis. A signing failure SHALL refuse the export with its signing error named, and nothing SHALL be written. A PROV-N export of a document with a value that PROV-N cannot hold SHALL be refused, and nothing SHALL be written. Its message SHALL name the attribute that the serializer reports, and SHALL say that a PROV-JSON export holds each value. A delete of an analysis that exports first SHALL step over that failed export. The server SHALL write the folder, the document, and the attestation off the event loop, so an output folder on a hung mount stops only the export request.

#### Scenario: An export includes the newest events

- **GIVEN** a server whose recorder holds a completed step that it did not flush yet
- **WHEN** `inflexa prov export my-analysis` runs
- **THEN** the written document holds that step

#### Scenario: A relative output path is the folder of the command

- **WHEN** `inflexa prov export my-analysis --output out/prov.json` runs in the folder `/work`
- **THEN** the server writes `/work/out/prov.json`, not a path under the folder of the server process

#### Scenario: PROV-N cannot hold a value of the document

- **GIVEN** a stored document whose plan summary ends inside a surrogate pair
- **WHEN** the export asks for PROV-N, with or without de-identification
- **THEN** the server refuses it with a message that names the attribute and PROV-JSON, writes no file, and a PROV-JSON export of the same document succeeds

#### Scenario: A delete steps over an export that PROV-N cannot hold

- **GIVEN** the same stored document
- **WHEN** the user deletes the analysis, keeps its files, and asks for a PROV-N export
- **THEN** the delete completes and reports the export as `failed`

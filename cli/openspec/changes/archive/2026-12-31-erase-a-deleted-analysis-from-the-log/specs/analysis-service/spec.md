## ADDED Requirements

### Requirement: A delete of an analysis asks the provenance log first
A delete of an analysis SHALL ask the provenance log if it takes the erase (`prov-log`), before the first step that changes something, in each mode and with each export. When the log takes no erase now, the delete SHALL refuse with 409 `conflict`. The message SHALL say that the analysis was NOT deleted, and it SHALL have the reason, for a damaged key the message of `prov-signing`. An analysis with no entry in the log SHALL keep the rule of "Deleting an analysis retires its workspace".

The delete of the row and its erase SHALL be the last step. When that step fails, the answer SHALL be 500 with the reason. When the delete is committed and not on the disk, the answer SHALL be 500 too. It SHALL say that the analysis is deleted and that a loss of power can bring it back. The two answers SHALL name the folder of the archived files, which has the export of that delete in it when one was made, and the file of the export of a lost folder, because no later request knows them. After a delete that is committed, the package farm and the lock of the analysis SHALL go as after a success. The cleanup of the old text SHALL start after the answer (`prov-log`), because the server gives no other answer during it. A last step that failed SHALL plan that cleanup too.

#### Scenario: A damaged key and a delete with the files
- **GIVEN** an analysis with an entry in the log, and a damaged key file
- **WHEN** a person deletes the analysis with its files
- **THEN** the answer is 409 `conflict`, and the folder, the conversations, the log, and the row are unchanged

#### Scenario: The cleanup comes after the answer
- **WHEN** a delete of an analysis is a success
- **THEN** the person has the answer before the cleanup of the old text starts

#### Scenario: A delete that is not on the disk
- **WHEN** the commit of a delete is good, and its flush to the disk fails
- **THEN** the answer is 500 with the two facts and the path of the archived files, and the package farm of the analysis is gone

# Design

## Context

The Runs pane polls the ledger while a run is active. The synthesis route gives the recorded outcome and, when available, the persisted findings. It can return a produced outcome with a null record.

## Decisions

- Add a findings section to the current scroll body. Keep one selected finding expanded so its description and citations do not displace all the steps. Use the existing action and disclosure styles. `f` brings the selected finding into view as it cycles through the findings. `s` opens that finding's source and `v` toggles limitations. These actions keep focus on the run scroll body, so the step keys and Esc still work there.
- Read the synthesis when the run reaches a terminal state, using the existing run status refresh. The workflow writes the synthesis outcome after the terminal run status. A null outcome is read again each second for 30 seconds while the pane shows the run, because a run that ended without a synthesis keeps a null outcome. The first null keeps the loading state, a later null reports no findings, and a failed recheck keeps that state. After the window, the retry key reads the run again. The first read has a deadline that leads to the retry state. Cancel the read and recheck when its scope changes or the pane closes. An explicit retry starts a new read after a transport failure or an unreadable record.
- Select a source by its step ID within the current run. Open the Completed group when necessary and bring the existing step inspector into view. If the run lacks the source step, show its recorded ID as text.
- Apply the confidence filter before rendering any finding field. Read literature references in their recorded order. The server bounds the persisted response at 1 MiB.

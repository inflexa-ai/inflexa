# Design

## Decisions

- **The caller gives the session.** The launch has a session that can act now. The session in the input of the dead run can be suspended, revoked, or past its window.
- **The session goes with no run frame.** The frame of a caller can name a different run, and a host can take the run of an act from it.
- **A run with no workflow in the engine stays.** The end of such a run is not known, thus only a person cancels it.
- **The host comes before the row.** The launch gives its session before the host authorized the new run. After a terminal row, no launch and no cancel finds the run again. Thus a refused close or revoke keeps the row `running`, and the next launch does the two acts again. A host accepts each act again.
- **A person can always cancel the run.** A cancel writes the row also when the host refuses an act, and its result says it.

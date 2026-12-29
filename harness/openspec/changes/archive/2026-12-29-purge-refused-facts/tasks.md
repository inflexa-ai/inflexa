# Tasks

## 1. The check of the boot

- [x] 1.1 Verify with a test that a system database that cuts the connection of the check stops the process, and listen to that connection

## 2. The purge

- [x] 2.1 Write the test that a purge empties the content of a gap that the log has and of one that waits, and that the name, the number, and the reason stay. It must fail on the code of today, because the content stays there
- [x] 2.2 Make the table `cortex_purged_analyses` with a migration whose name is newer than each one on main
- [x] 2.3 Add the last step of the purge: the lock, the id, and the content of the gaps. Verify that the tests of 2.1 pass, that a waiting fact, the numbers, and another analysis stay, and that an id that is no UUID passes
- [x] 2.4 Make a refusal look at the id under the same lock. Verify with a fact that waited at the purge and with a fact that came after it
- [x] 2.5 Verify the two orders of a purge and a refusal that run at the same time, each with one transaction that is held open
- [x] 2.6 Lock the rows in the order of `event_id` in the last step of the purge, as `markProvEventsAppended` does already. Verify with a purge and a mark of the same gaps that run at the same time that neither one fails
- [x] 2.7 Measure the step on an analysis with the size of the largest production run (3,343 facts) and on one that is ten times larger
- [x] 2.8 Limit a purge whose host is lost: the server ends its session after 30 s. Verify the limits of the transaction
- [x] 2.9 Run the mark at `READ COMMITTED` with a lock limit of 10 s. Verify the two orders of a purge and a mark on a host with the default `repeatable read`, and that the mark reads only its rows
- [x] 2.10 Stop the statistics of `delta`. Verify that `pg_stats` holds no content after an `ANALYZE`
- [x] 2.11 Verify that a refusal whose lock does not come in time fails and changes nothing, and that a second purge writes no row again

## 3. The words

- [x] 3.1 Correct the headers of `purge-analysis.ts` and `prov-events.ts`, and the comments of `turnProvEventIntoGap` and of `asGap` in `recorder.ts`

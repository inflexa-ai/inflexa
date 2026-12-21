## 1. Reproduce the duplicate

- [x] 1.1 Call the public retry API again after the first retry ends. Record the failing assertion for the run ID.

## 2. Reserve and recover

- [x] 2.1 Store the attempt binding with the run in the reservation transaction. Verify that concurrent matching requests use one run and mismatched requests return a conflict with no run data.
- [x] 2.2 Recover dispatch under the same workflow ID. Verify replay after a terminal result, an ambiguous start, a refusal, a late refusal of an old dispatcher, an archived or reused thread, a deleted source run, a host stop on either side of the workflow start, and a distinct intentional retry. Prove one billable launch across concurrent delivery and dispatch recovery.
- [x] 2.3 Preserve lineage, thread ownership, active-plan refusals, and completed step reuse. Run the existing retry and analysis execution tests.

## 3. Verify the host contract

- [x] 3.1 Build the Harness package and give the host lane the tested revision, build path, and focused test result. Include the exported API caller check and the agreed input and refusal types.

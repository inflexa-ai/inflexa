## Context

`cortex_plans.thread_id` holds the chat of a plan of a planner. The reads by id compare only the analysis. Refer to `proposal.md` for the reason.

## Goals / Non-Goals

**Goals:** one rule in one place for each read of a plan for a person.

**Non-Goals:** the page of the plans of an analysis (`queryPlanPage`), which a host filters. The reads of the plan of a run, which each person of the analysis sees.

## Decisions

1. **The rule is one SQL condition.** A person sees a plan when it has no chat, when the chat belongs to the person, or when a run of the analysis names it. The same text filters the plan row and the rows of its revisions. A check in each tool was rejected: it needs a second read, and one tool can miss it.
2. **Each read names its viewer.** `viewer` is a person or `"system"`, and it has no default. An optional parameter was rejected: a caller that forgets it reads each draft. The system reads the plan of a run (the methods of a run, the pin of a report, the run card, and the titles of the runs). An ad hoc call reads its own plan as its person, because two calls can give one plan id.
3. **A hidden plan is an unknown plan.** The answer does not say that the plan exists. No new refusal is necessary.
4. **A run approves a plan.** The row of a run commits with the start of its workflow. A launch that fails leaves no run, thus the plan stays a draft.
5. **A column marks an ad hoc plan.** It has a chat now, and no person approves it, thus the waiting plans leave it out. A mark in the document was rejected: the read of the waiting plans reads a document only for its page.
6. **A planner has no gap.** It revises only the plan of its own last report, thus no caller names a plan of another chat. It gives its person, as each read does.
7. **An archived chat keeps its person.** The archive ends the wait, and it gives the draft to nobody.

## Measurements

PostgreSQL 18.6, `shared_buffers` 128 MB, one connection, warm cache. A time is the median of 5 runs after 1 warm-up run.

The data:

- 100000 plans in 1000 analyses, with a document of about 1.5 kB (heap 156 MB).
- 100000 runs, 10000 threads (10 for each analysis, 5 persons), and 20 messages for each thread.
- One analysis has a plan with 1000 revisions, and one analysis has a plan with 20. The revisions are drafts of another person.
- One analysis has 1000 ad hoc plans, each with a run, and 20 planner plans with no run, all in one chat of the reader.
- The other 997 analyses hold the remaining plans, about 98 each. About 10 % are ad hoc.

| Query | Time | Buffers hit / read | `cortex_plans` | `cortex_runs` | `cortex_analysis_threads` | `messages` |
| --- | --- | --- | --- | --- | --- | --- |
| `loadPlanRecord`, 1000 hidden revisions | 2.78 ms | 6211 / 0 | Index Scan `cortex_plans_pkey`, `idx_cortex_plans_parent` | Index Only Scan `idx_cortex_runs_plan` | Index Scan `cortex_analysis_threads_pkey` | not read |
| `loadPlanRecord`, 20 hidden revisions | 0.09 ms | 134 / 0 | Index Scan `cortex_plans_pkey`, `idx_cortex_plans_parent` | Index Only Scan `idx_cortex_runs_plan` | Index Scan `cortex_analysis_threads_pkey` | not read |
| `queryWaitingPlans` | 3.43 ms | 426 / 0 | Parallel Bitmap Heap Scan through `idx_cortex_plans_analysis`, Index Scan `idx_cortex_plans_parent`, `cortex_plans_pkey` | Index Only Scan `idx_cortex_runs_plan` | Index Scan `cortex_analysis_threads_pkey` | Index Scan Backward `messages_pkey` |

No new index is necessary, because each table is read through an index, and the cost grows only with the rows of one plan or one analysis.

`loadPlanRecord`, 1000 hidden revisions:

```
Index Scan using cortex_plans_pkey on cortex_plans p  (cost=0.42..63.44 rows=1 width=1572) (actual time=2.614..2.616 rows=1.00 loops=1)
  Index Cond: (plan_id = 'pln-a0000001'::text)
  Filter: ((analysis_id = 'a-1'::text) AND ((thread_id IS NULL) OR EXISTS(SubPlan 11) OR EXISTS(SubPlan 13)))
  Index Searches: 1
  Buffers: shared hit=6211
  SubPlan 5
    ->  Index Scan using cortex_plans_pkey on cortex_plans a  (cost=0.42..21.18 rows=1 width=13) (actual time=0.000..0.001 rows=0.00 loops=1)
          Index Cond: (plan_id = p.parent_plan_id)
          Filter: ((analysis_id = p.analysis_id) AND ((thread_id IS NULL) OR EXISTS(SubPlan 1) OR EXISTS(SubPlan 3)))
          Index Searches: 0
          SubPlan 1
            ->  Index Scan using cortex_analysis_threads_pkey on cortex_analysis_threads t  (cost=0.29..8.31 rows=1 width=0) (never executed)
                  Index Cond: (thread_id = a.thread_id)
                  Filter: ((analysis_id = a.analysis_id) AND (user_id = 'u-1'::text))
                  Index Searches: 0
          SubPlan 3
            ->  Index Only Scan using idx_cortex_runs_plan on cortex_runs r  (cost=0.42..4.44 rows=1 width=0) (never executed)
                  Index Cond: ((analysis_id = a.analysis_id) AND (plan_id = a.plan_id))
                  Heap Fetches: 0
                  Index Searches: 0
  SubPlan 10
    ->  Limit  (cost=21.07..21.07 rows=1 width=38) (actual time=2.600..2.600 rows=0.00 loops=1)
          Buffers: shared hit=6204
          ->  Sort  (cost=21.07..21.07 rows=1 width=38) (actual time=2.599..2.600 rows=0.00 loops=1)
                Sort Key: c.created_at DESC, c.plan_id DESC
                Sort Method: quicksort  Memory: 25kB
                Buffers: shared hit=6204
                ->  Index Scan using idx_cortex_plans_parent on cortex_plans c  (cost=0.29..21.06 rows=1 width=38) (actual time=2.597..2.597 rows=0.00 loops=1)
                      Index Cond: (parent_plan_id = p.plan_id)
                      Filter: ((analysis_id = p.analysis_id) AND ((thread_id IS NULL) OR EXISTS(SubPlan 6) OR EXISTS(SubPlan 8)))
                      Rows Removed by Filter: 1000
                      Index Searches: 1
                      Buffers: shared hit=6204
                      SubPlan 6
                        ->  Index Scan using cortex_analysis_threads_pkey on cortex_analysis_threads t_1  (cost=0.29..8.31 rows=1 width=0) (actual time=0.001..0.001 rows=0.00 loops=1000)
                              Index Cond: (thread_id = c.thread_id)
                              Filter: ((analysis_id = c.analysis_id) AND (user_id = 'u-1'::text))
                              Rows Removed by Filter: 1
                              Index Searches: 1000
                              Buffers: shared hit=3000
                      SubPlan 8
                        ->  Index Only Scan using idx_cortex_runs_plan on cortex_runs r_1  (cost=0.42..4.44 rows=1 width=0) (actual time=0.001..0.001 rows=0.00 loops=1000)
                              Index Cond: ((analysis_id = c.analysis_id) AND (plan_id = c.plan_id))
                              Heap Fetches: 0
                              Index Searches: 1000
                              Buffers: shared hit=3000
  SubPlan 11
    ->  Index Scan using cortex_analysis_threads_pkey on cortex_analysis_threads t_2  (cost=0.29..8.31 rows=1 width=0) (actual time=0.004..0.004 rows=1.00 loops=1)
          Index Cond: (thread_id = p.thread_id)
          Filter: ((analysis_id = p.analysis_id) AND (user_id = 'u-1'::text))
          Index Searches: 1
          Buffers: shared hit=3
  SubPlan 13
    ->  Index Only Scan using idx_cortex_runs_plan on cortex_runs r_2  (cost=0.42..4.44 rows=1 width=0) (never executed)
          Index Cond: ((analysis_id = p.analysis_id) AND (plan_id = p.plan_id))
          Heap Fetches: 0
          Index Searches: 0
Planning:
  Buffers: shared hit=30
Planning Time: 0.225 ms
Execution Time: 2.637 ms
```

`queryWaitingPlans`:

```
Nested Loop  (cost=6670.16..6678.20 rows=1 width=160) (actual time=1.894..2.955 rows=20.00 loops=1)
  Buffers: shared hit=426
  CTE open
    ->  Gather  (cost=1037.29..6525.37 rows=17 width=50) (actual time=0.216..2.849 rows=20.00 loops=1)
          Workers Planned: 1
          Workers Launched: 1
          Buffers: shared hit=339
          ->  Nested Loop Anti Join  (cost=37.29..5523.67 rows=10 width=50) (actual time=0.079..0.199 rows=10.00 loops=2)
                Buffers: shared hit=339
                ->  Nested Loop Anti Join  (cost=37.00..5459.85 rows=13 width=50) (actual time=0.077..0.183 rows=10.00 loops=2)
                      Buffers: shared hit=299
                      ->  Parallel Bitmap Heap Scan on cortex_plans p_1  (cost=36.58..3462.34 rows=554 width=50) (actual time=0.075..0.164 rows=10.00 loops=2)
                            Recheck Cond: (analysis_id = ANY ('{a-3}'::text[]))
                            Filter: ((thread_id IS NOT NULL) AND (NOT ad_hoc))
                            Rows Removed by Filter: 500
                            Heap Blocks: exact=206
                            Buffers: shared hit=239
                            ->  Bitmap Index Scan on idx_cortex_plans_analysis  (cost=0.00..36.34 rows=1057 width=0) (actual time=0.094..0.094 rows=1020.00 loops=1)
                                  Index Cond: (analysis_id = ANY ('{a-3}'::text[]))
                                  Index Searches: 1
                                  Buffers: shared hit=9
                      ->  Index Only Scan using idx_cortex_runs_plan on cortex_runs r  (cost=0.42..3.60 rows=1 width=18) (actual time=0.002..0.002 rows=0.00 loops=20)
                            Index Cond: ((analysis_id = p_1.analysis_id) AND (plan_id = p_1.plan_id))
                            Heap Fetches: 0
                            Index Searches: 20
                            Buffers: shared hit=60
                ->  Index Scan using idx_cortex_plans_parent on cortex_plans n  (cost=0.29..4.90 rows=1 width=18) (actual time=0.002..0.002 rows=0.00 loops=20)
                      Index Cond: (parent_plan_id = p_1.plan_id)
                      Filter: (analysis_id = p_1.analysis_id)
                      Index Searches: 20
                      Buffers: shared hit=40
  CTE chats
    ->  Nested Loop  (cost=0.67..143.77 rows=3 width=20) (actual time=1.643..1.643 rows=1.00 loops=1)
          Buffers: shared hit=330
          ->  HashAggregate  (cost=0.38..0.55 rows=17 width=32) (actual time=1.626..1.626 rows=1.00 loops=1)
                Group Key: open.thread_id
                Batches: 1  Memory Usage: 32kB
                Buffers: shared hit=323
                ->  CTE Scan on open  (cost=0.00..0.34 rows=17 width=32) (actual time=0.000..1.621 rows=20.00 loops=1)
                      Storage: Memory  Maximum Storage: 18kB
                      Buffers: shared hit=323
          ->  Index Scan using cortex_analysis_threads_pkey on cortex_analysis_threads t  (cost=0.29..7.60 rows=1 width=12) (actual time=0.008..0.008 rows=1.00 loops=1)
                Index Cond: (thread_id = open.thread_id)
                Filter: ((deleted_at IS NULL) AND (user_id = 'u-1'::text))
                Index Searches: 1
                Buffers: shared hit=3
          SubPlan 2
            ->  Limit  (cost=0.42..4.64 rows=1 width=16) (actual time=0.007..0.007 rows=1.00 loops=1)
                  Buffers: shared hit=4
                  ->  Index Scan Backward using messages_pkey on messages m  (cost=0.42..84.77 rows=20 width=16) (actual time=0.006..0.006 rows=1.00 loops=1)
                        Index Cond: (thread_id = t.thread_id)
                        Index Searches: 1
                        Buffers: shared hit=4
  ->  Limit  (cost=0.61..0.61 rows=1 width=128) (actual time=1.885..1.887 rows=20.00 loops=1)
        Buffers: shared hit=346
        ->  Sort  (cost=0.61..0.61 rows=1 width=128) (actual time=1.885..1.886 rows=20.00 loops=1)
              Sort Key: o.created_at DESC, o.plan_id DESC
              Sort Method: quicksort  Memory: 26kB
              Buffers: shared hit=346
              ->  Hash Join  (cost=0.10..0.60 rows=1 width=128) (actual time=1.865..1.870 rows=20.00 loops=1)
                    Hash Cond: ((o.thread_id = c.thread_id) AND (o.analysis_id = c.analysis_id))
                    Join Filter: (COALESCE(c.last_message_at, (o.created_at)::timestamp with time zone) > (now() - '14 days'::interval))
                    Buffers: shared hit=346
                    ->  CTE Scan on open o  (cost=0.00..0.34 rows=17 width=128) (actual time=0.217..0.217 rows=20.00 loops=1)
                          Storage: Memory  Maximum Storage: 18kB
                          Buffers: shared hit=16
                    ->  Hash  (cost=0.06..0.06 rows=3 width=72) (actual time=1.645..1.646 rows=1.00 loops=1)
                          Buckets: 1024  Batches: 1  Memory Usage: 9kB
                          Buffers: shared hit=330
                          ->  CTE Scan on chats c  (cost=0.00..0.06 rows=3 width=72) (actual time=1.643..1.644 rows=1.00 loops=1)
                                Storage: Memory  Maximum Storage: 17kB
                                Buffers: shared hit=330
  ->  Index Scan using cortex_plans_pkey on cortex_plans p  (cost=0.42..8.44 rows=1 width=1496) (actual time=0.002..0.002 rows=1.00 loops=20)
        Index Cond: (plan_id = o.plan_id)
        Index Searches: 20
        Buffers: shared hit=80
Planning:
  Buffers: shared hit=79
Planning Time: 0.388 ms
Execution Time: 2.987 ms
```

## Risks / Trade-offs

- [A plan from before the chat column has no chat] → It stays visible, as today.
- [A person revises a visible plan of another person] → The revision is the draft of the own chat, thus it hides from the other person until it runs.

## Migration Plan

The column has a constant default, thus the migration rewrites no row. A check refuses an ad hoc plan with no chat. The check reads each plan one time under `ACCESS EXCLUSIVE`: about 70 ms for 100000 plans with a warm cache. Each stored plan with a chat came from a planner, thus the default is correct for it.

// The wire types of the evidence and the timeline of an analysis. Each harness type here is a type-only import of the
// file that defines it, because the root barrel of the harness loads its runtime.
import type { CatchingUpView, EvidenceView } from "@inflexa-ai/harness/memory/port.js";
import type { TimelinePage } from "@inflexa-ai/harness/state/timeline.js";

/** The body of `GET {A}/evidence`: the goals, the open questions, the confirmed findings, and the contested pairs. */
export type AnalysisEvidence = EvidenceView;

/** The body of `GET {A}/evidence/catching-up`. `goalChain` is the goal of the analysis, and `newEntriesSince` counts the entries after the `since` of the request. */
export type AnalysisDigest = CatchingUpView;

/** The body of `GET {A}/timeline`: the events, newest first. `nextCursor` is the `cursor` of the next page, or `null` on the last page. */
export type AnalysisTimeline = TimelinePage;

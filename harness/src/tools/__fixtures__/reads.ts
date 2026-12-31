import type { Result } from "neverthrow";

import { unusedCitationResolver } from "../../citations/__fixtures__/resolver.js";
import { CONNECTORS } from "../../connectors/registry.js";
import type { AgentDefinition } from "../../loop/types.js";
import type { ReadOfCall } from "../../provenance/workspace-reads.js";
import { readsOfCall } from "../lib/call-reads.js";

/** The files that the outcome of a call says that the call read, also the outcome of a failed call. */
export function readsOf(outcome: Result<unknown, unknown>): readonly ReadOfCall[] {
    return readsOfCall(outcome.isOk() ? outcome.value : outcome.error);
}

/** The tools that give the content of a file outside a step. Each one has a test of its reads. */
const GIVES_CONTENT = [
    ...["read_file", "grep", "read_file_regions", "draw_file_region", "look", "show", "render_template"],
    ...["read_table", "read_pdf", "list_archive", "measure_rows", "measure_image", "measure_signal", "measure_genome", "measure_volume"],
];
/** The report shows the files that it pinned, and the entries of the report name them. */
const GIVES_PINNED = ["look_at_block", "preview_report", "list_pinned_artifacts"];
/** The tools that give rows of the database, names, sizes, a result of an earlier call, or what the agent wrote. */
const GIVES_NONE = [
    ...["list_files", "file_stat", "workspace_search", "inspect_data_profile", "inspect_run", "read_plan", "list_available_packages"],
    ...["write_file", "edit_file", "download", "write_derived", "render_chart", "read_tool_output"],
    ...["start_agent", "send_to_agent", "suggest_answer", "execute_analysis", "start_report_session", "wait", "watch", "ask", "progress", "submit", "report"],
    ...["remember", "recall_memory", "skill_search", "skill_read", "knowledge_recommend", "knowledge_claims", "knowledge_check"],
    ...["add_block", "change_block", "remove_block", "move_block", "set_title", "read_outline", "read_block", "finish_draft", "record_report_version"],
];
/** A connector gets no access to a workspace (`ConnectorContext`). */
const OF_CONNECTORS = [...CONNECTORS.values()].flatMap(({ tools }) =>
    tools({ credential: () => Promise.resolve(undefined), endpoint: "http://127.0.0.1:1", citationResolver: unusedCitationResolver }).map(({ id }) => id),
);

/**
 * The tools of an agent that no list here has. A tool that opens a file and gives no read in its record is a read that the provenance log
 * never has. A tool that starts a workflow goes past the keeper of the reads, thus it must give no content.
 */
export function unlistedToolsOf({ tools, scriptTools = [] }: Pick<AgentDefinition, "tools" | "scriptTools">): string[] {
    const listed = new Set([...GIVES_CONTENT, ...GIVES_PINNED, ...GIVES_NONE, ...OF_CONNECTORS]);
    const givesNone = new Set(GIVES_NONE);
    return [...tools, ...scriptTools].filter(({ id, startsWorkflow }) => !(startsWorkflow === true ? givesNone : listed).has(id)).map(({ id }) => id);
}

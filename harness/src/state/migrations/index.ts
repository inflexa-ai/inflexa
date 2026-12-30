/**
 * The versioned migrations of the Cortex state tables.
 *
 * The migrator applies them in the order of their names and records each one,
 * thus a migration never changes after a release. A schema change is a new
 * entry, with a name that sorts after every existing one. The exceptions:
 * the entry that references the run mandate runs a step that keeps data before
 * its released code, `20261216120000_end_the_workflows_of_the_earlier_release`
 * repairs a transaction-aborting inbox coalesce failure in place because a
 * later migration cannot run ahead of it, and
 * `20261209120000_give_each_thread_an_owner` reads the author of a message
 * with no `role`, thus a database that never ran it names the right owner.
 */

import type { Migration } from "kysely/migration";
import type { Logger } from "../../lib/logger.js";
import { baseline } from "./20260927120000_baseline.js";
import { threadTitleSetByUser } from "./20260927180000_thread_title_set_by_user.js";
import { dropActiveExecTracking } from "./20261005120000_drop_the_active_exec_tracking.js";
import { indexTheRunsByStart } from "./20261012120000_index_the_runs_by_start.js";
import { indexTheEndedRunsAndTheRecentThreads } from "./20261013120000_index_the_ended_runs_and_the_recent_threads.js";
import { narrowTheActiveRunIndex } from "./20261013180000_narrow_the_active_run_index.js";
import { indexThePlansByParentAndTheRunsByPlan } from "./20261014120000_index_the_plans_by_parent_and_the_runs_by_plan.js";
import { addTheEditIntents } from "./20261026120000_add_the_edit_intents.js";
import { recordTheAppliedMemoryEdits } from "./20261027120000_record_the_applied_memory_edits.js";
import { storeTheAuthoringResults } from "./20261027120100_store_the_authoring_results.js";
import { keyTheGroupsOfATurn } from "./20261027120200_key_the_groups_of_a_turn.js";
import { markTheActiveTurnOfAThread } from "./20261027120300_mark_the_active_turn_of_a_thread.js";
import { recordThePausedWork } from "./20261028120000_record_the_paused_work.js";
import { endTheSuspendedRuns } from "./20261028120100_end_the_suspended_runs.js";
import { keepTheRunMandateValues } from "./20261029120000_keep_the_run_mandate_values.js";
import { referenceTheRunMandate } from "./20261029120000_reference_the_run_mandate.js";
import { recordTheRunSessionOfAPause } from "./20261029120100_record_the_run_session_of_a_pause.js";
import { leaseTheSandboxes } from "./20261030120000_lease_the_sandboxes.js";
import { dropTheReportDerivations } from "./20261030120100_drop_the_report_derivations.js";
import { keepTheReportDerivations } from "./20261030120200_keep_the_report_derivations.js";
import { recordTheWaiterOfAPause } from "./20261102120000_record_the_waiter_of_a_pause.js";
import { pinTheModelOfAThread } from "./20261106120000_pin_the_model_of_a_thread.js";
import { addTheRunMandateColumnAgain } from "./20261112120000_add_the_run_mandate_column_again.js";
import { recordThePersonOfWork } from "./20261114120000_record_the_person_of_work.js";
import { recordTheAgentOfAStep } from "./20261116120000_record_the_agent_of_a_step.js";
import { recordTheTemplateOfAnArtifact } from "./20261116120000_record_the_template_of_an_artifact.js";
import { countTheSeedInputs } from "./20261123120000_count_the_seed_inputs.js";
import { recordTheWaiterAndTheUserGrants } from "./20261124120000_record_the_waiter_and_the_user_grants.js";
import { addTheThreadInboxAndTheBackgroundCalls } from "./20261129120000_add_the_thread_inbox_and_the_background_calls.js";
import { markTheTurnStarts } from "./20261129120100_mark_the_turn_starts.js";
import { nameTheTurnOfATurnRecord } from "./20261130120000_name_the_turn_of_a_turn_record.js";
import { orderTheEventsOfAThread } from "./20261130120100_order_the_events_of_a_thread.js";
import { listTheBackgroundItemsOfAThread } from "./20261130120200_list_the_background_items_of_a_thread.js";
import { keepTheMandateOfAThread } from "./20261130120300_keep_the_mandate_of_a_thread.js";
import { orderThePartsOfACall } from "./20261130120400_order_the_parts_of_a_call.js";
import { subscribeTheThreadsToARun } from "./20261201120000_subscribe_the_threads_to_a_run.js";
import { watchTheStepsOfARun } from "./20261202130000_watch_the_steps_of_a_run.js";
import { watchTheStartOfAStep } from "./20261202140000_watch_the_start_of_a_step.js";
import { giveEachThreadAnOwner } from "./20261209120000_give_each_thread_an_owner.js";
import { giveEachArtifactAnOwnerAndRecordTheTimeOfAVersion } from "./20261210120000_give_each_artifact_an_owner_and_record_the_time_of_a_version.js";
import { endTheWorkflowsOfTheEarlierRelease } from "./20261216120000_end_the_workflows_of_the_earlier_release.js";
import { recordTheProfilesOfTheSources } from "./20261216120100_record_the_profiles_of_the_sources.js";
import { recordTheStagedFilesOfTheSources } from "./20261216120200_record_the_staged_files_of_the_sources.js";
import { giveTheLeasesAndThePausesASource } from "./20261216120300_give_the_leases_and_the_pauses_a_source.js";
import { recordTheProjectOfAThread } from "./20261216120400_record_the_project_of_a_thread.js";
import { indexTheFilesOfTheProjects } from "./20261216120500_index_the_files_of_the_projects.js";
import { keepTheEndOfAnAttemptOfASourceProfile } from "./20261216120600_keep_the_end_of_an_attempt_of_a_source_profile.js";
import { addTheMemoryModuleTables } from "./20261217120000_add_the_memory_module_tables.js";
import { renameSourcesToIndexRoots } from "./20261217130000_rename_sources_to_index_roots.js";
import { linkRetriedRuns } from "./20261217140000_link_retried_runs.js";
import { recordReusedStepRuns } from "./20261217150000_record_reused_step_runs.js";
import { reserveRetryAttempts } from "./20261220120000_reserve_retry_attempts.js";
import { runDispatchToken } from "./20261221120000_run_dispatch_token.js";
import { reportView } from "./20261222120000_report_view.js";
import { recordTheDownloads } from "./20261222130000_record_the_downloads.js";
import { clearTheOldDataProfiles } from "./20261222140000_clear_the_old_data_profiles.js";
import { guardTheLeasesWithAnObject } from "./20261222150000_guard_the_leases_with_an_object.js";
import { startARunWithItsRow } from "./20261222160000_start_a_run_with_its_row.js";
import { keepOneItemForEachFile } from "./20261223120000_keep_one_item_for_each_file.js";
import { permitADatasetOfAStep } from "./20261223130000_permit_a_dataset_of_a_step.js";
import { dropTheThreadIndexOfTheToolOutputs } from "./20261223150000_drop_the_thread_index_of_the_tool_outputs.js";
import { nameTheChatOfAPlanAndKeepThePausesOfARun } from "./20261224120000_name_the_chat_of_a_plan_and_keep_the_pauses_of_a_run.js";
import { giveANoteATitle } from "./20261224140000_give_a_note_a_title.js";
import { keepTheTimeOfAListing } from "./20261224150000_keep_the_time_of_a_listing.js";
import { keepTheLastAttemptOfAProfileAndTheDigestOfANote } from "./20261224160000_keep_the_last_attempt_of_a_profile_and_the_digest_of_a_note.js";
import { keepTheReasonOfADownload } from "./20261224170000_keep_the_reason_of_a_download.js";
import { keepTheWorkbenchStates } from "./20261224180000_keep_the_workbench_states.js";
import { markAnAdHocPlan } from "./20261224190000_mark_an_ad_hoc_plan.js";
import { keepTheFilesThatAreNotStored } from "./20261224200000_keep_the_files_that_are_not_stored.js";
import { keepTheNamesOfTheSlices } from "./20261225180000_keep_the_names_of_the_slices.js";
import { dropTheGuidanceCorpus } from "./20261226090000_drop_the_guidance_corpus.js";
import { keepTheTargetOfALink } from "./20261226200000_keep_the_target_of_a_link.js";
import { keepTheRegionsOfAFile } from "./20261226210000_keep_the_regions_of_a_file.js";
import { splitTheListingAndTheOutputs } from "./20261227120000_split_the_listing_and_the_outputs.js";
import { keepTheLineAboutAnAnalysis } from "./20261227200000_keep_the_line_about_an_analysis.js";
import { keepAUserGrantInOneOrganization } from "./20261228090000_keep_a_user_grant_in_one_organization.js";
import { keepTheModelsOfAStep } from "./20261228100000_keep_the_models_of_a_step.js";
import { giveAChatToAPersonWhoWroteInIt } from "./20261228110000_give_a_chat_to_a_person_who_wrote_in_it.js";
import { keepTheProvenanceEvents } from "./20261228120000_keep_the_provenance_events.js";
import { rememberThePurgedAnalyses } from "./20261229120000_remember_the_purged_analyses.js";
import { askAboutTheFilesThatLeft } from "./20261230090000_ask_about_the_files_that_left.js";
import { dropTheUnusedLiveBackgroundCallsIndex } from "./20261231090000_drop_the_unused_live_background_calls_index.js";

/** What a host gives the migrations of the state tables. */
export type CortexStateOpts = {
    /** The owner of a thread that no source names. Only a host with one person gives it. */
    readonly ownerOfOwnerlessThreads?: string;
};
import { addTheAgentInstances } from "./20261201120100_add_the_agent_instances.js";
import { addTheRunAgent } from "./20261202120000_add_the_run_agent.js";
import { keepOneDataProfile } from "./20261223140000_keep_one_data_profile.js";

export function cortexMigrations(logger: Logger, opts: CortexStateOpts = {}): Record<string, Migration> {
    return {
        "20260927120000_baseline": baseline(logger),
        "20260927180000_thread_title_set_by_user": threadTitleSetByUser,
        "20261005120000_drop_the_active_exec_tracking": dropActiveExecTracking,
        "20261012120000_index_the_runs_by_start": indexTheRunsByStart,
        "20261013120000_index_the_ended_runs_and_the_recent_threads": indexTheEndedRunsAndTheRecentThreads,
        "20261013180000_narrow_the_active_run_index": narrowTheActiveRunIndex,
        "20261014120000_index_the_plans_by_parent_and_the_runs_by_plan": indexThePlansByParentAndTheRunsByPlan,
        "20261026120000_add_the_edit_intents": addTheEditIntents,
        "20261027120000_record_the_applied_memory_edits": recordTheAppliedMemoryEdits,
        "20261027120100_store_the_authoring_results": storeTheAuthoringResults,
        "20261027120200_key_the_groups_of_a_turn": keyTheGroupsOfATurn,
        "20261027120300_mark_the_active_turn_of_a_thread": markTheActiveTurnOfAThread,
        "20261028120000_record_the_paused_work": recordThePausedWork,
        "20261028120100_end_the_suspended_runs": endTheSuspendedRuns,
        // The copy must run before the released code in its transaction, and the migrator refuses a new name before an applied name.
        "20261029120000_reference_the_run_mandate": {
            async up(db) {
                await keepTheRunMandateValues.up(db);
                await referenceTheRunMandate.up(db);
            },
        },
        "20261029120100_record_the_run_session_of_a_pause": recordTheRunSessionOfAPause,
        "20261030120000_lease_the_sandboxes": leaseTheSandboxes,
        "20261030120100_drop_the_report_derivations": dropTheReportDerivations,
        "20261030120200_keep_the_report_derivations": keepTheReportDerivations,
        "20261102120000_record_the_waiter_of_a_pause": recordTheWaiterOfAPause,
        "20261106120000_pin_the_model_of_a_thread": pinTheModelOfAThread,
        "20261112120000_add_the_run_mandate_column_again": addTheRunMandateColumnAgain,
        "20261114120000_record_the_person_of_work": recordThePersonOfWork,
        "20261116120000_record_the_agent_of_a_step": recordTheAgentOfAStep,
        "20261116120000_record_the_template_of_an_artifact": recordTheTemplateOfAnArtifact,
        "20261123120000_count_the_seed_inputs": countTheSeedInputs,
        "20261124120000_record_the_waiter_and_the_user_grants": recordTheWaiterAndTheUserGrants,
        "20261129120000_add_the_thread_inbox_and_the_background_calls": addTheThreadInboxAndTheBackgroundCalls,
        "20261129120100_mark_the_turn_starts": markTheTurnStarts,
        "20261130120000_name_the_turn_of_a_turn_record": nameTheTurnOfATurnRecord,
        "20261130120100_order_the_events_of_a_thread": orderTheEventsOfAThread,
        "20261130120200_list_the_background_items_of_a_thread": listTheBackgroundItemsOfAThread,
        "20261130120300_keep_the_mandate_of_a_thread": keepTheMandateOfAThread,
        "20261130120400_order_the_parts_of_a_call": orderThePartsOfACall,
        "20261201120000_subscribe_the_threads_to_a_run": subscribeTheThreadsToARun,
        "20261201120100_add_the_agent_instances": addTheAgentInstances,
        "20261202120000_add_the_run_agent": addTheRunAgent,
        "20261202130000_watch_the_steps_of_a_run": watchTheStepsOfARun,
        "20261202140000_watch_the_start_of_a_step": watchTheStartOfAStep,
        "20261209120000_give_each_thread_an_owner": giveEachThreadAnOwner(opts.ownerOfOwnerlessThreads),
        "20261210120000_give_each_artifact_an_owner_and_record_the_time_of_a_version": giveEachArtifactAnOwnerAndRecordTheTimeOfAVersion,
        "20261216120000_end_the_workflows_of_the_earlier_release": endTheWorkflowsOfTheEarlierRelease,
        "20261216120100_record_the_profiles_of_the_sources": recordTheProfilesOfTheSources,
        "20261216120200_record_the_staged_files_of_the_sources": recordTheStagedFilesOfTheSources,
        "20261216120300_give_the_leases_and_the_pauses_a_source": giveTheLeasesAndThePausesASource,
        "20261216120400_record_the_project_of_a_thread": recordTheProjectOfAThread,
        "20261216120500_index_the_files_of_the_projects": indexTheFilesOfTheProjects,
        "20261216120600_keep_the_end_of_an_attempt_of_a_source_profile": keepTheEndOfAnAttemptOfASourceProfile,
        "20261217120000_add_the_memory_module_tables": addTheMemoryModuleTables,
        "20261217130000_rename_sources_to_index_roots": renameSourcesToIndexRoots,
        "20261217140000_link_retried_runs": linkRetriedRuns,
        "20261217150000_record_reused_step_runs": recordReusedStepRuns,
        "20261220120000_reserve_retry_attempts": reserveRetryAttempts,
        "20261221120000_run_dispatch_token": runDispatchToken,
        "20261222120000_report_view": reportView,
        "20261222130000_record_the_downloads": recordTheDownloads,
        "20261222140000_clear_the_old_data_profiles": clearTheOldDataProfiles,
        "20261222150000_guard_the_leases_with_an_object": guardTheLeasesWithAnObject,
        "20261222160000_start_a_run_with_its_row": startARunWithItsRow,
        "20261223120000_keep_one_item_for_each_file": keepOneItemForEachFile(logger),
        "20261223130000_permit_a_dataset_of_a_step": permitADatasetOfAStep,
        "20261223140000_keep_one_data_profile": keepOneDataProfile,
        "20261223150000_drop_the_thread_index_of_the_tool_outputs": dropTheThreadIndexOfTheToolOutputs,
        "20261224120000_name_the_chat_of_a_plan_and_keep_the_pauses_of_a_run": nameTheChatOfAPlanAndKeepThePausesOfARun,
        "20261224140000_give_a_note_a_title": giveANoteATitle,
        "20261224150000_keep_the_time_of_a_listing": keepTheTimeOfAListing,
        "20261224160000_keep_the_last_attempt_of_a_profile_and_the_digest_of_a_note": keepTheLastAttemptOfAProfileAndTheDigestOfANote,
        "20261224170000_keep_the_reason_of_a_download": keepTheReasonOfADownload,
        "20261224180000_keep_the_workbench_states": keepTheWorkbenchStates,
        "20261224190000_mark_an_ad_hoc_plan": markAnAdHocPlan,
        "20261224200000_keep_the_files_that_are_not_stored": keepTheFilesThatAreNotStored,
        "20261225180000_keep_the_names_of_the_slices": keepTheNamesOfTheSlices,
        "20261226090000_drop_the_guidance_corpus": dropTheGuidanceCorpus,
        "20261226200000_keep_the_target_of_a_link": keepTheTargetOfALink,
        "20261226210000_keep_the_regions_of_a_file": keepTheRegionsOfAFile,
        "20261227120000_split_the_listing_and_the_outputs": splitTheListingAndTheOutputs,
        "20261227200000_keep_the_line_about_an_analysis": keepTheLineAboutAnAnalysis,
        "20261228090000_keep_a_user_grant_in_one_organization": keepAUserGrantInOneOrganization,
        "20261228100000_keep_the_models_of_a_step": keepTheModelsOfAStep,
        "20261228110000_give_a_chat_to_a_person_who_wrote_in_it": giveAChatToAPersonWhoWroteInIt(logger),
        "20261228120000_keep_the_provenance_events": keepTheProvenanceEvents,
        "20261229120000_remember_the_purged_analyses": rememberThePurgedAnalyses,
        "20261230090000_ask_about_the_files_that_left": askAboutTheFilesThatLeft,
        "20261231090000_drop_the_unused_live_background_calls_index": dropTheUnusedLiveBackgroundCallsIndex,
    };
}

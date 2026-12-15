# Tasks

## 1. Quiet tools

- [x] 1.1 Add the `quiet` flag to the tool definition and the packaged tool
- [x] 1.2 Skip the call events of a quiet tool in the tool adapter
- [x] 1.3 Make `update_working_memory` quiet
- [x] 1.4 Test: a chat turn that calls the memory tool streams no frame of it, stores no display part of it, and stores the memory write

## 2. Semantic ad hoc titles

- [x] 2.1 Add the required `title` to the ad hoc input of `execute_analysis`, and refuse it in plan mode
- [x] 2.2 Build the internal plan title from the input title, and show the title in the call detail
- [x] 2.3 Test the title of the stored plan, and the refusals of the input

## 3. Prompt

- [x] 3.1 Add the quiet rules to the conversation prompt, and tell the ad hoc launch to give a title
- [x] 3.2 Test that the prompt carries the rules

## 4. Thread store

- [x] 4.1 Add `resolveConversationThread(analysisId, userId)` to the thread store, with an advisory lock (database work: michael-stonebraker)
- [x] 4.2 Test the scenarios of the spec, the concurrent call included

## 5. Wrap-up

- [x] 5.1 Correct the comment on `LoopOptions.compaction` in `src/loop/run-loop.ts`
- [x] 5.2 Name the minor version bump of `@inflexa-ai/harness` in the pull request: the release workflow makes the bump
- [x] 5.3 Add eval cases for the run title, the ids in the prose, the step list of a plan, and the memory narration, and run them

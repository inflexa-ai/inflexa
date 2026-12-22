import { createEffect, on } from "solid-js";
import type { ResultAsync } from "neverthrow";

import type { CopyQuestion } from "../../api/projects.ts";
import { describeClientError, type ClientError } from "../../client/api.ts";
import { answerCopyQuestion, fetchCopyQuestion } from "../../client/projects.ts";
import { ConfirmDialog } from "../components/dialog/confirm_dialog.tsx";
import type { Workspace } from "../contexts/workspace.ts";
import type { Notice } from "../theme.ts";
import { bootState } from "./boot.ts";
import { notify } from "./notice.ts";
import { chatStatus } from "./status.ts";

// The copy question of a project (tui-harness-chat, "The TUI asks one time before a copy of the project files"): the
// server copies no file of the project before a person answers, thus the TUI asks at the open of a chat, and at the end
// of a turn, because a download of that turn can be the first file that needs a copy.

/** What the copy question reads and sends. Tests replace each one. */
export type CopyQuestionOpts = {
    readonly fetch: (projectId: string) => ResultAsync<CopyQuestion, ClientError>;
    readonly answer: (projectId: string, copy: boolean) => ResultAsync<CopyQuestion, ClientError>;
    readonly notify: (notice: Notice) => void;
};

const DEFAULT_COPY_QUESTION_OPTS: CopyQuestionOpts = {
    fetch: (projectId) => fetchCopyQuestion(projectId),
    answer: (projectId, copy) => answerCopyQuestion(projectId, copy),
    notify,
};

/** Ask the copy question of the open project at the open of a chat and at the end of a turn. Call it once from App's setup, inside its reactive owner. */
export function watchCopyQuestion(ws: Workspace, opts: CopyQuestionOpts = DEFAULT_COPY_QUESTION_OPTS): void {
    // The analysis whose question is in flight or on screen.
    let asking: string | null = null;
    let dismissed = false;

    async function ask(analysisId: string, projectId: string): Promise<void> {
        if (asking === analysisId || dismissed) return;
        asking = analysisId;
        const settle = (): void => {
            if (asking === analysisId) asking = null;
        };
        const question = await opts.fetch(projectId);
        const copyWarning = question.match(
            (body) => body.copyWarning,
            (e) => {
                opts.notify({ kind: "warn", text: `Could not read whether the project files need a copy: ${describeClientError(e)}` });
                return null;
            },
        );
        if (copyWarning === null || ws.analysis?.id !== analysisId) {
            settle();
            return;
        }
        const answer = (copy: boolean): void => {
            ws.closeDialog();
            void opts.answer(projectId, copy).match(settle, (e) => {
                settle();
                opts.notify({ kind: "error", text: `The answer about the copy was not saved: ${describeClientError(e)}` });
            });
        };
        ws.openDialog(() => (
            <ConfirmDialog
                title="Copy the project files?"
                message={`${copyWarning} With no copy, the agents cannot read these files.`}
                confirmLabel="copy"
                cancelLabel="do not copy"
                onConfirm={() => answer(true)}
                onCancel={() => answer(false)}
                onDismiss={() => {
                    settle();
                    dismissed = true;
                }}
            />
        ));
    }

    createEffect(
        on(
            () => [bootState().phase === "ready", ws.analysis?.id ?? null, chatStatus() === "busy"] as const,
            ([ready, analysisId, busy], before) => {
                const opened = before === undefined || before[0] !== ready || before[1] !== analysisId;
                if (opened) dismissed = false;
                const turnEnded = before !== undefined && before[2] && !busy;
                const analysis = ws.analysis;
                if (ready && analysis !== null && (opened || turnEnded)) void ask(analysis.id, analysis.projectId);
            },
        ),
    );
}

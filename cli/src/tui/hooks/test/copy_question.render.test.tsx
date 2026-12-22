import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { testRender } from "@opentui/solid";
import { errAsync, okAsync } from "neverthrow";
import { createSignal, type JSX } from "solid-js";

import type { ClientError } from "../../../client/api.ts";
import { buildAnalysis, buildWorkspace } from "../../../test_support/builders.ts";
import { dialogHostNode } from "../../../test_support/dialog_harness.tsx";
import { settleFrame, type RenderSetup } from "../../../test_support/tui.ts";
import type { Analysis } from "../../../types/analysis.ts";
import { dialogClear, dialogClose, dialogPush } from "../../components/dialog/dialog_host.tsx";
import type { Notice } from "../../theme.ts";
import { __resetBootForTest, __setBootStateForTest, type BootState } from "../boot.ts";
import { watchCopyQuestion } from "../copy_question.tsx";
import { setChatStatus } from "../status.ts";

// The copy question through the real dialog host and the real keys. The server is a fake that holds one answer for
// each project, as the route does.

const READY: BootState = { phase: "ready", model: "m", connection: { provider: "anthropic", mode: "cliproxy" } };
const TITLE = "Copy the project files?";
const FIRST = buildAnalysis({ id: "a1", projectId: "p1" });
const SECOND = buildAnalysis({ id: "a2", projectId: "p2" });

let answers: [string, boolean][] = [];
let reads: string[] = [];
let notices: Notice[] = [];
/** The projects with a file that needs a copy and no answer. */
let unanswered = new Set<string>();
let answerFails = false;
let live: RenderSetup | null = null;
let open: (analysis: Analysis) => void = () => undefined;

beforeEach(() => {
    answers = [];
    reads = [];
    notices = [];
    unanswered = new Set(["p1"]);
    answerFails = false;
    setChatStatus("idle");
    __setBootStateForTest(READY);
});

afterEach(() => {
    dialogClear();
    // A live root keeps its effects, and it would ask at each status of the next test.
    live?.renderer.destroy();
    live = null;
    setChatStatus("idle");
    __resetBootForTest();
});

const REFUSED: ClientError = { type: "http", status: 500, body: { error: "internal_error", message: "The disk is full." } };

async function mounted(): Promise<RenderSetup> {
    const [analysis, setAnalysis] = createSignal<Analysis>(FIRST);
    open = setAnalysis;
    const workspace = Object.defineProperty(buildWorkspace({ openDialog: (render) => dialogPush(render), closeDialog: () => void dialogClose() }), "analysis", {
        get: analysis,
    });
    const Host = dialogHostNode(workspace);
    function App(): JSX.Element {
        watchCopyQuestion(workspace, {
            fetch: (projectId) => {
                reads.push(projectId);
                return okAsync({ copyWarning: unanswered.has(projectId) ? "Staging copies each file." : null });
            },
            answer: (projectId, copy) => {
                answers.push([projectId, copy]);
                if (answerFails) return errAsync(REFUSED);
                unanswered.delete(projectId);
                return okAsync({ copyWarning: null });
            },
            notify: (notice) => notices.push(notice),
        });
        return <Host />;
    }
    live = await testRender(() => <App />, { width: 100, height: 30 });
    return live;
}

// The host applies the focus on a microtask, and the parser holds a lone ESC for about 20 ms.
const frameOf = (setup: RenderSetup): Promise<string> => settleFrame(setup, 35);

function endTurn(): void {
    setChatStatus("busy");
    setChatStatus("idle");
}

describe("the copy question at the open of a chat", () => {
    test("scenario: A project folder on another volume — a confirm sends `copy: true`, and the next open shows no dialog", async () => {
        const setup = await mounted();
        const frame = await frameOf(setup);
        expect(frame).toContain(TITLE);
        expect(frame).toContain("Staging copies each file.");

        setup.mockInput.pressArrow("right");
        setup.mockInput.pressEnter();
        expect(await frameOf(setup)).not.toContain(TITLE);
        expect(answers).toEqual([["p1", true]]);

        open(SECOND);
        open(FIRST);
        expect(await frameOf(setup)).not.toContain(TITLE);
        expect(notices).toEqual([]);
    });

    test("the choice `do not copy` is an answer", async () => {
        const setup = await mounted();
        await frameOf(setup);

        setup.mockInput.pressEnter();
        await frameOf(setup);

        expect(answers).toEqual([["p1", false]]);
    });

    test("esc sends no answer, a later turn does not ask again, and the next open asks again", async () => {
        const setup = await mounted();
        await frameOf(setup);

        setup.mockInput.pressEscape();
        expect(await frameOf(setup)).not.toContain(TITLE);
        endTurn();
        expect(await frameOf(setup)).not.toContain(TITLE);
        expect(answers).toEqual([]);

        open(SECOND);
        await frameOf(setup);
        open(FIRST);
        expect(await frameOf(setup)).toContain(TITLE);
    });

    test("an answer that the server does not store is an error notice, and the next turn asks again", async () => {
        answerFails = true;
        const setup = await mounted();
        await frameOf(setup);

        setup.mockInput.pressEnter();
        await frameOf(setup);
        expect(notices).toMatchObject([{ kind: "error" }]);
        expect(notices[0]?.text).toContain("The disk is full.");

        endTurn();
        expect(await frameOf(setup)).toContain(TITLE);
    });

    test("nothing asks before the server is ready", async () => {
        __resetBootForTest();
        const setup = await mounted();
        await frameOf(setup);
        expect(reads).toEqual([]);

        __setBootStateForTest(READY);
        expect(await frameOf(setup)).toContain(TITLE);
    });
});

test("scenario: A download folder on another volume — the end of a turn asks", async () => {
    unanswered.clear();
    const setup = await mounted();
    expect(await frameOf(setup)).not.toContain(TITLE);

    unanswered.add("p1");
    endTurn();

    expect(await frameOf(setup)).toContain(TITLE);
    expect(reads).toEqual(["p1", "p1"]);
});

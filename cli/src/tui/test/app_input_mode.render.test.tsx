import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { testRender } from "@opentui/solid";

import type { SendMessageResponse, ThreadSummary } from "../../api/conversation.ts";
import { DEFAULT_CLIENT_OPTS } from "../../client/api.ts";
import { present } from "../../lib/present.ts";
import { asStr256 } from "../../lib/types.ts";
import { appRenderLifecycle } from "../../test_support/app_render.ts";
import { fakeClient } from "../../test_support/fake_client.ts";
import type { Analysis } from "../../types/analysis.ts";
import { App } from "../app.tsx";
import { dialogClose } from "../components/dialog/dialog_host.tsx";
import { pushAsk, settleAsk } from "../hooks/asks.ts";
import { closeDetail, openDetail } from "../hooks/detail_pane.ts";
import { setChatStatus } from "../hooks/status.ts";

const { dir } = appRenderLifecycle("inflexa-app-input-");

const analysis: Analysis = {
    id: "analysis-input",
    createdAt: 0,
    updatedAt: 0,
    name: asStr256("input-test"),
    slug: "input-test",
    anchorId: "anchor-input",
    projectId: "p1",
};

const thread: ThreadSummary = {
    id: "thread-input",
    resourceId: analysis.id,
    threadType: "conversation",
    createdAt: "2026-12-29T10:00:00.000Z",
    updatedAt: "2026-12-29T10:00:00.000Z",
    runningTurnId: null,
    pendingAsks: 0,
    attention: null,
};
const accepted: SendMessageResponse = { messageId: "message-1", turnId: "turn-1", disposition: "started" };

/** The messages that the server got. */
let sent: unknown[] = [];
/** The approvals that the server got. */
let answered = 0;
let restore = (): void => undefined;

beforeEach(() => {
    sent = [];
    answered = 0;
    const client = fakeClient((req) => {
        if (req.method === "GET" && req.path.endsWith("/conversation")) return { status: 200, body: thread };
        if (req.method === "POST" && req.path.endsWith("/chat")) {
            sent.push(req.body);
            return { status: 200, body: accepted };
        }
        if (req.method === "POST" && req.path.includes("/asks/")) answered++;
        return { status: 404, body: { error: "not_found", message: `No route for ${req.method} ${req.path}.` } };
    });
    const spies = [
        spyOn(DEFAULT_CLIENT_OPTS, "discover").mockImplementation(() => client.opts.discover()),
        spyOn(DEFAULT_CLIENT_OPTS, "fetch").mockImplementation((url, init) => client.opts.fetch(url, init)),
    ];
    restore = () => {
        for (const spy of spies) spy.mockRestore();
    };
});
afterEach(() => {
    setChatStatus("idle");
    restore();
});

async function mountApp(width = 100) {
    const setup = await testRender(() => <App workingDir={dir()} analysis={analysis} />, { width, height: 26 });
    const screen = async (): Promise<string> => {
        for (let i = 0; i < 3; i++) {
            await Promise.sleep(20);
            await setup.renderOnce();
        }
        return setup.captureCharFrame();
    };
    const modeOf = (frame: string): string | undefined => ["INSERT", "NORMAL"].find((word) => frame.includes(word));
    /** Types a question, sends it, and starts its turn. */
    const ask = async (text: string): Promise<void> => {
        await setup.mockInput.typeText(text);
        await screen();
        // The thread binds after the mount, and the app refuses a message before that.
        for (let i = 0; i < 20 && sent.length === 0; i++) {
            setup.mockInput.pressEnter();
            await screen();
        }
        expect(sent).toHaveLength(1);
        // The turn starts on the stream, after the send.
        expect(modeOf(await screen())).toBe("NORMAL");
        setChatStatus("busy");
    };
    const click = async (label: string): Promise<void> => {
        const lines = (await screen()).split("\n");
        const y = lines.findIndex((line) => line.includes(label));
        expect(y).toBeGreaterThanOrEqual(0);
        await setup.mockMouse.click(present(lines[y]).indexOf(label), y);
    };
    return { input: setup.mockInput, screen, click, mode: async () => modeOf(await screen()), ask, destroy: () => setup.renderer.destroy() };
}

describe("a paste is never lost", () => {
    test("scenario: A paste in NORMAL goes into the composer", async () => {
        const app = await mountApp();
        try {
            await app.input.typeText("is it ");
            app.input.pressEscape();
            expect(await app.mode()).toBe("NORMAL");

            await app.input.pasteBracketedText("a real effect?");
            const frame = await app.screen();
            expect(frame).toContain("is it a real effect?");
            expect(await app.mode()).toBe("INSERT");
        } finally {
            app.destroy();
        }
    });

    test("scenario: A paste in NORMAL goes after the draft, wherever the cursor stood", async () => {
        const app = await mountApp();
        try {
            await app.input.typeText("draft");
            app.input.pressArrow("left");
            app.input.pressEscape();
            await app.screen();
            await app.input.pasteBracketedText("XYZ");
            expect(await app.screen()).toContain("draftXYZ");
        } finally {
            app.destroy();
        }
    });

    test("scenario: A paste while a detail pane hides the composer gives INSERT when the pane closes", async () => {
        const app = await mountApp();
        try {
            await app.screen();
            app.input.pressEscape();
            await app.screen();
            openDetail({ kind: "run", runId: "run-a" });
            await app.screen();
            await app.input.pasteBracketedText("kept text");
            closeDetail();
            const frame = await app.screen();
            expect(frame).toContain("kept text");
            expect(await app.mode()).toBe("INSERT");
        } finally {
            closeDetail();
            app.destroy();
        }
    });

    test("scenario: A paste while an approval holds the focus leaves the focus on the approval", async () => {
        const app = await mountApp();
        try {
            await app.ask("why?");
            pushAsk({ askId: "ask-1", title: "Run a command", command: "ls" });
            await app.screen();
            await app.input.pasteBracketedText("a");
            expect(await app.mode()).toBe("NORMAL");
            app.input.pressEnter();
            await app.screen();
            expect(answered).toBe(0);

            settleAsk("ask-1");
            expect(await app.mode()).toBe("INSERT");
        } finally {
            settleAsk("ask-1");
            app.destroy();
        }
    });

    test("scenario: An approval that came behind a detail pane keeps a paste out of the focus of the composer", async () => {
        const app = await mountApp();
        try {
            await app.ask("why?");
            openDetail({ kind: "run", runId: "run-a" });
            await app.screen();
            await app.input.pasteBracketedText("a");
            pushAsk({ askId: "ask-3", title: "Run a command", command: "ls" });
            await app.screen();
            closeDetail();
            expect(await app.mode()).toBe("NORMAL");

            settleAsk("ask-3");
            expect(await app.mode()).toBe("INSERT");
        } finally {
            settleAsk("ask-3");
            closeDetail();
            app.destroy();
        }
    });

    test.each(["a", "y", "n"])("scenario: The composer answers nothing (%#)", async (text) => {
        const app = await mountApp();
        try {
            await app.ask("why?");
            pushAsk({ askId: "ask-4", title: "Run a command", command: "ls" });
            await app.screen();
            await app.click("Type a message");
            expect(await app.mode()).toBe("INSERT");
            await app.input.pasteBracketedText(text);
            await app.screen();
            app.input.pressEnter();
            const refused = await app.screen();
            expect(answered).toBe(0);
            expect(sent).toHaveLength(1);
            expect(refused).toContain("An approval waits.");
            expect(await app.mode()).toBe("NORMAL");

            // The refused submit gave the focus to the approval, thus its key works now.
            app.input.pressKey("y");
            await app.screen();
            expect(answered).toBe(1);
        } finally {
            settleAsk("ask-4");
            app.destroy();
        }
    });

    test("scenario: A paste in INSERT goes in one time", async () => {
        const app = await mountApp();
        try {
            await app.screen();
            await app.input.pasteBracketedText("once");
            expect((await app.screen()).split("once")).toHaveLength(2);
        } finally {
            app.destroy();
        }
    });

    test("scenario: A paste into the field of a dialog stays there", async () => {
        const app = await mountApp();
        try {
            await app.screen();
            app.input.pressKey("k", { ctrl: true });
            await app.screen();
            await app.input.pasteBracketedText("zzz");
            expect(await app.screen()).toContain("zzz");
            dialogClose("cancel");
            expect(await app.screen()).not.toContain("zzz");
        } finally {
            app.destroy();
        }
    });
});

describe("the end of a turn gives the mode of the send back", () => {
    test("scenario: The answer to a question returns to INSERT", async () => {
        const app = await mountApp();
        try {
            await app.ask("why?");
            expect(await app.mode()).toBe("NORMAL");

            setChatStatus("idle");
            expect(await app.mode()).toBe("INSERT");
            await app.input.typeText("and then");
            expect(await app.screen()).toContain("and then");
        } finally {
            app.destroy();
        }
    });

    test("scenario: A person who left the composer after the send stays in NORMAL", async () => {
        const app = await mountApp();
        try {
            await app.ask("why?");
            await app.screen();
            await app.input.typeText("i");
            expect(await app.mode()).toBe("INSERT");
            app.input.pressEscape();
            expect(await app.mode()).toBe("NORMAL");

            setChatStatus("idle");
            expect(await app.mode()).toBe("NORMAL");
        } finally {
            app.destroy();
        }
    });

    test("scenario: A turn that the person did not start moves no focus", async () => {
        const app = await mountApp();
        try {
            await app.screen();
            app.input.pressEscape();
            await app.screen();
            setChatStatus("busy");
            await app.screen();
            setChatStatus("idle");
            expect(await app.mode()).toBe("NORMAL");
        } finally {
            app.destroy();
        }
    });

    test("scenario: A turn that ends below a dialog returns to INSERT when the dialog closes", async () => {
        const app = await mountApp();
        try {
            await app.ask("why?");
            await app.screen();
            app.input.pressKey("k", { ctrl: true });
            await app.screen();
            setChatStatus("idle");
            expect(await app.mode()).toBe("NORMAL");
            dialogClose("cancel");
            expect(await app.mode()).toBe("INSERT");
        } finally {
            app.destroy();
        }
    });

    test("scenario: A turn that ends while the person reads a detail pane leaves the focus there until the pane closes", async () => {
        // Wide, thus the pane stands beside the chat.
        const app = await mountApp(200);
        try {
            await app.ask("why?");
            await app.screen();
            openDetail({ kind: "run", runId: "run-a" });
            await app.screen();
            setChatStatus("idle");
            expect(await app.mode()).toBe("NORMAL");
            app.input.pressKey("k", { ctrl: true });
            await app.screen();
            dialogClose("cancel");
            expect(await app.mode()).toBe("NORMAL");

            closeDetail();
            expect(await app.mode()).toBe("INSERT");
        } finally {
            closeDetail();
            app.destroy();
        }
    });

    test("scenario: A turn that starts at once after the end of the last one keeps NORMAL", async () => {
        const app = await mountApp();
        try {
            await app.ask("why?");
            await app.screen();
            setChatStatus("idle");
            setChatStatus("busy");
            expect(await app.mode()).toBe("NORMAL");
        } finally {
            app.destroy();
        }
    });

    test("scenario: An approval that is open at the end of a turn keeps the focus", async () => {
        const app = await mountApp();
        try {
            await app.ask("why?");
            pushAsk({ askId: "ask-2", title: "Run a command", command: "ls" });
            await app.screen();
            setChatStatus("idle");
            expect(await app.mode()).toBe("NORMAL");
        } finally {
            settleAsk("ask-2");
            app.destroy();
        }
    });
});

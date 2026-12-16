/**
 * The tools of a parent agent for its agent instances: `start_agent` starts a new instance of a role, and
 * `send_to_agent` sends one message to an instance by its handle. Each call runs the turn of the instance as its child,
 * thus the end of the call is the report of the instance. Each role gives how its agent starts and runs a turn.
 */

import { err, ok, type Result } from "neverthrow";
import { z } from "zod";

import { callInstance, type AgentInstances, type SendReply } from "../agents/instances.js";
import type { CallLock } from "../loop/call-lock.js";
import type { AgentInstance, InstanceKind, StartableKind } from "../state/agent-instances.js";
import type { Querier } from "../state/db.js";
import { defineTool, type Tool, type ToolContext, type ToolError } from "./define-tool.js";
import type { AgentSession } from "../auth/types.js";

/** What a parent gives a new agent: the brief, and for a planner the request of the user in the words of the user. */
export type AgentStart = { readonly brief: string; readonly request?: string };

/** How the agent of a kind starts and runs one turn. */
export type AgentRole = {
    readonly kind: InstanceKind;
    /** False for a role whose agent each launch starts, for example the run agent. `start_agent` cannot start it. Absent: true. */
    readonly startable?: boolean;
    /** What the agent does, for the description of `start_agent`. */
    readonly purpose: string;
    /** The refusal of a start that lacks a field that the role needs, or `undefined`. */
    readonly refuseStart?: (start: AgentStart) => string | undefined;
    /** The first message of a new instance, as its thread stores it. */
    readonly firstMessage: (start: AgentStart) => string;
    /** The agent with no instance: a turn that started before the instances, or a call outside a thread. */
    readonly direct: (start: AgentStart, ctx: ToolContext) => Promise<unknown>;
    /** One turn of an instance. `start` is present on the first turn only. */
    readonly turn: (instance: AgentInstance, start: AgentStart | undefined, ctx: ToolContext) => Promise<unknown>;
};

export type AgentToolsDeps = {
    readonly roles: readonly AgentRole[];
    /** The instances of the threads and the pool of their rows. Absent: a start runs the agent in the call, and `send_to_agent` is absent. */
    readonly instances?: {
        readonly instances: AgentInstances;
        readonly pool: Querier;
        /** Why a message of the session cannot reach the run agent of a run, or `undefined` when it can. */
        readonly admitToRun?: (session: AgentSession, runId: string) => Promise<string | undefined>;
    };
    /** The order of the calls of one reply that start a child. One lock serves both tools. */
    readonly order: CallLock;
};

/** The result of a call whose message started no turn: the answer of an ask, a message that the running turn takes, or a refusal. */
function resultOfReply(reply: SendReply): Result<unknown, ToolError> {
    switch (reply.kind) {
        case "answer_sent":
        case "queued":
            return ok({ event: reply.kind, message: reply.message });
        case "refused":
            return err({ error: reply.error, retryable: false });
        default: {
            const exhaustive: never = reply;
            throw new Error(`unknown reply: ${JSON.stringify(exhaustive)}`);
        }
    }
}

const describeRoles = (roles: readonly AgentRole[]): string => roles.map((role) => `\`${role.kind}\`: ${role.purpose}`).join(" ");

// The check names each member of the closed union of the startable kinds, thus a kind that it passes is one.
function isStartable(kind: InstanceKind): kind is StartableKind {
    return kind === "planner" || kind === "analogy";
}

/** `start_agent` and, with instances, `send_to_agent`. */
export function createAgentTools(deps: AgentToolsDeps): Tool[] {
    const byKind = new Map<InstanceKind, AgentRole>(deps.roles.map((role) => [role.kind, role]));
    const startable = deps.roles.flatMap((role) => (role.startable !== false && isStartable(role.kind) ? [{ role, kind: role.kind }] : []));
    const startableByKind = new Map<StartableKind, AgentRole>(startable.map(({ role, kind }) => [kind, role]));
    const [first, ...rest] = startable.map(({ kind }) => kind);
    if (first === undefined) return [];
    const target = deps.instances;

    const startAgent = defineTool({
        id: "start_agent",
        concurrent: true,
        description:
            `Start a new agent for a task, and give it a brief. ${describeRoles(startable.map(({ role }) => role))} ` +
            "The agent works in the background, and its report comes as a notification. The result names its handle, for example planner-2. " +
            "An agent keeps its context: send a change of its task, or the answer to its question, with send_to_agent to its handle.",
        inputSchema: z.object({
            role: z.enum([first, ...rest], { error: "Unknown role. Each role of start_agent is listed in its description." }),
            brief: z
                .string()
                .min(1)
                .describe(
                    "The task of the agent, complete in itself: what to do, the facts that the user told you and that no record holds, the results that it builds on, and the constraints of the user. " +
                        "Do not restate the data profile, the file names, or the dimensions: the agent reads the records itself, and a copy can contradict them.",
                ),
            request: z
                .string()
                .min(1)
                .optional()
                .describe("Planner only: the request of the user in the words of the user, with each deliverable and its format. The plan stores it."),
        }),
        view: { input: (input) => input, error: true },
        describeCall: ({ role, brief }) => `${role}: ${brief}`,
        startsWorkflow: true,
        execute: async (input, ctx): Promise<Result<unknown, ToolError>> => {
            const role = startableByKind.get(input.role);
            if (role === undefined) return err({ error: `No agent has the role ${input.role}.`, retryable: false });
            const start: AgentStart = { brief: input.brief, request: input.request };
            const refused = role.refuseStart?.(start);
            if (refused !== undefined) return err({ error: refused, retryable: false });
            const called = await callInstance({
                order: deps.order,
                target,
                ctx,
                address: { start: input.role },
                text: () => role.firstMessage(start),
                direct: () => role.direct(start, ctx),
                instance: (instance, instanceCtx) => role.turn(instance, start, instanceCtx),
            });
            return "result" in called ? ok(called.result) : resultOfReply(called.reply);
        },
    });
    if (target === undefined) return [startAgent];

    const sendToAgent = defineTool({
        id: "send_to_agent",
        concurrent: true,
        description:
            "Send one message to an agent of this conversation by its handle: a change of its task, or the answer to its question. " +
            "The message goes into the inbox of the agent. An agent that asks gets it as the answer and continues. An agent that works takes it at its next step. " +
            "An idle agent starts its next turn with its context. Each report comes as a notification.",
        inputSchema: z.object({
            to: z.string().min(1).describe("The handle of the agent, for example planner-2."),
            message: z.string().min(1).describe("The message, complete in itself."),
        }),
        view: { input: (input) => input, error: true },
        describeCall: ({ to, message }) => `${to}: ${message}`,
        startsWorkflow: true,
        execute: async (input, ctx): Promise<Result<unknown, ToolError>> => {
            const called = await callInstance({
                order: deps.order,
                target,
                ctx,
                address: { to: input.to },
                text: () => input.message,
                direct: () => Promise.reject(new Error("A message to an agent needs the instances of a thread.")),
                instance: (instance, instanceCtx) => {
                    const role = byKind.get(instance.kind);
                    if (role === undefined) return Promise.reject(new Error(`The ${instance.handle} has a role that this agent cannot run.`));
                    return role.turn(instance, undefined, instanceCtx);
                },
            });
            return "result" in called ? ok(called.result) : resultOfReply(called.reply);
        },
    });
    return [startAgent, sendToAgent];
}

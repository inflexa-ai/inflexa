import { MAX_REFERENCE_ID_CHARS } from "@inflexa-ai/harness/contracts/turn-references.js";
import { isItemPath } from "@inflexa-ai/harness/state/file-rows.js";
import { Hono, type Context } from "hono";
import { err, ok, type Result } from "neverthrow";
import { z } from "zod";

import type { EvidencePinList, EvidencePinView, PinEvidenceRequest } from "../../api/evidence_pins.ts";
import { addEvidencePin, deleteEvidencePin, EVIDENCE_PIN_LIMIT } from "../../db/primary_mutation.ts";
import { findProjectByRef, listEvidencePins } from "../../db/primary_query.ts";
import type { EvidencePin } from "../../types/evidence_pin.ts";
import type { ProjectId } from "../../types/project.ts";
import { apiError, internalError, readBody, type ServerEnv } from "../http.ts";

const pinBody = z.discriminatedUnion("kind", [
    z.object({
        analysisId: z.string(),
        kind: z.literal("finding"),
        evidenceId: z.string().refine(isFindingId, `The id of a finding must have 1 to ${MAX_REFERENCE_ID_CHARS} characters, and no control character.`),
    }),
    z.object({
        analysisId: z.string(),
        kind: z.literal("file"),
        evidenceId: z.string().refine(isItemPath, "The id of a file must be its canonical path in the workspace folder of the analysis."),
    }),
]) satisfies z.ZodType<PinEvidenceRequest>;

/** The routes under `/api/v1/projects/:projectId/evidence-pins`. They need no runtime. */
export function evidencePinRoutes(): Hono<ServerEnv> {
    const routes = new Hono<ServerEnv>();

    routes.get("/", (c) => {
        const project = projectIdOf(c);
        if (project.isErr()) return project.error;
        return listEvidencePins(project.value).match(
            (pins) => c.json<EvidencePinList>({ pins: pins.map(toView) }),
            (e) => internalError(c, e, "list the pins of the project"),
        );
    });

    routes.post("/", async (c) => {
        const project = projectIdOf(c);
        if (project.isErr()) return project.error;
        const body = await readBody(c, pinBody);
        if (body.isErr()) return body.error;
        const added = addEvidencePin({ ...body.value, projectId: project.value });
        if (added.isErr()) return internalError(c, added.error, "pin the evidence");
        const outcome = added.value;
        switch (outcome.type) {
            case "added":
                return c.json(toView(outcome.pin), 201);
            case "existing":
                return c.json(toView(outcome.pin));
            case "analysis_not_in_project":
                return apiError(c, "not_found", "The project has no such analysis.");
            case "limit_reached":
                return apiError(c, "conflict", `The project already has ${EVIDENCE_PIN_LIMIT} pins. Remove one first.`, { reason: "pin_limit_reached" });
            default: {
                const exhaustive: never = outcome;
                throw new Error(`unhandled pin outcome: ${JSON.stringify(exhaustive)}`);
            }
        }
    });

    routes.delete("/:pinId", (c) => {
        const project = projectIdOf(c);
        if (project.isErr()) return project.error;
        return deleteEvidencePin(project.value, c.req.param("pinId")).match(
            () => c.body(null, 204),
            (e) => internalError(c, e, "remove the pin"),
        );
    });

    return routes;
}

/** The id of the project that the path names, or the response to send. */
export function projectIdOf<R>(c: Context<ServerEnv<R>>): Result<ProjectId, Response> {
    const project = findProjectByRef(c.req.param("projectId") ?? "");
    if (project.isErr()) return err(internalError(c, project.error, "read the project"));
    return project.value === null ? err(apiError(c, "not_found", "Project not found.")) : ok(project.value.id);
}

function isFindingId(id: string): boolean {
    // oxlint-disable-next-line eslint-js/no-restricted-syntax -- no builtin tests the control characters of Unicode
    return id.length >= 1 && id.length <= MAX_REFERENCE_ID_CHARS && !/\p{Cc}/u.test(id);
}

function toView(pin: EvidencePin): EvidencePinView {
    return {
        id: pin.id,
        analysisId: pin.analysisId,
        kind: pin.kind,
        evidenceId: pin.evidenceId,
        pinnedAt: new Date(pin.createdAt).toISOString(),
    };
}

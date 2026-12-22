/**
 * The report view of a document of a session, with the evidence that the session pins.
 *
 * The preview, the look, the record, and the read of a host each build the view here. Thus the picture that the agent
 * looks at, the version that it records, and the report that a person reads come from one build.
 */

import type { AgentSession } from "../../auth/types.js";
import type { ReportDocument } from "../../contracts/report-blocks.js";
import type { ReportView, ReportViewChart } from "../../contracts/report-view.js";
import { computeSha256 } from "../../lib/fs-helpers.js";
import { describeFsError } from "../../lib/fs-result.js";
import type { Logger } from "../../lib/logger.js";
import type { ReferenceResolver, ReportResolverScope, ReportSnapshot } from "../../report-model/reference-resolver.js";
import { resolveDocumentReferences, type ResolutionFailure } from "../../report-model/validate.js";
import { buildReportView, type FigureRead, type ViewFigure } from "../../report-render/build-view.js";
import { figureMediaType } from "../../report-render/figure-image.js";
import type { RenderProblem } from "../../report-render/types.js";
import { bridgeValues, collectResolutions, type BridgeMismatch } from "../../report-render/value-bridge.js";
import type { DerivationRecord } from "../../state/report-session-state.js";
import type { ReadAccess } from "../../workspace/read-access.js";

export type SessionViewDeps = {
    /** Absent when the composition binds no realization. No view builds then. */
    readonly makeResolver?: (scope: ReportResolverScope) => Promise<ReferenceResolver>;
    /** Each figure is read through it, with the session of the call. */
    readonly readAccess: ReadAccess;
    readonly logger: Logger;
};

export type SessionViewInput = {
    readonly analysisId: string;
    readonly session: AgentSession;
    readonly document: ReportDocument;
    readonly snapshot: ReportSnapshot;
    readonly derivations: readonly DerivationRecord[];
};

/** The reason that a document gives no view. `unresolved-references` and `render-problems` name each block to repair. */
export type SessionViewFailure =
    | { outcome: "resolver-unavailable" }
    | { outcome: "root-unresolvable"; detail: string }
    | { outcome: "unresolved-references"; unresolved: ResolutionFailure[] }
    | { outcome: "bridge-mismatch"; mismatches: BridgeMismatch[] }
    | { outcome: "render-problems"; problems: RenderProblem[] };

export type SessionViewResult = { outcome: "built"; view: ReportView } | SessionViewFailure;

export async function buildSessionView(deps: SessionViewDeps, input: SessionViewInput): Promise<SessionViewResult> {
    const { analysisId, session, document, snapshot, derivations } = input;
    if (deps.makeResolver === undefined) return { outcome: "resolver-unavailable" };
    let resolver: ReferenceResolver;
    try {
        resolver = await deps.makeResolver({ analysisId, identity: session.identity, auth: session.auth, session });
    } catch (cause) {
        deps.logger.warn("the workspace root did not resolve", { analysisId, ...deps.logger.errorFields(cause) });
        return { outcome: "root-unresolvable", detail: "the workspace root did not resolve" };
    }
    const { resolvedByBlock, resolvedBySlot, failures } = await resolveDocumentReferences(document.sections, snapshot, resolver);
    if (failures.length > 0) return { outcome: "unresolved-references", unresolved: failures };
    const values = bridgeValues(collectResolutions(document.sections, resolvedByBlock, resolvedBySlot));
    if (values.isErr()) return { outcome: "bridge-mismatch", mismatches: values.error };
    const built = await buildReportView({
        document,
        values: values.value,
        citationRecords: snapshot.citationRecords,
        derivations,
        stepNames: snapshot.stepNames,
        readFigure: (figure, maxBytes) => readFigure(deps.readAccess, session, figure, maxBytes),
    });
    return built.isErr() ? { outcome: "render-problems", problems: built.error } : { outcome: "built", view: built.value };
}

async function readFigure(readAccess: ReadAccess, session: AgentSession, { path, hash }: ViewFigure, maxBytes: number): Promise<FigureRead> {
    const mediaType = figureMediaType(path);
    if (mediaType === undefined) {
        return { outcome: "unreadable", detail: `A report shows a PNG, a JPEG, a GIF, a WebP, or an SVG, and ${path} is none of them.` };
    }
    const read = await readAccess.open(session, path, { kind: "file" }, async ({ handle, stats }): Promise<FigureRead> => {
        if (stats.size > maxBytes) return { outcome: "too-large", bytes: stats.size };
        const bytes = new Uint8Array(stats.size);
        const { bytesRead } = await handle.read(bytes, 0, stats.size, 0);
        const image = bytes.subarray(0, bytesRead);
        // The resolver hashed an earlier open of the path, thus only this hash proves the bytes that the view keeps.
        if (computeSha256(image) !== hash) return { outcome: "unreadable", detail: `${path} changed after the report pinned it.` };
        return { outcome: "read", mediaType, bytes: image };
    });
    if (read.isErr()) return { outcome: "unreadable", detail: `${path} did not read: ${describeFsError(read.error)}` };
    switch (read.value.kind) {
        case "ok":
            return read.value.value;
        case "out_of_scope":
            return { outcome: "unreadable", detail: `${path} is outside the files that this session reads.` };
        default:
            return { outcome: "unreadable", detail: `${path} is not a readable file.` };
    }
}

/** The hash of what a chart draws. A look stamps it, and the record compares it. */
export function chartHash(chart: ReportViewChart): string {
    return computeSha256(new TextEncoder().encode(JSON.stringify(chart)));
}

/** The charts whose value is not the value that the last look at them showed. */
export function unseenCharts(view: ReportView, seenCharts: Readonly<Record<string, string>>): string[] {
    return Object.entries(view.values).flatMap(([blockId, value]) =>
        value.type === "chart" && !(Object.hasOwn(seenCharts, blockId) && seenCharts[blockId] === chartHash(value)) ? [blockId] : [],
    );
}

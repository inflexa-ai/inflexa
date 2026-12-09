/**
 * Span policy of the harness TracerProvider: which DBOS traces are recorded,
 * which spans reach the exporter, and the names the exported spans carry.
 *
 * DBOS names a workflow span after the registered workflow and a step span
 * after the step function, and it runs each body under its span, so every
 * child (a step, a patched fetch, a pg query) sits under the workflow span.
 * Four shapes of that output are noise in a trace store, and each is stopped
 * in the process, before export, rather than in a collector downstream. The
 * decisions live where the workflows and steps are written; this module holds
 * the mechanism only:
 *
 * - A module that registers a housekeeping workflow declares it untraced with
 *   `untracedWorkflow(name)` next to its registration. The sampler drops a
 *   root span that carries such a name at creation, and `ParentBased`
 *   sampling carries the decision to every child.
 * - A replayed step re-emits its span with `cached=true`, which DBOS sets
 *   after the span has started. A sampler cannot see that, so
 *   `DbosSpanProcessor` drops the span at `onEnd`.
 * - A step whose DBOS name embeds an id calls `stableSpan` as the first
 *   statement of its body. The helper renames the active DBOS span to the
 *   stable prefix and puts the id in an `inflexa.*` attribute. The DBOS step
 *   name itself is untouched: DBOS compares it against the recorded name on
 *   replay and throws `DBOSUnexpectedStepError` on a mismatch, so a rename
 *   would break every workflow in flight across a deploy.
 * - A step whose span only repeats the spans under it runs inside
 *   `passThroughSpan(name, ...)`. `HarnessTracerProvider` gives that span as
 *   a pass-through: it records nothing, and each child attaches to the span
 *   that was active when the step started. `passThroughTracer` applies the
 *   same mechanism to a tracer that a library takes as an option.
 *
 * A pass-through is the only way to omit a span in the middle of a tree. The
 * SDK fixes the parent of a child when the child starts, so a processor that
 * drops the span at `onEnd` leaves its children with a parent that was never
 * exported. A sampler is no better: `ParentBased` sampling gives the children
 * the same decision, and they are not recorded either.
 */

import {
    context,
    createContextKey,
    propagation,
    trace,
    type Attributes,
    type Context,
    type Span as ApiSpan,
    type SpanOptions,
    type Tracer,
    type TracerOptions,
} from "@opentelemetry/api";
import { suppressTracing } from "@opentelemetry/core";
import {
    ParentBasedSampler,
    SamplingDecision,
    type ReadableSpan,
    type Sampler,
    type SamplingResult,
    type Span,
    type SpanProcessor,
} from "@opentelemetry/sdk-trace-base";
import { NodeTracerProvider } from "@opentelemetry/sdk-trace-node";

/**
 * Names of the DBOS workflows whose traces are not recorded. A registering
 * module adds its own name at registration, which runs at boot inside
 * `assembleCoreRuntime`, before `DBOS.launch` starts the first workflow. The
 * sampler reads the set on every root span, so the set is complete before it
 * is consulted, and a name added later applies from the next root span on.
 */
const untracedWorkflowNames = new Set<string>();

/**
 * Declare a registered DBOS workflow untraced: no root span for it is
 * recorded, and no child span under it. Call it next to the
 * `DBOS.registerWorkflow` that gives the workflow the same name.
 */
export function untracedWorkflow(name: string): void {
    untracedWorkflowNames.add(name);
}

/** Root decision only: `NOT_RECORD` for an untraced workflow, `RECORD_AND_SAMPLED` for every other root. */
class UntracedWorkflowRootSampler implements Sampler {
    shouldSample(_context: Context, _traceId: string, spanName: string): SamplingResult {
        return {
            decision: untracedWorkflowNames.has(spanName) ? SamplingDecision.NOT_RECORD : SamplingDecision.RECORD_AND_SAMPLED,
        };
    }

    toString(): string {
        return "UntracedWorkflowRootSampler";
    }
}

/**
 * The sampler of the harness TracerProvider. A root span named after an
 * untraced workflow is not recorded; every other root is. A span with a parent
 * takes the parent's decision (the standard `ParentBased` behaviour), so a DBOS
 * step, a fetch, or a pg span under a dropped root is dropped with it, and a
 * remote parent (an inbound `traceparent`) is honoured as usual.
 */
export function createHarnessSampler(): Sampler {
    return new ParentBasedSampler({ root: new UntracedWorkflowRootSampler() });
}

/** The plan step id a `compose-step-seed` step carries. */
export const ATTR_INFLEXA_STEP_ID = "inflexa.step_id";
/** The exec id (`${workflowId}:${functionId}`) of a sandbox exec step. */
export const ATTR_INFLEXA_EXEC_ID = "inflexa.exec_id";
/** The machine of a sandbox exec step. */
export const ATTR_INFLEXA_SANDBOX_ID = "inflexa.sandbox_id";
/** The OpenTelemetry attribute that names the class of the error of an operation that failed. */
export const ATTR_ERROR_TYPE = "error.type";

/**
 * Record on the active span that its operation failed with `errorType`, as the attribute `error.type` and as an event
 * `failure`. Use it in a step body that returns a failure as its value. DBOS sets the status of a step span to `OK`
 * when the body returns, and the SDK lets `OK` replace `ERROR`, thus the status of such a step cannot show the failure.
 */
export function recordSpanFailure(errorType: string, attributes: Attributes = {}): void {
    const span = trace.getActiveSpan();
    if (span === undefined || !span.isRecording()) return;
    const recorded = { ...attributes, [ATTR_ERROR_TYPE]: errorType };
    span.setAttributes(recorded);
    span.addEvent("failure", recorded);
}

/**
 * Rename the DBOS span of the step that is running to `name` and put its id
 * in `attributes`. Call it as the first statement of a step body whose DBOS
 * name embeds an id, with that DBOS name as `dbosName`.
 *
 * DBOS runs the body under its span, so with tracing on the active span is
 * the step span. With tracing off DBOS opens no span, and the active span, if
 * there is one, belongs to whoever started the workflow or the chat turn. The
 * helper therefore renames a span only when its name is `dbosName`, and it
 * leaves a missing or non-recording span alone.
 */
export function stableSpan(dbosName: string, name: string, attributes: Attributes): void {
    const span = trace.getActiveSpan();
    if (span === undefined || !span.isRecording()) return;
    // The API `Span` has no name accessor; the SDK span the provider hands out does.
    if (!("name" in span) || span.name !== dbosName) return;
    span.updateName(name);
    span.setAttributes(attributes);
}

/**
 * Send a request to sandbox-server with the active trace context in its
 * headers and with tracing suppressed, so the host's HTTP instrumentation
 * writes no client span. Sandbox-server records no spans, and the step span
 * around the call already covers it.
 */
export function untracedFetch(
    fetchImpl: typeof fetch,
    url: string,
    init: Omit<RequestInit, "headers"> & { headers?: Record<string, string> },
): Promise<Response> {
    const active = context.active();
    const headers: Record<string, string> = { ...init.headers };
    propagation.inject(active, headers);
    return context.with(suppressTracing(active), () => fetchImpl(url, { ...init, headers }));
}

/**
 * Decides whether the span that `startSpan` is about to start passes through.
 * `context` is the parent context of that span.
 */
export type PassThroughRule = (name: string, options: SpanOptions, context: Context) => boolean;

/**
 * Wrap `tracer` so that a span that `passesThrough` selects is not written.
 * In its place the tracer gives `trace.wrapSpanContext` of the parent span
 * context. That span records nothing, and a span started under it becomes a
 * child of the parent. A span with no valid parent, or a span that asks to be
 * a root, starts as usual, because a pass-through there would make each child
 * a root of its own trace.
 */
export function passThroughTracer(tracer: Tracer, passesThrough: PassThroughRule): Tracer {
    return new PassThroughTracer(tracer, passesThrough);
}

/** Run `fn(span)` under `contextWithSpan`, so the callback's own result type survives the context switch. */
function runWithSpan<T>(contextWithSpan: Context, span: ApiSpan, fn: (span: ApiSpan) => T): T {
    return context.with(contextWithSpan, () => fn(span));
}

class PassThroughTracer implements Tracer {
    constructor(
        private readonly inner: Tracer,
        private readonly passesThrough: PassThroughRule,
    ) {}

    startSpan(name: string, options: SpanOptions = {}, parentContext: Context = context.active()): ApiSpan {
        const parent = options.root === true ? undefined : trace.getSpanContext(parentContext);
        if (parent !== undefined && trace.isSpanContextValid(parent) && this.passesThrough(name, options, parentContext)) {
            return trace.wrapSpanContext(parent);
        }
        return this.inner.startSpan(name, options, parentContext);
    }

    startActiveSpan<F extends (span: ApiSpan) => unknown>(name: string, fn: F): ReturnType<F>;
    startActiveSpan<F extends (span: ApiSpan) => unknown>(name: string, options: SpanOptions, fn: F): ReturnType<F>;
    startActiveSpan<F extends (span: ApiSpan) => unknown>(name: string, options: SpanOptions, parentContext: Context, fn: F): ReturnType<F>;
    // The inner tracer cannot take this call: its own `startActiveSpan` calls its own `startSpan`, past the rule.
    startActiveSpan<F extends (span: ApiSpan) => unknown>(name: string, ...rest: [F] | [SpanOptions, F] | [SpanOptions, Context | undefined, F]): unknown {
        const parentContext = rest.length === 3 ? (rest[1] ?? context.active()) : context.active();
        const options: SpanOptions = rest.length === 1 ? {} : rest[0];
        const fn: F = rest.length === 3 ? rest[2] : rest.length === 2 ? rest[1] : rest[0];
        const span = this.startSpan(name, options, parentContext);
        return runWithSpan(trace.setSpan(parentContext, span), span, fn);
    }
}

/** The name of the span that the enclosing `passThroughSpan` declared. */
const PASS_THROUGH_SPAN_NAME = createContextKey("inflexa.pass_through_span_name");

/**
 * Run `fn` so that a span named `name` that starts inside it is a
 * pass-through: `HarnessTracerProvider` writes no span for it, and the
 * children of that span attach to the span that is active now. Wrap the call
 * that starts the span, for example a `DBOS.runStep` with the step name
 * `name`. A span with a different name starts as usual.
 */
export function passThroughSpan<T>(name: string, fn: () => T): T {
    return context.with(context.active().setValue(PASS_THROUGH_SPAN_NAME, name), fn);
}

const declaredPassThrough: PassThroughRule = (name, _options, parentContext) => parentContext.getValue(PASS_THROUGH_SPAN_NAME) === name;

/**
 * The TracerProvider of the harness. Each tracer that it gives obeys
 * `passThroughSpan`. The API keeps the first provider that is registered, and
 * DBOS asks the API for its tracer at each span, so the rule applies to the
 * DBOS step spans only because this provider is the registered one.
 */
export class HarnessTracerProvider extends NodeTracerProvider {
    private readonly passThroughTracers = new WeakMap<Tracer, Tracer>();

    override getTracer(name: string, version?: string, options?: TracerOptions): Tracer {
        const tracer = super.getTracer(name, version, options);
        let wrapped = this.passThroughTracers.get(tracer);
        if (wrapped === undefined) {
            wrapped = passThroughTracer(tracer, declaredPassThrough);
            this.passThroughTracers.set(tracer, wrapped);
        }
        return wrapped;
    }
}

/**
 * Sits in front of the exporting processor and forwards every span except a
 * replayed one (`cached=true`), which it drops at `onEnd`.
 */
export class DbosSpanProcessor implements SpanProcessor {
    constructor(private readonly next: SpanProcessor) {}

    onStart(span: Span, parentContext: Context): void {
        this.next.onStart(span, parentContext);
    }

    onEnding(span: Span): void {
        this.next.onEnding?.(span);
    }

    onEnd(span: ReadableSpan): void {
        if (span.attributes.cached === true) return;
        this.next.onEnd(span);
    }

    forceFlush(): Promise<void> {
        return this.next.forceFlush();
    }

    shutdown(): Promise<void> {
        return this.next.shutdown();
    }
}

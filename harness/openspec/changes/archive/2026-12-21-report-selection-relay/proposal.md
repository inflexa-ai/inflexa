# Proposal

## Why

A report page runs in a frame, and the frame and its host can have different origins. The host wants to offer a chat action on the text that a person selects in the page, but it cannot read a selection across the frame boundary. The page must tell the host what the person selected, and it must tell only the host that the embedder configured.

## What Changes

- A wire contract `contracts/report-selection.ts`: the message type, its version, the block kind, the originating block id, the quoted text, a `truncated` flag, and the bounds. It imports only `zod`, thus a browser host validates with the same schema.
- `renderReportPage` takes an optional `hostOrigin`. With an origin, the page carries one small script that posts each non-empty text selection to `window.parent` with that origin as the target origin. Without an origin, the page holds no such script and is byte-identical to the page of today.
- The schema `ReportHostOriginSchema` turns the configured text into a branded, checked origin (scheme `http` or `https`, no path, no wildcard). An embedder gives the checked origin to `assembleCoreRuntime` as `reportHostOrigin`, and the preview tool passes it to the render.
- The quoted text is cut at a fixed bound. A cut sets `truncated`.

## Capabilities

### New Capabilities

- `report-selection-relay`: the message that a report page sends its host for a text selection, the origin rule, and the bound.

### Modified Capabilities

None. The render stays pure and deterministic: the origin is one more input.

## Impact

- `harness/src/contracts/report-selection.ts` (new), `harness/src/report-render/render.ts`, `harness/src/report-render/page.ts`, `harness/src/report-render/views/page-view.tsx`, the preview tool, the report-session agent deps, `assembleCoreRuntime` deps, and `src/index.ts`.
- Additive. An embedder that configures no origin gets the same page.
- A managed embedder must pass its host origin to see the message. The consumer is the report view of the host app.

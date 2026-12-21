# Design

## Context

The preview tool renders a report page once, and it stages the page as static HTML under `report-sessions/{threadId}/`. A host serves that file in a frame. Thus the page cannot learn its host origin from a trusted source at view time: a query parameter or the referrer names whatever origin frames the page. Each block marks its top elements with `data-block="<id>"` (`views/block-mark.ts`). A text block has no container, thus each paragraph carries the mark.

## Goals / Non-Goals

**Goals:**
- One message shape, owned by the harness, that a host validates with the published schema.
- The origin is configuration of the embedder, and it reaches the page at render time.

**Non-Goals:**
- A message when the selection clears, a position of the selection, or a click on a figure without a text selection.
- A message from the host to the page.
- The wiring of the origin in a host (the CLI, the managed host) and the receiver in the host app. The managed host and the host app take the contract in their own changes.

## Decisions

- **The origin is a render input.** `renderReportPage` takes `hostOrigin`, the preview tool takes it from its deps, and `assembleCoreRuntime` takes `reportHostOrigin`. The render stays a pure function of its inputs. Alternative: the serving host injects the origin at serve time. Rejected: each host then owns a copy of the rule, and the stored page differs from the served page.
- **A checked origin type.** `ReportHostOriginSchema` (zod, branded `ReportHostOrigin`) checks the text of the embedder. The check is `new URL(text).origin === text` with an `http:` or `https:` scheme, thus a path, a trailing slash, credentials, `*`, and `null` fail. The brand makes an unchecked string unrepresentable at the render, and the module stays browser-safe.
- **Absent origin, no script.** The skeleton writes the script only when the render has an origin, as it does for the grid and the lineage scripts. Thus an embedder that configures nothing gets the same bytes as before.
- **The block kind rides a map in the script.** The render collects the kind of each block id into the script arguments, serialized through `scriptJson`, because a block id is free text. Alternative: a second attribute on each mark. Rejected: it changes the bytes of every page and every view.
- **The trigger is `pointerup` and `keyup`.** `selectionchange` fires on each step of a drag. The two events fire once at the end of a mouse and a keyboard selection. No timer, thus no clock.
- **The bound and `truncated`.** A silent cut gives the host a quote that looks whole. The flag costs one boolean.

## Risks / Trade-offs

- [A sandboxed page has an opaque origin, thus the host sees `event.origin === "null"`, and any other opaque document in the same frame posts the same way] → The host accepts a message only from the origin that serves the page and from the window of its frame. A host that serves the page with an opaque origin cannot authenticate the message, and it must not accept it. The schema module states this.
- [A long `id` of a block] → The render leaves a block with an id above the bound out of the map, thus that block sends no message and the schema bound holds.
- [The HTML parser normalizes a CR and a NUL in an attribute, and the UTF-8 write replaces a lone surrogate] → The relay names only a block whose id is printable ASCII (U+0020 to U+007E). Such an id reads back unchanged, and an id with any other character reads back with a character outside that range. Thus the lookup is a plain map, and a block with a different id sends nothing.
- [A selection of more than one range] → It has one quote and many blocks, thus the page sends nothing.
- [One content origin serves each report session, and the frame of a host can navigate to a different session] → Each message carries `reportId`, the report session of the page. The host accepts a message only for the session that it opened.
- [An unchecked origin from a JavaScript caller or a cast] → The relay checks the origin with the schema again, and it throws for a value that fails.
- [A host keeps a popup after the person clears the selection in the frame] → The host closes the popup on its own controls. A clear message is a later change if a host needs it.

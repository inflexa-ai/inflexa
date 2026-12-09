# Design

## Context

`installBundle` (`src/modules/license/bundle.ts`) streams the archive and counts the bytes only for `maxBytes`. The bundle offer of Nexus has no size, thus only the `Content-Length` of the bucket can give the total. `src/lib/download.ts` has the `DownloadProgress` event type and `declaredContentLength`, which reads a total that the runtime does not change.

## Goals / Non-Goals

**Goals:**

- The license state gives the progress of the bundle download, and gives none when no download runs.
- The page shows the progress and the two choices with plain HTML and CSS.

**Non-Goals:**

- A change to the license rules or to the calls to Nexus.
- A move of `installBundle` to `downloadToFile`. That function follows redirects, has no byte limit, and hashes the file after the write. The bundle download refuses redirects and stops at `maxBytes`.

## Decisions

- `installBundle` takes an optional `onProgress` of the type `DownloadProgress`. It gives each event through `reportProgress`, the same as `downloadToFile`, thus an observer that throws does not stop the download. The total comes from `declaredContentLength`. Thus the bundle code uses the shared type and the shared header rule, and it copies neither.
- The wire shape is `{ state: "checking"; download?: { bytes: number; totalBytes: number | null } }`. The field is absent when no download runs. `totalBytes` is `null` when the bucket declared no usable length.
- A `bytes` event gives the length of one chunk. The gate adds each length to `download.bytes`, thus the state gives the count that arrived.
- At the `completed` event, the gate removes `download`. The extract and the move then run with a bare `checking`.
- The gate writes the progress only while its state is `checking`. A sign-out or a sign-in during the download replaces the state, and a late chunk must not bring back `checking`.
- The page uses a `<progress>` element. With no total, the element has no `value`, thus the browser shows a bar with no known end.
- The page shows the "or" line as an element with the text "or", and CSS draws the line on each side. It replaces the `border-top` line. The line shows where the old line showed: between the sign-in and the key form, and between the link of the sign-in page and the key form.

## Risks / Trade-offs

- The page reads the state each 2 s, thus the bar moves in steps. A faster poll for one state adds code for a small gain.

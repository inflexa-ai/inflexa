/**
 * The child process of `bundle.test.ts` for a write that fails in the middle of the download. The test runs it under
 * `ulimit -f` with SIGXFSZ ignored, thus a write past the limit fails with EFBIG, the same as a full disk. A `bun test`
 * process cannot set its own file size limit. With chunks of 1 KiB, the last flush of the sink fails, on Linux and on
 * macOS. The first argument is the folder of the bundles. The process prints one
 * JSON line with the type of the error and the bytes that the progress reported.
 */
import { installBundle } from "../bundle.ts";

const CHUNK = 1024;
const bytes = crypto.getRandomValues(new Uint8Array(4 * 1024 * 1024 + 1)).slice();
let progressBytes = 0;
const result = await installBundle(
    { version: "v1.2.3", sha256: "a".repeat(64), url: "https://bucket.test/v1.2.3.tar.gz" },
    {
        fetch: () => {
            let offset = 0;
            const body = new ReadableStream<Uint8Array>({
                pull(controller) {
                    if (offset >= bytes.length) {
                        controller.close();
                        return;
                    }
                    controller.enqueue(bytes.slice(offset, offset + CHUNK));
                    offset += CHUNK;
                },
            });
            return Promise.resolve(new Response(body));
        },
        guiDir: process.argv[2] ?? "",
        maxBytes: 64 * 1024 * 1024,
        maxExtractedBytes: 128 * 1024 * 1024,
        timeoutMs: 60_000,
    },
    (event) => {
        if (event.type === "bytes") progressBytes += event.bytes;
    },
);
console.log(JSON.stringify({ type: result.isErr() ? result.error.type : "ok", progressBytes }));

import { firstHeader, openResponse, type NetworkOpts } from "../../downloads/request.js";
import { formatBytes } from "../../input-scan/scan.js";
import { RefusedRequestError, type SourceHttpOptions } from "../../literature/sources/http.js";

const MAX_BYTES = 5 * 1024 * 1024;

/**
 * The `fetch` of the requests to doi.org. The owner of a DOI selects where doi.org redirects to, thus each hop has the
 * rules of a download: HTTPS and a public address. Only the `accept` header goes out, because each hop gets it.
 */
export function doiFetch(network: NetworkOpts): NonNullable<SourceHttpOptions["fetch"]> {
    return async (url, { headers, signal }) => {
        const accept = new Headers(headers).get("accept") ?? "application/json";
        const opened = await openResponse(new URL(url), () => ({ accept }), network, signal ?? new AbortController().signal);
        if (opened.isErr()) throw new RefusedRequestError(opened.error.reason);
        const { status, headers: answered, body } = opened.value;
        if (status !== 200) {
            body.destroy();
            const wait = firstHeader(answered, "retry-after");
            return new Response(null, { status, headers: wait === undefined ? {} : { "retry-after": wait } });
        }
        const chunks: Buffer[] = [];
        let size = 0;
        // An early end of the loop destroys the stream.
        for await (const raw of body) {
            const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(String(raw));
            size += chunk.length;
            if (size > MAX_BYTES) throw new RefusedRequestError(`the answer is over ${formatBytes(MAX_BYTES)}`);
            chunks.push(chunk);
        }
        return new Response(Buffer.concat(chunks));
    };
}

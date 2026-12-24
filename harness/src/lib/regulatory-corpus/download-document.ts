/** The bound of a whole download, from the request to the last byte. */
const DOWNLOAD_TIMEOUT_MS = 120_000;
const PDF_LIMIT_BYTES = 20 * 1024 * 1024;
const PAGE_LIMIT_BYTES = 5 * 1024 * 1024;

export type DownloadedDocument = { readonly body: Buffer; readonly isPdf: boolean };

/** Read one document of the corpus. The size counts the decoded bytes. A redirect fails, because it can leave the host of the catalog. */
export async function downloadDocument(url: string, timeoutMs = DOWNLOAD_TIMEOUT_MS): Promise<DownloadedDocument> {
    const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs), redirect: "error" });
    if (!res.ok) {
        await res.body?.cancel().catch(() => undefined);
        throw new Error(`fetch ${url}: ${res.status} ${res.statusText}`);
    }
    const isPdf = (res.headers.get("content-type") ?? "").toLowerCase().includes("pdf") || url.toLowerCase().endsWith(".pdf");
    const limit = isPdf ? PDF_LIMIT_BYTES : PAGE_LIMIT_BYTES;
    const chunks: Uint8Array[] = [];
    let total = 0;
    for await (const chunk of res.body ?? []) {
        total += chunk.byteLength;
        if (total > limit) throw new Error(`fetch ${url}: the document is larger than ${limit} bytes`);
        chunks.push(chunk);
    }
    return { body: Buffer.concat(chunks), isPdf };
}

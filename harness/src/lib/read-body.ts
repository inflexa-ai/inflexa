/** The body of `res` as text, at most `maxBytes` of it. `whole` is false when the body has more, and the rest is not read. */
export async function readBodyUpTo(res: Response, maxBytes: number): Promise<{ readonly text: string; readonly whole: boolean }> {
    if (res.body === null) return { text: "", whole: true };
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    for (;;) {
        const { done, value } = await reader.read();
        if (done) return { text: Buffer.concat(chunks).toString("utf8"), whole: true };
        chunks.push(value);
        size += value.byteLength;
        if (size > maxBytes) {
            await reader.cancel().catch(() => undefined);
            return { text: Buffer.concat(chunks, maxBytes).toString("utf8"), whole: false };
        }
    }
}

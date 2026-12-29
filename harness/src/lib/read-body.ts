/** The body of `res` as text, at most `maxBytes` of it. `whole` is false when the body has more, and the rest is not read. */
export async function readBodyUpTo(res: Response, maxBytes: number): Promise<{ readonly text: string; readonly whole: boolean }> {
    const { bytes, whole } = await readBytesUpTo(res, maxBytes);
    return { text: bytes.toString("utf8"), whole };
}

export async function readBytesUpTo(res: Response, maxBytes: number): Promise<{ readonly bytes: Buffer; readonly whole: boolean }> {
    if (res.body === null) return { bytes: Buffer.alloc(0), whole: true };
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    for (;;) {
        const { done, value } = await reader.read();
        if (done) return { bytes: Buffer.concat(chunks), whole: true };
        chunks.push(value);
        size += value.byteLength;
        if (size > maxBytes) {
            await reader.cancel().catch(() => undefined);
            return { bytes: Buffer.concat(chunks, maxBytes), whole: false };
        }
    }
}

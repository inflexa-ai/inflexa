/** Decodes standard base64 with padding. Gives `null` for a text that is not the one encoding of its bytes. */
export function decodeBase64(text: string): Uint8Array<ArrayBuffer> | null {
    let binary: string;
    try {
        binary = atob(text);
    } catch {
        return null;
    }
    // `atob` ignores white space, absent padding, and pad bits that are not zero.
    if (btoa(binary) !== text) return null;
    return Uint8Array.from(binary, (char) => char.charCodeAt(0));
}

export function encodeBase64(bytes: Uint8Array): string {
    let binary = "";
    for (const byte of bytes) binary += String.fromCharCode(byte);
    return btoa(binary);
}

/** The URL-safe alphabet with no padding, as a JWK holds bytes. */
export const encodeBase64Url = (bytes: Uint8Array): string => encodeBase64(bytes).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");

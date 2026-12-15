import { chmodSync, writeFileSync } from "node:fs";

import type { FetchLike } from "../lib/download.ts";
import { fetchInputUrl } from "./fake_fetch.ts";

/** The text of a release binary that prints `version` at `--version` and exits with `code`: a script that the real spawn runs. */
export function scriptBinary(version: string, code = 0): string {
    return `#!/bin/sh\necho ${version}\nexit ${code}\n`;
}

/** Write an executable script `body` at `path`. */
export function writeScript(path: string, body: string): void {
    writeFileSync(path, body);
    chmodSync(path, 0o755);
}

/** A fake release: `SHA256SUMS` names the asset of each request with the digest of `body`, and each asset is `body`. */
export type FakeRelease = {
    readonly fetch: FetchLike;
    /** The URLs of the requests, in order. */
    readonly urls: string[];
};

/** A release whose assets are `body`, or answer `assetStatus` when it is given. */
export function fakeRelease(body: string, assetStatus?: number): FakeRelease {
    const urls: string[] = [];
    const digest = new Bun.CryptoHasher("sha256").update(body).digest("hex");
    return {
        urls,
        fetch: (input) => {
            const url = fetchInputUrl(input);
            urls.push(url);
            if (url.endsWith("/SHA256SUMS")) {
                const names = ["inflexa-darwin-arm64", "inflexa-darwin-x64", "inflexa-linux-x64", "inflexa-linux-arm64"];
                return Promise.resolve(new Response(names.map((name) => `${digest}  ${name}\n`).join("")));
            }
            return Promise.resolve(assetStatus === undefined ? new Response(body) : new Response("", { status: assetStatus }));
        },
    };
}

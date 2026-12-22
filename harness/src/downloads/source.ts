import { z } from "zod";

/** Where the bytes of a downloaded file came from. The ledger, the lineage, and the listings of the files carry it. */
export const DownloadSourceSchema = z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("url"), url: z.string() }),
    z.object({ kind: z.literal("geo"), accession: z.string(), url: z.string() }),
    z.object({
        kind: z.literal("repository"),
        /** For example `github.com`. */
        host: z.string(),
        /** `<owner>/<repo>`. */
        repository: z.string(),
        /** The full SHA of the commit. */
        commit: z.string(),
        /** The path of the file in the repository. */
        path: z.string(),
    }),
    z.object({ kind: z.literal("dataset"), name: z.string(), version: z.string(), url: z.string() }),
]);

export type DownloadSource = z.infer<typeof DownloadSourceSchema>;

/** The source in one line, as a listing shows it: the URL, the accession, the repository at its commit, or the name of the dataset. */
export function describeSource(source: DownloadSource): string {
    switch (source.kind) {
        case "url":
            return source.url;
        case "geo":
            return source.accession;
        case "repository":
            return `${source.host}/${source.repository}@${source.commit}`;
        case "dataset":
            return source.name;
    }
}

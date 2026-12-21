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

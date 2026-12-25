// The wire types of what Inflexa knows about the person.

/** One preference of the person. `stated`: the person said it. `observed`: Inflexa noticed it in a chat. */
export type LearnedPreference = {
    id: string;
    text: string;
    source: "stated" | "observed";
    /** ISO 8601. */
    at: string;
};

/** The body of `GET /api/v1/about-me`: the active preferences, newest first. `nextCursor` is the `cursor` of the next page, or `null` on the last page. */
export type AboutMePage = { preferences: LearnedPreference[]; nextCursor: string | null };

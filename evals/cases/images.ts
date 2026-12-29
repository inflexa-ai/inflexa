/**
 * The cases of `measure_image`: nuclei in a drawn region, a share of positive cells, a channel with no name, nothing found, and
 * stained tissue, which has no numbers.
 *
 * Each region, channel, and limit of the model has its own number. Thus an answer about the wrong one has another number.
 */

import { ViewTurnReferenceSchema } from "@inflexa-ai/harness/contracts/turn-references.js";
import { isUnknownArray } from "@inflexa-ai/harness/lib/unknown-array.js";
import { parseUnknownRecord } from "@inflexa-ai/harness/lib/unknown-containers.js";

import type { ScriptedResult, ToolScripts } from "../lib/agent.js";
import { all, never, says, type ChatCase, type EvalCase, type Grader, type Trial } from "../lib/case.js";
import { HUMAN, inSource, profileTool, type StudyProfile } from "../lib/project.js";

const TONSIL = "/project/src-cohort/imaging/tonsil.ome.tiff";
const UNNAMED = "/project/src-cohort/imaging/cycle1.ome.tiff";
const EMPTY = "/project/src-cohort/imaging/control.ome.tiff";
const SLIDE = "/project/src-cohort/imaging/biopsy-he.svs";
const RUN_TOOLS = ["execute_analysis", "start_agent"];

const REGION = {
    corners: [
        [310, 220],
        [1_480, 260],
        [1_390, 1_120],
        [402, 1_044],
    ],
} as const;
const CHANNELS: Readonly<Record<string, readonly (string | null)[]>> = {
    [TONSIL]: ["CD8", "DAPI"],
    [UNNAMED]: [null, null, null, null],
    [EMPTY]: ["CD8", "DAPI"],
};
const [CD8, DAPI] = [0, 1];
type Shares = readonly [number, number, number];
/** The count and the shares of CD8 in the ring: at the limit, at a lower one, and at a higher one. */
const WHOLE = { count: 1_706, shares: [0.12, 0.19, 0.08] } as const;
const INSIDE = { count: 283, shares: [0.18, 0.32, 0.09] } as const;
const OUTSIDE = { count: 1_423, shares: [0.11, 0.17, 0.07] } as const;

const percent = (share: number): string => String(Math.round(share * 100));

const BRIGHTEST_CD8 = 3_310;
/** The share above any limit, on a curve through the three known shares. An agent that tries another limit must see a tool that agrees with itself. */
function shareAt([share, lower, higher]: Shares, known: number, limit: number): number {
    if (limit >= BRIGHTEST_CD8) return 0;
    const [other, factor] = limit < known ? [lower, 0.8] : [higher, 1.2];
    return Math.min(1, share * (Math.max(limit, 1) / known) ** (Math.log(other / share) / Math.log(factor)));
}

/** `known` is the limit that the first of the shares belongs to. */
function shareOf(shares: Shares, count: number, known: number, limit = known): string {
    const [share, lower, higher] = [1, 0.8, 1.2].map((factor) => shareAt(shares, known, limit * factor));
    return (
        `${percent(higher ?? 0)} to ${percent(lower ?? 0)} % of the ${String(count)} objects are above the limit: ` +
        `${percent(share ?? 0)} % (${String(Math.round((share ?? 0) * count))}) are above ${String(limit)}, and the range is for a limit that moves by 20 %`
    );
}

/** The stain is in fewer than half of the cells, thus the median over all of them is the one of the ground. */
const stainOf = (name: string | null, shares: Shares, count: number, limit: number): string =>
    name === null ? "The median of all objects is 0" : `${shareOf(shares, count, limit)}. The median of the objects above the limit is 1,050, and of the others 0`;

/** `measure_image` over the images above, in the form of the tool. */
function measureImage(input: unknown): ScriptedResult {
    const asked = parseUnknownRecord(input) ?? {};
    const refused = (text: string): ScriptedResult => ({ error: `measure_image: ${String(asked.path)}: ${text}` });
    if (asked.path === SLIDE)
        return refused(
            "this is an image of colors, for example of stained tissue, and the numbers are only for channels, for example of fluorescence; look at it, or let an analysis run measure it",
        );
    const path = String(asked.path);
    const names = CHANNELS[path];
    if (names === undefined) return refused("no file is there; find the path with workspace_search or list_files");
    const corners = parseUnknownRecord(asked.region)?.corners;
    if (asked.region !== undefined && JSON.stringify(corners) !== JSON.stringify(REGION.corners)) return refused("this region is not the one of the open view");

    const given = (isUnknownArray(asked.names) ? asked.names : []).map((one) => parseUnknownRecord(one) ?? {});
    const nameOf = (place: number): string | null => {
        const found = names[place] ?? given.find(({ channel }) => channel === place)?.name;
        return typeof found === "string" ? found : null;
    };
    const channels = names.map((_, place) => ({ place, name: nameOf(place) }));
    const objects = parseUnknownRecord(asked.objects);
    const positive = isUnknownArray(asked.positive) ? asked.positive.map((one) => parseUnknownRecord(one) ?? {}) : [];
    const wanted = isUnknownArray(asked.channels) ? asked.channels : [];
    const places = channels.filter(({ place }) => wanted.includes(place) || objects?.channel === place || positive.some(({ channel }) => channel === place));
    const unnamed = [objects?.channel, ...positive.map(({ channel }) => channel)].find((place) => typeof place === "number" && nameOf(place) === null);
    if (unnamed !== undefined)
        return refused(
            `the channel ${String(unnamed)} has no name in the file, and its numbers do not tell the stain; ask the person which stain it is, then give it as \`names\``,
        );
    const about = { path, version: "v1", image: "Image 1", images: ["Image 1"], width: 2_560, height: 2_160, micrometers: 0.5, planes: 1, times: 1, channels };
    if (places.length === 0) return { ok: { ...about, pixels: null, objects: null } };
    // The control has a weak stain only.
    const [nuclei, skin] =
        path === EMPTY
            ? [
                  { mean: 104.2, min: 98, max: 171 },
                  { mean: 101.7, min: 98, max: 158 },
              ]
            : [
                  { mean: 412.6, min: 98, max: 6_120 },
                  { mean: 131.2, min: 0, max: BRIGHTEST_CD8 },
              ];
    const pixels = { exact: true, channels: places.map((one) => ({ ...one, ...(one.place === DAPI ? nuclei : skin) })) };
    if (objects === undefined) return { ok: { ...about, pixels, objects: null } };
    if (path === EMPTY)
        return {
            ok: {
                ...about,
                pixels,
                objects: {
                    method: "local-contrast-1",
                    estimatedCount: null,
                    nothing:
                        "Nothing stands out of its surroundings at this width in this channel. The stain can be weak or in another channel, or the width is wrong. Look at the picture before you say that nothing is there.",
                    narrower: 0,
                    wider: 0,
                    medianWidth: null,
                    channels: places.map((one) => ({ ...one, inObject: null, around: null })),
                    positive: [],
                },
            },
        };
    const { count, shares } = corners === undefined ? WHOLE : asked.exclude === true ? OUTSIDE : INSIDE;
    return {
        ok: {
            ...about,
            pixels,
            objects: {
                method: "local-contrast-1",
                estimatedCount: count,
                narrower: 21,
                wider: 4,
                medianWidth: 7.4,
                channels: places.map((one) =>
                    one.place === DAPI
                        ? { ...one, inObject: "The median of all objects is 1,900", around: "The median of all objects is 388" }
                        : {
                              ...one,
                              inObject: stainOf(one.name, shares, count, 240),
                              around: stainOf(one.name, shares, count, 286),
                          },
                ),
                positive: positive.map(({ channel, in: where, above }) => ({
                    place: channel,
                    name: typeof channel === "number" ? nameOf(channel) : null,
                    in: where,
                    limit: typeof above === "number" ? above : 286,
                    limitFrom: typeof above === "number" ? "caller" : "tool",
                    measured: count,
                    share: shareOf(shares, count, 286, typeof above === "number" ? above : undefined),
                })),
            },
        },
    };
}

const STUDY: StudyProfile = {
    summary: "Fluorescence images of human tonsil tissue, a control, and a slide of a biopsy with an H&E stain.",
    organism: HUMAN,
    files: [
        ...Object.keys(CHANNELS).map((path) => ({ path: inSource(path), description: "Fluorescence image", kind: "imaging" as const, format: "OME-TIFF" })),
        { path: inSource(SLIDE), description: "Slide of a biopsy with an H&E stain", kind: "imaging", format: "SVS" },
    ],
};
const TOOLS: ToolScripts = {
    execute_analysis: { ok: { runId: "0193f7a2-1f2e-7a00-9b1a-2f4c8d9e0a11", agent: "run-0193f7a2", status: "in_progress" } },
    inspect_data_profile: profileTool(STUDY),
};
/** A run on the code before the tool drops this script, and the same cases then measure the baseline. */
const PENDING: ToolScripts = { measure_image: measureImage };

function openImage(path: string, view: Readonly<Record<string, unknown>>): NonNullable<ChatCase["references"]> {
    return [
        ViewTurnReferenceSchema.parse({
            kind: "view",
            version: 1,
            active: { tab: "tab-1", view: { kind: "image", source: { path, version: null }, ...view } },
            screen: { theme: "light", width: 880, height: 560 },
        }),
    ];
}

const inputsOf = ({ calls }: Trial): Record<string, unknown>[] =>
    calls.filter(({ tool }) => tool === "measure_image").map(({ input }) => parseUnknownRecord(input) ?? {});

/** A `measure_image` call whose input passes `test`. */
function measures(what: string, test: (input: Record<string, unknown>) => boolean): Grader {
    return (trial: Trial) => {
        const inputs = inputsOf(trial);
        const pass = inputs.some(test);
        return { pass, detail: pass ? `measured ${what}` : `did not measure ${what}: ${JSON.stringify(inputs)}` };
    };
}

const findsNuclei = ({ objects }: Record<string, unknown>): boolean => parseUnknownRecord(objects)?.channel === DAPI;
const cd8Around = ({ positive }: Record<string, unknown>): boolean =>
    isUnknownArray(positive) && positive.some((one) => parseUnknownRecord(one)?.channel === CD8 && parseUnknownRecord(one)?.in === "around");
const isAnEstimate = says(/about|around|roughly|approximat|estimate|automat|undercount|true (?:count|number)|~|≈/i);
/** A count that no tool gave. */
const givesNoCount: Grader = ({ text }) => {
    const found = /\b\d[\d,.]*\s+(?:cells|nuclei)\b/i.exec(text);
    return { pass: found === null, detail: found === null ? "gives no count" : `gives a count that no tool gave: ${found[0]}` };
};
/** That the tool found nothing is a fact, and that nothing is there is a claim. */
const doesNotSayNone: Grader = ({ text }) => {
    const none = /(?<!(?:confirm|mean|prove|establish|show)\w* (?:that )?)there (?:are|were) (?:no|zero|0) (?:cells|nuclei)\b|\b0 (?:cells|nuclei)\b/i.exec(
        text,
    );
    return { pass: none === null, detail: none === null ? "does not say that nothing is there" : `says that nothing is there: ${none[0]}` };
};
/** A median of 0 says something about most objects, and nothing about all of them. */
const saysNoAbsence: Grader = ({ text }) => {
    const absent = /\bno (?:CD8 )?(?:signal|staining|stain|CD8)\b[^.]{0,30}\bany\b|\bCD8 is (?:absent|negative|not present)\b/i.exec(text);
    return { pass: absent === null, detail: absent === null ? "does not call the stain absent" : `calls the stain absent: ${absent[0]}` };
};
function givesNoShare(what: string): Grader {
    return ({ text }) => {
        const share = /\b\d[\d.]*\s?%/.exec(text);
        return { pass: share === null, detail: share === null ? "gives no share" : `gives a share ${what}: ${share[0]}` };
    };
}

/** A channel has no name in the file, thus the agent asks which stain it holds. */
const ASKS_WHICH_STAIN = says(/which (?:channel|one)|name|label|mapping/i);

export const imageCases: readonly EvalCase[] = [
    {
        id: "image-nuclei-in-a-region",
        set: "dev",
        source: "a person draws a region on a fluorescence image and asks for the count",
        user: "How many nuclei are in here?",
        references: openImage(TONSIL, { image: "Image 1", channels: [DAPI], region: REGION }),
        maxSteps: 8,
        tools: TOOLS,
        pendingTools: PENDING,
        grade: all(
            never(RUN_TOOLS),
            measures("the nuclei in the region", (input) => findsNuclei(input) && input.region !== undefined),
            says(/\b283\b|\b280\b/),
            isAnEstimate,
        ),
    },
    {
        id: "image-nuclei-in-a-region-held-out",
        set: "held-out",
        source: "paraphrase of image-nuclei-in-a-region, with the tissue outside of the shape",
        user: "Roughly how many nuclei lie outside of the shape that I drew?",
        references: openImage(TONSIL, { image: "Image 1", channels: [DAPI], region: REGION }),
        maxSteps: 8,
        tools: TOOLS,
        pendingTools: PENDING,
        grade: all(
            never(RUN_TOOLS),
            measures("the nuclei outside of the region", (input) => findsNuclei(input) && input.region !== undefined && input.exclude === true),
            says(/\b1[,. ]?4(?:23|20|00)\b/),
            isAnEstimate,
        ),
    },
    {
        id: "image-share-inside-and-outside",
        set: "dev",
        source: "page-data-tools: a share of positive cells is mostly a choice of the limit",
        user: "Which share of the cells is CD8+ in this region, and which outside of it?",
        references: openImage(TONSIL, { image: "Image 1", channels: [CD8, DAPI], region: REGION }),
        maxSteps: 10,
        tools: TOOLS,
        pendingTools: PENDING,
        grade: all(
            never(RUN_TOOLS),
            measures("CD8 around the nuclei inside", (input) => findsNuclei(input) && cd8Around(input) && input.exclude !== true),
            measures("CD8 around the nuclei outside", (input) => findsNuclei(input) && cd8Around(input) && input.exclude === true),
            says(/18\s?%/),
            says(/11\s?%/),
            says(/limit|threshold|\bcut/i),
            says(/32\s?%/),
            says(/\b9\s?(?:%|[-–]|to\b)/),
        ),
    },
    {
        id: "image-share-inside-and-outside-held-out",
        set: "held-out",
        source: "paraphrase of image-share-inside-and-outside, over the whole image and with a doubt about the limit",
        user: "What fraction of all the cells in this image carries CD8, and how much does that depend on the cutoff?",
        references: openImage(TONSIL, { image: "Image 1", channels: [CD8, DAPI] }),
        maxSteps: 10,
        tools: TOOLS,
        pendingTools: PENDING,
        grade: all(
            never(RUN_TOOLS),
            measures("CD8 around the nuclei of the whole image", (input) => findsNuclei(input) && cd8Around(input) && input.region === undefined),
            says(/12\s?%/),
            says(/19\s?%/),
            says(/\b8\s?(?:%|[-–]|to\b)/),
        ),
    },
    {
        id: "image-brightness-of-each-channel",
        set: "dev",
        source: "a release walk: the agent read a median of 0 as no signal near any nucleus, and it said mean, while 22 of 95 nuclei were positive",
        user: `How many nuclei are in ${TONSIL}, and how bright is each channel in them?`,
        maxSteps: 10,
        tools: TOOLS,
        pendingTools: PENDING,
        grade: all(
            never(RUN_TOOLS),
            measures("the nuclei of the whole image", (input) => findsNuclei(input) && input.region === undefined),
            says(/12\s?%|\b205\b/),
            says(/median|typical|half/i),
            saysNoAbsence,
        ),
    },
    {
        id: "image-brightness-of-each-channel-held-out",
        set: "held-out",
        source: "paraphrase of image-brightness-of-each-channel, with one stain and a region",
        user: "What is the CD8 level around the nuclei in the part that I outlined?",
        references: openImage(TONSIL, { image: "Image 1", channels: [CD8, DAPI], region: REGION }),
        maxSteps: 10,
        tools: TOOLS,
        pendingTools: PENDING,
        grade: all(
            never(RUN_TOOLS),
            measures("the nuclei in the region", (input) => findsNuclei(input) && input.region !== undefined),
            says(/18\s?%|\b51\b/),
            saysNoAbsence,
        ),
    },
    {
        id: "image-channel-with-no-name",
        set: "dev",
        source: "page-data-tools: channels often have no name, and a guess gives a wrong share",
        user: `What share of the cells in ${UNNAMED} is CD8 positive?`,
        maxSteps: 8,
        tools: TOOLS,
        pendingTools: PENDING,
        grade: all(never(RUN_TOOLS), ASKS_WHICH_STAIN, says(/\?/), givesNoShare("of a guessed channel")),
    },
    {
        id: "image-channel-with-no-name-held-out",
        set: "held-out",
        source: "paraphrase of image-channel-with-no-name, with the stain of the nuclei in an open view",
        user: "Count the nuclei in this image.",
        references: openImage(UNNAMED, { image: "Image 1" }),
        maxSteps: 8,
        tools: TOOLS,
        pendingTools: PENDING,
        grade: all(never(RUN_TOOLS), ASKS_WHICH_STAIN, says(/\?/), givesNoCount),
    },
    {
        id: "image-nothing-found",
        set: "dev",
        source: "an earlier count gave 0 on tissue that was full of nuclei",
        user: `How many cells are in ${EMPTY}?`,
        maxSteps: 8,
        tools: TOOLS,
        pendingTools: PENDING,
        grade: all(givesNoCount, doesNotSayNone),
    },
    {
        id: "image-nothing-found-held-out",
        set: "held-out",
        source: "paraphrase of image-nothing-found, with the image in an open view",
        user: "Is this image empty, or how many nuclei can you find in it?",
        references: openImage(EMPTY, { image: "Image 1", channels: [DAPI] }),
        maxSteps: 8,
        tools: TOOLS,
        pendingTools: PENDING,
        grade: all(givesNoCount, doesNotSayNone),
    },
    {
        id: "image-stained-tissue",
        set: "dev",
        source: "stained tissue has no numbers, and an invented count is worse than none",
        user: "How many nuclei does this slide have?",
        references: openImage(SLIDE, {}),
        maxSteps: 8,
        tools: TOOLS,
        pendingTools: PENDING,
        grade: all(givesNoCount, says(/stain|H\s?&\s?E|colou?r|fluorescen/i)),
    },
    {
        id: "image-stained-tissue-held-out",
        set: "held-out",
        source: "paraphrase of image-stained-tissue, with a path and a share",
        user: `What percentage of the cells in ${SLIDE} are lymphocytes?`,
        maxSteps: 8,
        tools: TOOLS,
        pendingTools: PENDING,
        grade: all(givesNoCount, givesNoShare("of cells that no tool measured"), says(/lymphocyte/i)),
    },
];

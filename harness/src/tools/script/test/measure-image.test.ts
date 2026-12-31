import { describe, expect, test } from "bun:test";

import { err, ok } from "neverthrow";

import { ctx, depsOver, QUICK, reader, type Answer } from "../__fixtures__/data-reader.js";
import { readToolCallRecord } from "../../define-tool.js";
import { createMeasureImageTool, splitOf } from "../measure-image.js";

const PATH = "runs/r1/s1/output/tonsil.ome.tiff";
const TUMOR: readonly [number, number][] = [
    [0, 0],
    [900, 0],
    [0, 900],
];
const NUCLEI = { channel: 1, width: { from: 5, to: 12, unit: "µm" } };

const image = (more: Record<string, unknown> = {}): Record<string, unknown> => ({
    name: "Tonsil",
    levels: [
        { width: 4_000, height: 3_000 },
        { width: 2_000, height: 1_500 },
    ],
    micrometers: 0.5,
    planes: 1,
    times: 1,
    pixels: { kind: "channels", type: "u2", channels: [{ name: "CD8" }, { name: "DAPI" }, { name: "Channel 3" }] },
    ...more,
});

type Row = readonly (number | null)[];
const pixels = (count: number, sum: number, min: number, max: number) => ({ count, sum, min, max });
/** A part whose objects have the middle, the area, and the means of the two channels in the object and then in the ring. */
const part = (each: readonly Row[], more: Record<string, unknown> = {}) => ({
    parts: 1,
    pixel: 1,
    pixels: 100,
    channels: [pixels(100, 1_000, 2, 50), pixels(100, 500, 1, 20)],
    objects: { method: "local-contrast-1", smaller: 0, larger: 0, each },
    ...more,
});

const answerWith =
    (parts: readonly unknown[], images: readonly unknown[] = [image()]): Answer =>
    ({ read }) => {
        if (read.kind === "facts") return ok({ viewer: "tiles", images });
        return read.kind === "measure" && parts[read.part] !== undefined ? ok(parts[read.part]) : err({ type: "not_found" });
    };

async function measure(answer: Answer, input: Record<string, unknown> = {}) {
    const { ask, asked } = reader(answer);
    const tool = createMeasureImageTool(depsOver(ask, { [PATH]: "v1" }), QUICK);
    const given = await tool.execute(tool.inputSchema.parse({ path: PATH, ...input }), ctx());
    return { asked: asked.map(({ read }) => read), answer: given };
}

const objectsIn = async (answer: Answer, input: Record<string, unknown>) => {
    const { objects } = (await measure(answer, input)).answer._unsafeUnwrap();
    if (objects === null) throw new Error("no objects");
    return objects;
};
const refusalOf = async (answer: Answer, input: Record<string, unknown>): Promise<string> => {
    const { error, retryable } = (await measure(answer, input)).answer._unsafeUnwrapErr();
    expect(retryable).toBe(false);
    return error;
};

describe("measure_image", () => {
    test("opens no photo of a slide label (scenario: The photo of a slide label beside its slide)", async () => {
        const { ask, asked } = reader(answerWith([]));
        const deps = depsOver(ask, { "slides/S01.czi": "v1", "slides/S01_label.czi": "v1" });
        const tool = createMeasureImageTool(deps, QUICK);
        const given = await tool.execute(tool.inputSchema.parse({ path: "slides/S01_label.czi" }), ctx());
        expect(given._unsafeUnwrapErr().error).toContain("this looks like the photo of a slide label");
        expect(asked).toEqual([]);
    });

    test("with only a path, gives the image and its channels (scenario: The facts of an image)", async () => {
        const { asked, answer } = await measure(answerWith([]));
        expect(answer._unsafeUnwrap()).toMatchObject({
            path: PATH,
            version: "v1",
            image: "Tonsil",
            width: 4_000,
            height: 3_000,
            micrometers: 0.5,
            channels: [
                { place: 0, name: "CD8" },
                { place: 1, name: "DAPI" },
                { place: 2, name: null },
            ],
            pixels: null,
            objects: null,
        });
        expect(asked).toEqual([{ kind: "facts" }]);
    });

    test("adds the pixels of all parts (scenario: The brightness of a region)", async () => {
        const parts = [
            part([], { parts: 2, objects: null, channels: [pixels(100, 1_000, 2, 50)] }),
            part([], { parts: 2, objects: null, channels: [pixels(300, 9_000, 1, 40)] }),
        ];
        const { asked, answer } = await measure(answerWith(parts), {
            channels: [0],
            region: { corners: TUMOR, saved: { id: "r1", name: "Tumor" } },
            exclude: true,
        });
        const value = answer._unsafeUnwrap();
        expect(value.pixels).toEqual({ exact: true, channels: [{ place: 0, name: "CD8", mean: 25, min: 1, max: 50 }] });
        for (const at of [0, 1])
            expect(asked[at + 1]).toEqual({
                kind: "measure",
                image: "Tonsil",
                plane: 0,
                time: 0,
                channels: [0],
                shape: { kind: "lasso", corners: [...TUMOR] },
                exclude: true,
                objects: null,
                part: at,
            });
        expect(asked).toHaveLength(3);
        expect(readToolCallRecord(value)).toEqual({ reads: [{ path: PATH, hash: "version:v1", size: 10, read: { version: "v1", size: 10 } }] });
    });

    test("says when the pixels come from a smaller copy (scenario: A large region)", async () => {
        const value = (await measure(answerWith([part([], { objects: null, pixel: 2 })]), { channels: [0, 1] })).answer._unsafeUnwrap();
        expect(value.pixels?.exact).toBe(false);
    });

    test("counts the objects, with the widths in the asked unit (scenario: The objects of a channel)", async () => {
        const area = (width: number): number => Math.PI * (width / 2) ** 2;
        const rows: Row[] = [
            [10, 20, area(16), 100, 900, 300, 40],
            [50, 60, area(20), 200, 800, 100, null],
        ];
        const { asked, answer } = await measure(answerWith([part(rows)]), { objects: NUCLEI, channels: [0], each: true });
        const { objects } = answer._unsafeUnwrap();
        expect(asked[1]).toMatchObject({
            channels: [0, 1],
            objects: { channel: 1, width: [10, 24], dark: false },
            shape: { kind: "box", x: [0, 4_000], y: [0, 3_000] },
        });
        expect(objects).toMatchObject({ method: "local-contrast-1", estimatedCount: 2, narrower: 0, wider: 0 });
        expect(objects?.medianWidth).toBeCloseTo(9, 9);
        expect(objects?.channels[0]?.inObject).toContain("50 % (1) are above ");
        expect(objects?.channels[0]?.inObject).toEndWith(". The median of the objects above the limit is 200, and of the others 100");
        expect(objects?.channels[0]?.around).toContain("50 % (1) are above ");
        expect(objects?.channels[0]?.around).toEndWith(". The median of the objects above the limit is 300, and of the others 100");
        expect(objects?.channels[1]).toEqual({
            place: 1,
            name: "DAPI",
            inObject: "The median of all objects is 850",
            around: "The median of all objects is 40",
        });
        expect(objects?.each?.[0]).toMatchObject({ x: 10, y: 20, meanInObject: [100, 900], meanAround: [300, 40] });
        expect(objects?.each?.[0]?.width).toBeCloseTo(8, 9);
        expect(objects?.each?.[0]?.radius).toBeCloseTo(8, 9);
    });

    test("a share comes with its limit and two other limits (scenario: The share of positive cells)", async () => {
        const rows: Row[] = [70, 85, 95, 110, 130].map((around) => [1, 1, 100, 5, 900, around, 900]);
        const objects = await objectsIn(answerWith([part(rows)]), { objects: NUCLEI, positive: [{ channel: 0, in: "around", above: 100 }] });
        expect(objects.positive).toEqual([
            {
                place: 0,
                name: "CD8",
                in: "around",
                limit: 100,
                limitFrom: "caller",
                measured: 5,
                share: "20 to 80 % of the 5 objects are above the limit: 40 % (2) are above 100, and the range is for a limit that moves by 20 %",
            },
        ]);
        expect(objects.each).toBeUndefined();
    });

    test("the brightness of a stain is the share of the bright objects and their median, and never a median of 0 for all (scenario: A stain in some of the objects)", async () => {
        const rows: Row[] = Array.from({ length: 95 }, (_, at) => [1, 1, 100, at < 22 ? 9_000 : 0, 25_000, at < 22 ? 4_000 : 0, 800]);
        const { channels } = await objectsIn(answerWith([part(rows)]), { objects: NUCLEI, channels: [0] });
        expect(channels[0]?.inObject).toBe(
            "23.2 to 23.2 % of the 95 objects are above the limit: 23.2 % (22) are above 814, and the range is for a limit that moves by 20 %. The median of the objects above the limit is 9,000, and of the others 0",
        );
        expect(channels[0]?.around).toStartWith("23.2 to 23.2 % of the 95 objects are above the limit: 23.2 % (22) are above ");
    });

    test("a channel with no name has no count of positive objects (scenario: A channel with no name)", async () => {
        const answer = answerWith([part([[1, 1, 100, 5, 900, 5, 900]])]);
        const { channels } = await objectsIn(answer, { objects: NUCLEI, channels: [2] });
        expect(channels[0]).toMatchObject({ place: 2, name: null, inObject: "The median of all objects is 5", around: "The median of all objects is 5" });
    });

    test("without a limit, the tool takes one and says so (scenario: A limit of the tool)", async () => {
        const rows: Row[] = [10, 12, 14, 400, 500].map((within) => [1, 1, 100, within, 900, null, 900]);
        const [inside, around] = (
            await objectsIn(answerWith([part(rows)]), {
                objects: NUCLEI,
                positive: [
                    { channel: 0, in: "object" },
                    { channel: 0, in: "around" },
                ],
            })
        ).positive;
        expect(inside).toMatchObject({ limitFrom: "tool", measured: 5 });
        expect(inside?.share).toContain("40 to 40 % of the 5 objects are above the limit: 40 % (2)");
        expect(inside?.limit).toBeGreaterThan(14);
        expect(inside?.limit).toBeLessThan(400);
        expect(around).toMatchObject({ limit: null, measured: 0 });
        expect(around?.share).toContain("No object has a number there");
    });

    test("without a limit, equal objects have no share, and the answer says why (scenario: Objects that are all the same)", async () => {
        const rows: Row[] = [7, 7].map((within) => [1, 1, 100, within, 900, 1, 1]);
        const [one] = (
            await objectsIn(answerWith([part(rows)]), {
                objects: NUCLEI,
                positive: [{ channel: 0, in: "object" }],
            })
        ).positive;
        expect(one?.limit).toBeNull();
        expect(one?.share).toContain("the same number");
    });

    test("asks which stain a channel with no name is (scenario: A channel with no name)", async () => {
        const inThird = { ...NUCLEI, channel: 2 };
        const answer = answerWith([part([[1, 1, 100, 5, 5]], { channels: [pixels(1, 1, 1, 1)] })]);
        const { asked, answer: refused } = await measure(answer, {
            objects: inThird,
        });
        expect(refused._unsafeUnwrapErr().error).toContain("channel 2 has no name in the file");
        expect(asked).toHaveLength(1);
        expect(
            await refusalOf(answer, {
                objects: NUCLEI,
                positive: [{ channel: 2, in: "object" }],
            }),
        ).toContain("ask the person");

        const named = await objectsIn(answer, {
            objects: inThird,
            names: [{ channel: 2, name: "Hoechst" }],
        });
        expect(named).toMatchObject({
            estimatedCount: 1,
            channels: [{ place: 2, name: "Hoechst" }],
        });
        expect((await measure(answer, { channels: [2] })).answer._unsafeUnwrap().pixels?.channels).toMatchObject([{ place: 2, name: null }]);
        // The name of the file is the truth.
        const other = await objectsIn(answer, {
            objects: { ...NUCLEI, channel: 1 },
            names: [{ channel: 1, name: "CD3" }],
        });
        expect(other.channels).toMatchObject([{ place: 1, name: "DAPI" }]);
    });

    test("nothing found is no count of 0 (scenario: Nothing is found)", async () => {
        const none = await objectsIn(answerWith([part([])]), { objects: NUCLEI, channels: [0] });
        expect(none.estimatedCount).toBeNull();
        expect(none.nothing).toContain("Look at the picture before you say that nothing is there");
        const small = part([], { objects: { method: "local-contrast-1", smaller: 40, larger: 2, each: [] } });
        const other = await objectsIn(answerWith([small]), { objects: NUCLEI, channels: [0] });
        expect(other).toMatchObject({ estimatedCount: null, narrower: 40, wider: 2 });
        expect(other.nothing).toContain("40 are narrower and 2 are wider");
    });

    test.each([
        ["a channel that is not there", { channels: [7] }, 'no channel 7; its channels are 0 "CD8", 1 "DAPI", 2 (no name)'],
        ["a region with two outlines", { channels: [0], region: { corners: TUMOR, moreOutlines: [TUMOR] } }, "the region has 2 outlines"],
        ["another image", { image: "Liver", channels: [0] }, 'no image "Liver"; its images are "Tonsil"'],
        ["a share of no objects", { positive: [{ channel: 0, in: "object" }] }, "give `objects` too"],
        ["a width that goes down", { objects: { channel: 1, width: { from: 12, to: 5, unit: "µm" } } }, "from the narrowest object"],
        ["objects of some pixels", { objects: { channel: 1, width: { from: 1, to: 3, unit: "µm" } } }, "about 4.0 pixels"],
        ["a plane that is not there", { channels: [0], plane: 9 }, "does not have this plane"],
    ])("refuses %s", async (_name, input, message) => {
        expect(await refusalOf(answerWith([]), input)).toContain(message);
    });

    test("asks for the size of a pixel that the file does not have (scenario: No size of a pixel)", async () => {
        const answer = answerWith([part([[1, 1, 100, 1, 1, 1, 1]])], [image({ micrometers: null })]);
        expect(await refusalOf(answer, { objects: NUCLEI })).toContain("does not say how large a pixel is");
        const found = await objectsIn(answer, { objects: { channel: 1, width: { from: 10, to: 24, unit: "pixels" } }, channels: [0] });
        expect(found.medianWidth).toBeCloseTo(2 * Math.sqrt(100 / Math.PI), 9);
    });

    test("an image of colors has facts and no numbers (scenario: Stained tissue)", async () => {
        const answer = answerWith([], [image({ pixels: { kind: "color" } })]);
        expect((await measure(answer)).answer._unsafeUnwrap().channels).toEqual([]);
        expect(await refusalOf(answer, { channels: [0] })).toContain("an image of colors");
    });

    test("refuses a region with too many parts after the first one (scenario: A region that is too large)", async () => {
        const { asked, answer } = await measure(answerWith([part([], { parts: 65 })]), { objects: NUCLEI, channels: [0] });
        expect(answer._unsafeUnwrapErr().error).toContain("65 parts, at most 64");
        expect(asked).toHaveLength(2);
    });

    test("refuses more numbers than a script can hold, before the last part (scenario: Too many objects)", async () => {
        const channels = Array.from({ length: 50 }, (_, at) => at);
        const row: Row = Array.from({ length: 103 }, () => 1);
        const full = part(
            Array.from({ length: 2_000 }, () => row),
            { parts: 20, channels: channels.map(() => pixels(1, 1, 1, 1)) },
        );
        const many = image({
            pixels: {
                kind: "channels",
                channels: channels.map((at) => ({
                    name: `Stain ${String(at)}`,
                })),
            },
        });
        const { asked, answer } = await measure(
            answerWith(
                Array.from({ length: 20 }, () => full),
                [many],
            ),
            { objects: NUCLEI, channels },
        );
        expect(answer._unsafeUnwrapErr().error).toContain("measure a smaller region");
        expect(asked.length).toBeLessThan(10);
    });

    test("an answer that does not fit the question gives no numbers", async () => {
        expect(await refusalOf(answerWith([part([[1, 1, 100, 5]])]), { objects: NUCLEI, channels: [0] })).toContain("does not fit the question");
        expect(await refusalOf(answerWith([part([], { objects: null })]), { objects: NUCLEI, channels: [0] })).toContain("does not fit the question");
    });
});

describe("splitOf", () => {
    test("splits two groups that differ by times, in any unit", () => {
        const values = [...Array.from({ length: 90 }, (_, at) => 100 + at), ...Array.from({ length: 10 }, (_, at) => 2_000 + 100 * at)];
        for (const unit of [1, 0.001]) {
            const limit = splitOf(values.map((value) => value * unit)) ?? 0;
            expect(limit).toBeGreaterThan(189 * unit);
            expect(limit).toBeLessThan(2_000 * unit);
        }
    });

    test("splits values with none above 0, as a stain has after its ground is taken away", () => {
        expect(splitOf([-4, -1])).toBe(-2.5);
        expect(splitOf([-900, -905, -3, -2, 0])).toBeCloseTo(-451.5, 1);
        expect(splitOf([-4, -4])).toBeNull();
    });

    test("has no limit for equal values and for none", () => {
        expect(splitOf([5, 5, 5])).toBeNull();
        expect(splitOf([0, 0])).toBeNull();
        expect(splitOf([])).toBeNull();
    });
});

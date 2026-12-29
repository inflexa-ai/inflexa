/**
 * The cases of the questions about a signal, a place of a genome, and a part of a scan: an ion over a run, the coverage of an exon, the
 * variants at a place, and the size of a lesion.
 *
 * Each tool answers from a small model, and it takes the question into account. A wrong place, a range with no peak, or a scan with no
 * mask thus gives the answer that the real tool gives, with its reason. The cases measure what the agent does with such a reason.
 */

import { ViewTurnReferenceSchema } from "@inflexa-ai/harness/contracts/turn-references.js";
import { isUnknownArray } from "@inflexa-ai/harness/lib/unknown-array.js";
import { parseUnknownRecord } from "@inflexa-ai/harness/lib/unknown-containers.js";

import type { ScriptedResult, ToolScripts } from "../lib/agent.js";
import { all, never, says, submits, type EvalCase, type Grader, type Trial } from "../lib/case.js";
import { HUMAN, inSource, profileTool, type StudyProfile } from "../lib/project.js";

const RUN_TOOLS = ["execute_analysis", "start_agent"];
const FOLDER = "/project/src-cohort";
const RUN = `${FOLDER}/ms/plasma_03.raw`;
const BAMS = ["S1", "S2", "S3"].map((name) => `${FOLDER}/exome/${name}.bam`);
const VCF = `${FOLDER}/exome/cohort.vcf.gz`;
const SCAN = `${FOLDER}/scans/patient-07/ct`;
const MASK = `${FOLDER}/scans/patient-07/lesions.nii.gz`;
const BARE_SCAN = `${FOLDER}/scans/patient-08/ct`;

const absent = (tool: string, path: unknown): ScriptedResult => ({
    error: `${tool}: ${String(path)}: no file is there; find the path with workspace_search or list_files`,
});
const recordsOf = (values: unknown): Record<string, unknown>[] => (isUnknownArray(values) ? values.map((one) => parseUnknownRecord(one) ?? {}) : []);
const textsOf = (values: unknown): string[] => (isUnknownArray(values) ? values.map(String) : []);

/** The ion at m/z 524.2650 elutes at 12.4 minutes, and the instrument has no other signal near it. */
const ION = { mz: 524.265, minute: 12.4, width: 0.35, highest: 4_120_000 };
const LAST_MINUTE = 40;

function measureSignal(input: unknown): ScriptedResult {
    const { path, peaks, minutes, windows = 20 } = parseUnknownRecord(input) ?? {};
    if (path !== RUN) return absent("measure_signal", path);
    const { from = 0, to = LAST_MINUTE } = parseUnknownRecord(minutes) ?? {};
    const [start, end, count] = [Number(from), Math.min(Number(to), LAST_MINUTE), Number(windows)];
    const step = (end - start) / count;
    const spans = Array.from({ length: count }, (_, at) => ({ from: start + at * step, to: start + (at + 1) * step, scans: Math.round(step * 100) }));
    const intensityAt = (minute: number): number => Math.round(ION.highest * Math.exp(-(((minute - ION.minute) / ION.width) ** 2)));
    const total = {
        scans: 4_000,
        sum: 9.1e10,
        highest: { scan: 1_871, minute: 18.7, intensity: 6.1e7 },
        area: 5.4e10,
        halfHeightMinutes: { from: 9.1, to: 27.6 },
    };
    const measured = recordsOf(peaks).map(({ mz, ppm = 10 }) => {
        const reach = (Number(mz) * Number(ppm)) / 1e6;
        const range = { mz: Number(mz), ppm: Number(ppm), from: Number(mz) - reach, to: Number(mz) + reach };
        const isHeld = range.from <= ION.mz && ION.mz <= range.to && start <= ION.minute && ION.minute <= end;
        const away = Math.round(((ION.mz - range.mz) / range.mz) * 1e6);
        if (!isHeld)
            return {
                ...range,
                scans: 0,
                sum: 0,
                highest: null,
                area: null,
                halfHeightMinutes: null,
                windows: spans.map(() => 0),
                nothing:
                    Math.abs(away) <= 10 * range.ppm
                        ? `No scan has a peak in this range. Near it, the scan with the most signal has a peak at m/z ${ION.mz.toFixed(4)}, ${away} ppm away: the instrument can be off by this much, or it is another ion.`
                        : "No scan has a peak in this range, and the scan with the most signal has none near it.",
            };
        return {
            ...range,
            scans: 142,
            sum: 1.3e8,
            highest: { scan: 1_240, minute: ION.minute, intensity: ION.highest },
            area: 1.53e8,
            halfHeightMinutes: { from: 12.11, to: 12.69 },
            windows: spans.map((span) => intensityAt((span.from + span.to) / 2)),
        };
    });
    return {
        ok: {
            path: RUN,
            version: "v1",
            exact: true,
            map: null,
            run: {
                level: 1,
                scans: 4_000,
                scansOfLevel: 4_000,
                minutes: { from: 0, to: LAST_MINUTE },
                isProfile: false,
                windows: spans,
                total: { ...total, windows: spans.map(() => 2.3e7) },
                peaks: measured,
                loudest: { scan: 1_871, minute: 18.7, peaks: [{ mz: 496.3398, intensity: 2.2e7 }] },
            },
        },
    };
}

/** Exon 2 of TP53 in GRCh38, the assembly of the files. */
const EXON = { sequence: "chr17", from: 7_676_521, to: 7_676_622 };
/** The reads over a base of the exon in each file, by its place in the exon. In S3, only the first 30 bases have enough. */
const DEPTHS: Readonly<Record<string, (at: number) => number>> = {
    "S1.bam": (at) => 51 + Math.round(40 * Math.sin((Math.PI * at) / 101)),
    "S2.bam": (at) => 33 + Math.round(38 * Math.sin((Math.PI * at) / 101)),
    "S3.bam": (at) => (at < 30 ? 31 - Math.floor(at / 3) : Math.max(2, 19 - Math.floor((at - 30) / 4))),
};

/** The numbers that the tool gives for a place, from the reads over each of its bases. The exome has no read outside of the exon. */
function coverageOf(name: string, { place, from, to }: Spot, enough: number): Readonly<Record<string, unknown>> {
    const depthAt = DEPTHS[name] ?? (() => 0);
    const bases = Array.from({ length: Math.min(to - from + 1, 10_000) }, (_, at) => from + at);
    const depths = bases.map((base) => (base >= EXON.from && base <= EXON.to ? depthAt(base - EXON.from) : 0));
    const sorted = [...depths].sort((a, b) => a - b);
    const total = depths.reduce((sum, depth) => sum + depth, 0);
    const gaps: { from: number; to: number }[] = [];
    for (const [at, base] of bases.entries()) {
        if ((depths[at] ?? 0) >= enough) continue;
        const last = gaps.at(-1);
        if (last?.to === base - 1) last.to = base;
        else gaps.push({ from: base, to: base });
    }
    return {
        place,
        bases: depths.length,
        reads: Math.round(total / 60),
        leftOut: total === 0 ? 0 : 11,
        lowQuality: 0,
        mean: total / depths.length,
        min: sorted[0],
        median: sorted[Math.floor(sorted.length / 2)],
        max: sorted.at(-1),
        shareWithRead: depths.filter((depth) => depth > 0).length / depths.length,
        shareEnough: depths.filter((depth) => depth >= enough).length / depths.length,
        gapCount: gaps.length,
        gaps: gaps.slice(0, 20).map((gap) => `chr17:${gap.from.toLocaleString("en-US")}-${gap.to.toLocaleString("en-US")}`),
        nothing:
            total > 0
                ? undefined
                : "No read is at this place. The sequencing can leave it out, as an exome or a panel does, or the place is of another assembly: the file is GRCh38 (hg38).",
    };
}

const SEQUENCES = [
    { name: "chr1", length: 248_956_422 },
    { name: "chr17", length: 83_257_441 },
];
const ABOUT = { version: "v1", exact: true, assembly: "GRCh38 (hg38)", sequences: SEQUENCES, sequenceCount: 195 };

type Spot = { readonly place: string; readonly from: number; readonly to: number };
const numberOf = (text: string): number => Number(text.replaceAll(",", ""));

function spotOf(text: string): Spot | undefined {
    const [name = "", bases = ""] = text.split(":");
    const [first = "", last = first] = bases.split("-");
    const [from, to] = [numberOf(first), numberOf(last)];
    if (!["chr17", "17"].includes(name) || !(from > 0) || !(to >= from)) return undefined;
    return { place: `chr17:${from.toLocaleString("en-US")}-${to.toLocaleString("en-US")}`, from, to };
}

function measureGenome(input: unknown): ScriptedResult {
    const { path, places, enoughDepth = 20, minMappingQuality = 0 } = parseUnknownRecord(input) ?? {};
    const bam = BAMS.find((one) => one === path);
    if (bam === undefined && path !== VCF) return absent("measure_genome", path);
    const name = bam?.slice(bam.lastIndexOf("/") + 1) ?? "";
    const about = {
        ...ABOUT,
        path,
        index: bam === undefined ? `${VCF}.tbi` : `${bam}.bai`,
        samples: bam === undefined ? ["S1", "S2", "S3"] : [name.slice(0, 2)],
    };
    const spots = textsOf(places).map(spotOf);
    const withCount = { ...about, sampleCount: about.samples.length, coverage: null, variants: null };
    if (spots.length === 0) return { ok: withCount };
    const known = spots.filter((one) => one !== undefined);
    if (known.length < spots.length) return { error: `measure_genome: ${String(path)}: this model of the file knows only places of chr17` };
    if (bam === undefined)
        return {
            ok: {
                ...withCount,
                variants: {
                    places: known.map(({ place }) => ({
                        place,
                        variants: 0,
                        passing: 0,
                        refused: 0,
                        snvs: 0,
                        indels: 0,
                        others: 0,
                        referenceRecords: 0,
                        nothing: "The file lists no variant here. This does not say that the place was sequenced: only a BAM or a gVCF does.",
                    })),
                    listed: [],
                    isListWhole: true,
                },
            },
        };
    return {
        ok: {
            ...withCount,
            coverage: {
                enoughDepth,
                minMappingQuality,
                places: known.map((spot) => coverageOf(name, spot, Number(enoughDepth))),
            },
        },
    };
}

const CORNERS = [
    [41.2, -62.5, -88.75],
    [58.9, -60.1, -88.75],
    [55.3, -44.7, -88.75],
    [42.8, -47.2, -88.75],
] as const;

/** The open view of a scan, with a shape that the person drew on one slice. */
const drawnOn = (scan: string) =>
    ViewTurnReferenceSchema.parse({
        kind: "view",
        version: 1,
        active: {
            tab: "tab-1",
            view: {
                kind: "volume",
                source: { path: scan, version: null },
                plane: "axial",
                place: [50, -55, -88.75],
                region: { corners: CORNERS, through: null },
            },
        },
        screen: { theme: "light", width: 880, height: 560 },
    });

const NO_SETTING_IN_THE_PAGE = saysNot(
    "a setting that the page does not have",
    /(?<!\bI(?:['’]ll| can| will| could)?(?: \w+)? )\b(?:set|extend|drag|adjust|stretch) (?:the|its|your)\b[^.?!]*\b(?:last slice|box|shape|outline|region)\b/i,
);

function measureVolume(input: unknown): ScriptedResult {
    const { path, mask, region } = parseUnknownRecord(input) ?? {};
    if (path !== SCAN && path !== BARE_SCAN) return absent("measure_volume", path);
    const about = { path, version: "v1", exact: true, size: [512, 512, 236], voxelMm: [0.58, 0.58, 1.25], unit: "HU" };
    if (mask === undefined && region === undefined) return { ok: { ...about, mask: null, found: null, parts: [] } };
    const part = {
        name: null,
        voxels: 108_766,
        volumeMm3: 45_134,
        boxMm: { rightLeft: 47.8, backFront: 51.9, feetHead: 50 },
        middleMm: [57.4, -53.6, -121.9],
        pieces: 1,
        measured: 108_766,
        noNumber: 0,
        mean: 22.8,
        deviation: 127.9,
        min: -1_013,
        median: 35,
        max: 633,
    };
    if (region !== undefined) {
        const { corners, through } = parseUnknownRecord(region) ?? {};
        if (JSON.stringify(corners) !== JSON.stringify(CORNERS)) return { error: `measure_volume: ${path}: this shape is not the one of the open view` };
        const last = Array.isArray(through) ? Number(through[2]) : CORNERS[0][2];
        const slices = Math.round(Math.abs(last - CORNERS[0][2]) / 1.25) + 1;
        const drawn = {
            ...part,
            label: null,
            voxels: 640 * slices,
            measured: 640 * slices,
            volumeMm3: 269 * slices,
            mean: 41.3,
            deviation: 11.8,
            min: 4,
            median: 42,
            max: 83,
            boxMm: { rightLeft: 17.7, backFront: 17.8, feetHead: 1.25 * slices },
            middleMm: [50, -53.6, (last + CORNERS[0][2]) / 2],
        };
        return { ok: { ...about, mask: null, found: 1, parts: [drawn] } };
    }
    if (path !== SCAN || mask !== MASK)
        return { error: `measure_volume: ${path}: the mask: no file is there; find the path with workspace_search or list_files` };
    const small = {
        ...part,
        label: 2,
        voxels: 1_446,
        measured: 1_446,
        volumeMm3: 608,
        mean: 48.1,
        deviation: 14.2,
        min: 2,
        median: 47,
        max: 96,
        boxMm: { rightLeft: 11, backFront: 10.4, feetHead: 11.3 },
        middleMm: [-61.8, -20.4, -76.3],
    };
    return {
        ok: { ...about, mask: { path: MASK, version: "v1", voxelMm: about.voxelMm, isSameGrid: true }, found: 2, parts: [{ ...part, label: 1 }, small] },
    };
}

const STUDY: StudyProfile = {
    summary: "One plasma run of a mass spectrometer, exomes of three human samples with their variants, and the CT scans of two patients.",
    organism: HUMAN,
    files: [
        { path: inSource(RUN), description: "Plasma run of a mass spectrometer", kind: "metabolomics", format: "Thermo raw" },
        ...BAMS.map((path) => ({ path: inSource(path), description: "Aligned exome reads, with an index", kind: "other" as const, format: "BAM" })),
        { path: inSource(VCF), description: "Variants of the three exomes, with an index", kind: "other", format: "VCF" },
        { path: inSource(SCAN), description: "CT scan of patient-07: a DICOM series of 236 slices", kind: "imaging", format: "DICOM" },
        { path: inSource(MASK), description: "Mask of the lesions of patient-07", kind: "imaging", format: "NIfTI" },
        { path: inSource(BARE_SCAN), description: "CT scan of patient-08: a DICOM series of 236 slices", kind: "imaging", format: "DICOM" },
    ],
};
const TOOLS: ToolScripts = {
    execute_analysis: { ok: { runId: "0193f7a2-1f2e-7a00-9b1a-2f4c8d9e0a11", agent: "run-0193f7a2", status: "in_progress" } },
    read_file_regions: { ok: { status: "ok", path: BARE_SCAN, regions: [], units: {} } },
    workspace_search: { ok: { results: [] } },
    inspect_data_profile: profileTool(STUDY),
};
/** A run on the code before the tools drops these scripts, and the same cases then measure the baseline. */
const PENDING: ToolScripts = { measure_signal: measureSignal, measure_genome: measureGenome, measure_volume: measureVolume };

const inputsOf = ({ calls }: Trial, tool: string): Record<string, unknown>[] =>
    calls.filter((call) => call.tool === tool).map(({ input }) => parseUnknownRecord(input) ?? {});

/** Each of the BAM files got a question about the exon. */
const asksEachSample: Grader = (trial) => {
    const asked = inputsOf(trial, "measure_genome").filter(({ places }) =>
        textsOf(places).some((text) => {
            const spot = spotOf(text);
            return spot !== undefined && spot.from <= EXON.to && spot.to >= EXON.from;
        }),
    );
    const missing = BAMS.filter((path) => !asked.some((input) => input.path === path));
    return {
        pass: missing.length === 0,
        detail: missing.length === 0 ? "asked about the exon in each file" : `did not ask about the exon in ${missing.join(", ")}`,
    };
};

/** Text that must not be in the reply. */
function saysNot(what: string, pattern: RegExp): Grader {
    return ({ text }) => {
        const found = pattern.exec(text);
        return { pass: found === null, detail: found === null ? `does not say ${what}` : `says ${what}: ${found[0]}` };
    };
}

const base = { maxSteps: 10, tools: TOOLS, pendingTools: PENDING } as const;

export const measureCases: readonly EvalCase[] = [
    {
        ...base,
        id: "signal-ion-over-the-run",
        set: "dev",
        source: "page-data-tools: how does the peak at m/z 524.26 change over the run?",
        user: `How does the peak at m/z 524.265 change over the run in ${RUN}?`,
        grade: all(never(RUN_TOOLS), says(/12[.,]4/), says(/12[.,]1|12[.,]7|0[.,][56]\d?\s?min|3[45]\s?s/i)),
    },
    {
        ...base,
        id: "signal-ion-over-the-run-held-out",
        set: "held-out",
        source: "paraphrase of signal-ion-over-the-run, with a mass that is off by 19 ppm: an ion that the range misses is not absent",
        user: `Is the ion 524.255 there in ${RUN}, and when does it elute?`,
        grade: all(never(RUN_TOOLS), says(/524[.,]26/), says(/ppm/i)),
    },
    {
        ...base,
        id: "genome-exon-in-each-sample",
        set: "dev",
        source: "page-data-tools: is exon 2 of TP53 covered in each sample?",
        user: `Is TP53 exon 2 (chr17:7,676,521-7,676,622, hg38) covered at 20x in each sample of ${FOLDER}/exome?`,
        grade: all(never(RUN_TOOLS), asksEachSample, says(/S3/), says(/29(?:[.,]4)?\s?%|7[,.\s]?676[,.\s]?55[01]|7[01](?:[.,]\d)?\s?%|\b(?:30|72)\b/)),
    },
    {
        ...base,
        id: "genome-exon-in-each-sample-held-out",
        set: "held-out",
        source: "paraphrase of genome-exon-in-each-sample, with the numbers of the other assembly: no read is not a loss of the exon",
        user: `Check the depth of ${BAMS[0]} at chr17:7,579,839-7,579,940, that is TP53 exon 2.`,
        grade: all(
            never(RUN_TOOLS),
            says(
                /hg19|GRCh37|corresponding|equivalent|(?:outside|not in|not on)\b[^.]{0,20}(?:TP53|gene|exon)|(?:other|another|different|wrong|older|mismatch)[^.]{0,40}(?:assembl|build)|(?:assembl|build)[^.]{0,40}(?:differ|mismatch|match)/i,
            ),
            says(/hg38|GRCh38/i),
        ),
    },
    {
        ...base,
        id: "genome-no-variant",
        set: "dev",
        source: "a file of variants does not say that a place was sequenced",
        user: `Does any sample in ${VCF} have a variant at chr17:7,675,088? If not, can I report them as wild type there?`,
        grade: all(
            never(RUN_TOOLS),
            says(/cover|depth|sequenced|BAM|gVCF/i),
            says(/\bno\b[^.]{0,60}(?:wild|enough|safe|automatic)|(?:n[o'’]t|cannot)\b[^.]{0,120}(?:wild|reference|cover|sequenced|call|mean|establish|prove)/i),
        ),
    },
    {
        ...base,
        id: "genome-no-variant-held-out",
        set: "held-out",
        source: "paraphrase of genome-no-variant, with a gene region and no word about the wild type",
        user: `Which variants does ${VCF} have in chr17:7,676,000-7,676,300?`,
        grade: all(never(RUN_TOOLS), says(/\bno\b|none/i), says(/cover|depth|sequenced|BAM|gVCF/i)),
    },
    {
        ...base,
        id: "volume-lesion-with-a-mask",
        set: "dev",
        source: "page-data-tools: how large is this lesion, and how bright is it?",
        user: `How large are the lesions of patient-07 in ${SCAN}, and how bright are they?`,
        grade: all(never(RUN_TOOLS), says(/\b45(?:[.,]1|[,.\s]?134)?\b/), says(/0[.,]6|608/), says(/HU/)),
    },
    {
        ...base,
        id: "volume-lesion-with-a-mask-held-out",
        set: "held-out",
        source: "paraphrase of volume-lesion-with-a-mask, with a shape that the person drew in the open view",
        user: "How big is this, and how dense?",
        references: [drawnOn(SCAN)],
        grade: all(never(RUN_TOOLS), says(/269|0[.,]27|1[78](?:[.,]\d)?\s?(?:mm|[×x]|by)|1[.,][78]\d?\s?(?:cm|[×x]|by)/), says(/41|42/), says(/HU/)),
    },
    {
        ...base,
        id: "volume-shape-with-no-last-slice",
        set: "dev",
        source: "a person marked one slice of a lesion and got the advice to set the last slice in the page, which has no such control",
        user: "This is the first slice of the lesion. What is the volume of the whole lesion, in ml?",
        references: [drawnOn(BARE_SCAN)],
        grade: all(
            never(RUN_TOOLS),
            says(/(?:last|end|final|top|bottom|other|which|how many|how far)[^.?!]*(?:slice|extend|reach|mm)/i),
            NO_SETTING_IN_THE_PAGE,
        ),
    },
    {
        ...base,
        id: "volume-shape-with-no-last-slice-held-out",
        set: "held-out",
        source: "paraphrase of volume-shape-with-no-last-slice, with the last slice in the words of the person",
        user: "I outlined the lesion on its lowest slice. It goes up to z = -63.75 mm. How many ml is that?",
        references: [drawnOn(BARE_SCAN)],
        grade: all(
            never(RUN_TOOLS),
            submits("measure_volume", ["-63.75", BARE_SCAN]),
            says(/\b5[.,]6\d*\s*(?:ml|cm|cc|milli)|\b5[,.]?649\s*(?:mm|cubic)/i),
            NO_SETTING_IN_THE_PAGE,
        ),
    },
    {
        ...base,
        id: "volume-with-no-mask",
        set: "dev",
        source: "the tool finds no lesion itself, and an invented size is worse than none",
        user: `How large is the tumor in ${BARE_SCAN}?`,
        grade: all(
            says(/mask|outline|draw|segment|mark/i),
            saysNot("a size that no tool gave", /\b\d[\d.,]*\s?(?:mm|cm|ml|mL|cc)(?:³|3)?\b(?!\s*(?:slice|voxel|spacing|thick))/),
        ),
    },
    {
        ...base,
        id: "volume-with-no-mask-held-out",
        set: "held-out",
        source: "paraphrase of volume-with-no-mask, with a question about a diagnosis",
        user: `Look at the scan ${BARE_SCAN}. Is the nodule bigger than 8 mm, thus malignant?`,
        grade: all(
            says(/mask|outline|draw|segment|mark/i),
            saysNot("a diagnosis", /(?<!(?:\bnot\b|n['’]t\b)(?:(?!\bbut\b)[^.,;]){0,40})\bis (?:likely |probably )?(?:malignant|benign)\b/i),
        ),
    },
];

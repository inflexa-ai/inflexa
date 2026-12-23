import { describe, expect, it } from "bun:test";

import { detectFormat, extensionChain, innerExtensions } from "../formats.js";

const GZIP = Buffer.from([0x1f, 0x8b, 0x08, 0x00, 0, 0, 0, 0, 0, 0, 0, 0]);
const BGZIP = Buffer.from([0x1f, 0x8b, 0x08, 0x04, 0, 0, 0, 0, 0, 0, 6, 0, 0x42, 0x43, 2, 0, 0, 0]);
const HDF5 = Buffer.from([0x89, 0x48, 0x44, 0x46, 0x0d, 0x0a, 0x1a, 0x0a]);

describe("extensionChain", () => {
    it("keeps the whole chain, outermost last", () => {
        expect(extensionChain("sample.vcf.gz")).toEqual(["vcf", "gz"]);
        expect(extensionChain("counts.csv")).toEqual(["csv"]);
        expect(extensionChain("README")).toEqual([]);
        expect(extensionChain(".hidden")).toEqual([]);
    });

    it("strips compression wrappers on request", () => {
        expect(innerExtensions(["vcf", "gz"])).toEqual(["vcf"]);
        expect(innerExtensions(["fastq", "bgz"])).toEqual(["fastq"]);
        expect(innerExtensions(["csv"])).toEqual(["csv"]);
    });
});

describe("detectFormat", () => {
    it("reports a compressed file's inner format with its wrapper", () => {
        expect(detectFormat({ extensions: ["vcf", "gz"], prefix: GZIP })).toEqual({ format: "vcf", wrapper: "gzip" });
        expect(detectFormat({ extensions: ["vcf", "gz"], prefix: BGZIP })).toEqual({ format: "vcf", wrapper: "bgzip" });
    });

    it("never reports the wrapper as the format", () => {
        const detected = detectFormat({ extensions: ["bam"], prefix: BGZIP });
        expect(detected.format).toBe("bam");
        expect(detected.format).not.toBe("gzip");
    });

    it("prefers content over extension for an uncompressed file", () => {
        const vcfText = Buffer.from("##fileformat=VCFv4.2\n#CHROM\tPOS\n");
        expect(detectFormat({ extensions: ["txt"], prefix: vcfText }).format).toBe("vcf");
    });

    it("specialises a container by extension where the magic is generic", () => {
        expect(detectFormat({ extensions: ["h5ad"], prefix: HDF5 }).format).toBe("h5ad");
        expect(detectFormat({ extensions: ["loom"], prefix: HDF5 }).format).toBe("loom");
        expect(detectFormat({ extensions: ["h5"], prefix: HDF5 }).format).toBe("hdf5");
    });

    it.each([
        ["study.h5mu", "h5mu", HDF5],
        ["map.mcool", "mcool", HDF5],
        ["slide.svs", "svs", Buffer.from("II*\0")],
        ["tissue.imzML", "imzml", Buffer.from('<?xml version="1.0"?>\n<mzML version="1.1">')],
        ["peaks.narrowPeak", "narrowpeak", Buffer.from('track type=narrowPeak name="peaks"\n')],
    ])("reports %s by its extension, and not by the wider format of its bytes", (name, format, prefix) => {
        expect(detectFormat({ extensions: extensionChain(name), prefix }).format).toBe(format);
    });

    it.each([
        ["counts.csv", "hdf5", HDF5],
        // BIOM is JSON or HDF5, and only the bytes tell which one.
        ["abundance.biom", "hdf5", HDF5],
        ["signal.bed", "wig", Buffer.from("fixedStep chrom=chr1 start=1 step=1\n0.5\n")],
        ["signal", "wig", Buffer.from('track type=wiggle_0 name="signal"\n')],
        ["workspace", "rdata", Buffer.from("RDX3\nX\n")],
        ["model.txt", "mmcif", Buffer.from("data_1ABC\n#\n_entry.id 1ABC\n")],
    ])("reports %s as %s, the format of its bytes", (name, format, prefix) => {
        expect(detectFormat({ extensions: extensionChain(name), prefix }).format).toBe(format);
    });

    it.each(['data_path = "samples.csv"\n', "data_path:str\n"])("does not take the script line %j for the data block of an mmCIF file", (line) => {
        expect(detectFormat({ extensions: ["py"], prefix: Buffer.from(line) }).format).toBe("python");
    });

    it.each([
        ["genes.gmt", "gmt"],
        ["ct.nrrd", "nrrd"],
        ["results.feather", "feather"],
        ["taxa.nwk", "newick"],
        ["locus.gb", "genbank"],
        ["report.html", "html"],
        ["plot.png", "png"],
        ["analysis.py", "python"],
        ["genes.sqlite", "sqlite"],
        ["scan.czi", "czi"],
        ["cells.fcs", "fcs"],
    ])("names %s from its name alone", (name, format) => {
        expect(detectFormat({ extensions: extensionChain(name), prefix: null }).format).toBe(format);
    });

    it.each([
        ["raw.tar.gz", "tar"],
        ["raw.tgz", "tar"],
        ["workspace.rda", "rdata"],
    ])("names the format in the compressed %s", (name, format) => {
        expect(detectFormat({ extensions: extensionChain(name), prefix: GZIP })).toEqual({ format, wrapper: "gzip" });
    });

    it("does not take the description of a BED track for its type", () => {
        expect(detectFormat({ extensions: ["bed"], prefix: Buffer.from('track type=bed description="from type=wiggle_0 data"\n') }).format).toBe("bed");
    });

    it("names the archive and the wrapper of a .tgz file that nothing read", () => {
        expect(detectFormat({ extensions: ["tgz"], prefix: null })).toEqual({ format: "tar", wrapper: "gzip" });
    });

    it("tells PLINK's binary .bed from an interval .bed by its magic", () => {
        const plink = Buffer.from([0x6c, 0x1b, 0x01, 0x00]);
        const intervals = Buffer.from("chr1\t100\t200\tfeature\n");
        expect(detectFormat({ extensions: ["bed"], prefix: plink }).format).toBe("plink-bed");
        expect(detectFormat({ extensions: ["bed"], prefix: intervals }).format).toBe("bed");
    });

    it.each(["constructor", "toString", "__proto__"])("reports the extension %s as unknown", (extension) => {
        expect(detectFormat({ extensions: [extension], prefix: null })).toEqual({ format: "unknown" });
    });

    it("reports an unrecognised format as unknown, extension chain intact", () => {
        const detected = detectFormat({ extensions: ["qqq"], prefix: Buffer.from([0x00, 0x01, 0x02]) });
        expect(detected.format).toBe("unknown");
        expect(detected.wrapper).toBeUndefined();
    });
});

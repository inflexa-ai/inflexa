/** The value model that the build of the report view takes, keyed by block id. */

/** One statistic of a chart: the label of the block, and the value of the cell that the statistic binds. */
export type RenderStatistic = {
    label: string;
    value: string | number;
};

/** The second table of a chart: the rows of the track binding, and the optional column order. */
export type RenderTrack = {
    rows: Array<Record<string, string | number>>;
    columns?: string[];
};

/** The trees of the category axes of a chart: the rows of the tree binding of each axis, with its optional column order. */
export type RenderTrees = {
    x?: RenderTrack;
    y?: RenderTrack;
};

/**
 * The value that one block resolves to, as a closed union. A `scalar` gives one number or one string. A
 * `table` gives the rows and the optional column order. A `file` gives the pinned path of a figure.
 *
 * A `table` carries `total` when a row bound cut the rows of the artifact. The renderer states the shown
 * count against it. A table with no bound carries none, and the row count answers for it.
 *
 * The `table` of a chart also carries the value of each statistic, in block order, the track, and the tree of
 * each axis, where the block declares them. A table block declares none of them.
 */
export type RenderValue =
    | { type: "scalar"; value: string | number }
    | {
          type: "table";
          rows: Array<Record<string, string | number>>;
          columns?: string[];
          total?: number;
          statistics?: RenderStatistic[];
          track?: RenderTrack;
          trees?: RenderTrees;
      }
    | { type: "file"; path: string };

/**
 * One typed fault of a view. `blockId` names the block. `kind` names the class of the fault. `detail`
 * names what the block expected.
 */
export type RenderProblem = {
    blockId: string;
    kind: "missing-value" | "wrong-shape" | "invalid-chart-input" | "unreadable-figure" | "view-too-large";
    detail: string;
};

/** The value map that the build takes, keyed by block id. */
export type RenderValues = Record<string, RenderValue>;

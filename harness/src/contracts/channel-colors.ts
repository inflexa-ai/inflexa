/**
 * The colors and the first channels of an image with channels. The app and the picture of the agent both take them, thus a person and the
 * agent see the same picture.
 *
 * Browser-safe: imports nothing.
 */

/** The most channels that an image shows at a time. */
export const CHANNEL_LIMIT = 8;

/** Blue, green, red, magenta, yellow, cyan, orange, and white. They read on black in each theme. */
export const CHANNEL_COLORS = ["#235efa", "#29e34a", "#ff3534", "#ee2def", "#f8ea21", "#2cecf5", "#fe8c2c", "#dedede"] as const;

const GROUND_COLOR = 0;
/** The colors that a channel takes when its whole name is the color. */
const COLOR_NAMES: ReadonlyMap<string, number> = new Map(Object.entries({ Blue: 0, Green: 1, Red: 2 }));
/** The stains of each nucleus. They draw under the markers, in blue. */
const GROUND_STAINS: ReadonlySet<string> = new Set(["dapi", "hoechst", "hoechst33342", "draq5", "dna"]);
/** The colors of the markers that share a panel most often, thus two of them seldom ask for one color. */
const MARKER_COLORS: ReadonlyMap<string, number> = new Map(
    Object.entries({ cd8: 1, cd8a: 1, panck: 2, cytokeratin: 2, ki67: 3, cd20: 4, cd3: 5, cd3e: 5, cd68: 6, cd4: 7 }),
);
/** The red, the green, and the blue of a color picture, by the names that the data reader gives to the channels of an image of colors. */
const PICTURE_COLORS: ReadonlyMap<string, string> = new Map(Object.entries({ Red: "#ff0000", Green: "#00ff00", Blue: "#0000ff" }));
/** The channel of an image of colors that holds no light. */
const ALPHA = "Alpha";

/** The name in the file of a channel with a number after its name, which the data reader adds to a repeated name. */
function nameInFile(name: string): string {
    const at = name.lastIndexOf(" (");
    return at !== -1 && name.endsWith(")") && Number.isInteger(Number(name.slice(at + 2, -1))) ? name.slice(0, at) : name;
}

const plainName = (name: string): string =>
    Array.from(nameInFile(name).toLowerCase())
        .filter((sign) => (sign >= "a" && sign <= "z") || (sign >= "0" && sign <= "9"))
        .join("");

/** The place in `CHANNEL_COLORS` of the color of each channel. The name decides it, thus a marker has the same color in each file. */
function placesOf(names: readonly string[]): number[] {
    const named = new Set(names.flatMap((name) => COLOR_NAMES.get(name) ?? []));
    const taken = new Set(named);
    return names.map((channel) => {
        const byName = COLOR_NAMES.get(channel);
        if (byName !== undefined) return byName;
        const name = plainName(channel);
        if (GROUND_STAINS.has(name) && !taken.has(GROUND_COLOR)) {
            taken.add(GROUND_COLOR);
            return GROUND_COLOR;
        }
        const markers = CHANNEL_LIMIT - 1;
        const own = MARKER_COLORS.get(name) ?? 1 + (Array.from(name).reduce((sum, sign) => (sum * 31 + (sign.codePointAt(0) ?? 0)) % 65_521, 7) % markers);
        const open = Array.from({ length: markers }, (_, next) => 1 + ((own - 1 + next) % markers)).filter((one) => !named.has(one));
        const color = open.find((one) => !taken.has(one)) ?? open[0] ?? own;
        taken.add(color);
        return color;
    });
}

export type ChannelLook = {
    /** `#rrggbb`. */
    readonly color: string;
    /** Whether the channel gives way to the light of the others, as a stain of the nuclei. */
    readonly ground: boolean;
    /** Whether the channel shows when nobody chose the channels. */
    readonly shown: boolean;
};

/** How each channel draws when nobody chose anything. */
export function channelLooks(names: readonly string[]): ChannelLook[] {
    const lights = new Set(names.filter((name) => name !== ALPHA));
    const isPicture = lights.size === PICTURE_COLORS.size && [...PICTURE_COLORS.keys()].every((name) => lights.has(name));
    let shown = 0;
    return placesOf(names).map((place, at): ChannelLook => {
        const name = names[at] ?? "";
        const isLight = !(isPicture && name === ALPHA);
        if (isLight) shown += 1;
        return {
            color: (isPicture ? PICTURE_COLORS.get(name) : undefined) ?? CHANNEL_COLORS[place] ?? CHANNEL_COLORS[GROUND_COLOR],
            ground: !isPicture && GROUND_STAINS.has(plainName(name)),
            shown: isLight && shown <= CHANNEL_LIMIT,
        };
    });
}

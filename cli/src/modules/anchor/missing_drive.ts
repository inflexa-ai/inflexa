import { dirname } from "node:path";
import type { UnclearPlace } from "../../api/anchors.ts";
import { errnoCode, isAbsence, isEmptyFolder, isLink, type PathLook } from "../../lib/fs.ts";
import { withinDeadline } from "../../lib/timer.ts";

/** How long the walk of {@link missingDriveAt} can take. */
const WALK_LIMIT_MS = 2_000;

/** The folders in which a system makes one folder for each drive that is connected. */
const DRIVE_FOLDERS = ["/Volumes", "/mnt", "/media", "/run/media"];

/** The folders that hold a folder of drives for each person. */
const PERSON_DRIVE_FOLDERS = ["/media", "/run/media"];

/** Whether the system makes a folder in `path` for each drive that is connected. */
function holdsDrives(path: string): boolean {
    return DRIVE_FOLDERS.includes(path) || PERSON_DRIVE_FOLDERS.includes(dirname(path));
}

/**
 * A place where a folder that is gone can still belong. `empty_folder`: the nearest folder that is there is empty, thus it is the
 * mount point of a drive that is not connected, or a folder whose only folder a person deleted. An empty folder in a folder of
 * drives is a mount point, thus it is a `drive`.
 */
export type MissingDrive = UnclearPlace | { readonly path: string; readonly reason: "empty_folder" };

/**
 * The place where a drive that is not connected can belong, for `path`, which is gone: the system gives the same answer
 * for a folder on such a drive and for a deleted folder. A link to nothing on the way up is such a place. Otherwise the
 * nearest folder that is there decides, because the mount point of a drive that is not connected is an empty folder, or
 * the system removed it from a folder of drives.
 */
export async function missingDriveAt(path: string, lookAt: (path: string) => Promise<PathLook>): Promise<MissingDrive | null> {
    const walk = { at: path };
    const answer = await withinDeadline(walkUp(walk, lookAt), WALK_LIMIT_MS, { unref: true });
    return answer.kind === "timeout" ? { path: walk.at, reason: "no_answer" } : answer.value;
}

/** The walk of {@link missingDriveAt} from `walk.at` to the folders above it. `walk.at` is where it is now. */
async function walkUp(walk: { at: string }, lookAt: (path: string) => Promise<PathLook>): Promise<MissingDrive | null> {
    for (; ; walk.at = dirname(walk.at)) {
        const at = walk.at;
        const drive: UnclearPlace = { path: at, reason: "drive" };
        const unreadable: UnclearPlace = { path: at, reason: "unreadable" };
        const look = await lookAt(at);
        if (look === "unreadable") return unreadable;
        if (look === "there") {
            if (holdsDrives(at)) return drive;
            const empty = await isEmptyFolder(at, "look for a drive that is not connected");
            if (empty.isOk()) return empty.value ? (holdsDrives(dirname(at)) ? drive : { path: at, reason: "empty_folder" }) : null;
            // A file is there, thus no drive belongs there.
            if (errnoCode(empty.error.cause) === "ENOTDIR") return null;
            // A folder that went away since the look, for example an unmount, is gone: the walk goes on.
            if (!isAbsence(empty.error.cause)) return unreadable;
        }
        const link = await isLink(at, "look for a link to a drive that is not connected");
        if (link.isErr()) return unreadable;
        // The root of a Windows drive is absent while the drive is not connected.
        if (link.value || dirname(at) === at) return drive;
    }
}

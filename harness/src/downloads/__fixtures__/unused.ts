import { refusingReadAccess } from "../../workspace/__fixtures__/read-access.js";
import { errAsync } from "neverthrow";
import { Pool } from "pg";

import { EMPTY_PROJECT_VIEW } from "../../workspace/project-view.js";
import type { DownloadToolBase } from "../../tools/downloads/download.js";

const REFUSED = { reason: "this test downloads nothing", suspend: false };

/** The deps of a download tool that a test declares and never calls. */
export const UNUSED_DOWNLOADS: DownloadToolBase = {
    options: { port: { folderOf: () => errAsync(REFUSED), filesComplete: () => errAsync(REFUSED) } },
    pool: new Pool(),
    readAccess: refusingReadAccess,
    resolveProjectView: () => Promise.resolve(EMPTY_PROJECT_VIEW),
};

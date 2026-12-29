import type { EvalCase } from "../lib/case.js";
import { analogyCases } from "./analogy.js";
import { cellCases } from "./cells.js";
import { cliHostToolCases } from "./cli-host-tools.js";
import { conversationCases } from "./conversation.js";
import { domainCases } from "./domain.js";
import { drugCases } from "./drug.js";
import { fileNoteCases } from "./file-notes.js";
import { formatCases } from "./formats.js";
import { imageCases } from "./images.js";
import { mdvCases } from "./mdv.js";
import { measureCases } from "./measures.js";
import { noViewCases } from "./no-view.js";
import { pictureCases } from "./picture.js";
import { plannerCases } from "./planner.js";
import { projectFileCases } from "./project-files.js";
import { reportCases } from "./report.js";
import { ladderCases, latitudeCases, replyCases } from "./runner.js";
import { resultNameCases } from "./result-names.js";
import { sandboxCases } from "./sandbox.js";
import { synthesisCases } from "./synthesis.js";

/** Each case of the suite. An id is unique across the files. */
export const allCases: readonly EvalCase[] = [
    ...conversationCases,
    ...pictureCases,
    ...noViewCases,
    ...cellCases,
    ...imageCases,
    ...measureCases,
    ...cliHostToolCases,
    ...projectFileCases,
    ...plannerCases,
    ...reportCases,
    ...analogyCases,
    ...synthesisCases,
    ...ladderCases,
    ...latitudeCases,
    ...replyCases,
    ...sandboxCases,
    ...domainCases,
    ...drugCases,
    ...mdvCases,
    ...resultNameCases,
    ...fileNoteCases,
    ...formatCases,
];

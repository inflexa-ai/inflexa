import { beforeEach, describe, expect, test } from "bun:test";

import { createProject, deleteProject } from "../../../db/primary_mutation.ts";
import { listDeletedProjects } from "../../../db/primary_query.ts";
import { asStr256 } from "../../../lib/types.ts";
import { freshDb } from "../../../test_support/db.ts";
import { fakePool } from "../../../test_support/fake_pool.ts";
import { clearDeletedProjects } from "../deleted_projects.ts";

/** The projects whose regions Postgres holds. */
let held: Set<unknown>;
let down = false;
/** The one project whose delete fails. */
let refused: string | undefined;
const pool = fakePool(({ text, values }) => {
    if (down || (refused !== undefined && values[0] === refused)) throw new Error("no connection");
    expect(text).toContain("DELETE FROM cortex_file_regions");
    held.delete(values[0]);
    return [];
});

function deleted(count: number): string[] {
    return Array.from({ length: count }, (_, i) => {
        const { id } = createProject({ name: asStr256(`P${i}`), description: null, tags: [] })._unsafeUnwrap();
        deleteProject(id)._unsafeUnwrap();
        return id;
    });
}

beforeEach(() => {
    freshDb();
    down = false;
    refused = undefined;
});

describe("the regions of the projects that a person deleted", () => {
    test("a delete while Postgres is down is done when it is up, more than one page of them (scenario: A delete while Postgres is down)", async () => {
        const gone = deleted(230);
        held = new Set(gone);
        down = true;
        await clearDeletedProjects(pool);
        expect([held.size, listDeletedProjects(300)._unsafeUnwrap().length]).toEqual([230, 230]);
        down = false;
        await clearDeletedProjects(pool);
        expect([held.size, listDeletedProjects(300)._unsafeUnwrap()]).toEqual([0, []]);
    });

    test("one delete that fails does not hold the others back", async () => {
        const [first, second] = deleted(2);
        held = new Set([first, second]);
        refused = first;
        await clearDeletedProjects(pool);
        expect([[...held], listDeletedProjects(9)._unsafeUnwrap()]).toEqual([[first], [first]]);
    });

    test("a project that is only absent from SQLite keeps its regions (scenario: An older copy of the SQLite file)", async () => {
        const [gone] = deleted(1);
        held = new Set([gone, "in-no-row"]);
        await clearDeletedProjects(pool);
        expect([...held]).toEqual(["in-no-row"]);
    });
});

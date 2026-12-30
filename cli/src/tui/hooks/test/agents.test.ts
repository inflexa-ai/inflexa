import { describe, expect, test } from "bun:test";

import { reporterOf } from "../agents.ts";

describe("the reporter of a report", () => {
    test("reads the agent of the tag of a report, and of the header of a report that a transcript stored before the tag", () => {
        expect(
            [
                'start_agent finished\n<from agent="planner-2" kind="report" generation="1">\n{}\n</from>',
                "start_agent finished\n[from planner-1, report, generation 1] This message comes from an agent.",
                '<from agent="planner-2" kind="progress" generation="1">\nworks\n</from>',
                "plain text",
            ].map(reporterOf),
        ).toStrictEqual(["planner-2", "planner-1", undefined, undefined]);
    });
});

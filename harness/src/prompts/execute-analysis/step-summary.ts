export function stepSummaryPrompt(artifactList: string, maxRequests: number): string {
    const artifacts = artifactList.trim().length > 0 ? artifactList : "(none — this step produced no output files)";
    return `Summarize the analysis you just completed as a markdown document, and give it
with one submit call. The step summary is the text of that call, exactly as you
submit it. You have ${maxRequests} model requests for this summary, the submit included.

Your full execution history — tool calls, code output, intermediate
results — is in your conversation context above. Use it for narrative and
intent.

Output files produced:
${artifacts}

Ground every quantitative claim in a persisted output file, and name the file by
its path below your working directory, or below its source for a project file:
\`files/samples.csv\`, never with an id of the platform.
A number that appears only in command stdout is not a citable result. When your
history does not show what a file holds, open it with read_file. Relative paths
resolve against this step's working directory, as they did during the step;
you may also read project files or prior-run outputs by absolute path if needed
for context.

Write a markdown summary that covers:
- key quantitative results, each from a persisted output file
- method choices and their rationale
- the limits that change what a result means

Use markdown headings and bullets freely — there is no fixed schema.
Match the length to what the step found: cover the substance, but do not
pad the summary with filler sections, restated context, or boilerplate. A
downstream step first sees only the opening of your summary, so put the
key results first.

With the summary, give a \`resultLine\` when the step has one result that a
person wants to know before they open it. A test that found nothing has such a
result, for example "0 of 14,200 genes pass padj 0.05". A setup, a conversion,
a copy, and a step with no output files have none: leave the line out. The
person already sees the title of the step and that it is complete, thus never
write one of them as the line.

If there are no output files, say so plainly — state that the step produced
no output files and summarize only what the execution history shows was
attempted. Do not synthesize results that no artifact backs. If a specific
number is not visible in any persisted artifact, omit it — do not explain why
it is missing.
`;
}

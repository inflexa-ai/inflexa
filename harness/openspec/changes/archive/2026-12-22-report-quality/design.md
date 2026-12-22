# Design

## Context

See proposal.md, "Why". Three facts of the code shape the design:

- The catalog of `run_script` shows each input type with no prose. Thus the descriptions of the block contract reach the agent only through `describe` or through the prompt.
- pi-codemode renders an input type over 16,000 characters as `unknown`. The input type of `add_block` is 73,146 characters with its prose, and 12,676 without it. Of the script tools of the conversation, planner, report, and analogy agents, only `add_block` and `change_block` are over the limit.
- `preview_report` gives the text of each metric and of each table. It gives no claim, thus the agent cannot see that a claim has no number.

## Goals / Non-Goals

**Goals:** the agent knows what each chart can show and how a claim prints, and a chart never misleads or draws empty.

**Non-Goals:** new block kinds, inline markup, a check of free prose, and a change of the number format of a table or a card.

## Decisions

1. **The prompt imports the text from the contract.** `prompts/report-session.ts` reads the `description` of the chart type field and of the prose field of a claim. A copy in the prompt can drift. All the descriptions of the contract in the prompt would cost about 73,000 characters. The guide costs about 2,500.
2. **`describe` takes a path in its one argument**, as `describe("add_block.block.encoding")`. A second function adds a name to the API text of each agent. A higher limit does not help, because the result of a script stops at 24,000 characters. The list of fields opens a field that is over the limit in place, thus one call shows each field that a second call can read whole.
3. **The API text of `run_script` does not change.** The output of `describe` tells how to read one field. Only the catalog entry of a tool that is over the limit with no prose changes, and today no tool is. Thus the prompt of each agent keeps its bytes.
4. **An empty bar refuses, and the harness does not exchange the channels.** The contract gives the channels one meaning in each orientation. A silent exchange would give a second way to write one chart. The test is "no cell of the value column holds a number", thus a table with some empty cells still draws.
5. **A name with no extension becomes `.csv`.** `render_chart` adds `.svg` in the same way. Each of the 33 sessions of the experiment lost a script to the refusal. A name with a different extension still refuses, because it names a format that the tool does not write.
6. **A chart uses the short form of the report under 0.0001.** The superscript digits print at about half the text size, and the 7 pt text of a print makes the minus vanish. Rich text could enlarge the exponent, but the label placement measures plain text. The short form has each digit at full size, and it is the form of the tables, the cards, and the prose. The helper that wrote the superscript goes.
7. **`Below a threshold`** is true for a point that misses one cut or both cuts. A name for each reason adds legend entries that the 89 mm export has no room for.

## Risks / Trade-offs

- [The guide makes the prompt longer] → The experiment used about 34 % fewer tokens with the guide. The report evals compare the volume.
- [The agent repeats a wrong number in a claim] → The free-numeral warning of the draft already names each number in prose, and the prompt tells the agent to compare each one with the evidence.
- [A journal wants a power of ten] → A co-author can change the text in the SVG export. The brief of this change puts the readable print first.

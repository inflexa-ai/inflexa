## Context

The app sends the view that the person has open with each message (`workbench-view`). The agent reads its names there.

## Decisions

- **One input for both tools.** The view of the contract, with only the members that the agent sets. A second, shorter form had its own names, and the agent had to translate.
- **`look` declares each member, and `show` does not.** Two full schemas take about 23,000 characters more in each request. `show` checks each view with the schema of `look`, and the evals show that both model families fill it.
- **An `update` beside the full view.** The person can change the view between their message and the answer. The app puts the `update` over the state that shows then, thus no change of the person gets lost. The full view opens when the file is not open.
- **The harness names no tab.** It does not know what is open when the card arrives.
- **`show` draws the chart itself.** The agent sees what the person gets, with one call less for each chart.

## Risks

- A chart that needs a correction reaches the person first. In the stored trials, this was 2 of 303 charts.

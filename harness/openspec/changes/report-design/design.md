# Design

## Context

- The option of a view is JSON, and a recorded report keeps it. The colors of the figures are values in it.
- `drawableOption` already stands between each option and each draw, in the harness and in a client.
- The sheet of the design is 740 px wide with a padding of 54 px, and a card has a padding of 14 px. Thus a chart body is 600 px wide.
- A picture in an `<img>` reads no font and no style of the page.

## Goals / Non-Goals

**Goals:** one look for the app, the HTML file, and the Word file, and a chart that reads on a dark ground.

**Non-Goals:** the line over the title and the line below it (the view does not hold them), a dark print, a download menu, a change of a scale or of a tick, and a new color of a light chart.

## Decisions

1. **A chart style applies at the draw, not in the option.** `drawableOption(option, style)` replaces the fixed colors and the font of the option with those of the style, by value, and only at the members that hold a color or a font. A name of a category is thus never a color. The other way is a symbolic name for each color in the option, but each client must then resolve the names, and an option is no longer one that the chart runtime draws. A recorded view needs no change for a new style.
2. **A custom series gets its colors in `itemPayload`.** `drawableOption` writes the ink, the guide, and the ground there. The chart runtime gives a renderer no access to its theme.
3. **Three styles.** `LIGHT_CHART_STYLE` and `DARK_CHART_STYLE` serve the page. `JOURNAL_CHART_STYLE` keeps Helvetica and the near-black ink for the figure files that a script writes for a paper.
4. **The dark series colors keep the hue and the order of the light ones.** The first eight pass the separation test for color-vision deficiency, and each one has a contrast of 3:1 or more against the sheet. The black of the light palette becomes a light gray. The sequential ramp lifts its dark end, thus a low value stays visible, and its lightness still grows with the value. The muted gray stays under 3:1, because it must recede.
5. **The page follows the reader with one media query for the screen.** The print matches no dark rule. The page script picks the chart style, and it draws the live charts again when the setting changes.
6. **The still picture is always light**, and it stands on a white ground. It is the print. A second dark picture doubles the size of the file for a reader with no script only.
7. **The references are `<details>` elements.** They open with no script. The page script opens the entry of a pressed number.
8. **The default width of a chart body on the page is 600 px.** A figure with a width of its own keeps it, up to the card. The derivation places names and thins labels for one width, thus that width must be the real one. The picture that the agent looks at has the same width. The zoom shows from 560 px.
9. **Word has no card with a radius**, thus a card is a table of one cell with a thin border. The file embeds Inter as two TTF files (340 KB after the compression), because a machine with no Inter shows Times in some readers. Arial is the stated alternate. The chain of a source renders in Courier New, which each reader has.
10. **The name of a script is the one-line description of its `run_script` call.** It is optional there, thus it is optional in the view. The name of a step comes from the plan of the run, and the pin reads it, because a report shows what the session pinned.

## Risks / Trade-offs

- [A narrower chart thins more labels] → The tooltip names each bar, and the text keeps its size. A window under 740 px keeps the labels that the option states, as before.
- [A new figure states a color that no style knows] → A test derives each chart type and refuses a color with a low contrast on the dark ground.
- [A reader ignores an embedded font] → The alternate font is stated, and the sizes stay.

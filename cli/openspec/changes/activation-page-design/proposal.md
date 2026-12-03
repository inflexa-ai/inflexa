# Proposal

## Why

The activation page of `inflexa gui` (#957) is plain HTML with about 10 lines of CSS. It looks raw, and it does not look like Inflexa Pro, which is the product that the page activates (issue #958).

## What Changes

- The inline style of the activation page gets the design values of Inflexa Pro (the `theme.css` of himmel): the colors of the light and the dark theme, the radius, the spacing, the type scale, and the look of a button, an input, a notice, and a code.
- The page shows the Inflexa wordmark as inline SVG above the name "Inflexa Pro", on a card.
- The page uses the system fonts. It loads no font, no image, and no other file from a remote host or from the server.
- The page keeps one inline style and one inline script, the CSP with their hashes, the states, and the text of #957.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `local-server`: a new requirement for the look of the activation page: the colors of Inflexa Pro, a light and a dark theme from the system, the inline SVG wordmark, and no file that loads.

## Impact

- Code: `cli/src/server/routes/gui.ts` (the style and the markup of the activation page). The script of the page does not change.
- No new dependency. The CSP of the page keeps its directives, with a new hash for the style.

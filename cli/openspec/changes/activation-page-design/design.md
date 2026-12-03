# Design

## Context

The page is three string constants in `cli/src/server/routes/gui.ts`: the style, the script, and the HTML. The CSP is `default-src 'none'` with the SHA-256 of the style and of the script. Thus:

- a `style=` attribute does not apply, because `style-src` holds one hash and no `'unsafe-inline'`
- an image, a font, or a CSS `url()` does not load, because `img-src` and `font-src` fall back to `'none'`
- inline SVG markup in the HTML is permitted, and the style can color it through its classes and `currentColor`

The script draws the content of `<main id="view">` again at each change of the state. It always adds an `h1` "Inflexa Pro" first. It sets the class `notice` on a notice and the class `button` on the sign-in link.

## Goals / Non-Goals

**Goals:**

- The page looks like a sign-in card of Inflexa Pro, in the light and the dark theme, at 390 px and 1280 px.

**Non-Goals:**

- A theme toggle, or the theme choice that Inflexa Pro stores in `localStorage`. The page follows `prefers-color-scheme` only.
- A change to the script, the states, or the text.

## Decisions

- **Copy the values, not the code.** The style declares the needed tokens of `himmel/packages/ui/src/theme.css` as custom properties with the same `oklch` values. Each token keeps its name of `theme.css`, the `--inflexa-` prefix included. The dark values go in `@media (prefers-color-scheme: dark)`. `:root` keeps `color-scheme: light dark`, thus the native parts of the browser (the scrollbar, the autofill) follow the theme. One value differs: the light `--inflexa-code-ground` is `var(--secondary)`, because the himmel value is white and the card is white. Alternative: ship the UI package of himmel. The issue refuses it, because it adds heavy dependencies.
- **System fonts.** Inflexa Pro uses Space Grotesk and Inter from `@fontsource`. A font file needs a `font-src` and a route that serves it. The page shows for a short time only, thus `system-ui` with the type scale of himmel (`text-sm` 0.875 rem for controls, a semibold heading) is enough. `ui-monospace` gives the code.
- **The wordmark is static markup outside `#view`.** The card is `<main>`. It holds the SVG wordmark and then `<div id="view">`, thus the script does not draw the wordmark again and does not change. The wordmark is the "inflexa" of `components/brand/inflexa-logo.tsx` of himmel, with the same paths, transforms, and viewBox. "inf" takes `--primary` and "lexa" takes `currentColor`, thus it follows the theme. The SVG has `role="img"` and the label "Inflexa".
- **The spacing and the type.** The card has the padding 2 rem (1.5 rem below 30 rem of width), the radius `--radius + 4px`, and `--inflexa-shadow-lg`. The blocks of the card have a gap of 0.75 rem. The text is 0.875 rem with the line height 1.5. The heading is 1.25 rem, semibold. The code is 1.5 rem, monospace, with a wide letter spacing.
- **Controls by element and class.** The style gives the button, the input, `a.button`, `.notice`, and `code` the look of the himmel `Button` (default variant, `h-9`, `rounded-md`, `text-sm font-medium`), `Input` (`h-9`, `border-input`, a 3 px focus ring of `ring/50`), and a warning notice (the warning tint and text). The form wraps at a narrow width. A `.notice` in a view with the key form (`signed_out`) uses the warning look. A `.notice` in a view with no form (`failed`, an error) uses the destructive look of the himmel Notice. CSS selects the look with `:has`, thus the script does not change. A divider comes before the key form, after the sign-in button or link. The key button has the secondary look when a primary action precedes it, and the primary look when it is the only action (`unlicensed`). Below 48 rem of width, the input text is 1 rem, because iOS zooms into a field with smaller text. From 48 rem of width, the input text is 0.875 rem, as in himmel. The focus has a transparent outline that forced colors paint.

## Risks / Trade-offs

- [The values drift from himmel] → The style names each token like `theme.css`, thus a later copy is a direct replacement. The page is not the product, and a small drift is permitted.
- [Inflexa Pro can store a theme choice that differs from the system] → The page then shows the theme of the system, and the app shows the stored theme after the reload. To read the stored choice changes the script, which #957 owns. The page shows for a short time only.
- [An `oklch` color in an old browser] → The browsers that Inflexa Pro supports read `oklch`, the same as the product.

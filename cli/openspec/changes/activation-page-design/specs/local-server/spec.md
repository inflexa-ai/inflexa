## ADDED Requirements

### Requirement: The activation page has the look of Inflexa Pro and loads nothing

The activation page MUST use the colors, the radius, and the control look of Inflexa Pro. It MUST have a light theme and a dark theme, and it MUST follow the color scheme of the system. It MUST show the Inflexa wordmark as inline SVG, an image with the label "Inflexa", and the name "Inflexa Pro". In the wordmark, "inf" MUST take the primary color and "lexa" the text color. It MUST use the system fonts. The page MUST load no file: no font, no image, no style sheet, and no script outside the page.

#### Scenario: The dark theme

- **WHEN** the system of the browser uses the dark color scheme
- **THEN** the page uses the dark colors of Inflexa Pro

#### Scenario: The wordmark

- **WHEN** a browser shows the activation page in each state
- **THEN** the page shows the inline SVG wordmark "inflexa" above the name "Inflexa Pro", in the colors of the theme

#### Scenario: The page loads nothing outside itself

- **WHEN** a browser shows the activation page in each state
- **THEN** the browser sends no request other than the page and the calls under `/api/v1/license`
- **AND** the page has no element with a `src` attribute, no `<link>` element, and no `url(`, `@import`, or `@font-face` in its style

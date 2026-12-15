## MODIFIED Requirements

### Requirement: Analysis pure helpers are tested
The suite SHALL verify `contains`/`canWrite`/`canRead` (`analysis/boundary.ts`, boundary-safe
containment so `/a/bc` is not inside `/a/b`), `makeBaseSlug` (NFKD kebab + symbol-only fallback),
`describeContext`/`plural` (per `ResolvedContext` variant), and `openerArgv` (darwin, WSL, and xdg; win32 has no argv,
because it calls `ShellExecuteW`), with the argv `open -R` of a reveal on darwin.

#### Scenario: containment is boundary-safe
- **WHEN** `contains("/a/b", "/a/bc")` is evaluated
- **THEN** it returns false (prefix-but-not-descendant is rejected)

#### Scenario: slug symbol-only fallback
- **WHEN** `makeBaseSlug` is given a symbol-only name
- **THEN** it returns the `analysis-<6 chars>` fallback form

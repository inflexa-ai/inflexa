## ADDED Requirements

### Requirement: Release binaries embed the skills and the report assets

Every compiled release target SHALL embed the repository-root `skills/` tree plus the report assets (the fonts and the picture library) as a single content archive, and the build SHALL bake a deterministic **content hash** — computed over the archived file set (sorted `path` + `sha256(bytes)`), independent of tar mtime/ownership — into the binary as a compile-time constant. The archive and its hash SHALL be produced by `scripts/build.ts` for every cross-compiled target, and the build's existing `--version` smoke test SHALL still pass.

The asset entries MUST come from the manifest that the harness exports, and the build MUST restate no file name of its own. Each entry names a staged file and a module specifier. The build MUST resolve each specifier through the installation of the harness. The packages that hold the assets are dependencies of the harness, and not of the CLI.

The build MUST refuse a specifier that does not resolve, thus a binary that misses a manifest entry never ships. The build MUST also refuse an empty manifest. An empty manifest writes no assets directory, and the boot then re-extracts on each run with nothing to say so.

#### Scenario: Build embeds content into each target

- **WHEN** `bun run build` (or `build:all`) compiles a target
- **THEN** the resulting binary carries the skills+assets archive internally and a baked content hash identifying that exact file set, with no separate content artifact emitted

#### Scenario: Identical content yields the same hash

- **WHEN** two builds embed byte-identical skills+assets trees
- **THEN** both bake the same content hash, and a changed file in any tree produces a different hash

#### Scenario: An unresolvable asset refuses the build

- **WHEN** a manifest specifier resolves to no file at build time
- **THEN** the build stops with a message that names that specifier, and it emits no binary

#### Scenario: An empty manifest refuses the build

- **WHEN** the manifest carries no entry at build time
- **THEN** the build stops, because a binary with no assets directory re-extracts on each run

#### Scenario: The manifest is the one source of the asset set

- **WHEN** a harness version adds an entry to the manifest
- **THEN** the next build packs that entry with no edit to the build script

## REMOVED Requirements

### Requirement: Release binaries embed the skills and the report page assets
**Reason**: The assets belong to the exports and the pictures of a report, not to a page.
**Migration**: Refer to "Release binaries embed the skills and the report assets".

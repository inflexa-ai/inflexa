## Why

A person asks for "the 50 largest nuclei" or for "these two clusters" as a region. Today a region has one outline of at most 64 corners. Thus the first question needs 50 regions, and the second one has no correct outline: on two real maps, 68 % and 71 % of the cells inside an outline around a fine cluster belong to another cluster.

## What Changes

- A region on an image or on a map of cells can have many outlines: `moreOutlines`, beside `corners`.
- A new kind of place, `cell_groups`, takes cells by the names of their groups in one column.
- The limit of 1 MiB for the places on one file counts each kind, and not only tables. Its constant is `MAX_FILE_REGION_BYTES`.
- `draw_file_region` makes one region with all outlines, or one by the names of the groups. It refuses a name that the file does not have.
- `read_file_regions` gives the first outlines of a region in a list, and all of them for one region.
- `measure_image` gives the radius of each object in pixels already, thus a script can make its outline.

## Capabilities

### Modified Capabilities
- `file-regions`: many outlines, the groups of cells, and the limit of the size.

## Impact

- **An app or a host of an earlier version** reads a new region with the place `unknown`, and each other region as before. A region with one outline has the same form as before.
- **`himmel`** shows a new region as unknown until it takes this version. Its text for `region_size_limit_reached` speaks of names only.
- **`cortex`** gives the new places through with no change of its routes. Its text for `region_size_limit_reached` speaks of names only, and one of its tests imports the old name of the constant.
- **`cli`**: the text for `region_size_limit_reached`.
- No migration: the place is a JSON value.
- Not in this change: the selection of such a region in a `View`, and a question to the data reader about a shape with many outlines.

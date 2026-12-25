# Design

## Decisions

**One rule for a hidden path.** The pass and the arrival of a download already leave out a hidden segment, except the metadata files of a Zarr store. The rule moves to `lib/source_entry.ts`, and `sourcePlacesOf` uses it. Each caller says if its path is a file, because the pass keeps no hidden folder and no link. Thus the place of a path and the content of the source agree.

**The other rules of the pass stay out.** The pass also leaves out links, noise folders such as `work`, and temporary files. A link needs the disk, and `sourcePlacesOf` reads only the database. A noise folder holds files of the person, thus the badge is no wrong statement about a result.

**The names tell a store.** The walk already has the names of each folder that it reads. The harness proves a store with the bytes of its metadata, and the walk must not open files. A folder with such a name and no store in it is rare, and it stays in the results as one entry.

## Risks

- A person who linked their own hidden folder of a source into the workspace gets a refusal for that link. The project never held those files.

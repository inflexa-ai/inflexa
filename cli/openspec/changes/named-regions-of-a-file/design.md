# Design

## Decisions

**The key is the inode and the birth time of the file when the harness first needs it.** Both stay through a rename, an edit in place, and the hard link that a pass makes, and each copy of the file gets others. One `lstat` reads them, thus a renamed file shows its regions at the first open, before a pass. The alternatives are the content, which needs a hash of a file of many GB at each open, and an id that the app writes into the file or beside it, which changes the folder of a person.

**A table row exists only for a file with a region.** Each other linked file has its identity as its key, and no row. Thus the harness follows a rename also for the note of a file and for the files of a finding, and the table stays small.

**The row keeps the key when the identity changes.** Many editors save a new file over the old one. The path is then the same, the identity is another one, and the key stays.

**After each pass, the rows get the place of their file.** The records since the last pass name the files that moved. An entry that is a copy has the identity of its original, whose path the items of the source give. The original counts only while its size and time are those of the record, because another file can come to its path after the pass. An original that is not there says nothing, and the row stays as it is. The content never names a file: two files can hold the same bytes. The pass itself does not change.

**A read never makes a key.** The list of a file with no region is empty, and only a new region writes a row.

**The delete of a project leaves a row until its regions are gone.** The regions are in Postgres, thus no foreign key removes them, and Postgres can be down at the delete. A region name can hold data of a patient, thus the delete must not be lost. The transaction of the delete writes the id into `deleted_projects`. The ready edge of the runtime and each later delete remove the regions of the listed projects, and then the rows. A sweep of the projects that SQLite does not hold is not used: it would delete the regions of live projects after a person restores an older SQLite file.

**A new file at an old path is told from a save by the renamed file.** It still has its identity in the folder of the path, or it is the second name of the staged entry. An analysis has no staged entry, thus there only the folder tells it.

**An agent that draws on a copy makes the key from the original.** The next pass can replace the copy, thus its own inode names nothing.

**`author` is always `null`.** The local app has one person and no account.

## Limits

- An editor that keeps a backup by a rename of the original takes the regions along to the backup.
- A new file at the path of a file that went to another folder shows the older regions in a source of copies until the next pass, and in an analysis always. The same is true in a folder of more than 2,000 names.
- When a person renames a file and draws on a new file at its old path, an agent that draws there before the next pass still reads the older staged entry. Its region shows on the new file, because this looks like a save.
- A file that leaves the source and changes at the same time is a new file. When a new file comes to its old path before the next pass, it gets the key, because this looks like a save.
- A file system that gives no birth time shows no identity. There a rename loses the key.
- A drive that gives other inodes after a new connection also loses the key at a rename.
- A file with two names in one source, of which none is the known one, keeps no place until one name goes.

# Design

## Decisions

**The key is the inode and the birth time of the file when the harness first needs it.** Both stay through a rename, an edit in place, and the hard link that a pass makes, and each copy of the file gets others. One `lstat` reads them, thus a renamed file shows its regions at the first open, before a pass. The alternatives are the content, which needs a hash of a file of many GB at each open, and an id that the app writes into the file or beside it, which changes the folder of a person.

**A table row exists only for a file with a region.** Each other file has its identity as its key, and no row. Thus the harness follows a rename also for the note of a file and for the files of a finding, and the table stays small.

**The row keeps the key when the identity changes.** Many editors save a new file over the old one. The path is then the same, the identity is another one, and the key stays.

**The pass stores the identity of the file of the person in the record of its staged entry.** It holds the `fstat` of that file when it links or copies it. Thus a copy has the identity of its original, and nothing asks later if an entry is a link or a copy. The keys of a source come from the records only, and no call looks at its disk. A look at the original after the pass is not used: another file can be at its path by then. The content never names a file: two files can hold the same bytes.

**One function places the rows, for a read, for a new key, and after a pass.** A row is at the path that shows its identity. When no path shows it, and a file with no row is at its path, that file is a save. When another row has the file at its path, or a pass that saw each file found none there, the row loses its path until its identity comes back.

**Between the records of a pass and the end of the pass, a new file at the path of a row is not decided.** The renamed file can get its record later. A read gives no key, and a new region of an agent gives an error. The end of the pass decides.

**A row that changed during a pass waits for the next pass.** A person can draw on a file that is newer than its record. The rows are compared with the rows at the start of the pass, thus no clock counts.

**The calls of one owner that look and then write run one after the other.** A look takes time, and a decision on an older look can give the key of one file to another one. One process of a data home has a runtime, thus a queue in the process is enough. A unique index on the identity refuses a second row for one file.

**A source says if its records show each file.** A pass removes the older record of a renamed file before it writes the newer one. It can stop between the two, and it can meet a file that it cannot read. `source_states.records_whole` is 0 from the first change of a record until a pass ends that saw each file. While it is 0, no answer says that a file is gone. A new file at the path of a row is not a save when the pass could not read a file that the pass before it did not name: that file can be the renamed one. A file that stays unreadable does not count again, else no save in its source would ever settle.

**A read never makes a key.** The list of a file with no region is empty, and only a new region writes a row.

**The delete of a project leaves a row until its regions are gone.** The regions are in Postgres, thus no foreign key removes them, and Postgres can be down at the delete. A region name can hold data of a patient, thus the delete must not be lost. The transaction of the delete writes the id into `deleted_projects`. The ready edge of the runtime and each later delete remove the regions of the listed projects, and then the rows. A sweep of the projects that SQLite does not hold is not used: it would delete the regions of live projects after a person restores an older SQLite file.

**A new file at an old path is told from a save by the renamed file.** It still has its identity in the folder of the path, or it is the second name of the staged entry. An analysis has no staged entry, thus there only the folder tells it.

**`author` is always `null`.** The local app has one person and no account.

## Limits

- An editor that keeps a backup by a rename of the original takes the regions along to the backup.
- A new file at the path of a file that went to another folder shows the older regions in a source of copies until the next pass, and in an analysis always. The same is true in a folder of more than 2,000 names.
- When a person saves a file and draws on the new file under another name before the next pass, the file gets a new key.
- A file that leaves the source and changes at the same time is a new file. When a new file comes to its old path before the next pass, it gets the key, because this looks like a save.
- A file system that gives no birth time shows no identity. There a rename loses the key.
- A drive that gives other inodes after a new connection also loses the key at a rename.
- A renamed file that two passes in sequence cannot read loses its key to a new file at its old path.
- A file that a rule keeps out of the source counts as gone, for example a renamed file with a dot name, or a file that needs a copy and has no consent to one. What the harness knows about it stays for 30 days.
- A source with a file that the server can never read keeps what the harness knows about gone files, because each answer is unsure.
- An empty file on exFAT and FAT32 has no lasting inode, thus it has no identity until it holds a byte.

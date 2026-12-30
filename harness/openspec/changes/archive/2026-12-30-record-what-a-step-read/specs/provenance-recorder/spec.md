## ADDED Requirements

### Requirement: The log has what a step read

For a step whose registration succeeded, the harness MUST keep one fact for each file outside the folder of the step that a command or a read tool of the step read. A file MUST have one name for each version that the step read, by each of its paths and by each of its readers. A read tool proves the version of its own read only. Thus a file has a second read, with a reason, when the host cannot say which version a command got. A command MUST name the same files as its inputs.

A file of the own step is no file of another place, also at its path in an index root, and no such read is a fact of the step. A command that read the file at its path in the index root MUST have it as an input with the reason `no-version`.

A file of another step MUST have the name of an output only when an output of the ledger names it, and when that step ended, and released each lease of its workflow, before the reader started. The clock of the database gives each time. A file of a chat MUST have the name of its item only at the version of the item.

When nobody can prove the version of a read, the fact MUST say so with one of these reasons:

- `not-in-view`: a command or the record of the host names the path, and the view of the start of the step does not hold it, or it is a record of the harness. A read tool got the version with its own view, thus it needs no proof of the start of the step.
- `no-answer`: a question about the read has no answer, a refusal, or no answer in 30 s. An absent path has this reason when a table that can show a file there gave no answer.
- `absent`: the host has no file there, and something shows that there was one, at this path or at another path of the file that somebody opened: a row of the harness, a read tool, the record of the host, or the version that the host gives for the other path. A data file and its index are one row of the listing, which shows the two. The row of a folder dataset shows none of its members.
- `version-changed`: the host knows only the version of now, or its record has two versions of the path.
- `no-version`: the host knows no version, or gives an empty one or one that is no well-formed Unicode.

The harness MUST examine the form of the versions that the host gives one time, where they enter. A list with another count, or with a version of another form, is no answer. It costs no other fact of the step.

A path outside each analysis and each index root, and an absent path that nothing shows as a file, MUST have no fact. No question about a read can stop the step.

A folder with more than 1,024 characters is never the output folder of an analysis. When the files of a step are in more than 1,000 folders that can be the output folder of an unknown analysis, the harness MUST ask the host for none of these folders, and each read in one of them MUST have the reason `no-answer`.

#### Scenario: A step reads files of other places

- **WHEN** a command reads a file of the project, a file of another analysis, a file of the own analysis, and a library of the system
- **THEN** the log has a read of each of the first three with its version, the command has them as inputs, and nothing names the library

#### Scenario: Two paths of one output

- **WHEN** a command reads the output of an earlier step at its path in the analysis and at its path in the index root, and a read tool reads it too
- **THEN** the log has one read, with the name that the maker gave

#### Scenario: A step that did not end

- **WHEN** a step reads a file of a step that can still write
- **THEN** the read has the version of the host, and not the name of the output

#### Scenario: A file of a step with no output

- **WHEN** two steps read a file in the folder of a step that completed, no output names the file, and its bytes changed between the two reads
- **THEN** each read has the version of the host, and the two reads have two names

#### Scenario: A canceled step that can still write

- **WHEN** a step starts after the cancel of an earlier step, reads a file of that step while its machine still writes, and the machine goes before the end of the reader
- **THEN** the read has the version of the host, and a second reader that got other bytes has another name

#### Scenario: The own step at its path in the index root

- **WHEN** a command reads a file of its own step at the path of the file in the index root, and the record of the host has the file too
- **THEN** the step has no read of it, and the command has it as an input with the reason `no-version`

#### Scenario: Two processes with two clocks

- **WHEN** the process that ends a step has a clock that is one hour ahead, and a later step reads its output
- **THEN** the read has the name of the output

#### Scenario: An analysis outside the list

- **WHEN** a step reads an output of an analysis of the project that the view does not name, at its path in the index root
- **THEN** the harness asks the host for the analysis of the folder, and the read has the name of the output
- **AND** the read has the reason `no-answer` when the host does not answer

#### Scenario: A list of too many folders

- **WHEN** the capture reports files in 1,001 folders that can be the output folder of an unknown analysis, and a file of the project
- **THEN** the host gets no question about a folder, each file in these folders has the reason `no-answer`, and the file of the project has its version

#### Scenario: A read with no known version

- **WHEN** the host cannot say which version of a file a step read
- **THEN** the log has a read with the reason

#### Scenario: A path with no file

- **WHEN** a program probes a path where the host has no file, and no row and no other reader shows one
- **THEN** the log has no read of it

#### Scenario: A lost file with two paths

- **WHEN** a read tool or a second command reads a file of an analysis at its path in the index root, and the host has no file at the path in the analysis that a command opened
- **THEN** the command has a read of the file with the reason `absent`

#### Scenario: A lost data file with an index

- **WHEN** a command opened `a.bam` and `a.bam.bai`, the listing has one row for the two, and the host has none of them now
- **THEN** the log has a read of each one with the reason `absent`

#### Scenario: A version of another form

- **WHEN** the host gives `{ kind: "unknown", now: null }` for one of two paths
- **THEN** each read of the question has the reason `no-answer`, and the step keeps its other facts

#### Scenario: A read tool counts the rows of a table

- **WHEN** the agent of a step reads the regions of a table, and a region has rows
- **THEN** the log has a read of the table with its version

#### Scenario: A downloaded file

- **WHEN** a step downloads a file and then reads it, and the host knows only its version of now
- **THEN** the read has this version and the source of the download

#### Scenario: A host that does not answer

- **WHEN** the question about the versions of the files throws, is refused, or gets no answer
- **THEN** the step completes, and each read of the question has the reason `no-answer`

#### Scenario: A record that the host does not give

- **WHEN** only the question about the record of the host has no answer
- **THEN** each read has the version that the host gives for its path, and the word of the reads is `no-answer`

### Requirement: The record of the host says what a step received

When the registry gives a record of the reads of a step, each file of the record MUST have a fact with its version, its parts, and its digest. A whole read with a digest MUST win over a part. All parts of one file together MUST give the union of their ranges and no digest, and no ranges when two of them have different units. The input of a command MUST have neither the parts nor the digest. When the record has two versions of one file by two paths, and the two reads are one fact, the read MUST have neither, because nobody can add the parts of two versions. This is also true for a read with no name.

The harness MUST examine the form of the record one time, where the record enters. A record with a value of another type, with another unit of its ranges, or with a path outside its index root is no answer.

An entry holds a digest only as `{scheme}:{hex}`. The scheme has lowercase letters, digits, and single hyphens, and the value has 64 to 128 lowercase hex digits. It holds at most 10,000 ranges, and each one has two whole numbers in their order. A digest of another form MUST cost only itself. Ranges of another form MUST cost themselves and the digest, because a digest of unknown ranges says nothing. The read MUST stay in each case.

#### Scenario: Two parts of one file

- **WHEN** the record has two parts of one output by two paths
- **THEN** the log has one read with the union of the parts, and with no digest

#### Scenario: A record of another form

- **WHEN** the record has one correct file, and one with the path `../../etc/x`
- **THEN** the record is no answer, each command has the version that the host gives for its path, and the word of the reads is `no-answer`

#### Scenario: A digest of another form

- **WHEN** the record has a file with the digest `blake3:0a`, and one with a range that ends before it starts
- **THEN** the log has a read of each file with its version, the first one with no digest, and the second one with no ranges and no digest

### Requirement: The log says if the reads of a step are complete

The last fact of a step MUST say `complete` or the first of these reasons that is true:

- the word of a refused record of the host, or `refused` when it is `complete` or no word. A word has at most 64 characters of `a-z`, `_`, and `-`, and a letter at each end
- `no-answer`: a question has no answer, also the question if a machine of the step stays
- `end-missing`: the record of the host has no end, or a machine of the step was still there after its release and before the host gave the record
- `disabled`, `truncated`, or `no-frame`: the capture of a command did not start, passed its limit, or gave no list
- `no-host-record`: the host has no record of the reads

#### Scenario: The word of the reads of a step

- **WHEN** the record of the host is complete, and the machine of the step stays after its release
- **THEN** the word is `end-missing`, and not `complete`

## MODIFIED Requirements

### Requirement: A file has one name

An output of a run MUST have the same name for its maker and for each reader, with each spelling of its path, and also when the reader does not know its hash. A file of a chat MUST have the name of its maker for each reader that has the item of the file. Two contents of one path MUST NOT have one name when the hash of the maker, the size of an output or of a file of a chat, or the version of each other file tells them apart. An output of a step that ended, with the size of its item, MUST have the name that its maker gave it, and the read MUST hold the version that the reader received. A file of a step that did not end, and a file that no item names, MUST NOT have the name of the output for a reader outside the step.

#### Scenario: An output before and after it moves

- **WHEN** a step of the analysis A writes `runs/R/S/output/x.csv`, a step of B reads it as `/A/runs/R/S/output/x.csv`, and another one reads it in the output folder of A in the project
- **THEN** the three have one name

#### Scenario: A command ran a script before an edit

- **WHEN** a step writes a script, runs it, edits it, and runs it again
- **THEN** the two commands use two files, and each one is the file of the write that made its bytes

#### Scenario: A step wrote the last bytes of a path two times

- **WHEN** a step writes the bytes A, then B, then A again to one path
- **THEN** the two writes of A are one file, which is the output, and the write of B is another file

#### Scenario: A step removed a file that it wrote

- **WHEN** a step writes the bytes A, then B, then C to one path, and then removes the file
- **THEN** the three writes are three files, and none of them has the name of the output

#### Scenario: A chat reads a file of a step that still runs

- **WHEN** a chat reads a script of a running step, and the step then edits the script and ends
- **THEN** the read has the version that the host gave, and it does not have the name of the last bytes of the script

#### Scenario: A file of a person in the folder of a run

- **WHEN** a person saves a file in the folder of an ended step of the run R, and no item of the harness has its path
- **THEN** a reader gives it the version of the host, and two contents of the file have two names
- **AND** no entry says that the run R made it

#### Scenario: A member of a dataset

- **WHEN** a step reads one file of a folder dataset that another step made
- **THEN** the file has the name that its maker gave it

#### Scenario: Somebody changed the output

- **WHEN** the file at the path of an output has another size than the item of the maker, and a reader gets the file or only its first lines
- **THEN** it has another name, which holds the version of the read

#### Scenario: Somebody replaced the output with a file of the same size

- **WHEN** two steps read an output of one size, and the host gives them two versions
- **THEN** the file has the name of its maker, and the two reads hold the two versions

#### Scenario: Output folders inside one another

- **WHEN** a path is in the output folders of two analyses, and one folder is inside the other
- **THEN** the file belongs to the analysis of the inner folder

#### Scenario: A file of a person beside the outputs

- **WHEN** the output folder is the root of a source folder, and a person has the file `reports/x.docx` there
- **THEN** it is a file of the project, and no analysis is its maker
- **AND** the same is true for the files `report-sessions/budget.csv` and `report-sessions/my files/x.csv`, which are in the folder of no session

### Requirement: A text in the log has no secret of a listed form

A free text of an entry MUST have no secret of a listed form. The free texts are the words of a command, the settings and the reasons of a template, the plan summary of a run, and the title of a report. The count of the words of a command line MUST stay. An entry MUST NOT have the environment of a command.

The secret words are the ones of the shown tool calls (`tool-call-values`): a name matches when it ends with the word, whatever its case, its `_`, and its `-`. The forms are:

1. Each secret format of `redactSecrets`, also when a blank or a line break splits it, for example an `sk-ant-` key, an AWS key, a GitHub token, a JWT, a `Bearer` token, or a connection string.
2. A private-key block.
3. The password of a URL, in `scheme://user:password@host`. A user with a `/`, a `?`, a `#`, or a blank is not in this form, and neither is a password with a `/`, an `@`, a quote, or a blank.
4. The credential of an option of `curl`, in each of these groups. A new option comes from the manual of `curl`, and not from an example.
   - A user or a certificate, a colon, and a password: `-u user:password`, `-uuser:password`, `--user user:password`, `--user=user:password`, and the same for `-U`, `--proxy-user`, `--cert`, and `--proxy-cert`.
   - A proxy with a user, `user:password@host`: `-x`, `--proxy`, `--proxy1.0`, `--preproxy`, `--socks4`, `--socks4a`, `--socks5`, and `--socks5-hostname`. The limits of form 3 are true here too, and the user and the password have at most 500 characters each.
   - The whole value: `--oauth2-bearer` and `--httpsig-key`. The names of `--pass`, `--proxy-pass`, `--tlspassword`, `--proxy-tlspassword`, and `--cookie` are secret names (form 5).

   `-E` and `-b` are no forms, because `grep -E 'chr1:100'` and `samtools view -b x.bam` have the same letters. The options can stand on the next line behind a backslash. The options of `curl` with no value can stand before the `u`, the `U`, or the `x` in one word, for example `-sSfu`. The user can have quotes, and then it can have blanks. The quote can also stand before the option. The option and the user can be two strings of a list, also on two lines. A user in a line has at most 500 characters and no line break. The user of a `-U` in a line ends at its quote, because `-U "$reads" --rg SM:s1` of an aligner has the same letter.
5. The value of an option with a secret name and one or two dashes, behind a blank, an `=`, or a line that goes on after a backslash. The option and the value can be two strings of a list, also on two lines. A value that starts with `--` is an option and no value. A value has a character that is no blank, no quote, no comma, no `\`, and no `]`.
6. The value of a secret name behind `=`, `==`, `+=`, `:=`, `=>`, `<-`, or `<<-`, with or without blanks around it: a variable, an argument of a function, a parameter of a URL, or an item of a map. The name can be in quotes and in brackets.
7. The value of a secret name behind `:`: a header, a cookie, a field of JSON, or a line of YAML. The name can be in quotes.
8. The value of a setting of a template with a secret name, whatever the value is.

From the start of the first secret on, the rest of the text MUST go, and the marker is at that place. The harness looks for no end of a secret. The start of a secret of the forms 4 to 7 is directly behind its `=`, its arrow, its `:`, or its option.

Each word of a command is a text of its own, thus the other words MUST stay. The next word of an option with a secret name is a value as a whole. The next word of such an option is a user and its password, whatever characters the user has.

More text than the secret goes. A secret in another form stays.

#### Scenario: A password in a command line

- **WHEN** a line of a shell has a password in a flag, in a URL, in a header, or in a variable, for example `PGPASSWORD=ab,cd psql -h db`
- **THEN** the entry has the line up to the place of the password, and then the marker
- **AND** it has no part of the password and no text behind it, thus not `psql -h db`

#### Scenario: A secret in one word

- **WHEN** a command has the words `env`, `PGPASSWORD=a b;c`, and `psql`
- **THEN** the entry has `env`, `PGPASSWORD=` with the marker, and `psql`

#### Scenario: Two secrets in one line

- **WHEN** a line has a secret of a listed form, and then a second one of the same form or of another one
- **THEN** the entry has no part of the two

#### Scenario: A line inside another line

- **WHEN** a command is `bash -c "cd /x && PGPASSWORD=\"a b\" psql -h db"`
- **THEN** the entry has `cd /x && PGPASSWORD=`, and no part of the password

#### Scenario: A setting with a secret name

- **WHEN** a template has the setting `db_password`
- **THEN** the entry has the name of the setting, and a marker in place of its value

#### Scenario: A text with no secret

- **WHEN** a text has only names such as `max_tokens`, a comparison, or an address with a port
- **THEN** the entry has the text with no change

### Requirement: A command names the version of the step that it read

For each file of its own step that a command read, its fact MUST name the version that was there at that time. The harness MUST look at the files that a write or a command named, after the write or the command and before the next one. A read MUST have a known version only when the look before the command and the look after it found the same version, the bytes of that version are known, and no command reported a folder above the file as written after that version was found. After such a report, a look before it MUST NOT show who wrote the file. In a folder that the capture does not watch, no look before a command MUST show that the command wrote the file. Each other read MUST have an unknown version with a reason. A read that the capture reported MUST stay, unless the path is a folder or the command made the file. A script that a command wrote and ran is a read with an unknown version, when its path is a word of the command line. When a hook reports that the command wrote the file and only the watch reports its open, the reason MUST be `open-of-write`. The fact MUST name a script of a command only when a hook reports that the command read it.

A look MUST NOT follow a link, and it MUST end in a limited time. A look that fails MUST NOT fail the write or the command before it. The log knows a change of a file only from its version: a change between a write and its look counts as a part of the write, and two changes that give one version count as one.

#### Scenario: A version that nobody saw

- **WHEN** a command writes a file, a second one reads it, and a third one writes it again
- **THEN** the read of the second one has an unknown version with the reason `replaced`

#### Scenario: A command that reads and writes one file

- **WHEN** a command writes a file that a tool wrote before, and a hook reports a read of it too
- **THEN** the read has an unknown version with the reason `replaced`

#### Scenario: A command that opens a file for a read and a write

- **WHEN** a hook reports only a write of a file, and the watch reports its open, for example with a `SELECT` or an `INSERT` of SQLite
- **THEN** the command has a read of the file with the reason `open-of-write`

#### Scenario: A database that came with its folder

- **WHEN** a command moves a folder with a database into place, also at a path that an earlier command used and in a folder with no watch, and the next command does a `SELECT` on the database
- **THEN** no fact names the second command as the writer of the database, and that command has a read of it with the reason `open-of-write`

#### Scenario: A command that only writes a script

- **WHEN** a command writes a script and runs no script
- **THEN** its fact names no script, and it has no read of that file

#### Scenario: A script that its command writes again

- **WHEN** one command writes a script, runs it, and writes it again
- **THEN** the command has a read of the script with an unknown version, and no entry says that it read the last bytes

#### Scenario: A program that no hook sees

- **WHEN** a program that no hook sees reads a file, and then the command moves another file over the path
- **THEN** the command has a read of the file with the reason `replaced`
- **AND** the reason is `open-of-write` when a program with a hook writes the file in place of the move

#### Scenario: Two folders that change places

- **WHEN** a command moves a folder away, reads a file of another folder at that path, and moves the first folder back
- **THEN** the read has an unknown version, and so has the read of a later command until somebody writes the file again

#### Scenario: A template and its own files

- **WHEN** a template puts its script and its other files in place, runs the script, and a later act changes only the script
- **THEN** the command has a read of the script and of each other file, each one with the version that the template put there

#### Scenario: A path that was no file

- **WHEN** a command opens a folder that a look found, a file that an earlier command removed, or a new file that it makes itself
- **THEN** its fact has no read of that path

#### Scenario: A path with a NUL

- **WHEN** the capture reports a path with a NUL and other paths
- **THEN** no fact has that path in any spelling, and each other path stays

#### Scenario: A link to a file outside

- **WHEN** a command names a link to a file outside the analysis
- **THEN** the harness opens no file outside, and a read of the link has an unknown version

#### Scenario: A path below too many folders

- **WHEN** the capture reports a path with more than 100 names below the folder of the step
- **THEN** the harness does not look at it, the other paths get their looks, and a read of it has an unknown version

#### Scenario: A disk that does not answer

- **WHEN** a look at a file gives no answer in its time
- **THEN** the step goes on, and a read of that file has an unknown version with the reason `no-answer`

#### Scenario: A list of too many paths

- **WHEN** the capture reports paths with more than 16 Mi characters in total, with the folders that lead to them
- **THEN** the paths at the start of the list get their looks, and a read of each other path has an unknown version

### Requirement: A crash of a step changes none of its facts

The facts of a step MUST be the same after a crash at each place of the step. The registration of a step MUST NOT count as done before its facts are kept. All facts of a step MUST be kept in one transaction, with the word of its reads as the last one. When the log has this word already, also from an execution or an end of the run at the same time, the transaction MUST keep nothing. A fact that the store refuses in each form costs only itself, but no fact of the step stands without the word. A defect of the facts MUST NOT stop the step. On a host with no log, the harness MUST keep no fact and look at no file, and the durable operations of a step MUST be the same as with a log.

#### Scenario: A crash in the middle of a step

- **WHEN** the process stops after some calls of a step, and a new execution continues the step
- **THEN** the log has the same facts as for a step with no crash

#### Scenario: A crash between a command and its record

- **WHEN** the process stops after a command ended and before its result is stored
- **THEN** the log has one fact for the command, with its files

#### Scenario: A crash after the registration

- **WHEN** the process stops after the facts of a step are kept and before its registration counts as done
- **THEN** the second execution adds no fact

#### Scenario: Two executions of one step at one time

- **WHEN** two processes execute one step at one time, and the host gives them different versions of a file
- **THEN** the log has all facts of one execution, and none of the other one

#### Scenario: The end of the run and the facts of a step at one time

- **WHEN** the end of a canceled run says `cut` for a step in an open transaction, and the step keeps its facts
- **THEN** the facts wait for this transaction, and none of them is kept when it commits

#### Scenario: The harness stops before the facts of a step are kept

- **WHEN** the harness stops while the store does not take the facts of a step
- **THEN** the step has no end, and the next process keeps its facts

#### Scenario: The harness stops between two pages

- **WHEN** the harness stops after it wrote a part of the facts of a step
- **THEN** no fact of the step is kept, and the next execution keeps its own list

#### Scenario: A defect of the facts

- **WHEN** the facts of a step cannot be made
- **THEN** the step completes, the diagnostics have one error, and the log says `no-facts` for the reads of the step

#### Scenario: A step on a host with no log

- **WHEN** a host with no log runs a step
- **THEN** no fact is stored, the harness looks at no file, and the durable operations of the step are the same as with a log

## ADDED Requirements

### Requirement: The log has what a step made

For a step whose registration succeeded, the harness MUST keep one fact for each version that a file tool wrote, one fact for each command that a machine took, and one fact for each result. A result MUST have the name of the output, and its fact MUST name the call that made its bytes. When nobody knows that call, the fact MUST name the step only. A version that is no result MUST NOT have the name of the output. A step whose registration did not succeed keeps none of these facts.

#### Scenario: An edited script

- **WHEN** a step writes a script, runs it, edits it, and runs it again
- **THEN** the log has the two versions, each one with its write, and each command names the version that it ran
- **AND** the output of the two commands names the second one as its writer

#### Scenario: A template runs its script

- **WHEN** the capture reports the script of a template also as a write of the command that runs it
- **THEN** the script has the call of the template as its writer, with the facts of the template

#### Scenario: A result with no known writer

- **WHEN** no act of the step wrote a result, for example the summary of the host
- **THEN** its fact names the step, and no command

#### Scenario: A file that is no result

- **WHEN** a step removes a file that a tool wrote, or leaves a file that has no item in its outputs
- **THEN** no fact gives it the name of an output

#### Scenario: A file that the host did not store

- **WHEN** a registration succeeds, and the host says that it did not store a file that has an item in the outputs of the step
- **THEN** the fact of that file has the name of the output

#### Scenario: A command with no file

- **WHEN** a command reads and writes no file of the step, or its machine dies
- **THEN** the log has the command with its exit code, and `-1` when no process gave one

#### Scenario: A command with no list of its files

- **WHEN** nobody knows the files of a command
- **THEN** each result that the command changed has no known writer
- **AND** each result that it did not change keeps its writer

#### Scenario: A command past its deadline

- **WHEN** a command started, and its call ended with an error
- **THEN** the log has the command with the exit code `-1` and with no file

#### Scenario: A command that never started

- **WHEN** no machine takes a command, because its machine is dead or has no exec token
- **THEN** the log has no entry of that command

#### Scenario: A template that fails after its script landed

- **WHEN** the call of a template puts its script in place and then ends with an error
- **THEN** the log has the script with that call as its writer, and it has the command only when the command started

#### Scenario: A command that restores a file

- **WHEN** a tool writes A and then B at one path, and a command writes A there again
- **THEN** the result has one fact, and its writer is the call that wrote A first

#### Scenario: A capture that misses a change

- **WHEN** a file changes and the capture does not report the change, for example with a move of its folder or with a program in the background
- **THEN** no fact names a command as the writer of a result, unless a hook inside the command reported a write of that file
- **AND** no command has a read with bytes that it did not read, unless two folders changed places during the command and the capture did not report it

#### Scenario: A registration that the host refuses

- **WHEN** the registration of a step does not succeed
- **THEN** the log has only the end of the step

### Requirement: A text in the log has no secret of a listed form

A free text of an entry MUST have no secret of a listed form. The free texts are the words of a command, the settings and the reasons of a template, the plan summary of a run, and the title of a report. The count of the words of a command line MUST stay. An entry MUST NOT have the environment of a command.

The secret words are the ones of the shown tool calls (`tool-call-values`): a name matches when it ends with the word, whatever its case, its `_`, and its `-`. The forms are:

1. Each secret format of `redactSecrets`, also when a blank or a line break splits it, for example an `sk-ant-` key, an AWS key, a GitHub token, a JWT, a `Bearer` token, or a connection string.
2. A private-key block.
3. The password of a URL, in `scheme://user:password@host`. A user with a `/`, a `?`, a `#`, or a blank is not in this form, and neither is a password with a `/`, an `@`, a quote, or a blank.
4. The password of a `-u user:password`, `-uuser:password`, `--user user:password`, or `--user=user:password` option, also on the next line behind a backslash. The user can have quotes, and then it can have blanks. The quote can also stand before the option. The option and the user can be two strings of a list, also on two lines. A user in a line has at most 500 characters and no line break.
5. The value of an option with a secret name and one or two dashes, behind a blank, an `=`, or a line that goes on after a backslash. The option and the value can be two strings of a list, also on two lines. A value that starts with `--` is an option and no value. A value has a character that is no blank, no quote, no comma, no `\`, and no `]`.
6. The value of a secret name behind `=`, `==`, `+=`, `:=`, `=>`, `<-`, or `<<-`, with or without blanks around it: a variable, an argument of a function, a parameter of a URL, or an item of a map. The name can be in quotes and in brackets.
7. The value of a secret name behind `:`: a header, a cookie, a field of JSON, or a line of YAML. The name can be in quotes.
8. The value of a setting of a template with a secret name, whatever the value is.

From the start of the first secret on, the rest of the text MUST go, and the marker is at that place. The harness looks for no end of a secret. The start of a secret of the forms 4 to 7 is directly behind its `=`, its arrow, its `:`, or its option.

Each word of a command is a text of its own, thus the other words MUST stay. The next word of an option with a secret name is a value as a whole. The next word of `-u` or `--user` is a user and its password, whatever characters the user has.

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

### Requirement: A crash of a step changes none of its facts

The facts of a step MUST be the same after a crash at each place of the step. The registration of a step MUST NOT count as done before its facts are kept. A defect of the facts MUST NOT stop the step. On a host with no log, the harness MUST keep no fact and look at no file, and the durable operations of a step MUST be the same as with a log.

#### Scenario: A crash in the middle of a step

- **WHEN** the process stops after some calls of a step, and a new execution continues the step
- **THEN** the log has the same facts as for a step with no crash

#### Scenario: A crash between a command and its record

- **WHEN** the process stops after a command ended and before its result is stored
- **THEN** the log has one fact for the command, with its files

#### Scenario: A crash after the registration

- **WHEN** the process stops after the facts of a step are kept and before its registration counts as done
- **THEN** the second execution adds no fact

#### Scenario: The harness stops before the facts of a step are kept

- **WHEN** the harness stops while the store does not take the facts of a step
- **THEN** the step has no end, and the next process keeps its facts

#### Scenario: A defect of the facts

- **WHEN** the facts of a step cannot be made
- **THEN** the step completes, and the diagnostics have one error

#### Scenario: A step on a host with no log

- **WHEN** a host with no log runs a step
- **THEN** no fact is stored, the harness looks at no file, and the durable operations of the step are the same as with a log

### Requirement: A long list of facts goes to the store in pages

The harness MUST make the content of a long list of facts one page at a time, and it MUST keep the order of the list.

#### Scenario: A step with many files

- **WHEN** a step gives more facts than one page holds
- **THEN** each fact is kept, in the order of the list

#### Scenario: A fact above the size of a page

- **WHEN** the content of one fact is larger than the limit of a page
- **THEN** the fact is kept, alone in its page

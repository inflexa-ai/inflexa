## ADDED Requirements

### Requirement: The host decides which texts its log keeps

A host with a log MUST give a filter with a version and one rule for each key of a document that can hold a text. The harness MUST apply the filter to each entry before it stores the fact. The harness MUST hold no rule about the texts. A text that no rule keeps MUST be in no part of the stored fact: no value, no name of a record, no `eventId`, and no `scope`. The address of a download is under two keys, and the rule of each key decides alone. Thus an address that only one rule keeps MUST stay under the key of that rule. A rule MUST get a text with no secret of a listed form. The harness MUST NOT start with a filter whose version does not have the form of the kernel. A change of the filter MUST change only the facts that the harness stores after it.

#### Scenario: A host that keeps no text

- **WHEN** the filter leaves out each text, and a fact has a command line, a title, a summary, a setting, or an address of a download
- **THEN** the stored fact has none of these texts, and its entry names the absent keys and the version of the filter
- **AND** it has the paths, the versions, the step, and the exit code

#### Scenario: A host that keeps each text

- **WHEN** the filter keeps each text
- **THEN** the stored fact has each text with no secret of a listed form, and the version of the filter

#### Scenario: Two rules disagree about an address

- **WHEN** the rule of `inflexa:url` leaves an address out, and the rule of `prov:label` keeps it
- **THEN** the source has the address as its label, and it names only `inflexa:url` as absent

#### Scenario: A fact with another text

- **WHEN** two facts differ only in their texts
- **THEN** they have one `eventId`, one `scope`, and the same names of records

#### Scenario: A new filter

- **WHEN** a fact is stored, and a later version of the host with another filter reports the same fact
- **THEN** the first content stays, and the report is no error

#### Scenario: A build with no version

- **WHEN** the version of the filter is empty or has a space
- **THEN** the harness does not start

### Requirement: A command names its script at each place that the log can name

The fact of a command MUST name the script of the command when the first word of the command line that ends like a script is the path of a file, and a hook reports that the command read that file. A word ends like a script when it ends with `.py`, `.R`, `.r`, `.sh`, `.js`, `.ts`, or `.ipynb`. This MUST be true for a file of the own step, of another step, of another analysis, and of the project. The script MUST have the path of the name of its read. A file that the log cannot name MUST NOT be a script. When the script is of another analysis, and the command also read or wrote a file of a different analysis with the same path, no file MUST be the script, and the entry MUST have the path that the capture gave.

The harness divides a shell line at its blanks and reads nothing else of it. Thus it has limits until the sandbox reports the programs and their arguments (inflexa#1407), for example:

- A path in quotes, a path with a `;` behind it, and a relative path behind a `cd` name no script.
- A line with an earlier word that ends like a script, for example `. /opt/env.sh && Rscript de.R`, does not name the later one.
- A line that only reads a script, for example `cat de.R`, names it as its script.

The fact MUST say that the programs of the command are not known until the sandbox reports them. The provenance record for the artifact registry MUST name only a script of its own analysis.

#### Scenario: A script of the project

- **WHEN** a command runs `Rscript /project/{indexRootId}/de.R` and reads a table of the project
- **THEN** the link from the command to `de.R` has the role `script`, and the link to the table has none

#### Scenario: A script of another analysis

- **WHEN** a command runs a script that a step of another analysis made
- **THEN** the link to the script has the role `script`, with the name that the other analysis gave it

#### Scenario: Two analyses with one path

- **WHEN** a command runs `data/de.R` of another analysis, and it also reads or writes `data/de.R` of its own analysis, or reads the one of a third analysis
- **THEN** no link has the role `script`, and the entry has the path of the script as unresolved, with the id of the other analysis

#### Scenario: A script outside the project

- **WHEN** a command runs `/usr/lib/x.py`
- **THEN** its fact names no script

#### Scenario: A word that is no script

- **WHEN** a word of the command line is the path of a script, and no hook reports a read of it
- **THEN** the fact names no script

#### Scenario: A path in quotes

- **WHEN** a command is the shell line `Rscript "/project/{indexRootId}/de.R"`
- **THEN** the fact names no script

## MODIFIED Requirements

### Requirement: A fact that cannot become an entry is a gap

The harness MUST give a `gap` with the `eventId`, the `scope`, and a reason when a fact can have no entry. A failure of the host, of the kernel, or of a text of the fact MUST NOT throw. A text with half of a surrogate pair MUST get U+FFFD in its place, and it MUST NOT cost the fact. An id or a path with half of a surrogate pair MUST give a gap, because two of them can become one.

#### Scenario: The run id is not a UUID

- **WHEN** a fact names the run `a-b` and the step `c`, and another one the run `a` and the step `b-c`
- **THEN** each one is a gap with the reason `bad-id`, and the two have two `eventId`s

#### Scenario: The kernel refuses the event

- **WHEN** a path is not well-formed Unicode, or the host fails to name the person
- **THEN** the result is a gap with the reason `refused` and the cause

#### Scenario: A call or a turn was cut

- **WHEN** a stop cut a call with files before its record, or the process of a turn was gone at its stop
- **THEN** the result is a gap with the reason `interrupted`

#### Scenario: A text with half of a character

- **WHEN** a command line, a title, a summary, a setting, or an address of a download has half of a surrogate pair
- **THEN** the fact is an entry, with each filter

#### Scenario: A text that gives an error

- **WHEN** the removal of the secrets of a text throws
- **THEN** the result is a gap with the `eventId` of the fact and the reason `refused`, and the act goes on

### Requirement: A fact has one permanent name

The harness MUST give each fact an `eventId` that depends only on the values that identify the fact. The same fact gives the same `eventId` in each process and at each time. Two different facts of one analysis MUST NOT have one `eventId`, whatever text their ids and paths hold. A free text and the address of a download MUST NOT be a part of an `eventId`, because a reader who guesses the text can compute the name. The name of a download MUST have the position of its request in the call, because two requests can place one version of one file.

#### Scenario: A fact comes again

- **WHEN** a restart reports the same fact with another time, model, or duration
- **THEN** the `eventId` and the `scope` are the ones of the first report

#### Scenario: One call id in two turns

- **WHEN** two turns of one chat each have a tool call with the id `c1`
- **THEN** the two calls have two `eventId`s, and the document has two activities

#### Scenario: One call wrote other bytes in its second run

- **WHEN** a script writes a file, and its second run writes other bytes to the same path
- **THEN** the two runs are two facts, and an equal second run is the first fact again

#### Scenario: Two calls of a step wrote the same bytes

- **WHEN** two calls of one step write the same bytes to one path
- **THEN** the two writes are one fact, because the step made one version of the file

#### Scenario: A step read two parts of one file

- **WHEN** a step received two ranges of one version of a file
- **THEN** it is one fact, whose read holds the two ranges

#### Scenario: Two downloads of one call

- **WHEN** one call downloads two files from two addresses, in two requests
- **THEN** the two facts have two `eventId`s, and no `eventId` depends on an address

#### Scenario: Two requests for one file

- **WHEN** two requests of one call place one version of one file, for example from `x.csv?download=1` and `x.csv?preview=1`
- **THEN** they are two facts with two `eventId`s

#### Scenario: A text with a separator, or a long text

- **WHEN** a path, a step id, or a call id holds a quote, a `|`, a `/`, or 300 characters
- **THEN** each fact has its own `eventId`, and the log accepts it

### Requirement: The log has the approval and the start of a run

The launch of an approved plan MUST keep the approval in the transaction that starts the run. No other code keeps it. A run MUST keep its start before its first step starts, and it MUST wait until the store has it. The start names the ids of the source folders that the run can see. When the host cannot give them, or gives no answer in 30 seconds, the start MUST say that they are unknown, and the run MUST go on.

#### Scenario: A person approves a plan

- **WHEN** a person approves a plan, and the run starts
- **THEN** the log has one approval with the person and the time of the approval, and one start of the run with the ids of its source folders

#### Scenario: A launch with no approval

- **WHEN** an agent starts a run with no approval of a person
- **THEN** the log has the start of the run and no approval

#### Scenario: A launch that starts nothing

- **WHEN** the transaction of a launch rolls back
- **THEN** the store has no approval

#### Scenario: The host does not give the folders

- **WHEN** the host refuses the question for the folders, or it gives no answer in 30 seconds
- **THEN** the start says that the folders are unknown, and the first step starts

#### Scenario: The database is away at the start

- **WHEN** the database does not keep the start of the run
- **THEN** no step starts before the database keeps it

#### Scenario: A summary that no log takes

- **WHEN** the summary of the plan is not well-formed Unicode
- **THEN** the log has the start of the run, whose summary has U+FFFD in the place of the half, and the run goes on to its end

### Requirement: A text in the log has no secret of a listed form

A free text of an entry MUST have no secret of a listed form. The free texts are the words of a command, the settings and the reasons of a template, the plan summary of a run, the title of a report, and the address of a download. The count of the words of a command line MUST stay. An entry MUST NOT have the environment of a command.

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

#### Scenario: A secret in the address of a download

- **WHEN** the address of a download has a password in its query, or a token in its path, and a fact names the download or a read of its file
- **THEN** the entry has the address up to the place of the secret, and then the marker

### Requirement: A host turns the recorder on

The recorder MUST run only when the host gives the log, the signer, the actors, and the filter of the texts. It MUST start after the start of the durable engine and send what an earlier process left. At a stop, it MUST stop after the work that reports facts and before the database connections close. It MUST send the rest for 5 seconds at most, and what is left waits for the next start. After that limit it MUST NOT send an entry to the log and MUST NOT start another signature.

#### Scenario: A host with no log

- **WHEN** a host boots the harness with no log
- **THEN** no fact is stored and no request is made

#### Scenario: A log that never answers, at a stop

- **WHEN** the harness stops while a request to the log gets no answer
- **THEN** the stop ends after 5 seconds, and the facts wait in the store

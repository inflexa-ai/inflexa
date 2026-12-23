## ADDED Requirements

### Requirement: The memory stores no secret of a known form

The write of the memory MUST replace each secret of a known form with a redaction marker, before it stores or embeds the text. It MUST do this for the title and the text of an entry, and for the text of a preference. The rule holds for each writer: the tool `remember`, the observer, and the end of a run.

#### Scenario: A key in a goal

- **WHEN** an entry with an API key in its title and in its text is written
- **THEN** the stored title and the stored text hold a redaction marker, and no part of the key

#### Scenario: A secret in the synthesis of a run

- **WHEN** a run ends with a finding that holds a connection string with a password
- **THEN** the entry of that finding does not hold the password

### Requirement: The memory finds a split secret

The write MUST also find a secret that gaps split. A gap is white space, an invisible character, or a blank symbol (U+2800, U+1D159). These forms are recognized, and each other form is a limit:

- **A key with a known prefix** (`sk-ant-`, `sk-`, `gh[psoru]_`, a JWT, `Bearer` in any case): the prefix, then pieces whose letters and digits change as often as in a random key. A `Bearer` token has at least 16 characters, and it can also have pieces of at least 8 letters and digits, for example hexadecimal. A gap or a hidden character is after the word `Bearer`. The first part of a JWT has at most 300 characters.
- **The rest of such a key:** a next piece of at least 16 characters that change as often, or groups of one size.
- **An AWS key:** `AKIA` and 16 capitals and digits, with at least one digit.
- **A connection string** `scheme://user:password@host`: a hidden character at each place, a gap at each side of `://`, one gap in the user, and at most three gaps in the password. A password in quotes can hold each character. A password or a part of it has at most 200 characters.

#### Scenario: A split key

- **WHEN** an entry holds a key with one gap of any kind, and at least 16 characters come after the gap
- **THEN** the stored text holds a redaction marker in place of the key

#### Scenario: A key in groups

- **WHEN** an entry holds a key that is written in groups of 5 or of 10 characters
- **THEN** the stored text holds a redaction marker, and less than one group of the key

#### Scenario: A split password

- **WHEN** an entry holds a connection string whose password has a gap, starts with digits, or is in quotes
- **THEN** the stored text holds a redaction marker in place of the connection string

#### Scenario: A split key in a preference

- **WHEN** a preference holds a key with a blank symbol inside it
- **THEN** the stored preference holds a redaction marker in place of the key

### Requirement: The removal of a split secret keeps normal text

Normal text MUST stay unchanged, for example gene names, cell lines, a sequence in blocks, and a sentence after a key. Where a part of a secret has the form of normal text, it stays:

- A split AWS key with no digit has the form of a protein sequence in blocks.
- A last piece of less than 16 characters, or a last group that is shorter than the others, has the form of a name.
- A group that looks like a word stays when no two groups, and no long piece of the key, come after it. More than three such groups in a row are a sentence.
- A last piece of a hexadecimal token that has another size than the pieces before it has the form of a file name or a checksum.
- Digits after the colon of a connection string are a port when the name before the colon is `localhost` or has a dot (a user name with a dot too), when a path or a punctuation mark ends them, or when more than one word comes before the `@`.

Two forms of normal text go with a secret: a name of the size of the groups directly after a key in groups, and one to four words between `scheme://name:` and an address with an `@`.

#### Scenario: Normal text stays

- **WHEN** an entry says `sk-mel-28 GRCh38 DESeq2 log2FC` or `a bearer of the BRCA1 mutation`
- **THEN** the stored text is equal to the written text

#### Scenario: A sentence after a key stays

- **WHEN** an entry holds a key in groups of 5, and then `these words stand right after BRCA1`
- **THEN** the key is a redaction marker, and the sentence is complete

#### Scenario: A port is no password

- **WHEN** an entry says `redis://localhost:6379 and ask bob@lab.org`
- **THEN** the stored text is equal to the written text

# local-server Specification

## ADDED Requirements

### Requirement: A client cleans each answer of the server

A client MUST clean each text and each property name of a JSON answer and of a stream frame of the server, before a screen or a command reads it. Clean text holds no control character, except the line break and the tab, and no bidi control character. A carriage return, alone or before a line break, a line separator, and a paragraph separator MUST each become one line break. Each other character MUST stay. The server MUST NOT change what it stores.

#### Scenario: The title of a plan holds an escape sequence

- **GIVEN** a run whose plan title holds `ESC ] 0 ; x BEL`
- **WHEN** a client reads the run
- **THEN** the title that the client reads is `]0;x`, with no control character

#### Scenario: A stream frame holds an escape sequence

- **WHEN** a frame of a chat turn or of a run holds a text with `ESC [ 31 m`, a C1 control, and a progress line `10% CR 20%`
- **THEN** the frame that the client reads holds none of these characters, and `10%` and `20%` are on two lines

#### Scenario: A bidi override and a line separator

- **WHEN** an answer holds a path with `U+202E` and a text with `U+2028`
- **THEN** the client reads the path with no `U+202E`, and the text with a line break in place of `U+2028`

#### Scenario: Text with more than one line and with joiners

- **WHEN** an answer holds a text with line breaks, tabs, a zero-width joiner, and an em dash
- **THEN** the client reads the text with no change

### Requirement: Clean property names stay different

When two property names of one object become equal, the client MUST give the error of a body that is not the expected JSON.

#### Scenario: Two property names that differ only in a control character

- **WHEN** an object of an answer has the names `a` and `a BEL`
- **THEN** the client gives the error of a body that is not the expected JSON, and drops no value

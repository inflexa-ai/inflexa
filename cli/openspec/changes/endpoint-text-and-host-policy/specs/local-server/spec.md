# Spec Delta

## ADDED Requirements

### Requirement: A client cleans the text of the server that it prints

A client MUST clean these texts of the discovery file and of the server state where it reads the file or the answer: the version, the host, the provider and the model of a `ready` state, and the message and the detail lines of a boot error. The message of a boot error MUST keep its line breaks. Clean text holds no control character, no format character such as a bidi mark, and no line or paragraph separator. Each other character stays, thus a message keeps its em dash. The paths in the messages of a server error, and the path of the install, MUST be written in the escaped form of a local value.

#### Scenario: A discovery file with an escape sequence

- **GIVEN** a discovery file whose `host` and `version` hold `ESC [ 2 J` and `U+202E`
- **WHEN** a client prints the message of a server on a different host
- **THEN** the message holds none of these characters

#### Scenario: A server state with an escape sequence

- **WHEN** the server state gives a `version`, a `connection.model`, or a boot error with a C1 control or a bidi mark
- **THEN** the state that the client reads holds none of these characters, and a boot error keeps its em dash and the breaks between its lines

### Requirement: The server cleans a boot error where it makes it

The server MUST clean the message and each detail line of a boot error where it makes the error, with the rule of the requirement "A client cleans the text of the server that it prints": the message keeps its line breaks. This covers the error of the harness boot, the error of the engine step, the error of the proxy and container gate, and the error of a boot that throws. A boot error can quote the body of an endpoint answer. Thus the 503 body of a route that needs the runtime, the boot error of the server state, and the server log hold clean text.

#### Scenario: A failed boot that quotes an endpoint answer

- **GIVEN** a boot that fails with an error whose text holds `ESC [ 2 J` and `U+202E`, from the probe of the embedder, from the cause of the error, from the output of the engine start command, from the proxy gate, or from a throw
- **WHEN** a client calls a route that needs the runtime, or reads the server state
- **THEN** the 503 body and the boot error of the state hold none of these characters, and the message keeps its em dash and its line breaks

## MODIFIED Requirements

### Requirement: Customization HTTP routes for templates
The local server SHALL expose `/api/v1/templates` (`GET`), `/api/v1/templates/import` (`POST`), `/api/v1/templates/:id` (`GET`, `DELETE`), `/api/v1/templates/:id/export` (`POST`), and `/api/v1/templates/:id/file` (`GET`, `PUT`, `DELETE`) for GUI inspection and editing, honoring freeze-at-pin versioning on writes.

`GET` and `PUT` of a template file MUST answer with `digest`, a digest of the bytes of the file. `PUT` MUST carry `baseDigest`, with the rules of the file of a custom agent (`custom-agents`). The server MUST compare it with the file of the latest version, also when a pin makes the write a new version. A base that differs MUST get 409 `stale_revision`, and the server MUST write no file and make no version. A path that leaves the template folder, also through a link, and a write to a path that holds a link or a folder MUST get 400 `validation_error`.

#### Scenario: Editing a template file through the GUI route
- **WHEN** `PUT /api/v1/templates/:id/file` writes a file on a pinned latest version `n`
- **THEN** the server clones version `n` to `n + 1`, applies the edit in `n + 1`, and returns the file at version `n + 1`

#### Scenario: Two windows save one template file
- **GIVEN** two clients that read `TEMPLATE.md` of a template
- **WHEN** each client writes its text with the digest that it read
- **THEN** the first write changes the file, the second one gets 409 `stale_revision`, and the file holds the first text

#### Scenario: A stale save of a pinned template makes no version
- **GIVEN** a pinned latest version `n`, and a client that read a file of it
- **WHEN** another client saves that file, thus version `n + 1` exists, and then the first client saves
- **THEN** the first client gets 409 `stale_revision`, and version `n + 1` holds the text of the other client

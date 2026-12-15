## MODIFIED Requirements

### Requirement: `web_fetch` bounds the body and extracts text

The tool SHALL refuse a body larger than 5 MB for HTML and text, larger than 20 MB for a PDF, and larger than 5 MB for an unknown content type. A body of at most the limit succeeds; the byte that passes the limit stops the read and refuses the body. The limits SHALL apply to the decoded body: the tool asks for no compression, and it decodes gzip, deflate, and brotli when a server sends them anyway. The tool SHALL read at most the first 100 pages of a PDF, and the result of a cut PDF SHALL name the cut. HTML SHALL become Markdown through a readability extraction and a Markdown conversion over a DOM that needs no browser. A PDF SHALL be read with the PDF parser the harness already holds, in a decode worker of the host (see the host-memory-bounds spec), and a PDF whose decode fails SHALL end as a normal result that names the failure. A plain-text or JSON body SHALL pass through. A body type the tool cannot extract SHALL end as a normal result that names the content type.

The tool SHALL return at most 30,000 characters of the extracted text, with the final URL, the content type, the total length of the text, whether the text was cut, and, when the tool output store is present, a reference through which `read_tool_output` reads the kept remainder. The store keeps at most 1 MB of a text, its first half and its last half, the bound that `read_tool_output` already documents. When no store is present, the result SHALL say that the remainder is not kept.

#### Scenario: An oversized HTML body is refused

- **WHEN** a page answers with an HTML body larger than 5 MB
- **THEN** the tool refuses the body as a normal result and reads no further

#### Scenario: A body at the limit succeeds

- **WHEN** a page answers with a body of exactly the limit
- **THEN** the tool reads the body and extracts its text

#### Scenario: A compressed body counts after decoding

- **WHEN** a page answers with a gzip body that decodes past the limit
- **THEN** the tool stops the read and refuses the body as a normal result

#### Scenario: An oversized PDF body is refused

- **WHEN** a page answers with a PDF body larger than 20 MB
- **THEN** the tool refuses the body as a normal result

#### Scenario: HTML becomes Markdown

- **WHEN** a page answers with HTML
- **THEN** the tool returns Markdown of the readable article

#### Scenario: A PDF becomes text

- **WHEN** a page answers with a PDF
- **THEN** the tool returns text of at most the first 100 pages, and the result names the cut when the PDF holds more pages

#### Scenario: A PDF past the memory of a decode worker

- **WHEN** a page answers with a PDF whose decode passes the memory of a decode worker
- **THEN** the tool ends with a normal result that names the memory limit, and the host process continues

#### Scenario: The kept text is readable

- **WHEN** the extracted text is longer than 30,000 characters and the tool output store is present
- **THEN** the tool returns the first 30,000 characters and a reference, and `read_tool_output` reads what the store kept of the remainder, within the 1 MB bound of the store

#### Scenario: No store, no remainder

- **WHEN** the extracted text is longer than 30,000 characters and no tool output store is present
- **THEN** the tool returns the first 30,000 characters and says that the remainder is not kept

#### Scenario: An HTTP error is a normal result

- **WHEN** the URL answers with an HTTP error status
- **THEN** the tool returns the status as a normal result, and the turn does not fail

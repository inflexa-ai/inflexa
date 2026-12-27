## MODIFIED Requirements

### Requirement: Each output has a format that a reader understands

`sandboxAnalysisStepStandardsPrompt` MUST name the default formats of the data that a step writes, with the reason: Parquet for a table, `.h5ad` for an annotated matrix, and OME-TIFF (`.ome.tif`) for an image. The reason is that these formats keep the types and the exact values, that Python and R both read them, and that a large table loads faster than text. The prompt MUST name only a format that both Python and R read back in the sandbox.

An image is pixel data or a label mask, and not a figure. The prompt MUST state that the metadata of the image file gives the names of the channels and the size of a pixel, when they are known.

The prompt MUST name the cases that keep a different format: a format that the request or the next tool asks for, and a small table whose only reader is a person. The prompt MUST state that a step writes no CSV copy of a Parquet table, because an agent converts it when a person asks. The rule is about data, thus a figure and a report keep their own formats. A reader understands each file without the script that made it. The prompt MUST NOT give a list of fixed column names.

A template step keeps the outputs of its template in the files and the formats that the template writes. The template-step section MUST state this.

#### Scenario: The prompt states the principle

- **WHEN** a plannable analysis-step agent's prompt is assembled
- **THEN** it names Parquet for a table, `.h5ad` for an annotated matrix, and OME-TIFF for an image, with the reason, and it names no fixed column name

#### Scenario: A later step reads the table

- **WHEN** a step writes a table for a later step, and the request names no format
- **THEN** the step writes the table as Parquet, with no copy in a text format

#### Scenario: A later step reads the image

- **WHEN** a step writes an image with known channels and a known pixel size for a later step, and the request names no format
- **THEN** the step writes the image as an OME-TIFF whose OME-XML gives the names of the channels and the pixel size

#### Scenario: A person asks for a format

- **WHEN** the request asks for an Excel or a CSV file
- **THEN** the step writes that file in the format of the request

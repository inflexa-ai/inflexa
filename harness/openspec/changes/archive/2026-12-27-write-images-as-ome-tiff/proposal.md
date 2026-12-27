# Proposal

## Why

The step standards name a format for a table and for an annotated matrix, and none for an image. Without one, a step writes a plain TIFF or a NumPy array. Neither names its channels or the size of a pixel, and the TIFF writer of the sandbox stores three channels as red, green, and blue. A viewer then shows a wrong picture, and a later step must guess the channels.

## What Changes

- The step standards name OME-TIFF for an image: pixel data or a label mask, not a figure. The file itself carries the channel names and the pixel size, when they are known.
- The evals get a case of an image that a later step reads, with its held-out twin.

## Decisions

- **OME-TIFF, not OME-Zarr.** The data reader opens OME-TIFF, the image is one file, and R has no reader of a Zarr store. In the sandbox image over the catalog farm, Python wrote an OME-TIFF with `tifffile`. R read back the exact 16-bit values with `magick`, and the exact 32-bit labels with `tifffile` through `reticulate`.
- **The rule names no library.** The agent finds the writer. The evals show that it does.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `sandbox-format-standards`: the rule of the output formats names OME-TIFF for an image, and the facts that the file carries.

## Impact

- `harness/src/prompts/sandbox-standards.ts`, `evals/cases/formats.ts`, `evals/lib/case.ts`.
- No new dependency, and no change of a stored shape or a contract.

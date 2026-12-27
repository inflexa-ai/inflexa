# Proposal

## Why

A microscope writes its images in the format of its vendor. No browser opens these formats, thus a person sees nothing of such a file until an agent converts it. The data reader already gives the tiles of a TIFF, and its library reads these formats too.

## What Changes

- The data reader opens four more formats: Zeiss CZI, Nikon ND2, Leica LIF, and Hamamatsu NDPI.
- The viewer is `tiles`, with no change of its facts or its read. Each scene of a CZI, each position of an ND2, and each image of a LIF is one image of the file.
- An image whose planes are too large, or that the reader cannot decode, no longer hides the other images of a CZI, an ND2, or a LIF. The facts list it, and a read of it is refused.
- The open of a CZI does not depend on the count of its stored blocks.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `data-reader-images`: the formats of the facts, the refusals of the new formats, and a refusal for one image of a file

## Impact

- Code only in `images/data-reader/`. No new dependency in the image: `openreadout` 0.4.0 is there. No new dependency in the tests: they write small files with known pixels.
- No new setting. A read keeps the limit of 1 GiB.
- `CONTRACT.md` names the formats and their bounds. An app must ask the reader for files with the new names, and this is a change in the apps.
- Later changes: MRXS (a slide in a folder of files), and the formats of mass spectrometry, which need a viewer of spectra.

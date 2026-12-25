# Proposal

## Why

An app shows one plane of a volume. The view of a volume held the point and the window, and not the plane. Thus the agent did not know what the person sees, and a link did not open the same plane.

## What Changes

- The view of a volume holds `plane`: `axial`, `coronal`, or `sagittal`. The default is `axial`.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `workbench-view`: the plane of a volume.

## Impact

- `contracts/view`: additive for a view that comes in. A parsed view of a volume always holds the member. `VIEW_VERSION` stays 1.

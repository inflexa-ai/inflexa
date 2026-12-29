## Why

A saved region can have many outlines, or the names of its groups. A view holds one outline. Thus an app can give a selected region to the agent only as its first outline, and the agent then answers about a part of it.

## What Changes

- The free shape of an image and the lasso of cells can hold `moreOutlines`.
- The selection of cells gets the rule `groups`.
- `measure_rows` and `measure_image` refuse a shape with many outlines, and say how to ask.
- A view that is too long loses the region of an image before the whole tab.

## Capabilities

### Modified Capabilities
- `workbench-view`: the two members.
- `script-tools`: the refusal.

## Impact

- The version of the view stays 1. An app or a host of an earlier version reads each view that does not use a new member. For a view that uses one, the message arrives, and it holds no view.

# Proposal

## Why

Karpenter replaces a node by choice, for example when a new machine image comes. It then drains the node, and the sandbox pods on it end. A sandbox Job makes no second pod, thus each step on that node is lost.

## What Changes

- The pod of a K8s sandbox carries the annotation `karpenter.sh/do-not-disrupt: "true"`. Karpenter then waits for the end of the pod before it drains the node by choice.

## Capabilities

### Modified Capabilities
- `sandbox-labels`: the annotation of the pod template.

## Impact

- `src/sandbox/k8s-client.ts`. Docker has no node to drain, thus its backend does not change.
- A cluster with no Karpenter ignores the annotation.
- A node can stay until its last sandbox ends, also a node that expired. Thus the node pool must set a `terminationGracePeriod`, the longest time that a node in a drain waits for its sandboxes. It must be longer than the longest hold of a sandbox.

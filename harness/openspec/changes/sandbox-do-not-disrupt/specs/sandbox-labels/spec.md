# Spec Delta

## ADDED Requirements

### Requirement: A K8s sandbox pod refuses a drain by choice

On K8s, the pod template metadata of each sandbox MUST carry the annotation
`karpenter.sh/do-not-disrupt` with the value `"true"`. A sandbox Job makes no second pod, thus
a drain of the node loses the step. Karpenter does not drain a node by choice, for example for a
new machine image, while a pod with this annotation runs on it.

#### Scenario: The pod template carries the annotation

- **WHEN** the K8s backend makes the Job of a sandbox
- **THEN** the pod template metadata carries `karpenter.sh/do-not-disrupt` with the value `"true"`

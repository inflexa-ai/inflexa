# Design

The annotation goes on the pod template, not on the Job metadata, because Karpenter reads the pod. The value is `"true"`, not a duration: a sandbox lives as long as its lease, and the harness knows no end time at the spawn. The idle removal and the end of the owner take the machine of a lease away, thus a node does not wait for an unused sandbox. The upper limit belongs to the node pool (`terminationGracePeriod`): it is the longest time that a node in a drain waits for the leases on it.

The key is a constant and not an option. Each K8s sandbox loses its work at a drain, thus no host has a reason to set it off.

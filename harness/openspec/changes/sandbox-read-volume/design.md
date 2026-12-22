# Design

## Context

The sandbox module (`sandbox/leases.ts`) decides the trees of each machine at its creation (`readMountsOf`), and the backend client translates them into mounts. The K8s client mounts each tree as a `subPath` of the session claim. A machine is replaceable, and a rerun of the spawn step uses the same machine name.

## Decisions

1. **The hook goes into the sandbox module, not into the client.** The module already decides the trees, and it holds the lease key and the machine name. The client only translates. A host needs both values: the key stays for the work, and the name changes with each machine.
2. **The volume is a field of `SandboxReadMounts`.** One value holds each tree of a machine. With the hook, the index roots and the siblings are empty, and the harness resolves no project view for the machine. Two sources for one path are not possible.
3. **The host gives a `V1Volume` with no name.** The harness gives the name. A type of our own would copy the Kubernetes type.
4. **`localFolders`.** A step folder whose outputs are not yet in the store of the host lies only on the session volume. The mount of the host at `/{analysisId}/runs` would hide it. Thus the host names such folders, and the harness mounts each one from the session volume over the mounts of the host.
5. **`buildMountPlan` does the checks**, because it owns each container path. A mount that is wrong is a defect of the host, thus the plan throws, the same as for an unsafe id. The checks refuse a path in a directory of the image (this includes `/mnt/libs` and `/mnt/exec-records`), a hidden entry of the image, a `.sandbox` segment, a path at the root of the own tree, a path at or below the writable folder, a mount below a local folder, and a path that occurs two times. A mount above the writable folder is the normal case.
6. **The client refuses a volume that it cannot mount.** With Docker, or with no session volume, the host gets an error and not a sandbox with missing files. The harness does not limit the type of the volume: the host owns the pod, and a list of types would refuse a valid driver.
7. **`hasLiveSandbox` keeps one function.** The id of a lease starts with its owner, thus the same prefix rule answers for an index root.

## Risks / Trade-offs

- [The volume is read-only, thus the runtime cannot make a mountpoint in it] → The contract tells the host to give a directory for each local folder and for the writable folder below its mounts.
- [The exec records of a sibling are in its tree] → The harness hides them only for its own mounts. The contract tells the host to show no `.sandbox` folder.

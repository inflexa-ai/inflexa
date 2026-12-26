# Design

## Context

`spawn` of a lease calls `resolveReadVolume`, then `createSandbox`, and the Kubernetes backend waits in `waitForPodReady`. The host has no word in that wait.

## Decisions

1. **A gate of its own, and not `resolveReadVolume` again.** `resolveReadVolume` begins a try: a host forgets there the refusal of the try before. Asked again during the start, it cannot tell a new try from the same one.
2. **The wait loop of the backend asks, and nothing races it.** A race that gives up on `createSandbox` leaves its loop alive, and the cleanup of that loop deletes the Job of the next try, because the name is the same.
3. **One variant for the refusals of the start.** The label gate and this gate carry the same facts, thus `start_refused` stands for each of them, and `op` names the place.
4. **`createOrAdoptJob` deletes and waits for a Job with a deletion time.** Thus the refusal reaches a person at once, and the wait for the old machine is in the next try.

## Risks

- A gate that never answers holds the start. This is so for each gate, and the host owns the limit of its answer.

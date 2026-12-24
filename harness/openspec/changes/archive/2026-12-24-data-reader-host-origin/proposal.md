# Proposal

## Why

A local app starts the reader in a container, and the host stays on the machine outside of it. With OrbStack, the container finds the host at `0.250.250.254`, and the reader refuses this address, for the key set and for the storage. The rule of today is also wider than its reason: when `GRANT_KEYS_URL` is on loopback, `http` goes to each port of loopback, also when the key set comes over `https`.

## What Changes

- **BREAKING**: loopback opens for `http` only at the origin of `GRANT_KEYS_URL`: the same scheme, host, and port. Before, each port and each name that leads to loopback was open. No deployment uses the reader yet, thus nothing moves.
- At the same origin, `http` can also go to `0.0.0.0/8`, where OrbStack has the machine.
- **BREAKING**: `https` never goes to loopback or to `0.0.0.0/8`. Thus with an `https` key set, the machine of the reader is closed.
- A new setting `HOST` names the IP address that the reader listens on. Without it, the reader listens on each address, as before. On Linux, a local app runs the reader in the network of the machine, and the local network would reach its port.
- The private networks of IPv4 do not change.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `data-reader-access`: which `http` addresses on the machine of the reader are open, and where the reader listens.

## Impact

- `images/data-reader`: `storage.py`, `__main__.py`, their tests, `CONTRACT.md`, and `README.md`.
- A host on the machine of the reader serves the key set and the files at one origin, and it writes the host of both addresses in the same way.
- No new dependency, and no change for a storage on another machine.

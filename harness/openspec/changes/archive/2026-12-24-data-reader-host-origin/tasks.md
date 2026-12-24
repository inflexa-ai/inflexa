# Tasks

## 1. The tests that fail first

- [x] 1.1 `http` at the origin of the key set goes to loopback and to `0.0.0.0/8`, with and without the default port
- [x] 1.2 Another port, another host, and another way to write the host open neither of them
- [x] 1.3 An `https` key set opens neither of them, also with the same host and port, and `https` never goes there
- [x] 1.4 At the origin, each connection goes only to an address that the reader checked, for a range and for the key set, also when the name changes where it leads
- [x] 1.5 A redirect of the key set or of the storage is not followed, to the same origin and to another one, through HTTP
- [x] 1.6 A storage on another port of loopback is refused, through HTTP

## 2. The change

- [x] 2.1 `storage.py`: a session for the origin of the key set, and no general rule for loopback
- [x] 2.2 `CONTRACT.md` and `README.md` give the rule to a host
- [x] 2.3 `HOST`: the address that the service listens on, with its tests first

## 3. Proof

- [x] 3.1 The suite, the types, and the lint
- [x] 3.2 A read from a container of OrbStack, with the host on 127.0.0.1 of the machine

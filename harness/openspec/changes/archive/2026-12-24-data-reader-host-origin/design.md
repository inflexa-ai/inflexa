# Design

## Context

The address of a storage comes only from a grant that the host signed. The reader checks the address of each connection after the lookup of the name (`socket_factory`), and it follows no redirect. `http` proves no name, thus it goes only to permitted networks. `GRANT_KEYS_URL` comes from the person who starts the reader.

## Goals / Non-Goals

**Goals:**

- The reader works with a host on the same machine, also from a container of OrbStack.
- On this machine, `http` reaches only the server that already gives the keys.

**Non-Goals:**

- A host at a link-local address. Podman can use one. It stays refused.
- A change of the private networks. A signed grant can still name each `http` server there.

## Decisions

**The origin decides, not the address of the host.** The reader compares the scheme, the host, and the port of the two parsed addresses. A comparison of resolved addresses would open each port of the machine, and all containers of the machine have the same address. A server that gives the keys can already sign each grant, thus a read from it adds no trust.

**The host is compared as the client connects to it.** It is the raw host of the parsed address, with no change of capitals, final dots, or forms of an IP address. Another way to write the same host is refused. The host signs both, thus it can write both in the same way. The port is the parsed one, thus no port and 80 are equal.

**The scheme has no rule of its own.** An `http` address is never at an `https` origin. Thus an `https` key set opens nothing.

**`https` never goes to the machine of the reader.** A certificate proves a name, but no storage of a deployment is on this machine, and nothing uses the reader in this way. Thus one sentence holds for the machine: it is open only for `http`, at the origin of an `http` key set. A key set over `https` on this machine does not work. The reader refuses `::` too, because Linux takes it as loopback.

**The networks stay checked at the origin.** The connections to the origin have their own session, which permits the private networks, loopback, and `0.0.0.0/8`. The origin alone is not sufficient: a key set over `http` from a public address would start to work, and each person on the way could give own keys. A name can also change where it leads, for example to the credentials of a machine. All of `0.0.0.0/8` is open, because no network routes it and because OrbStack can move its address in it.

**A session of its own, not a check in the shared one.** The check of a socket sees the address and not the URL. With one session for each rule, a connection that one rule opened also never serves an address of another rule.

**`HOST` takes one IP address, and nothing else.** The library takes an empty address as each interface. Thus a variable that a host forgot would open the port to the network, and the service does not start with it. A name such as `localhost` can lead to more than one address.

## Risks / Trade-offs

- [Another program on the machine takes the port after the host ends, and gives its own keys] → The reader must end with its host. This is the work of the host that starts it.
- [A host on loopback serves files from another port] → It must use one origin. The refusal has the reason `address` in the log.

## Context

A person's turn has the id `stepUuid("turn:<thread>:<message>")` already. Only the wake turn holds free text.

## Decisions

**1. Hash the item id in `wakeTurnIdOf`.** The id is `notify-` and the SHA-256 of the item id, the hash of the other ids of the harness. A sub-agent id starts with a turn id of one length, thus two turns never share the id of a sub-agent. A hash of the sub-agent id was the other place. It leaves the case where a message id gives a wake turn the id of a sub-agent, and the id of a sub-agent is easier to read with its turn in front.

**2. The claim gives the item id.** `holdWakeItem` cut it out of the turn id. A hash has no way back, and the claim knows the item.

**3. No migration and no read of the old form.** The database can hold turns and items of the old form at the deploy. An item can start a turn only in the state `new` with its wake flag, and one take moves it to `taken`. Thus:

- An old wake turn that runs holds its thread. A wake finds the holder and starts nothing. DBOS recovers the turn under its old id.
- An old claim whose turn did not start gives way after the grace of the claim. The item then starts one turn.
- An item that an earlier release held has no wake flag. It waits for a person as before.
- An old wake turn that ended before it took its item, with no hold yet: the item starts one more turn, under the new id. The harness of today holds it for a person. The first turn never read the item, thus no turn reads it two times. If the second turn also ends without it, the item is held.

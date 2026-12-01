# Design

## D1. A role is how an agent starts and runs a turn

`tools/agents.ts` holds `start_agent` and `send_to_agent`. Each role gives its purpose for the description of `start_agent`, its first message, its run with no instance, and one turn of an instance. The planner and the analogy agent register their sub-agent workflows as before, and they give a role in place of a tool.

## D2. A start makes a numbered instance

`startInstance` locks the parent thread, takes the next number of the kind, and inserts the instance. The thread id derives from the start, thus a replay finds the same instance and starts none. Nothing ends an instance: an older planner still takes a message.

## D3. Both tools use one call path

`callInstance` takes an address: a start of a kind, or a handle. One call lock orders the calls of one reply that start a child, for both tools. A handle that the thread does not have is refused with the handles of the thread.

## D4. The report header

The summary of the end of an instance call starts with the header of a report. The item of the end keeps its kind `call.done`, thus the wake and the attention do not change.

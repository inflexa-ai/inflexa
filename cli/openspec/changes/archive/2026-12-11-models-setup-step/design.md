# Design

## Context

The gate (`src/server/setup.ts`, `missing()`) decides before each boot attempt if a setup step is missing. A connection change starts an attempt at once. `models.agents.<role>` holds a model id, or nothing. Nothing means "the fallback": `harness.model`, else the model that the proxy elects at the boot. Thus the config cannot tell a person who wants the elected model from a person who was never asked.

A probe of the dev stack gave these facts:

- The Postgres job starts the whole stack in `cliproxy` mode. Thus in the usual order the proxy runs at the sign-in.
- A sign-in restarts the proxy. The first listing after the restart gives no models, and a listing 200 ms later gives them.
- With a stopped proxy (`inflexa down`, or a direct connection before the sign-in), the listing does not answer, and nothing starts the proxy before the boot.

## Decisions

- **The choice of an agent has three states.** No key: no choice, the step is missing. `null`: Auto. A string: that model. `savedModelChoice` in `modules/harness/config.ts` resolves it one time for the gate, the boot, and the agent view. The word "auto" as the value was rejected, because a gateway can list a model with that id.
- **`harness.model` counts as a choice.** It is the older setting for all agents, which a person writes by hand, and the boot obeys it for each connection. Thus it also counts after a change of the endpoint. No route writes it. An explicit choice of an agent, also Auto, wins over it.
- **Auto needs an elected model.** Only the proxy elects one. Thus `PUT /agents/:role` refuses Auto for a direct connection, and a `null` under a direct connection counts as no choice.
- **Auto on a ready runtime.** The route elects the model first, with the key, the process cache, and the provider check of the boot. A failed election answers 503 and saves nothing. With no runtime, the route only saves, and the boot elects.
- **The agent view gives `saved` beside `current`.** `current` stays the live model, also for an Auto agent. One field for the two facts would hide the model that an Auto agent runs. `effort` is one field for an agent with and without a choice, because `models.efforts` is apart from `models.agents`.
- **A choice belongs to one connection.** The route reads the connection and the runtime again before its write, because a boot can end during its checks. It does not touch a runtime that booted on a different connection. A sign-in to a different provider drops the model ids, as a new direct endpoint does.
- **The boot starts at the end of the step.** A boot attempt sets `starting`, and the route refuses a change in `starting`. An attempt after each save would thus refuse the second agent. The route starts an attempt only in `setup_required` with `models` in `missing`, when no agent is without a choice. In `failed`, the client asks for the boot, as before.
- **The listing starts the proxy, not the sign-in.** A start in the sign-in would not cover `inflexa down`, or a restart of the machine after it. A `GET` that starts containers is safe here: the start is idempotent, it needs the bearer token, and it runs only in the setup phase, when each step before `models` is complete. It pulls no image and starts no engine. A missing image gives its reason, and the boot pulls it with a progress report.
- **The limit of an engine command ends its process group.** `podman compose` runs the compose provider as a child, and a kill of the client does not reach it. Thus a limited `capture` starts the client in its own process group. At the limit it kills the group and stops the reads of the pipes, thus the result comes also when a child holds a pipe. The commands of the engine start are the exception: they stay in the group of the CLI, and the limit ends only the command, because the virtual machine that `podman machine start` starts must outlive it. Windows has no process group, thus there the limit ends only the client, and a compose child can outlive it. The result still comes at the limit. A call with no limit stays in the group of the CLI, as before.
- **Nothing kills a limited client when the CLI exits.** Ctrl-C in the terminal goes to the group of the CLI only, and the limit is a timer of the CLI. The client then ends by itself: when the engine answers, or when the engine stops and closes the connection. This is accepted: a limited call of a terminal command is a query, or the restart or the removal of one container, and its late end causes no damage. The default SIGINT runs no code of the CLI, thus an exit hook would not cover this case. The one limited `compose up` runs in the server. A stop of the server does not end it. This is an accepted risk of this change, because the Postgres job has the same gap in older code.
- **The setup service owns the start.** It already keeps the engine selection and the Postgres job apart. The start is its third work, thus `setupBusy` covers it, and the other two and the gate of a boot attempt wait for it. The start reads the state again just before its first write. A connection change takes no lock against it: its boot attempt waits for the start, and then writes the compose file of the new mode.
- **`model` of a direct write is optional.** With `model`, the route works as before: a ping, then the choice of each agent with none on the endpoint. With no `model`, a listing with models passes, when a ping of its first model proves the key: some endpoints list their models for any key. A refusal (401) or no answer stops the write. Each other answer proves nothing, thus the answer asks for a `model`: a 403 can refuse one model, and a gateway can look for the model before it reads the key. An endpoint with no listing gets the same answer.
- **`inflexa setup` saves Auto, and it keeps a saved model.** Enter on the first row accepts Auto. A person who runs the setup again for a different setting must not lose the models of the agents.
- **`utility` leaves with no migration.** The zod object drops a key that it does not declare. A later write keeps the raw key in the file, and nothing reads it.

## Risks

- A boot attempt waits for a start of the proxy that runs. Each engine command of the start has a limit of 60 s or less, also with a child that holds a pipe, thus the wait ends.
- The gate read after a sign-in shows `starting` for some milliseconds. A listing in that moment does not wait for the proxy. The step `models` shows only in `setup_required`, thus a client lists after it.
- The elected model is fixed for one server process, as before. An Auto agent gets a newer model at the next start.

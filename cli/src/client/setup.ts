import type { ResultAsync } from "neverthrow";

import type { EngineSetup, PostgresSetup, SetupPostgresRequest, SetupStatus } from "../api/setup.ts";
import type { ContainerRuntimeId } from "../lib/container.ts";
import { DEFAULT_CLIENT_OPTS, request, type ClientError, type ClientOpts } from "./api.ts";

/** `GET /api/v1/setup`: the setup status of each dependency, with a probe of each container engine. */
export function fetchSetupStatus(opts: ClientOpts = DEFAULT_CLIENT_OPTS): ResultAsync<SetupStatus, ClientError> {
    return request<SetupStatus>("GET", "/api/v1/setup", {}, opts);
}

/** `PUT /api/v1/setup/engine`: select an engine that answers. 409 `conflict` with the reason of an engine that cannot carry the stack. */
export function selectSetupEngine(runtime: ContainerRuntimeId, opts: ClientOpts = DEFAULT_CLIENT_OPTS): ResultAsync<EngineSetup, ClientError> {
    return request<EngineSetup>("PUT", "/api/v1/setup/engine", { body: { runtime } }, opts);
}

/** `POST /api/v1/setup/postgres`: save the Postgres settings and start the Postgres job. `{}` keeps each current value. */
export function startPostgresSetup(body: SetupPostgresRequest, opts: ClientOpts = DEFAULT_CLIENT_OPTS): ResultAsync<PostgresSetup, ClientError> {
    return request<PostgresSetup>("POST", "/api/v1/setup/postgres", { body }, opts);
}

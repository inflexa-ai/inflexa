import { afterEach, describe, expect, jest, onTestFinished, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { err, ok, type Result } from "neverthrow";

import {
    CAPTURE_TIMEOUT_CODE,
    capture,
    DEFAULT_ENGINE_START_OPTS,
    ContainerRuntimeError,
    ENGINE_QUERY_TIMEOUT_MS,
    EngineNotReadyError,
    engineCapacity,
    ensureReady,
    firstReadyRuntime,
    pullImageThroughEngine,
    resolveEngineApiSocket,
    resolveEngineSocket,
    resolveImageTotalBytes,
    resolveSandboxExecutor,
    runtimes,
    splitImageRef,
    readyEngine,
    type CaptureResult,
    type ContainerRuntime,
    type EngineApp,
    type EnginePullProgress,
    type EngineStartOpts,
    type EngineStartRequest,
    type EngineSocketProbes,
    type SandboxExecutorProbes,
} from "../container.ts";
import { runAfter } from "../timer.ts";
import { processesOf, watchNextPipe } from "../../test_support/processes.ts";
import { awaitOk } from "../../test_support/result.ts";
import { runPastLimit, until, untilUnderFakeClock } from "../../test_support/until.ts";

describe("runtime mountArg", () => {
    test("docker uses the bare host:container form", () => {
        expect(runtimes.docker.mountArg("/host/cfg", "/ctr/cfg")).toBe("/host/cfg:/ctr/cfg");
    });

    test("podman appends :z for the shared SELinux relabel", () => {
        expect(runtimes.podman.mountArg("/host/cfg", "/ctr/cfg")).toBe("/host/cfg:/ctr/cfg:z");
    });
});

describe("firstReadyRuntime", () => {
    function readyWhen(readyIds: readonly string[], probed?: string[]) {
        return (rt: ContainerRuntime): Promise<Result<void, ContainerRuntimeError>> => {
            probed?.push(rt.id);
            return Promise.resolve(readyIds.includes(rt.id) ? ok(undefined) : err(new ContainerRuntimeError(rt.notReadyHint)));
        };
    }

    test("returns the first ready candidate without probing the rest", async () => {
        const probed: string[] = [];
        const result = await firstReadyRuntime([runtimes.docker, runtimes.podman], readyWhen(["docker", "podman"], probed));
        expect(result._unsafeUnwrap().id).toBe("docker");
        expect(probed).toEqual(["docker"]);
    });

    test("falls through to a later ready candidate when the preferred one is not", async () => {
        const result = await firstReadyRuntime([runtimes.docker, runtimes.podman], readyWhen(["podman"]));
        expect(result._unsafeUnwrap().id).toBe("podman");
    });

    test("aggregates every candidate's guidance when none is ready", async () => {
        const result = await firstReadyRuntime([runtimes.docker, runtimes.podman], readyWhen([]));
        const error = result.match(
            () => null,
            (e) => e,
        );
        expect(error?.message).toContain("one of Docker, Podman");
        expect(error?.message).toContain(runtimes.docker.notReadyHint);
        expect(error?.message).toContain(runtimes.podman.notReadyHint);
    });
});

describe("resolveEngineSocket", () => {
    // A capture stub that returns a canned result and records the args it was asked
    // to spawn — so the "never spawns a real binary" contract is checkable in-band.
    function captureReturning(result: CaptureResult, spawned?: string[][]): EngineSocketProbes["capture"] {
        return (_rt, args) => {
            spawned?.push(args);
            return Promise.resolve(result);
        };
    }

    test("docker gives the socket of the current context to the sandbox client, thus Colima and rootless Docker work", async () => {
        const spawned: string[][] = [];
        const result = await resolveEngineSocket(runtimes.docker, {
            platform: "darwin",
            capture: captureReturning({ code: 0, stdout: "unix:///Users/ana/.colima/default/docker.sock\n", stderr: "" }, spawned),
            exists: () => true,
            dockerHost: undefined,
        });

        expect(result._unsafeUnwrap()).toBe("/Users/ana/.colima/default/docker.sock");
        expect(spawned).toEqual([["context", "inspect", "--format", "{{.Endpoints.docker.Host}}"]]);
    });

    test("docker with a DOCKER_HOST that is not a unix socket gives no socket, thus dockerode reads the DOCKER_HOST", async () => {
        const spawned: string[][] = [];
        const result = await resolveEngineSocket(runtimes.docker, {
            platform: "linux",
            capture: captureReturning({ code: 0, stdout: "unix:///var/run/docker.sock\n", stderr: "" }, spawned),
            exists: () => true,
            dockerHost: "tcp://10.0.0.2:2375",
        });

        expect(result._unsafeUnwrap()).toBeUndefined();
        expect(spawned).toEqual([]);
    });

    test("podman on macOS returns the running machine's compat socket path", async () => {
        const spawned: string[][] = [];
        const result = await resolveEngineSocket(runtimes.podman, {
            platform: "darwin",
            capture: captureReturning({ code: 0, stdout: "/var/folders/xy/podman-machine-default-api.sock\n", stderr: "" }, spawned),
            // A running machine's gvproxy forward is live, so the reported socket exists on disk.
            exists: () => true,
            dockerHost: undefined,
        });

        expect(result._unsafeUnwrap()).toBe("/var/folders/xy/podman-machine-default-api.sock");
        expect(spawned).toEqual([["machine", "inspect", "--format", "{{.ConnectionInfo.PodmanSocket.Path}}"]]);
    });

    test("podman on macOS with a stopped machine fails with a `podman machine start` hint", async () => {
        const result = await resolveEngineSocket(runtimes.podman, {
            platform: "darwin",
            capture: captureReturning({ code: 125, stdout: "", stderr: "VM does not exist" }),
            exists: () => true,
            dockerHost: undefined,
        });

        expect(result._unsafeUnwrapErr().message).toContain("podman machine start");
    });

    test("podman on macOS with a stopped machine still reporting its socket path fails on the on-disk gate", async () => {
        const result = await resolveEngineSocket(runtimes.podman, {
            platform: "darwin",
            // `podman machine inspect` exits 0 with the persisted socket path even when the
            // machine is stopped; the gvproxy forward is torn down, so the file is absent.
            capture: captureReturning({ code: 0, stdout: "/var/folders/xy/podman-machine-default-api.sock\n", stderr: "" }),
            exists: () => false,
            dockerHost: undefined,
        });

        expect(result._unsafeUnwrapErr().message).toContain("podman machine start");
    });

    test("podman on macOS with an empty socket path fails actionably even on a zero exit", async () => {
        const result = await resolveEngineSocket(runtimes.podman, {
            platform: "darwin",
            capture: captureReturning({ code: 0, stdout: "   \n", stderr: "" }),
            exists: () => true,
            dockerHost: undefined,
        });

        expect(result._unsafeUnwrapErr().message).toContain("podman machine start");
    });

    test("podman on Linux returns the REST socket path when it exists on disk", async () => {
        const spawned: string[][] = [];
        const stated: string[] = [];
        const result = await resolveEngineSocket(runtimes.podman, {
            platform: "linux",
            capture: captureReturning({ code: 0, stdout: "/run/user/1000/podman/podman.sock\n", stderr: "" }, spawned),
            exists: (p) => {
                stated.push(p);
                return true;
            },
            dockerHost: undefined,
        });

        expect(result._unsafeUnwrap()).toBe("/run/user/1000/podman/podman.sock");
        expect(spawned).toEqual([["info", "--format", "{{.Host.RemoteSocket.Path}}"]]);
        // The existence gate stats exactly the reported path.
        expect(stated).toEqual(["/run/user/1000/podman/podman.sock"]);
    });

    test("podman on Linux fails with a `podman.socket` hint when the reported socket is absent on disk", async () => {
        const result = await resolveEngineSocket(runtimes.podman, {
            platform: "linux",
            capture: captureReturning({ code: 0, stdout: "/run/user/1000/podman/podman.sock\n", stderr: "" }),
            // A reachable CLI reported a path, but nothing is listening on it.
            exists: () => false,
            dockerHost: undefined,
        });

        expect(result._unsafeUnwrapErr().message).toContain("systemctl --user enable --now podman.socket");
    });

    test("podman on Linux fails when `podman info` exits non-zero", async () => {
        const result = await resolveEngineSocket(runtimes.podman, {
            platform: "linux",
            capture: captureReturning({ code: 1, stdout: "", stderr: "Cannot connect to Podman" }),
            exists: () => true,
            dockerHost: undefined,
        });

        expect(result._unsafeUnwrapErr().message).toContain("systemctl --user enable --now podman.socket");
    });
});

describe("resolveSandboxExecutor", () => {
    const USER = { uid: 1234, gid: 1234, groups: [1234, 3000] };
    function probes(over: Partial<SandboxExecutorProbes> & { result?: CaptureResult; spawned?: string[][] }): SandboxExecutorProbes {
        return {
            platform: "linux",
            dockerHost: undefined,
            exists: () => false,
            homeDir: "/home/lab",
            user: () => USER,
            capture: (_rt, args) => {
                over.spawned?.push(args);
                return Promise.resolve(over.result ?? { code: 0, stdout: "{}", stderr: "" });
            },
            ...over,
        };
    }
    const dockerInfo = (info: object): CaptureResult => ({ code: 0, stdout: JSON.stringify(info), stderr: "" });

    test("docker on macOS is a VM engine that masks the owner, and spawns no probe", async () => {
        const spawned: string[][] = [];
        const result = await resolveSandboxExecutor(runtimes.docker, probes({ platform: "darwin", spawned }));
        expect(result._unsafeUnwrap()).toEqual({ executor: { kind: "vm", bindOwnership: "masked" }, ociRuntime: undefined, podmanVersion: undefined });
        expect(spawned).toEqual([]);
    });

    test("podman on macOS is a VM engine that shows the host owner", async () => {
        const result = await resolveSandboxExecutor(runtimes.podman, probes({ platform: "darwin" }));
        expect(result._unsafeUnwrap().executor).toEqual({ kind: "vm", bindOwnership: "host-preserved" });
    });

    test("docker on Linux reads the default socket of dockerode, not the CLI context", async () => {
        const spawned: string[][] = [];
        (
            await resolveSandboxExecutor(
                runtimes.docker,
                probes({ spawned, result: dockerInfo({ OperatingSystem: "Ubuntu 26.04.1 LTS", SecurityOptions: [] }) }),
            )
        )._unsafeUnwrap();
        expect(spawned).toEqual([["-H", "unix:///var/run/docker.sock", "info", "--format", "{{json .}}"]]);
    });

    test("docker on Linux reads the Docker Desktop socket of the home directory when it exists, as dockerode does", async () => {
        const spawned: string[][] = [];
        (
            await resolveSandboxExecutor(
                runtimes.docker,
                probes({ spawned, exists: (path) => path === "/home/lab/.docker/run/docker.sock", result: dockerInfo({ OperatingSystem: "Docker Desktop" }) }),
            )
        )._unsafeUnwrap();
        expect(spawned).toEqual([["-H", "unix:///home/lab/.docker/run/docker.sock", "info", "--format", "{{json .}}"]]);
    });

    test("docker on Linux with a DOCKER_HOST reads that daemon, as the CLI and dockerode both do", async () => {
        const spawned: string[][] = [];
        (
            await resolveSandboxExecutor(runtimes.docker, probes({ spawned, dockerHost: "tcp://10.0.0.5:2375", result: dockerInfo({ SecurityOptions: [] }) }))
        )._unsafeUnwrap();
        expect(spawned).toEqual([["info", "--format", "{{json .}}"]]);
    });

    test("Docker Desktop on Linux is a VM engine that masks the owner", async () => {
        const result = await resolveSandboxExecutor(
            runtimes.docker,
            probes({ result: dockerInfo({ OperatingSystem: "Docker Desktop", SecurityOptions: ["name=seccomp,profile=builtin"] }) }),
        );
        expect(result._unsafeUnwrap().executor).toEqual({ kind: "vm", bindOwnership: "masked" });
    });

    test("rootful Docker on Linux gives the host user and the SELinux flag", async () => {
        const result = await resolveSandboxExecutor(
            runtimes.docker,
            probes({
                result: dockerInfo({ OperatingSystem: "Rocky Linux 9.9", SecurityOptions: ["name=seccomp,profile=builtin", "name=selinux", "name=cgroupns"] }),
            }),
        );
        expect(result._unsafeUnwrap()).toEqual({ executor: { kind: "rootful", user: USER, selinux: true }, ociRuntime: undefined, podmanVersion: undefined });
    });

    test("rootless Docker is refused with the supported engines", async () => {
        const result = await resolveSandboxExecutor(
            runtimes.docker,
            probes({ result: dockerInfo({ OperatingSystem: "Ubuntu 24.04", SecurityOptions: ["name=seccomp,profile=builtin", "name=rootless"] }) }),
        );
        const error = result._unsafeUnwrapErr();
        expect(error.type).toBe("unsupported_docker");
        expect(error.message).toContain("Use rootful Docker, Docker Desktop, or Podman");
    });

    test("Docker with userns-remap is refused with the supported engines", async () => {
        const result = await resolveSandboxExecutor(
            runtimes.docker,
            probes({ result: dockerInfo({ OperatingSystem: "Ubuntu 24.04", SecurityOptions: ["name=seccomp,profile=builtin", "name=userns"] }) }),
        );
        const error = result._unsafeUnwrapErr();
        expect(error.type).toBe("unsupported_docker");
        expect(error.message).toContain("userns-remap");
        expect(error.message).toContain("Use rootful Docker, Docker Desktop, or Podman");
    });

    test("an unreadable docker info names the socket that the sandbox dials", async () => {
        const result = await resolveSandboxExecutor(
            runtimes.docker,
            probes({ result: { code: 1, stdout: "", stderr: "Cannot connect to the Docker daemon" } }),
        );
        const error = result._unsafeUnwrapErr();
        expect(error.type).toBe("engine_info_failed");
        expect(error.message).toContain("unix:///var/run/docker.sock");
        expect(error.message).toContain("Cannot connect to the Docker daemon");
    });

    test("rootless Podman on Linux gives the rootless fact and the OCI runtime", async () => {
        const spawned: string[][] = [];
        const result = await resolveSandboxExecutor(
            runtimes.podman,
            probes({
                spawned,
                result: dockerInfo({
                    host: { security: { rootless: true, selinuxEnabled: true }, ociRuntime: { name: "crun" } },
                    version: { Version: "5.1.0" },
                }),
            }),
        );
        expect(result._unsafeUnwrap()).toEqual({
            executor: { kind: "rootless-podman", selinux: true, keepId: "user-and-groups" },
            ociRuntime: "crun",
            podmanVersion: "5.1.0",
        });
        expect(spawned).toEqual([["info", "--format", "json"]]);
    });

    test("the Podman version selects the keep-id level, and a version that does not parse counts as old", async () => {
        const info = (version: unknown): CaptureResult =>
            dockerInfo({ host: { security: { rootless: true, selinuxEnabled: false }, ociRuntime: { name: "crun" } }, version: { Version: version } });
        const keepId = async (version: unknown): Promise<string | null> => {
            const { executor } = (await resolveSandboxExecutor(runtimes.podman, probes({ result: info(version) })))._unsafeUnwrap();
            return executor.kind === "rootless-podman" ? executor.keepId : null;
        };
        expect(await keepId("4.2.1")).toBe("unsupported");
        expect(await keepId("3.4.4")).toBe("unsupported");
        expect(await keepId("garbage")).toBe("unsupported");
        expect(await keepId("4.3.1")).toBe("user");
        expect(await keepId("4.9.4-rhel")).toBe("user");
        expect(await keepId("5.0.3")).toBe("user");
        expect(await keepId("5.1.0")).toBe("user-and-groups");
        expect(await keepId("6.0.0")).toBe("user-and-groups");
    });

    test("rootful Podman on Linux gives the host user", async () => {
        const result = await resolveSandboxExecutor(
            runtimes.podman,
            probes({ result: dockerInfo({ host: { security: { rootless: false, selinuxEnabled: false }, ociRuntime: { name: "runc" } } }) }),
        );
        expect(result._unsafeUnwrap()).toEqual({ executor: { kind: "rootful", user: USER, selinux: false }, ociRuntime: "runc", podmanVersion: undefined });
    });

    test("a rootful engine with no readable user ids fails, and gives no fact with a fake user", async () => {
        const result = await resolveSandboxExecutor(runtimes.docker, probes({ user: () => undefined, result: dockerInfo({ SecurityOptions: [] }) }));
        expect(result._unsafeUnwrapErr()).toEqual({ type: "engine_info_failed", message: "Could not read the uid and the gids of this user." });
    });
});

describe("resolveEngineApiSocket", () => {
    function probes(over: {
        dockerHost?: string;
        capture?: CaptureResult;
        exists?: (path: string) => boolean;
        spawned?: string[][];
        platform?: NodeJS.Platform;
    }) {
        return {
            platform: over.platform ?? "linux",
            dockerHost: over.dockerHost,
            capture: (_rt: ContainerRuntime, args: string[]): Promise<CaptureResult> => {
                over.spawned?.push(args);
                return Promise.resolve(over.capture ?? { code: 1, stdout: "", stderr: "" });
            },
            exists: over.exists ?? (() => true),
        };
    }

    test("docker with a unix DOCKER_HOST gives that socket and spawns no probe", async () => {
        const spawned: string[][] = [];
        const socket = await resolveEngineApiSocket(runtimes.docker, probes({ dockerHost: "unix:///run/user/1000/docker.sock", spawned }));
        expect(socket).toBe("/run/user/1000/docker.sock");
        expect(spawned).toEqual([]);
    });

    test("docker with a DOCKER_HOST that is not a unix socket gives no socket, thus the pull goes through the CLI", async () => {
        const spawned: string[][] = [];
        for (const dockerHost of ["tcp://10.0.0.2:2375", "ssh://builder@10.0.0.2"]) {
            expect(await resolveEngineApiSocket(runtimes.docker, probes({ dockerHost, spawned }))).toBeUndefined();
        }
        expect(spawned).toEqual([]);
    });

    test("docker with no DOCKER_HOST gives the socket of the current context", async () => {
        const spawned: string[][] = [];
        const socket = await resolveEngineApiSocket(
            runtimes.docker,
            probes({ capture: { code: 0, stdout: "unix:///Users/ana/.docker/run/docker.sock\n", stderr: "" }, spawned, platform: "darwin" }),
        );
        expect(socket).toBe("/Users/ana/.docker/run/docker.sock");
        expect(spawned).toEqual([["context", "inspect", "--format", "{{.Endpoints.docker.Host}}"]]);
    });

    test("docker gives no socket when the context socket is absent on disk, the context is remote, or the inspect fails", async () => {
        const absent = probes({ capture: { code: 0, stdout: "unix:///var/run/docker.sock\n", stderr: "" }, exists: () => false });
        const remote = probes({ capture: { code: 0, stdout: "tcp://10.0.0.2:2376\n", stderr: "" } });
        const failed = probes({ capture: { code: 1, stdout: "", stderr: "context not found" } });
        for (const p of [absent, remote, failed]) expect(await resolveEngineApiSocket(runtimes.docker, p)).toBeUndefined();
    });

    test("podman gives the engine socket, and no socket when the engine is not ready", async () => {
        const running = probes({ capture: { code: 0, stdout: "/run/user/1000/podman/podman.sock\n", stderr: "" } });
        const stopped = probes({ capture: { code: 0, stdout: "/run/user/1000/podman/podman.sock\n", stderr: "" }, exists: () => false });
        expect(await resolveEngineApiSocket(runtimes.podman, running)).toBe("/run/user/1000/podman/podman.sock");
        expect(await resolveEngineApiSocket(runtimes.podman, stopped)).toBeUndefined();
    });
});

const DIGEST = "sha256:a1dffb9c2300099039d9e2dd3dbf6396a72b798c891fe170940d2d8106222a8c";

describe("splitImageRef", () => {
    test("a bare name pulls the latest tag", () => {
        expect(splitImageRef("postgres")).toEqual({ repo: "postgres", reference: "latest" });
    });

    test("a tag is the reference", () => {
        expect(splitImageRef("ghcr.io/inflexa/sandbox:v1.2")).toEqual({ repo: "ghcr.io/inflexa/sandbox", reference: "v1.2" });
    });

    test("a registry port is not a tag", () => {
        expect(splitImageRef("localhost:5000/sandbox")).toEqual({ repo: "localhost:5000/sandbox", reference: "latest" });
        expect(splitImageRef("localhost:5000/sandbox:dev")).toEqual({ repo: "localhost:5000/sandbox", reference: "dev" });
    });

    test("a digest is the reference", () => {
        expect(splitImageRef(`postgres@${DIGEST}`)).toEqual({ repo: "postgres", reference: DIGEST });
    });

    test("a tag with a digest gives the digest and drops the tag from the repository", () => {
        expect(splitImageRef(`eceasy/cli-proxy-api:v7.3.17@${DIGEST}`)).toEqual({ repo: "eceasy/cli-proxy-api", reference: DIGEST });
        expect(splitImageRef(`localhost:5000/pg:16@${DIGEST}`)).toEqual({ repo: "localhost:5000/pg", reference: DIGEST });
    });
});

describe("pullImageThroughEngine", () => {
    const cleanups: Array<() => void> = [];
    afterEach(() => {
        for (const cleanup of cleanups.splice(0)) cleanup();
    });

    /** Serve `handler` on a unix socket, and give the path. The path stays short because a unix socket path has a small limit. */
    function fakeEngine(handler: (request: Request) => Response): string {
        const dir = mkdtempSync(join(tmpdir(), "pe-"));
        const socket = join(dir, "e.sock");
        const server = Bun.serve({ unix: socket, fetch: handler });
        cleanups.push(() => {
            void server.stop(true);
            rmSync(dir, { recursive: true, force: true });
        });
        return socket;
    }

    const events = (...lines: object[]): string => lines.map((line) => `${JSON.stringify(line)}\n`).join("");

    test("sends the repository as fromImage and the digest as tag for a pinned reference", async () => {
        const urls: URL[] = [];
        const socket = fakeEngine((request) => {
            urls.push(new URL(request.url));
            return new Response(events({ status: "done" }));
        });

        const outcome = await pullImageThroughEngine(socket, `eceasy/cli-proxy-api:v7.3.17@${DIGEST}`, () => undefined);

        expect(outcome).toEqual({ kind: "completed" });
        expect(urls).toHaveLength(1);
        expect(urls[0]?.pathname).toBe("/v1.41/images/create");
        expect(urls[0]?.searchParams.get("fromImage")).toBe("eceasy/cli-proxy-api");
        expect(urls[0]?.searchParams.get("tag")).toBe(DIGEST);
    });

    test("sends the tag of a tag reference", async () => {
        const urls: URL[] = [];
        const socket = fakeEngine((request) => {
            urls.push(new URL(request.url));
            return new Response(events({ status: "done" }));
        });

        await pullImageThroughEngine(socket, "postgres:16", () => undefined);

        expect(urls[0]?.searchParams.get("fromImage")).toBe("postgres");
        expect(urls[0]?.searchParams.get("tag")).toBe("16");
    });

    test("sums the newest figure of each layer and counts the completed layers", async () => {
        const socket = fakeEngine(
            () =>
                new Response(
                    events(
                        { id: "a", status: "Downloading", progressDetail: { current: 10, total: 100 } },
                        { id: "b", status: "Downloading", progressDetail: { current: 5, total: 50 } },
                        // A growing figure replaces the older one, and a lower one does not.
                        { id: "a", status: "Downloading", progressDetail: { current: 40, total: 100 } },
                        { id: "a", status: "Downloading", progressDetail: { current: 30, total: 100 } },
                        { id: "a", status: "Pull complete" },
                        { id: "c", status: "Already exists" },
                    ),
                ),
        );
        const reports: EnginePullProgress[] = [];

        const outcome = await pullImageThroughEngine(socket, "postgres:16", (progress) => reports.push(progress));

        expect(outcome).toEqual({ kind: "completed" });
        expect(reports.length).toBeGreaterThan(0);
        expect(reports.at(-1)).toEqual({ doneBytes: 45, layersCompleted: 2 });
    });

    test("an error event fails the pull with its message", async () => {
        const socket = fakeEngine(() => new Response(events({ id: "a", status: "Downloading" }, { error: "manifest unknown" })));

        const outcome = await pullImageThroughEngine(socket, "postgres:16", () => undefined);

        expect(outcome).toEqual({ kind: "failed", message: "manifest unknown" });
    });

    test("a response that is not OK reads as unavailable", async () => {
        const socket = fakeEngine(() => new Response("no", { status: 500 }));

        expect(await pullImageThroughEngine(socket, "postgres:16", () => undefined)).toEqual({ kind: "unavailable" });
    });

    test("a socket that does not answer reads as unavailable", async () => {
        expect(await pullImageThroughEngine(join(tmpdir(), "pe-missing.sock"), "postgres:16", () => undefined)).toEqual({ kind: "unavailable" });
    });

    test("a stream that breaks before its end fails the pull, and the function does not reject", async () => {
        // A raw socket, not Bun.serve: a ReadableStream error in Bun.serve ends the chunked body cleanly on
        // Linux, thus the client sees a complete response. A close before the terminating chunk is a break
        // that the HTTP client of each platform reports.
        const dir = mkdtempSync(join(tmpdir(), "pe-"));
        const socket = join(dir, "e.sock");
        const line = events({ id: "a", status: "Downloading", progressDetail: { current: 7 } });
        const listener = Bun.listen({
            unix: socket,
            socket: {
                data(client) {
                    client.write(`HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n${line.length.toString(16)}\r\n${line}\r\n`);
                    runAfter(20, () => client.end());
                },
            },
        });
        cleanups.push(() => {
            listener.stop(true);
            rmSync(dir, { recursive: true, force: true });
        });

        const outcome = await pullImageThroughEngine(socket, "postgres:16", () => undefined);

        expect(outcome.kind).toBe("failed");
        expect(outcome.kind === "failed" ? outcome.message : "").toContain("The pull stream of the engine broke");
    });
});

describe("ensureReady", () => {
    const dirs: string[] = [];
    afterEach(() => {
        for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
    });

    /** Docker, with a binary whose `info` prints `stderr` and exits with `code`. */
    function failingDocker(stderr: string, code = 1): ContainerRuntime {
        const dir = mkdtempSync(join(tmpdir(), "rt-"));
        dirs.push(dir);
        const bin = join(dir, "docker");
        writeFileSync(bin, `#!/bin/sh\necho '${stderr}' >&2\nexit ${code}\n`);
        chmodSync(bin, 0o755);
        return { ...runtimes.docker, bin };
    }

    test("a socket that refuses this user names the docker group, not a stopped daemon, with the reason `denied`", async () => {
        const rt = failingDocker("permission denied while trying to connect to the Docker daemon socket at unix:///var/run/docker.sock");
        const fault = (await ensureReady(rt))._unsafeUnwrapErr();
        expect(fault).toBeInstanceOf(EngineNotReadyError);
        expect(fault).toBeInstanceOf(ContainerRuntimeError);
        expect(fault.reason).toBe("denied");
        expect(fault.message).toBe(runtimes.docker.deniedHint);
        expect(fault.message).toContain("`docker` group");
    });

    test("the denial matches in each letter case", async () => {
        const fault = (await ensureReady(failingDocker("Got Permission Denied while trying to connect")))._unsafeUnwrapErr();
        expect({ reason: fault.reason, message: fault.message }).toEqual({ reason: "denied", message: runtimes.docker.deniedHint });
    });

    test("a daemon that does not answer gives the start hint, with the reason `not_running`", async () => {
        const rt = failingDocker("Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?");
        const fault = (await ensureReady(rt))._unsafeUnwrapErr();
        expect({ reason: fault.reason, message: fault.message }).toEqual({ reason: "not_running", message: runtimes.docker.notReadyHint });
    });

    test("a binary that is not on the path gives the install hint, with the reason `not_installed`, and runs nothing", async () => {
        const dir = mkdtempSync(join(tmpdir(), "rt-"));
        dirs.push(dir);
        const fault = (await ensureReady({ ...runtimes.docker, bin: join(dir, "docker") }))._unsafeUnwrapErr();
        expect(fault).toBeInstanceOf(EngineNotReadyError);
        expect({ reason: fault.reason, message: fault.message }).toEqual({ reason: "not_installed", message: runtimes.docker.notFoundHint });
    });

    test("an `info` that exits 0 is ready, also with text on its error stream", async () => {
        await awaitOk(ensureReady(failingDocker("permission denied: a warning only", 0)));
    });
});

describe("resolveImageTotalBytes", () => {
    const dirs: string[] = [];
    afterEach(() => {
        for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
    });

    /** A runtime whose binary logs its arguments and prints a one-layer-set manifest. */
    function fakeRuntime(): { rt: ContainerRuntime; calls: () => string[] } {
        const dir = mkdtempSync(join(tmpdir(), "rt-"));
        dirs.push(dir);
        const bin = join(dir, "engine");
        const log = join(dir, "calls.log");
        writeFileSync(bin, `#!/bin/sh\necho "$@" >> '${log}'\necho '{"layers":[{"size":10},{"size":5}]}'\n`);
        chmodSync(bin, 0o755);
        return { rt: { ...runtimes.podman, bin }, calls: () => readFileSync(log, "utf8").trim().split("\n") };
    }

    test("a digest reference reads the manifest of the repository at the digest", async () => {
        const { rt, calls } = fakeRuntime();

        expect(await resolveImageTotalBytes(rt, `eceasy/cli-proxy-api:v7.3.17@${DIGEST}`)).toBe(15);
        expect(calls()).toEqual([`manifest inspect eceasy/cli-proxy-api@${DIGEST}`]);
    });

    test("a tag reference reads the manifest of the reference", async () => {
        const { rt, calls } = fakeRuntime();

        expect(await resolveImageTotalBytes(rt, "postgres:16")).toBe(15);
        expect(calls()).toEqual(["manifest inspect postgres:16"]);
    });
    test("a size that is no count of bytes gives null", async () => {
        const { rt } = fakeRuntime();
        const sizes = [[-1], [1.5], [Number.MAX_SAFE_INTEGER, 1]];
        const totals: (number | null)[] = [];
        for (const layers of sizes) {
            writeFileSync(rt.bin, `#!/bin/sh\necho '${JSON.stringify({ layers: layers.map((size) => ({ size })) })}'\n`);
            totals.push(await resolveImageTotalBytes(rt, "postgres:16"));
        }
        expect(totals).toEqual([null, null, null]);
    });

    test("a manifest read that does not end stops at the deadline of an engine query and gives null", async () => {
        const dir = mkdtempSync(join(tmpdir(), "rt-"));
        dirs.push(dir);
        const bin = join(dir, "engine");
        const started = join(dir, "started");
        // The pid goes to the file before `exec`, thus it is the pid of the `sleep`, and a test that fails can end it.
        writeFileSync(bin, `#!/bin/sh\necho $$ > '${started}.tmp'\nmv '${started}.tmp' '${started}'\nexec sleep 600\n`);
        chmodSync(bin, 0o755);
        jest.useFakeTimers();
        let settled = false;
        onTestFinished(() => {
            jest.useRealTimers();
            // After the deadline killed the `sleep`, its pid is free for a different process.
            if (!settled && existsSync(started)) spawnSync("kill", ["-9", readFileSync(started, "utf8").trim()]);
        });

        const resolving = resolveImageTotalBytes({ ...runtimes.podman, bin }, "postgres:16").finally(() => {
            settled = true;
        });
        await untilUnderFakeClock(() => existsSync(started));
        jest.advanceTimersByTime(ENGINE_QUERY_TIMEOUT_MS - 1);
        for (let i = 0; i < 50; i++) await Promise.resolve();
        expect(settled).toBe(false);
        jest.advanceTimersByTime(1);

        expect(await resolving).toBeNull();
    });
});

describe("capture with a deadline", () => {
    test("kills a command that does not end at the deadline, and gives the timeout code", async () => {
        const hung: ContainerRuntime = { ...runtimes.docker, bin: "sleep" };
        const started = Date.now();

        const result = await capture(hung, ["30"], { timeoutMs: 100 });

        expect(result.code).toBe(CAPTURE_TIMEOUT_CODE);
        expect(result.stderr).toContain("did not end within 100 ms");
        expect(Date.now() - started).toBeLessThan(5_000);
    });

    const shell: ContainerRuntime = { ...runtimes.docker, bin: "/bin/sh" };

    /** The duration of a `sleep` that names the processes of one test, whose children do not outlive the test. */
    function ownSleep(): string {
        const child = `sleep 20.${Date.now() % 100_000}`;
        onTestFinished(() => void Bun.spawnSync(["pkill", "-KILL", "-f", child]));
        return child;
    }

    test("the deadline also ends a child of the client that holds the pipes, and the output before it stays in the result", async () => {
        const child = ownSleep();
        const started = Date.now();

        const stderr = watchNextPipe("stderr");

        const result = await runPastLimit(
            () => capture(shell, ["-c", `echo Starting >&2; ${child} & wait`], { timeoutMs: 300 }),
            300,
            () => stderr() === "Starting\n" && processesOf(`^${child}`).length > 0,
        );

        expect(result.code).toBe(CAPTURE_TIMEOUT_CODE);
        expect(result.stderr).toStartWith("Starting\n");
        expect(result.stderr).toContain("did not end within 300 ms");
        expect(Date.now() - started).toBeLessThan(10_000);
        // SIGKILL ends the group at once, but the process table drops an orphan only after its reap.
        await until(() => processesOf(child).length === 0);
        expect(processesOf(child)).toEqual([]);
    });

    test("a client that exits and leaves a child on the pipes does not hold the result past the deadline", async () => {
        const child = ownSleep();
        const started = Date.now();

        const result = await capture(shell, ["-c", `${child} & echo done`], { timeoutMs: 300 });

        expect(result.code).toBe(CAPTURE_TIMEOUT_CODE);
        expect(Date.now() - started).toBeLessThan(10_000);
    });

    test("the deadline of an engine start ends the start command, and not a process that the command started, for example a virtual machine", async () => {
        const child = ownSleep();
        const started = Date.now();

        const result = await runPastLimit(
            () => DEFAULT_ENGINE_START_OPTS.run(["/bin/sh", "-c", `${child} & wait`], 300),
            300,
            () => processesOf(`^${child}`).length > 0,
        );

        expect(result.code).toBe(CAPTURE_TIMEOUT_CODE);
        expect(Date.now() - started).toBeLessThan(10_000);
        // A kill of the group would come before the result, and one turn of the process table shows it.
        await Bun.sleep(50);
        expect(processesOf(child)).not.toEqual([]);
    });

    test("only a call with a deadline gets its own process group", async () => {
        const groupOf = ["-c", "ps -o pgid= -p $$"];
        const own = Bun.spawnSync(["ps", "-o", "pgid=", "-p", String(process.pid)])
            .stdout.toString()
            .trim();

        expect((await capture(shell, groupOf)).stdout.trim()).toBe(own);
        expect((await capture(shell, groupOf, { timeoutMs: 10_000 })).stdout.trim()).not.toBe(own);
    });
});

describe("engineCapacity", () => {
    function answering(result: CaptureResult, seen: string[][] = []): typeof capture {
        return (_rt, args) => {
            seen.push(args);
            return Promise.resolve(result);
        };
    }

    test("reads the cores and the memory of a Docker engine in whole GB", async () => {
        const seen: string[][] = [];
        const capacity = await engineCapacity(runtimes.docker, answering({ code: 0, stdout: "4,8233451520\n", stderr: "" }, seen));

        expect(capacity).toEqual({ cpu: 4, memoryGb: 7 });
        expect(seen).toEqual([["info", "--format", "{{.NCPU}},{{.MemTotal}}"]]);
    });

    test("reads the host of a podman machine, and gives at least 1 GB", async () => {
        const seen: string[][] = [];
        const capacity = await engineCapacity(runtimes.podman, answering({ code: 0, stdout: "2,1023410176\n", stderr: "" }, seen));

        expect(capacity).toEqual({ cpu: 2, memoryGb: 1 });
        expect(seen).toEqual([["info", "--format", "{{.Host.CPUs}},{{.Host.MemTotal}}"]]);
    });

    test("gives no capacity for a failed or an unreadable answer", async () => {
        expect(await engineCapacity(runtimes.docker, answering({ code: 1, stdout: "", stderr: "daemon down" }))).toBeUndefined();
        expect(await engineCapacity(runtimes.docker, answering({ code: 0, stdout: "<no value>\n", stderr: "" }))).toBeUndefined();
    });
});

describe("readyEngine", () => {
    type FakeEngine = {
        running: boolean;
        probes: number;
        /** Each command that the runner got, in order. */
        commands: string[];
        started: string[];
        apps: EngineApp[];
        startEnded: Promise<void>;
        startOpts: EngineStartOpts;
    };

    /** The answer of a start request, and of a probe with no start. */
    const START: EngineStartRequest = { start: true, onStart: () => undefined };
    const PROBE_ONLY: EngineStartRequest = { start: false, onStart: () => undefined };

    /**
     * A fake engine of `rt`: it answers once `running` is true, or gives `fault`. A start command that exits 0 makes it
     * answer after `answersAfter` more probes, or makes the probe give `faultAfterStart`. `endpoint` and `contextExit`
     * are the answer of `docker context inspect`, and `desktopInstalled` says if the bundle of Docker Desktop exists. A
     * start command that `hangs` ends only when its runner kills it, and `startEnded` settles then. The clock moves 3 s for
     * the start command and 2 s for each pause. `versionExit` is the exit code of the version reads.
     */
    function fakeEngine(opts: {
        running: boolean;
        fault?: "not_installed" | "denied";
        faultAfterStart?: "not_installed" | "denied";
        platform?: NodeJS.Platform;
        vars?: Partial<EngineStartOpts["vars"]>;
        endpoint?: string;
        contextExit?: number;
        desktopInstalled?: boolean;
        startExit?: number;
        startOutput?: string;
        hangs?: boolean;
        answersAfter?: number;
        versionExit?: number;
        machineList?: { code: number; stdout: string };
        startMs?: number;
        limitMs?: number;
    }): FakeEngine {
        let waits = 0;
        let starting = false;
        let clock = 0;
        const startEnded = Promise.withResolvers<undefined>();
        const faultOf = (rt: ContainerRuntime, fault: "not_installed" | "denied"): EngineNotReadyError =>
            fault === "not_installed" ? new EngineNotReadyError(rt.notFoundHint, "not_installed") : new EngineNotReadyError(rt.deniedHint, "denied");
        const engine: FakeEngine = {
            running: opts.running,
            probes: 0,
            commands: [],
            started: [],
            apps: [],
            startEnded: startEnded.promise,
            startOpts: {
                platform: opts.platform ?? "darwin",
                vars: { dockerHost: undefined, containerHost: undefined, containerConnection: undefined, ...opts.vars },
                homeDir: "/Users/u",
                exists: (path) => path === "/Applications/Docker.app" && (opts.desktopInstalled ?? true),
                run: (cmd, timeoutMs): Promise<CaptureResult> => {
                    engine.commands.push(cmd.join(" "));
                    if (cmd[1] === "context") {
                        return Promise.resolve({
                            code: opts.contextExit ?? 0,
                            stdout: `${opts.endpoint ?? "unix:///Users/u/.docker/run/docker.sock"}\n`,
                            stderr: "",
                        });
                    }
                    if (cmd[1] === "machine" && cmd[2] === "list") {
                        const list = opts.machineList ?? { code: 0, stdout: JSON.stringify([{ Name: "podman-machine-default", Default: true }]) };
                        return Promise.resolve({ ...list, stderr: "" });
                    }
                    if (cmd[0] === "/usr/bin/plutil" || cmd[1] === "--version") {
                        const stdout = cmd[0] === "/usr/bin/plutil" ? "4.48.0\n" : "podman version 5.2.1\n";
                        return Promise.resolve({ code: opts.versionExit ?? 0, stdout: opts.versionExit === undefined ? stdout : "", stderr: "" });
                    }
                    engine.started.push(cmd.join(" "));
                    if (opts.hangs === true) {
                        return new Promise((resolve) =>
                            runAfter(timeoutMs, () => {
                                resolve({ code: CAPTURE_TIMEOUT_CODE, stdout: "", stderr: "" });
                                startEnded.resolve(undefined);
                            }),
                        );
                    }
                    clock += opts.startMs ?? 3_000;
                    const code = opts.startExit ?? 0;
                    starting = code === 0;
                    return Promise.resolve({
                        code,
                        stdout: "",
                        stderr: code === 0 ? "" : (opts.startOutput ?? "Error: no machine named podman-machine-default\n"),
                    });
                },
                probe: (rt) => {
                    engine.probes += 1;
                    if (starting && opts.faultAfterStart !== undefined) return Promise.resolve(err(faultOf(rt, opts.faultAfterStart)));
                    if (starting && waits >= (opts.answersAfter ?? 0)) engine.running = true;
                    if (starting) waits += 1;
                    if (engine.running) return Promise.resolve(ok(undefined));
                    if (opts.fault !== undefined) return Promise.resolve(err(faultOf(rt, opts.fault)));
                    return Promise.resolve(err(new EngineNotReadyError(rt.notReadyHint, "not_running")));
                },
                pause: () => {
                    clock += 2_000;
                    return Promise.sleep(1);
                },
                now: () => clock,
                limitMs: opts.limitMs ?? 5_000,
            },
        };
        return engine;
    }

    /** A start request that records each app that starts in `engine.apps`. */
    function startRequest(engine: FakeEngine): EngineStartRequest {
        return { start: true, onStart: (app) => engine.apps.push(app) };
    }

    test("an engine that runs starts nothing", async () => {
        const engine = fakeEngine({ running: true });
        await awaitOk(readyEngine(runtimes.docker, startRequest(engine), engine.startOpts));
        expect(engine).toMatchObject({ started: [], apps: [] });
    });

    test("Docker Desktop starts on a start request (scenario: Docker Desktop starts), and the start waits until the engine answers", async () => {
        const engine = fakeEngine({ running: false, answersAfter: 3 });
        await awaitOk(readyEngine(runtimes.docker, startRequest(engine), engine.startOpts));
        expect(engine).toMatchObject({ running: true, started: ["/usr/bin/open -g /Applications/Docker.app"], apps: ["docker_desktop"] });
    });

    test("the Podman machine starts on a start request (scenario: The Podman machine starts)", async () => {
        const engine = fakeEngine({ running: false });
        await awaitOk(readyEngine(runtimes.podman, startRequest(engine), engine.startOpts));
        expect(engine).toMatchObject({ running: true, started: ["podman machine start -- podman-machine-default"], apps: ["podman_machine"] });
    });

    test.each([
        ["Docker", runtimes.docker, { app: "docker_desktop", version: "4.48.0" }],
        ["Podman", runtimes.podman, { app: "podman_machine", version: "5.2.1" }],
    ] as const)(
        "%s with no start request starts nothing, and gives `not_running` with the app that a start request starts (scenario: No start request)",
        async (_name, rt, started) => {
            const engine = fakeEngine({ running: false });
            expect((await readyEngine(rt, PROBE_ONLY, engine.startOpts))._unsafeUnwrapErr()).toEqual({
                type: "not_running",
                message: rt.notReadyHint,
                ...started,
                waitedMs: null,
            });
            expect(engine.started).toEqual([]);
        },
    );

    test("a version that does not read gives `null`", async () => {
        const engine = fakeEngine({ running: false, versionExit: 1 });
        expect((await readyEngine(runtimes.docker, PROBE_ONLY, engine.startOpts))._unsafeUnwrapErr()).toMatchObject({ app: "docker_desktop", version: null });
    });

    test.each([
        ["a DOCKER_HOST", { vars: { dockerHost: "unix:///Users/u/.colima/default/docker.sock" } }],
        ["the endpoint of the `default` context", { endpoint: "unix:///var/run/docker.sock" }],
        ["the endpoint of OrbStack", { endpoint: "unix:///Users/u/.orbstack/run/docker.sock" }],
        ["a context named `desktop-linux` that points at a remote engine", { endpoint: "ssh://u@build-host" }],
        ["a context lookup that fails", { contextExit: 1 }],
        ["no Docker Desktop bundle in /Applications", { desktopInstalled: false }],
        ["Linux", { platform: "linux" as const }],
    ])(
        "Docker with %s starts nothing on a start request, and gives `not_running` with no app (scenario: A Docker endpoint that is not Docker Desktop)",
        async (_name, given) => {
            const engine = fakeEngine({ running: false, ...given });
            expect((await readyEngine(runtimes.docker, startRequest(engine), engine.startOpts))._unsafeUnwrapErr()).toEqual({
                type: "not_running",
                message: runtimes.docker.notReadyHint,
                app: null,
                version: null,
                waitedMs: null,
            });
            expect(engine).toMatchObject({ started: [], apps: [] });
        },
    );

    test.each([
        ["a CONTAINER_HOST", { containerHost: "ssh://core@build-host/run/podman/podman.sock" }],
        ["a CONTAINER_CONNECTION", { containerConnection: "build-host" }],
        ["a DOCKER_HOST", { dockerHost: "unix:///Users/u/.colima/default/docker.sock" }],
    ])(
        "Podman with %s starts no machine on a start request, and gives `not_running` with no app (scenario: A Podman service that is not the machine)",
        async (_name, vars) => {
            const engine = fakeEngine({ running: false, vars });
            expect((await readyEngine(runtimes.podman, startRequest(engine), engine.startOpts))._unsafeUnwrapErr()).toEqual({
                type: "not_running",
                message: runtimes.podman.notReadyHint,
                app: null,
                version: null,
                waitedMs: null,
            });
            expect(engine.started).toEqual([]);
        },
    );

    test.each([
        ["a default connection to a different service", { code: 0, stdout: JSON.stringify([{ Name: "podman-machine-default", Default: false }]) }],
        ["no machine", { code: 0, stdout: "[]" }],
        ["a machine list that fails", { code: 125, stdout: "" }],
        ["a machine list that is not JSON", { code: 0, stdout: "NAME VM TYPE" }],
    ])(
        "Podman with %s starts no machine, and gives `not_running` with no app (scenario: A Podman service that is not the machine)",
        async (_name, machineList) => {
            const engine = fakeEngine({ running: false, machineList });
            expect((await readyEngine(runtimes.podman, START, engine.startOpts))._unsafeUnwrapErr()).toMatchObject({ type: "not_running", app: null });
            expect(engine.started).toEqual([]);
        },
    );

    test("Podman starts the machine of the default connection, not the default machine", async () => {
        const machines = [
            { Name: "podman-machine-default", Default: false },
            { Name: "lab", Default: true },
        ];
        const engine = fakeEngine({ running: false, machineList: { code: 0, stdout: JSON.stringify(machines) } });
        await awaitOk(readyEngine(runtimes.podman, START, engine.startOpts));
        expect(engine.started).toEqual(["podman machine start -- lab"]);
    });

    test("an empty DOCKER_HOST is no DOCKER_HOST: Docker Desktop starts", async () => {
        const engine = fakeEngine({ running: false, vars: { dockerHost: "" } });
        await awaitOk(readyEngine(runtimes.docker, START, engine.startOpts));
        expect(engine.started).toEqual(["/usr/bin/open -g /Applications/Docker.app"]);
    });

    test("the Podman machine on Linux starts nothing (scenario: Linux)", async () => {
        const engine = fakeEngine({ running: false, platform: "linux" });
        expect((await readyEngine(runtimes.podman, START, engine.startOpts))._unsafeUnwrapErr()).toMatchObject({
            type: "not_running",
            message: runtimes.podman.notReadyHint,
            app: null,
        });
        expect(engine.started).toEqual([]);
    });

    test.each([["not_installed" as const], ["denied" as const]])(
        "an engine with the fault `%s` starts nothing and gives the fault with no app",
        async (fault) => {
            const engine = fakeEngine({ running: false, fault });
            expect((await readyEngine(runtimes.docker, START, engine.startOpts))._unsafeUnwrapErr()).toMatchObject({ type: fault, app: null, waitedMs: null });
            expect(engine.started).toEqual([]);
        },
    );

    test("a started engine whose probe gives `denied` ends the wait at once with that fault, the app, and the time that it waited", async () => {
        const engine = fakeEngine({ running: false, faultAfterStart: "denied" });
        expect((await readyEngine(runtimes.docker, START, engine.startOpts))._unsafeUnwrapErr()).toEqual({
            type: "denied",
            message: runtimes.docker.deniedHint,
            app: "docker_desktop",
            version: "4.48.0",
            waitedMs: 3_000,
        });
        expect(engine.probes).toBe(2);
    });

    test("a start command that fails gives `start_failed` with the command, its output, the app, and the time that it waited (scenario: The start command fails)", async () => {
        const engine = fakeEngine({ running: false, startExit: 125 });
        const failure = (await readyEngine(runtimes.podman, START, engine.startOpts))._unsafeUnwrapErr();
        expect(failure).toEqual({
            type: "start_failed",
            message:
                "Could not start Podman: `podman machine start -- podman-machine-default` exited with 125.\n  Error: no machine named podman-machine-default",
            app: "podman_machine",
            version: "5.2.1",
            waitedMs: 3_000,
        });
        expect(engine.running).toBe(false);
    });

    test("the version reads before the start command, thus a failed start reads nothing after it", async () => {
        const engine = fakeEngine({ running: false, startExit: 1 });
        expect((await readyEngine(runtimes.docker, START, engine.startOpts))._unsafeUnwrapErr().type).toBe("start_failed");
        expect(engine.commands).toEqual([
            "docker context inspect --format {{.Endpoints.docker.Host}}",
            "/usr/bin/plutil -extract CFBundleShortVersionString raw -o - /Applications/Docker.app/Contents/Info.plist",
            "/usr/bin/open -g /Applications/Docker.app",
        ]);
    });

    test("the wait is a whole number of milliseconds", async () => {
        const engine = fakeEngine({ running: false, startExit: 1, startMs: 2_999.6 });
        expect((await readyEngine(runtimes.podman, START, engine.startOpts))._unsafeUnwrapErr().waitedMs).toBe(3_000);
    });

    test("a start command that fails with no output gives only the exit line", async () => {
        const engine = fakeEngine({ running: false, startExit: 1, startOutput: "" });
        const failure = (await readyEngine(runtimes.podman, START, engine.startOpts))._unsafeUnwrapErr();
        expect(failure.message).toBe("Could not start Podman: `podman machine start -- podman-machine-default` exited with 1.");
    });

    test("an engine that does not answer within the limit gives `start_timeout` with the limit, and its probes stop (scenario: The engine does not answer in time)", async () => {
        const engine = fakeEngine({ running: false, answersAfter: Number.POSITIVE_INFINITY, limitMs: 50 });
        const started = Date.now();
        const failure = (await readyEngine(runtimes.docker, START, engine.startOpts))._unsafeUnwrapErr();
        expect(failure).toEqual({
            type: "start_timeout",
            message: "Docker did not answer within 0.05 s of its start.\n  Start Docker and try again.",
            app: "docker_desktop",
            version: "4.48.0",
            waitedMs: 50,
        });
        expect(Date.now() - started).toBeLessThan(2_000);

        // The loop that lost the race must end, or the server probes the engine for the rest of its life.
        await Promise.sleep(20);
        const probes = engine.probes;
        await Promise.sleep(50);
        expect(engine.probes).toBe(probes);
    });

    test("a start command that hangs past the limit gives `start_timeout` at the limit, and no probe runs after its kill", async () => {
        const engine = fakeEngine({ running: false, hangs: true, limitMs: 50 });
        const failure = (await readyEngine(runtimes.podman, START, engine.startOpts))._unsafeUnwrapErr();
        expect(failure).toMatchObject({ type: "start_timeout", message: "Podman did not answer within 0.05 s of its start.\n  Start Podman and try again." });
        await engine.startEnded;
        await Promise.sleep(0);
        expect(engine.probes).toBe(1);
    });
});

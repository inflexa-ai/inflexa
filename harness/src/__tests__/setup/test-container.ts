import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { getContainerRuntimeClient } from "testcontainers";

/**
 * Remove the container when this process ends, for each reason: its end closes the pipe that the child reads. A hook in
 * the process is not sufficient, because Bun runs no hook after `bun test --bail` or a kill. The child has its own
 * process group, thus a Ctrl-C in the terminal does not stop it. It is a shell until the pipe closes, because Bun would
 * hold its memory for the whole run.
 */
export function removeAtProcessEnd(containerId: string): void {
    spawn("sh", ["-c", `cat >/dev/null && exec "$@"`, "sh", process.execPath, fileURLToPath(import.meta.url), containerId], {
        detached: true,
        stdio: ["pipe", "ignore", "inherit"],
    }).unref();
}

if (import.meta.main) {
    const [containerId] = process.argv.slice(2);
    if (!containerId) throw new Error("the id of the container is missing");
    // The environment and the settings file of the test process apply here too, thus this is the same Docker. The removal
    // has no time limit: ryuk has one, and thus leaves its containers on a slow Docker.
    const { container } = await getContainerRuntimeClient();
    await container.dockerode.getContainer(containerId).remove({ force: true, v: true });
}

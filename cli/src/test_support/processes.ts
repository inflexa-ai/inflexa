/** The pids of each process whose command line holds `pattern`. `pgrep` leaves out its own process. */
export function processesOf(pattern: string): string[] {
    const found = Bun.spawnSync(["pgrep", "-f", pattern]);
    return found.stdout
        .toString()
        .split("\n")
        .filter((line) => line !== "");
}

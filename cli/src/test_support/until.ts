/** Wait until `done` holds, or about `limitMs` passes. The assertion after the wait reports a condition that never held. */
export async function until(done: () => boolean, limitMs: number = 1_000): Promise<void> {
    for (let waited = 0; waited < limitMs && !done(); waited += 10) await Promise.sleep(10);
}

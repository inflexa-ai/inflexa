import type { Pool } from "pg";

/**
 * Lose the answer to each statement that holds `text`, on each new connection of the pool. `ran` tells if the server
 * runs the statement before its answer is lost.
 */
export function loseAnswer(pool: Pool, text: string, ran: "ran" | "did not run"): void {
    pool.on("connect", (client) => {
        const query = client.query.bind(client);
        const send = (...args: unknown[]): unknown => Reflect.apply(query, client, args);
        const lose = async (...args: unknown[]): Promise<never> => {
            if (ran === "ran") await send(...args);
            throw new Error("Query read timeout");
        };
        Object.assign(client, { query: (...args: unknown[]): unknown => (JSON.stringify(args[0]).includes(text) ? lose(...args) : send(...args)) });
    });
}

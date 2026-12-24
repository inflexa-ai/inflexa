import { createServer, type Socket } from "node:net";

export type SilentPostgres = {
    readonly port: number;
    /** Resolves when the first statement arrives. */
    readonly statement: Promise<void>;
    readonly statements: () => number;
    /** Closes each open connection. */
    readonly drop: () => void;
    readonly close: () => Promise<void>;
};

/** A server that opens each Postgres session, and then answers no statement. `closes` ends the connection of a statement. */
export async function startSilentPostgres(onStatement: "waits" | "closes" = "waits"): Promise<SilentPostgres> {
    const first = Promise.withResolvers<undefined>();
    const sockets = new Set<Socket>();
    let statements = 0;
    const server = createServer((socket) => {
        sockets.add(socket);
        socket.on("error", () => undefined);
        socket.on("close", () => sockets.delete(socket));
        let opened = false;
        socket.on("data", () => {
            if (opened) {
                statements++;
                first.resolve(undefined);
                if (onStatement === "closes") socket.destroy();
                return;
            }
            opened = true;
            // AuthenticationOk, then ReadyForQuery with no open transaction.
            socket.write(Buffer.from([0x52, 0, 0, 0, 8, 0, 0, 0, 0, 0x5a, 0, 0, 0, 5, 0x49]));
        });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (address === null || typeof address === "string") throw new Error("the server has no port");
    const drop = (): void => {
        for (const socket of sockets) socket.destroy();
    };
    return {
        port: address.port,
        statement: first.promise,
        statements: () => statements,
        drop,
        close: () => {
            drop();
            return new Promise((resolve) => server.close(() => resolve()));
        },
    };
}

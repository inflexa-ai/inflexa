import { addLogStream, flushLogs } from "../lib/log.ts";

/** Each log line from now until `stop`. The log has no remove of a stream, thus the stream drops each line after `stop`. */
export function captureLog(): { lines: string[]; stop: () => Promise<void> } {
    const lines: string[] = [];
    let open = true;
    addLogStream({
        write(chunk: string): void {
            if (open) lines.push(chunk);
        },
    });
    return {
        lines,
        stop: async () => {
            await flushLogs();
            open = false;
        },
    };
}

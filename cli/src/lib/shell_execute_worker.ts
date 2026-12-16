import { dlopen, FFIType, ptr } from "bun:ffi";

import { describeCause } from "./cause.ts";
import type { ShellExecuteOutcome } from "./open_external.ts";

// The worker of `ShellExecuteW` on win32 (artifact-open, "One shared external-opener helper"). `ShellExecuteW` returns
// only after the shell started the handler, thus the call runs here and never on the thread of the TUI. The shell
// needs COM on the calling thread, thus the worker calls `CoInitializeEx` first. A failed load gives `unloaded`, and
// the opener gives `open_failed`: `bun:ffi` is experimental, thus a change of Bun costs a click, never a shell.

declare const self: Worker;

/** `COINIT_APARTMENTTHREADED | COINIT_DISABLE_OLE1DDE`, the flags that the docs of `ShellExecuteW` give. */
const COINIT_FLAGS = 0x2 | 0x4;

const SW_SHOWNORMAL = 1;

/** A NUL-terminated UTF-16LE buffer: `bun:ffi` has no wide-string type, and `ShellExecuteW` reads `LPCWSTR`. */
function wide(text: string): Buffer {
    return Buffer.from(`${text}\0`, "utf16le");
}

/** The subset of `ole32.dll` and `shell32.dll` that {@link executeShell} calls. Tests give fakes for both. */
export type WindowsShellDlls = {
    readonly coInitializeEx: (reserved: null, flags: number) => number;
    readonly shellExecuteW: (hwnd: null, verb: Buffer, file: Buffer, parameters: null, directory: null, showCmd: number) => number | bigint;
};

/** Load `ole32.dll` and `shell32.dll` through `bun:ffi`. */
function loadWindowsShell(): WindowsShellDlls {
    const ole32 = dlopen("ole32.dll", { CoInitializeEx: { args: [FFIType.ptr, FFIType.u32], returns: FFIType.i32 } });
    const shell32 = dlopen("shell32.dll", {
        ShellExecuteW: { args: [FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.i32], returns: FFIType.u64 },
    });
    return {
        coInitializeEx: (reserved, flags) => ole32.symbols.CoInitializeEx(reserved, flags),
        shellExecuteW: (hwnd, verb, file, parameters, directory, showCmd) =>
            shell32.symbols.ShellExecuteW(hwnd, ptr(verb), ptr(file), parameters, directory, showCmd),
    };
}

/** Run `CoInitializeEx` then `ShellExecuteW` with UTF-16LE NUL-terminated strings. Exported for unit tests. */
export function executeShell(target: string, load: () => WindowsShellDlls = loadWindowsShell): ShellExecuteOutcome {
    try {
        const dlls = load();
        dlls.coInitializeEx(null, COINIT_FLAGS);
        const verb = wide("open");
        const file = wide(target);
        // The result is an `HINSTANCE` that holds only a code: above 32 is a success.
        const result = Number(dlls.shellExecuteW(null, verb, file, null, null, SW_SHOWNORMAL));
        return result > 32 ? { kind: "opened" } : { kind: "failed", result };
    } catch (cause) {
        return { kind: "unloaded", message: describeCause(cause) };
    }
}

// The opener posts one target as a string and ends the worker after the answer. Guarded with `!Bun.isMainThread` because Bun defines `self.postMessage` on the main thread too.
if (!Bun.isMainThread && typeof self !== "undefined" && typeof self.postMessage === "function") {
    self.onmessage = (event: MessageEvent<string>) => {
        self.postMessage(executeShell(event.data));
    };
}

import { Result } from "neverthrow";

/** Kill the process group `pid`. A group that ended already gives an error, which changes nothing. */
export function killGroup(pid: number): void {
    Result.fromThrowable(
        () => process.kill(-pid, "SIGKILL"),
        (cause) => cause,
    )().match(
        () => {},
        // The group ended between the limit and the kill.
        () => {},
    );
}

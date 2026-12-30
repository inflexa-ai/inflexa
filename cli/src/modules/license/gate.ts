import { rm } from "node:fs/promises";

import { err, ok, type Result } from "neverthrow";

import type { LicenseSource, LicenseState } from "../../api/license.ts";
import { describeCause } from "../../lib/cause.ts";
import type { DownloadProgress } from "../../lib/download.ts";
import type { FsError } from "../../lib/fs.ts";
import { getLogger } from "../../lib/log.ts";
import { withoutSuffix } from "../../lib/text.ts";
import { installBundle, installedBundle, type BundleError, type BundleOpts } from "./bundle.ts";
import { checkLicense, requestBundle, type BundleOffer, type LicenseCredential, type NexusOpts } from "./nexus.ts";
import { deleteLicenseKey, readLicenseKey, readLicenseRecord, saveLicenseKey, writeLicenseRecord, type LicenseRecord } from "./store.ts";

const DAY_MS = 24 * 60 * 60 * 1000;

/** How long the GUI works with no answer from Nexus, after the last licensed answer. */
export const OFFLINE_LIMIT_MS = 10 * DAY_MS;

/** How often the server looks if the daily license question is due. */
const DAILY_CHECK_TICK_MS = 60 * 60 * 1000;

const KEY_REFUSED_NOTICE = "This key is not valid. Check it, then try again.";
const TOKEN_REFUSED_NOTICE = "Nexus refused the sign-in. Sign in again.";

/** The state of the GUI on the server: the wire states, the bundle folder of `ready`, and `idle` before the first activation. */
export type GateState =
    | Exclude<LicenseState, { state: "ready" }>
    | {
          readonly state: "ready";
          readonly version: string;
          readonly root: string;
          readonly source?: LicenseSource;
          /** The folder of the bundle that this process served before the last update. An open tab of it still reads its hashed assets. */
          readonly previousRoot?: string;
      }
    | { readonly state: "idle" };

/** The browser sessions, which the daily question ends when the license goes. */
export type SessionControl = {
    hasSessions(): boolean;
    endSessions(): void;
};

/**
 * The access token of the signed-in user. `none` is no stored sign-in, or a grant that Auth0 refused, with the notice
 * for the person. `no_answer` is a refresh that did not reach Auth0.
 */
export type TokenOutcome =
    | { readonly kind: "token"; readonly token: string }
    | { readonly kind: "none"; readonly notice: string | null }
    | { readonly kind: "no_answer"; readonly detail: string }
    | { readonly kind: "failed"; readonly message: string };

/** A device flow that waits for the person: the code to show, and the wait for the confirmation. */
export type StartedDeviceFlow = {
    readonly userCode: string;
    readonly verificationUri: string;
    readonly expiresInSeconds: number;
    /**
     * Settles when the person confirms, or with the failure for the person. The sign-in is stored only when `keep()` is
     * still true at the confirmation: a sign-out during the flow must not be undone by its late end.
     */
    finish(keep: () => boolean): Promise<Result<void, string>>;
};

/** The failure of {@link SignInOpts.deleteSignIn}, including whether the sign-in file is already gone. */
export type DeleteSignInError = { readonly message: string; readonly signInGone: boolean };

/** The sign-in of the user. The composition root gives the Auth0 device flow, and this module does not import it. */
export type SignInOpts = {
    readonly accessToken: () => Promise<TokenOutcome>;
    readonly startDeviceFlow: () => Promise<Result<StartedDeviceFlow, string>>;
    /** The email of the stored sign-in, or `null` when it names none. */
    readonly email: () => string | null;
    /** Delete the stored sign-in and the license key. The error reports each file that stayed and whether the sign-in file is gone. */
    readonly deleteSignIn: () => Promise<Result<void, DeleteSignInError>>;
};

/** What the gate reads and calls. Tests replace each one. */
export type LicenseGateOpts = {
    readonly now: () => number;
    readonly nexus: NexusOpts;
    readonly bundle: BundleOpts;
    readonly signIn: SignInOpts;
    /** Run `fn` each `ms`, and give the stop. */
    readonly every: (ms: number, fn: () => Promise<void>) => () => void;
};

/** The GUI of one server: its state, and the actions of the activation page. */
export type LicenseGate = {
    state(): GateState;
    /** Ask Nexus, and get the bundle when it is due. A call while one runs makes the run go again. Settles when the state settles. */
    activate(): Promise<void>;
    /** Start the device flow, unless one runs. Settles when the state shows the code, or the failure. */
    signIn(): Promise<void>;
    /** Keep the key, and start an activation. */
    enterKey(key: string): Result<void, FsError>;
    /** The daily license question. The timer of the gate calls it each hour, and it asks only when a session exists and a day passed. */
    dailyCheck(): Promise<void>;
    /**
     * The license question of the update check: the daily question at once, with no session and no day condition. It
     * asks only while the GUI is served and no activation runs. Gives the release tag of the latest bundle of a licensed
     * answer, or `null`.
     */
    recheck(): Promise<string | null>;
    /**
     * Ask the bundle route, and install its offer beside the served bundle when it is a different version. Gives `null`
     * when the offer is the served version. The served bundle does not change until `serve()`.
     */
    stageLatestBundle(): Promise<Result<StagedBundle | null, string>>;
    /**
     * Delete the sign-in and the license key, go back to `signed_out` with no notice, and end each browser session. A
     * device flow that started before it ends with no effect, and a sign-in that the person starts during it waits for
     * its end. A delete that fails changes no state and no session, except a flow that the person confirmed during the
     * delete: it stored nothing, thus it ends at `signed_out` with a notice.
     */
    signOut(): Promise<Result<void, string>>;
    /**
     * Delete the sign-in and the license key, and start a device flow, only in the state `unlicensed`. The browser sessions
     * stay: no GUI is served in `unlicensed`, and none is served again before a new credential gets a licensed answer. An
     * activation that served the GUI during the delete ends them, the same as a sign-out.
     */
    switchAccount(): Promise<Result<void, SwitchAccountError>>;
};

/** A bundle that an update installed beside the served bundle, and that the server does not serve yet. */
export type StagedBundle = {
    /** The release tag of the bundle. */
    readonly version: string;
    /** Record the bundle, and serve it in place of the served one, which stays for the hashed assets of an open tab. */
    serve(): void;
    /** Remove the folder of the bundle, when this stage made it. */
    discard(): Promise<void>;
};

/** Why the account did not change. `message` of `delete_failed` names each file that stayed. */
export type SwitchAccountError = { readonly type: "not_unlicensed" } | { readonly type: "delete_failed"; readonly message: string };

/** The outcome of one license question. */
type Asked =
    | { readonly kind: "licensed"; readonly credential: LicenseCredential; readonly source?: LicenseSource; readonly bundleVersion: string | null }
    | { readonly kind: "unlicensed"; readonly credential: LicenseCredential; readonly email: string | null }
    | { readonly kind: "signed_out"; readonly notice: string | null; readonly keyRefused?: true }
    | { readonly kind: "no_answer"; readonly detail: string }
    | { readonly kind: "failed"; readonly message: string };

/** A license question that found no credential to ask with. */
type NoCredential = Extract<Asked, { kind: "signed_out" | "no_answer" | "failed" }>;

function unlicensed(credential: LicenseCredential, email: string | null): GateState {
    if (credential.kind === "key") return { state: "unlicensed", byKey: true };
    return email === null ? { state: "unlicensed" } : { state: "unlicensed", email };
}

function signedOut(notice: string | null, keyRefused: true | undefined): GateState {
    return keyRefused === undefined ? { state: "signed_out", notice } : { state: "signed_out", notice, keyRefused };
}

/**
 * The state machine of the GUI. The server calls Nexus only through it, and only for the activation page, `/gui/`, the
 * daily question with a browser session, and the update check and apply of the update routes. Thus the TUI and the boot
 * never reach Nexus. The hourly timer starts at the first activation.
 */
export function createLicenseGate(sessions: SessionControl, opts: LicenseGateOpts): LicenseGate {
    const log = getLogger("license");
    let state: GateState = { state: "idle" };
    let run: Promise<void> | null = null;
    /** Counts the activations that a person asked for. A run that ends with a new count runs again. */
    let requested = 0;
    let askedAt: number | null = null;
    let signInStart: Promise<void> | null = null;
    /** `signOutsDone` when `signInStart` began. */
    let signInStartDone = 0;
    let stopTimer: (() => void) | null = null;
    // A device flow that started before a sign-out that succeeded must not sign the person in again, and one that the
    // person confirms while a sign-out deletes stores nothing. Neither count ever goes back, thus no count is reused.
    let signOutsDone = 0;
    let signOutsRunning = 0;
    /**
     * The count of the activation passes that ended at `ready`. A switch compares it across its delete. A pass that goes
     * again at once also counts, thus the count can be too high, and a switch then ends the sessions with no need.
     */
    let servedCount = 0;
    /** Settles when each sign-out that started so far settled. A sign-in waits for it. */
    let signOutsSettled: Promise<void> = Promise.resolve();

    function updateRecord(change: (record: LicenseRecord) => LicenseRecord): void {
        const written = readLicenseRecord().andThen((record) => writeLicenseRecord(change(record)));
        if (written.isErr()) log.warn({ err: written.error.cause }, "could not write the license record");
    }

    function withinOfflineLimit(record: LicenseRecord): boolean {
        if (record.confirmedAt === null) return false;
        // A time after now (a clock set back, an edited file) counts as expired, or the limit would never end.
        const age = opts.now() - Date.parse(record.confirmedAt);
        return Number.isFinite(age) && age >= 0 && age < OFFLINE_LIMIT_MS;
    }

    function refused(credential: LicenseCredential): { readonly kind: "signed_out"; readonly notice: string; readonly keyRefused?: true } {
        // A refused credential has no license: it must not ride the offline limit of an older licensed answer.
        updateRecord((record) => ({ ...record, confirmedAt: null }));
        if (credential.kind === "token") return { kind: "signed_out", notice: TOKEN_REFUSED_NOTICE };
        // Nexus answers 401 for a revoked or unknown key, thus the key can never work again.
        const deleted = deleteLicenseKey();
        if (deleted.isErr()) log.warn({ err: deleted.error.cause }, "could not delete a refused license key");
        return { kind: "signed_out", notice: KEY_REFUSED_NOTICE, keyRefused: true };
    }

    async function credential(): Promise<{ readonly kind: "credential"; readonly value: LicenseCredential } | NoCredential> {
        const key = readLicenseKey();
        if (key.isErr()) return { kind: "failed", message: `The server cannot read the license key: ${describeCause(key.error.cause)}` };
        if (key.value !== null) return { kind: "credential", value: { kind: "key", key: key.value } };
        const token = await opts.signIn.accessToken();
        switch (token.kind) {
            case "token":
                return { kind: "credential", value: { kind: "token", token: token.token } };
            case "none":
                return { kind: "signed_out", notice: token.notice };
            case "no_answer":
            case "failed":
                return token;
            default: {
                const exhaustive: never = token;
                throw new Error(`unhandled token outcome: ${JSON.stringify(exhaustive)}`);
            }
        }
    }

    /** The last license question. Each question waits for it, because each writes the record from its own read. */
    let asking: Promise<unknown> = Promise.resolve();

    /** One license question at a time: the daily question and an activation can both ask. */
    function ask(): Promise<Asked> {
        const next = asking.then(askOnce, askOnce);
        asking = next.catch(() => undefined);
        return next;
    }

    async function askOnce(): Promise<Asked> {
        askedAt = opts.now();
        const found = await credential();
        if (found.kind === "signed_out") {
            // A sign-in that Auth0 refused, or none, has no license: the next offline day must not ride an older answer.
            updateRecord((record) => ({ ...record, confirmedAt: null }));
        }
        if (found.kind !== "credential") return found;
        const answer = await checkLicense(found.value, opts.nexus);
        if (answer.isErr()) return { kind: "failed", message: answer.error.message };
        switch (answer.value.kind) {
            case "licensed": {
                const confirmedAt = new Date(opts.now()).toISOString();
                updateRecord((record) => ({ ...record, confirmedAt }));
                return { kind: "licensed", credential: found.value, source: answer.value.source, bundleVersion: answer.value.bundleVersion ?? null };
            }
            case "unlicensed":
                // A lost seat must not ride the offline limit of an older licensed answer.
                updateRecord((record) => ({ ...record, confirmedAt: null }));
                return { kind: "unlicensed", credential: found.value, email: emailOf(found.value) };
            case "refused":
                return refused(found.value);
            case "no_answer":
                return answer.value;
            default: {
                const exhaustive: never = answer.value;
                throw new Error(`unhandled license answer: ${JSON.stringify(exhaustive)}`);
            }
        }
    }

    function offline(detail: string): GateState {
        const record = readLicenseRecord();
        if (record.isErr()) return { state: "failed", message: `The server cannot read the license record: ${describeCause(record.error.cause)}` };
        const root = record.value.bundle === null ? null : installedBundle(record.value.bundle.version, opts.bundle);
        if (record.value.bundle !== null && root !== null && withinOfflineLimit(record.value)) {
            return { state: "ready", version: record.value.bundle.version, root };
        }
        return {
            state: "failed",
            message: `Inflexa got no license answer (${withoutSuffix(detail, ".")}). Inflexa Pro works offline for 10 days after the last license answer. Connect to the internet, then load this page again.`,
        };
    }

    /** A sign-out or a sign-in during the download replaces `checking`, and a late chunk must not bring it back. */
    function showProgress(event: DownloadProgress): void {
        if (state.state !== "checking") return;
        switch (event.type) {
            case "started":
                state = { ...state, download: { bytes: 0, totalBytes: event.declaredBytes ?? null } };
                return;
            case "bytes":
                if (state.download !== undefined) state = { ...state, download: { ...state.download, bytes: state.download.bytes + event.bytes } };
                return;
            case "completed":
                // The extract and the move still run, and the page must not show a download that ended.
                state = state.license === undefined ? { state: "checking" } : { state: "checking", license: state.license };
                return;
            default: {
                const exhaustive: never = event;
                throw new Error(`unhandled download progress: ${JSON.stringify(exhaustive)}`);
            }
        }
    }

    function emailOf(credential: LicenseCredential): string | null {
        return credential.kind === "token" ? opts.signIn.email() : null;
    }

    async function bundleFor(credential: LicenseCredential): Promise<GateState> {
        const record = readLicenseRecord();
        if (record.isErr()) return { state: "failed", message: `The server cannot read the license record: ${describeCause(record.error.cause)}` };
        const recorded = record.value.bundle;
        const recordedRoot = recorded === null ? null : installedBundle(recorded.version, opts.bundle);
        const fallback = (message: string): GateState =>
            recorded !== null && recordedRoot !== null ? { state: "ready", version: recorded.version, root: recordedRoot } : { state: "failed", message };
        if (recorded !== null && recordedRoot !== null && recorded.cliVersion === opts.nexus.cliVersion) {
            return { state: "ready", version: recorded.version, root: recordedRoot };
        }

        const answer = await requestBundle(credential, opts.nexus);
        if (answer.isErr()) return { state: "failed", message: answer.error.message };
        switch (answer.value.kind) {
            case "unlicensed":
                updateRecord((current) => ({ ...current, confirmedAt: null }));
                return unlicensed(credential, emailOf(credential));
            case "refused": {
                const out = refused(credential);
                return signedOut(out.notice, out.keyRefused);
            }
            case "no_answer":
                return fallback(`Inflexa cannot get Inflexa Pro: ${answer.value.detail}`);
            case "offer": {
                const offer = answer.value.offer;
                const folder = await bundleFolder(offer, showProgress);
                if (folder.isErr()) {
                    const next = fallback(folder.error.message);
                    // A download that stopped after its first byte keeps its bytes for the page. The next activation starts from byte 0.
                    // A bundle over the limit is `too_large`, not a stop: a new try cannot help.
                    const stopped = folder.error.type === "download_failed" && state.state === "checking" ? state : null;
                    return next.state === "failed" && stopped?.download !== undefined && stopped.download.bytes > 0
                        ? { ...next, license: stopped.license, download: stopped.download }
                        : next;
                }
                updateRecord((current) => ({ ...current, bundle: { version: offer.version, cliVersion: opts.nexus.cliVersion } }));
                return { state: "ready", version: offer.version, root: folder.value.root };
            }
            default: {
                const exhaustive: never = answer.value;
                throw new Error(`unhandled bundle answer: ${JSON.stringify(exhaustive)}`);
            }
        }
    }

    /**
     * The folder of the bundle of `offer`: the installed one, or a new install, which deletes each other folder but those
     * of `keep`. `installed` is true for a new install.
     */
    async function bundleFolder(
        offer: BundleOffer,
        onProgress?: (event: DownloadProgress) => void,
        keep: readonly string[] = [],
    ): Promise<Result<{ readonly root: string; readonly installed: boolean }, BundleError>> {
        const present = installedBundle(offer.version, opts.bundle);
        if (present !== null) return ok({ root: present, installed: false });
        const installed = await installBundle(offer, opts.bundle, onProgress, keep);
        if (installed.isErr()) log.warn({ reason: installed.error.type }, installed.error.message);
        return installed.map((root) => ({ root, installed: true }));
    }

    async function resolve(): Promise<GateState> {
        const asked = await ask();
        switch (asked.kind) {
            case "licensed": {
                const account = asked.source?.kind === "key" ? asked.source.nickname : emailOf(asked.credential);
                // A sign-out during the question replaced `checking`, and that state stays.
                if (state.state === "checking") state = { state: "checking", license: { account } };
                const next = await bundleFor(asked.credential);
                return next.state === "ready" ? { ...next, source: asked.source } : next;
            }
            case "unlicensed":
                return unlicensed(asked.credential, asked.email);
            case "signed_out":
                return signedOut(asked.notice, asked.keyRefused);
            case "no_answer":
                return offline(asked.detail);
            case "failed":
                return { state: "failed", message: asked.message };
            default: {
                const exhaustive: never = asked;
                throw new Error(`unhandled license question: ${JSON.stringify(exhaustive)}`);
            }
        }
    }

    async function resolveLoop(): Promise<void> {
        try {
            let served: number;
            do {
                served = requested;
                state = { state: "checking" };
                state = await resolve();
                if (state.state === "ready") servedCount += 1;
            } while (served !== requested);
        } catch (cause) {
            // Each step gives a Result, thus a throw is a fault that nobody expects. The state must not stay `checking`,
            // because no route starts an activation from it.
            log.error({ err: cause }, "a license activation failed");
            state = { state: "failed", message: `The license check failed: ${describeCause(cause)}` };
        } finally {
            run = null;
        }
    }

    function activate(): Promise<void> {
        requested += 1;
        if (run !== null) return run;
        stopTimer ??= opts.every(DAILY_CHECK_TICK_MS, dailyCheck);
        run = resolveLoop();
        return run;
    }

    async function startSignIn(): Promise<void> {
        // Before the start: a sign-out that succeeds while the start waits for Auth0 also ends this flow.
        const doneAtStart = signOutsDone;
        const flow = await opts.signIn.startDeviceFlow();
        // That sign-out set `signed_out`, thus the code of this flow is never shown, and the flow ends with no effect. A
        // sign-out that still runs decides later, through `keep`: a failed one changes no state.
        if (signOutsDone !== doneAtStart) return;
        if (flow.isErr()) {
            state = { state: "signed_out", notice: flow.error };
            return;
        }
        state = {
            state: "signing_in",
            userCode: flow.value.userCode,
            verificationUri: flow.value.verificationUri,
            expiresAt: new Date(opts.now() + flow.value.expiresInSeconds * 1000).toISOString(),
        };
        // The wait runs past the request that started it: the page reads the state until the person confirms. An
        // expired, a denied, or a failed flow goes back to `signed_out` with its reason.
        const shown = state;
        const keep = (): boolean => signOutsRunning === 0 && signOutsDone === doneAtStart;
        // A key that the person enters during the flow replaces this state. A late end of the flow must then leave the
        // newer state alone.
        const end = (notice: string): void => {
            if (state === shown) state = { state: "signed_out", notice };
        };
        void flow.value.finish(keep).then(
            (done) => {
                // A flow that ended during a sign-out stored nothing. A sign-out that succeeded already set the state;
                // after one that failed, the page must not wait for a flow that is gone.
                if (!keep()) {
                    end("A sign-out came during the sign-in. Select Sign in again.");
                    return;
                }
                done.match(() => void activate(), end);
            },
            (cause: unknown) => {
                log.error({ err: cause }, "a device flow failed");
                end(`The sign-in failed: ${describeCause(cause)}`);
            },
        );
    }

    async function runSignOut(endBrowserSessions: boolean): Promise<Result<void, string>> {
        // Before the delete: a device flow that the person confirms during the delete must not store a sign-in.
        signOutsRunning += 1;
        const servedBefore = servedCount;
        const deleted = await opts.signIn.deleteSignIn().finally(() => {
            signOutsRunning -= 1;
        });
        // A delete that left the sign-in file is no sign-out: a flow that runs keeps its right to store the sign-in.
        if (deleted.isErr() && !deleted.error.signInGone) return err(deleted.error.message);
        signOutsDone += 1;
        // An activation that runs asked with the deleted credentials. It goes again after its current question,
        // reads no credential, and settles at `signed_out`.
        if (run !== null) requested += 1;
        // A switch keeps the sessions only while no GUI is served. An activation during its delete can serve one: it ended
        // at `ready`, also when a later activation left `ready`, or it still runs and can end at `ready`.
        const served = run !== null || servedCount !== servedBefore;
        state = { state: "signed_out", notice: null };
        if (endBrowserSessions || served) sessions.endSessions();
        return deleted.isErr() ? err(deleted.error.message) : ok(undefined);
    }

    /** Run a sign-out in the order of the others: a sign-in that starts during it waits for its end. */
    function queueSignOut(endBrowserSessions: boolean): Promise<Result<void, string>> {
        const signedOut = runSignOut(endBrowserSessions);
        signOutsSettled = signOutsSettled.then(() =>
            signedOut.then(
                () => undefined,
                () => undefined,
            ),
        );
        return signedOut;
    }

    function signIn(): Promise<void> {
        if (signInStart !== null) {
            // A sign-out that succeeded ends a start that began before it with no effect, and one that runs can end it.
            // Thus a sign-in after the start of that sign-out starts a new flow after it.
            return signInStartDone === signOutsDone && signOutsRunning === 0 ? signInStart : signInStart.then(signIn);
        }
        signInStartDone = signOutsDone;
        // A sign-in that the person starts during a sign-out starts after it: the flow must not race the delete. A flow
        // that shows its code is read after the wait, because a sign-out that succeeds ends it.
        signInStart = signOutsSettled
            .then(() => (state.state === "signing_in" ? undefined : startSignIn()))
            .finally(() => {
                signInStart = null;
            });
        return signInStart;
    }

    /** A function, not a read of `run`: the compiler keeps the narrowing of a read across an `await`. */
    function activationRuns(): boolean {
        return run !== null;
    }

    async function dailyCheck(): Promise<void> {
        if (!sessions.hasSessions()) return;
        if (askedAt !== null && opts.now() - askedAt < DAY_MS) return;
        await recheck();
    }

    async function recheck(): Promise<string | null> {
        // Only a served GUI has a license to lose. A browser on the activation page keeps its session.
        if (state.state !== "ready" || run !== null) return null;
        const served = state;
        // A throw is a fault that nobody expects. It counts as no answer, thus the offline limit still ends the GUI.
        const asked = await ask().catch((cause: unknown): Asked => {
            log.error({ err: cause }, "a license question failed");
            return { kind: "no_answer", detail: describeCause(cause) };
        });
        const lost = ((): GateState | null => {
            switch (asked.kind) {
                case "licensed":
                    // A sign-in or an activation during the question replaced the state, and that state stays.
                    if (state === served) state = { ...served, source: asked.source };
                    return null;
                case "no_answer": {
                    const record = readLicenseRecord();
                    return record.isOk() && withinOfflineLimit(record.value) ? null : offline(asked.detail);
                }
                case "unlicensed":
                    return unlicensed(asked.credential, asked.email);
                case "signed_out":
                    return signedOut(asked.notice, asked.keyRefused);
                case "failed":
                    return { state: "failed", message: asked.message };
                default: {
                    const exhaustive: never = asked;
                    throw new Error(`unhandled license question: ${JSON.stringify(exhaustive)}`);
                }
            }
        })();
        if (lost !== null) {
            sessions.endSessions();
            // An activation that waited behind this question sets the state itself, from its own question.
            if (!activationRuns()) state = lost;
        }
        return asked.kind === "licensed" ? asked.bundleVersion : null;
    }

    /** The message for the person of a credential that the bundle route cannot get. */
    function noCredential(found: NoCredential): string {
        switch (found.kind) {
            case "signed_out":
                return "Inflexa Pro has no sign-in and no license key. Sign in again, then update.";
            case "no_answer":
                return `Inflexa got no license answer: ${found.detail}`;
            case "failed":
                return found.message;
            default: {
                const exhaustive: never = found;
                throw new Error(`unhandled credential outcome: ${JSON.stringify(exhaustive)}`);
            }
        }
    }

    async function stageLatestBundle(): Promise<Result<StagedBundle | null, string>> {
        if (state.state !== "ready" || run !== null) return err("Inflexa Pro is not active, thus Inflexa cannot update its bundle.");
        const served = state;
        // The apply applies no license outcome: the license question of `recheck` is the one owner of the license state.
        // Thus an answer that is not an offer only fails the apply, and changes no state, key, or record.
        const found = await credential();
        if (found.kind !== "credential") return err(noCredential(found));
        const answer = await requestBundle(found.value, opts.nexus);
        if (answer.isErr()) return err(answer.error.message);
        switch (answer.value.kind) {
            case "unlicensed":
                return err("Nexus says that this account has no license of Inflexa Pro.");
            case "refused":
                return err("Nexus refused the sign-in or the license key of Inflexa Pro.");
            case "no_answer":
                return err(`Inflexa cannot get Inflexa Pro: ${answer.value.detail}`);
            case "offer":
                break;
            default: {
                const exhaustive: never = answer.value;
                throw new Error(`unhandled bundle answer: ${JSON.stringify(exhaustive)}`);
            }
        }
        const offer = answer.value.offer;
        if (offer.version === served.version) return ok(null);
        const folder = await bundleFolder(offer, undefined, [served.version]);
        if (folder.isErr()) return err(folder.error.message);
        const { root, installed } = folder.value;
        return ok({
            version: offer.version,
            serve: () => {
                updateRecord((record) => ({ ...record, bundle: { version: offer.version, cliVersion: opts.nexus.cliVersion } }));
                // A sign-out or a lost license during the update replaced `ready`, and that state stays. The record serves
                // the bundle at the next activation.
                if (state.state === "ready") state = { ...state, version: offer.version, root, previousRoot: state.root };
            },
            discard: async () => {
                // A folder that was there before the stage can be the bundle of the next activation. A failed delete stays,
                // and the next install deletes it.
                if (installed) await rm(root, { recursive: true, force: true }).catch(() => undefined);
            },
        });
    }

    return {
        state: () => state,
        activate,
        signIn,
        enterKey(key) {
            return saveLicenseKey(key).map(() => {
                void activate();
            });
        },
        dailyCheck,
        recheck,
        stageLatestBundle,
        signOut: () => queueSignOut(true),
        async switchAccount() {
            if (state.state !== "unlicensed") return err({ type: "not_unlicensed" });
            const deleted = await queueSignOut(false);
            if (deleted.isErr()) return err({ type: "delete_failed", message: deleted.error });
            await signIn();
            return ok(undefined);
        },
    };
}

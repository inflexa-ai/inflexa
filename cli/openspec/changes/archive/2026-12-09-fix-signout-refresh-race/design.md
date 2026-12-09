# Design

## Context

`refreshUnderLock` (`src/modules/auth/auth.ts`) holds `auth.json.lock` while it loads the stored tokens, posts the refresh, and saves the rotated tokens. `deleteStoredSignIn` (`src/modules/auth/logout.ts`) loads, revokes, and deletes with no lock. `inflexa auth logout`, the sign-out route of the GUI, and the account switch call it. Each Auth0 call reads `response.text()` with no size bound. The fetch timeout of 15 s already stops a body that stalls (Bun 1.4.2 aborts the body read with the request signal), but a body that streams for 15 s has no size bound.

## Goals / Non-Goals

**Goals:**

- One lock for each write of `auth.json` that depends on a read of it: the refresh and the sign-out.
- One bounded read for each Auth0 answer, through the existing `readPrefix` (`src/lib/bytes.ts`).

**Non-Goals:**

- The login (`pollForToken` then `saveAuth`) takes no lock. A login is a new grant and reads no stored token, thus it cannot write back a deleted sign-in. A login and a sign-out at the same time is a choice of the person.
- The signature of `deleteStoredSignIn` stays. The account switch of PR #995 calls it. Its result type changes: `SignOutOutcome.signedIn` becomes `signIn` (below). The sign-out route reads only the failures and the warnings.

## Decisions

- **One lock helper, two callers.** `withRefreshLock(fn)` in `auth.ts` takes the lock, runs `fn`, and releases the lock in `finally`. `refreshUnderLock` and `deleteStoredSignIn` use it. The alternative, a second lock file for the sign-out, does not serialize the two writers.
- **The lock covers the load.** The sign-out loads the tokens under the lock. Thus it revokes the refresh token that a finished refresh saved, not the token that the refresh rotated away.
- **Fail closed when the lock is not free.** A sign-out that cannot take the lock in 20 s keeps `auth.json` and reports a failure. A healthy holder ends in 15 s (the request timeout). A lock that a crashed holder left is reclaimed at once, because its process is gone. A live holder that does not end in 20 s makes the sign-out fail, and a later try works. To delete without the lock brings back the race. The license key goes in each case, as before: its deletion does not depend on the lock.
- **A live holder is never reclaimed.** The lock file records the identity of its holder process (pid, machine, start of the process) and a token for each acquisition. A contender reclaims the lock only when `isProcessAlive` of `lib/lock.ts` says that the holder is gone. A holder that sleeps with the machine is alive, thus its lock stays, and a sign-out waits for it. A file that holds no record (a crash in the write, or the text of an older inflexa) is reclaimed when it is older than 30 s. The age rule alone reclaimed a sleeping holder, whose save then came back after the sign-out.
- **An atomic reclaim.** `reclaimDeadLock` of `lib/lock.ts` moves the lock aside under a name of its own, and removes it only when its text is still the one that the contender judged dead. A live lock that moved aside goes back with a link. The instance locks use the same reclaim. A remove by path let two contenders hold the lock after a crash.
- **The save makes sure that it owns the lock.** The refresh passes its lock to `saveAuth`, which reads the lock file right before the rename and refuses the write when the record differs. A refused save removes its tmp file and revokes the rotated token, best-effort, because no other process knows it. The check and the rename are two system calls with no await between them: a different process can still act inside that window, because no file operation joins the two. This stays a follow-up.
- **No sign-in, no lock.** The sign-out loads `auth.json` before the lock. When the file does not exist, it returns with no lock, and it makes no folder. This is safe because each delete of `auth.json` holds the lock: a refresh that holds the lock loaded a file that is still there. The load under the lock is the one that the sign-out uses.
- **`postForm` gives the bounded answer.** It posts, reads at most 64 KiB through `readPrefix` with the request signal, and gives `{ ok, status, body }` or a failure text. Each caller keeps its own classification. 64 KiB is more than ten times a token answer (two JWTs and a refresh token).
- **The poll keeps its retry budget.** An answer of the token poll past the bound or past the timeout is one transient failure, the same as a network fault, thus a login that the person approves does not end on one bad answer.
- **The outcome names the state of the sign-in.** `SignOutOutcome.signIn` is `absent`, `deleted`, or `kept`. `logout` prints "Logged out." only for `deleted`. A lock failure or a failed delete gives `kept`, thus the CLI does not say "Logged out." next to the failure.
- **No redirect.** `postForm` sets `redirect: "error"`, as the license calls to Nexus do. A 307 or a 308 posts the form again, with the refresh token, to the target of the redirect. A redirect is then a failed request: the refresh gives `refresh_failed`, and the poll counts one transient failure.
- **No raw body in a detail.** A failed answer gives the `error_description` of Auth0, else its `error` code, else `HTTP <status>`, in one helper for the device code, the refresh, and the revoke. A body that does not parse gives `unexpected response (HTTP <status>)`.

## Risks / Trade-offs

- [A sign-out now waits up to 20 s on a refresh] → The refresh is bounded by 15 s. The wait is the cost of a correct sign-out.
- [A refresh waits on the revocation of a sign-out, up to 15 s] → The revocation is bounded by the same request timeout, below the lock wait of 20 s.
- [An `error_description` of Auth0 is still text from the network] → It is a parsed JSON field inside a 64 KiB body, not the raw body.

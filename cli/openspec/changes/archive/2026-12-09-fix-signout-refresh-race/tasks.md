# Tasks

## 1. Sign-out under the refresh lock

- [x] 1.1 Write a test (child process, fake Auth0 whose refresh answer comes late) that starts a refresh, then a sign-out, and asserts that `auth.json` does not exist afterward and that the sign-out revoked the rotated refresh token. Run it on the unchanged code and record the failure in the lane report.
- [x] 1.2 Add `withRefreshLock` in `auth.ts`, use it in `refreshUnderLock`, and let `acquireRefreshLock` make the parent folder. Verify with the existing tests of `refresh_rotation.test.ts`.
- [x] 1.3 Run the load, the revocation, and the deletion of `deleteStoredSignIn` under `withRefreshLock`. A lock failure keeps `auth.json` and adds a failure. `SignOutOutcome` says if the sign-in was absent, deleted, or kept, and `logout` prints "Logged out." only for a deleted sign-in. Verify with the test of 1.1 and `logout.test.ts`.
- [x] 1.4 Add a test: with a lock file that cannot be made (a config folder with no write permission), the logout keeps `auth.json`, prints the failure, prints neither "Logged out." nor "No one is logged in.", and sets exit code 1.

## 2. Bounded Auth0 answers

- [x] 2.1 Write tests for the refresh: an answer larger than 64 KiB, an answer that streams with no end, and an answer whose body stalls past the request timeout. Each gives `refresh_failed` with no part of the body in the detail, and `auth.json` does not change. Add a valid token answer of exactly 64 KiB that succeeds. Run them on the unchanged code and record the result. The fake fetch ignores the signal, thus the stalled-body test fails on the unchanged code (in production, Bun already aborts a stalled body at the fetch timeout).
- [x] 2.2 Make `postForm` read the body through `readPrefix` with a bound of 64 KiB and the request signal, and give `{ ok, status, body }` or a failure text. Move the device code, the poll, the refresh, and the revoke to it. Remove the raw body from each detail. Verify with the tests of 2.1 and `auth.test.ts`.
- [x] 2.3 Add a test that a token poll counts an answer past the bound as one transient failure. Add a test that a malformed answer to the device code request and a failed revocation give a detail with the HTTP status and no body.

## 3. Close

- [x] 3.1 Run `bun run typecheck`, `bun run lint`, `bun run format:file` on the changed files, and the tests of `src/modules/auth/` and `src/server/routes/` that touch the license sign-in.

## 4. Review round 1

- [x] 4.1 Load `auth.json` before the lock, and return with no lock when it does not exist. Remove the folder make of the lock. Map the error of the stale reclaim. Verify with the logout tests of no config folder and of a file at the config folder.
- [x] 4.2 Give each failed Auth0 answer one detail shape. Verify with the revoke and device code tests.
- [x] 4.3 Add tests: the lock wait that ends, a delete that fails, five bound answers to the poll, the lock gone after the race. Cap the endless fake body at 1 MiB.

## 5. A refresh that loses its lock

- [x] 5.1 Write the test of a refresh whose lock goes stale while it waits for Auth0, and a sign-out that reclaims it. Record its failure on 53fa4142.
- [x] 5.2 Pass the lock to `refreshAccessToken` and `saveAuth`, and refuse the save when the lock file does not carry its token. Verify with the test of 5.1 and the auth tests.

## 6. Process liveness for the lock

- [x] 6.1 Record the holder identity and a token in the lock file, and reclaim only a lock whose holder process is gone (`isProcessAlive`). Verify with the race test of a refresh that sleeps.
- [x] 6.2 Add `readLockFile` and `reclaimDeadLock` to `lib/lock.ts`, and use the reclaim for the instance locks too. Verify with `lock.test.ts`.
- [x] 6.3 Revoke the rotated token of a refused save, treat only a missing lock file as a lost lock, and assert that no tmp file stays. Verify with the race test of a lost lock.

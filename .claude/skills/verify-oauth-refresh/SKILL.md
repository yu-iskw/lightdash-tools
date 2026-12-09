---
name: verify-oauth-refresh
description: Check the OAuth refresh-token family against its TLC model. Use when changing refresh-grant.ts, a refresh-store adapter, or the reuse, release, and put behavior of an ldmcpr1 handle.
---

# Verify the OAuth refresh token

A test checks the orders someone wrote down. This check explores every order in a small model of one refresh-token family. TLC 1.7.4 is the tool, because the question is whether two requests can interleave badly. The model is `RefreshToken.tla` next to this file. Each action names the broker function it stands for.

## Property

**ReuseDoesNotResurrect.** Replaying a refresh token revokes that family, and a refresh that is already in flight does not store a usable token afterwards.

Harm if it fails: the replay returns `invalid_grant`, then the in-flight request stores a new `ldmcpr1` handle for the same family. The client that won the race keeps a working refresh token.

`revokeFamily` writes a tombstone that `put` refuses, in the in-memory store and in Postgres, Redis, and Firestore. `StoreNew` therefore requires `~reuseDone`. A pass is that tombstone. Read `revokeFamily` and `put` before you believe it. Do not delete the `~reuseDone` guard to make a model without a tombstone pass.

Three more properties must pass:

- **AccessWithinSession.** A still-valid access token is inside the session cap. `cappedExpiryMs` is what the code does.
- **RotationLeavesOneLiveHandle.** A finished rotation leaves one live successor.
- **OutageDoesNotBurn.** A retryable Lightdash error releases the handle. A 503 does not burn it unless a reuse already revoked the family.

## What a failure looks like

If `ReuseDoesNotResurrect` fails, TLC's shortest path is:

1. `attachRefreshToken` stores a live handle.
2. `takeUsableRecord` consumes it (`BeginRefresh`). `refreshLightdashAccessToken` has not returned.
3. A second request consumes the same handle, gets `reused`, and `revokeFamily` marks the family (`ConcurrentReuse`).
4. The first request's `put` inserts a new handle with that same `familyId` (`StoreNew`).

That fourth step is a bug: `put` stored a handle after the tombstone. The order the tests cover still holds when this property passes: finish the refresh, then present the old handle, and `ReplayOld` revokes the successor too.

## Covered code

Confirmed against working-tree content on top of commit `7c7a682d665a761546985e26bb50e878c04435c4`. Those functions are not in that commit. Do not move this commit forward until you rerun the check on a commit that contains them, and the model still describes that commit.

| Code                                                                                       | Model action                                                          |
| ------------------------------------------------------------------------------------------ | --------------------------------------------------------------------- |
| `attachRefreshToken` in `refresh-grant.ts`                                                 | `SignIn`                                                              |
| `consumeOrUnavailable` when it catches `RefreshStoreError`                                 | `StoreUnavailable`                                                    |
| `takeUsableRecord` client or resource mismatch, then `revokeFamily`                        | `WrongBinding`                                                        |
| `takeUsableRecord` decrypt failure, then delete that row (no family revoke)                | `DecryptFails`                                                        |
| `takeUsableRecord` successful `consume`                                                    | `BeginRefresh`                                                        |
| `takeUsableRecord` past `firstIssuedAtMs + maxSessionSeconds`, then `revokeFamily`         | `BeginRefreshExpiredSession`                                          |
| `refreshUpstream` `not_dispatched` outcome, then `release`                                 | `UpstreamDown`                                                        |
| `refreshUpstream` `rejected` or `unknown` outcome, then `revokeFamily`                     | `UpstreamRejects`                                                     |
| `rotateRefreshGrant` when `put` throws `RefreshStoreError`                                 | `LostAfterAccept`                                                     |
| crash after `consume` and before Lightdash answers                                         | `LostBeforeUpstream`                                                  |
| `rotateRefreshGrant` `put`, which throws `RefreshStoreError` when the family is revoked    | `StoreNew` only when `~reuseDone`; a refused put is `LostAfterAccept` |
| `takeUsableRecord` `reused`, then `revokeFamily`, while the first request is in flight     | `ConcurrentReuse`                                                     |
| same `reused` branch after `put` has stored the successor                                  | `ReplayOld`                                                           |
| `revokeFamily` and `put` in `stores/postgres.ts`, `stores/redis.ts`, `stores/firestore.ts` | the delete and the insert above                                       |

`Expire` and `SessionEnds` are the client clock. The broker does not perform them. It only reads `nowMs`.

## Bounds and assumptions

- One family, one in-flight refresh, and one completed rotation. A second sign-in is not in the model.
- `WrongBinding` and `UpstreamDown` are the whole request, including the `release` that the function does before it returns. A crash between `consume` and that `release` is not a separate step, except `LostBeforeUpstream`, which is the accepted crash before Lightdash answers.
- The access token the client already holds stays valid until its own expiry. Revoking the refresh handle does not revoke `ldmcp1`.
- Lightdash's own refresh-token reuse is not modeled. This check is the broker's store.
- The check does not cover AES-GCM, the HTTP parser, or the resource server.

## Run

From the repo root:

```sh
.claude/skills/verify-oauth-refresh/run.sh
```

The script installs TLC 1.7.4 and Temurin 25 with mise, then runs TLC with one worker. It takes about a minute the first time and a few seconds after that.

Without mise (cloud containers often lack it), download the same `tla2tools.jar` v1.7.4, check its sha256 against `run.sh`, and run `java -jar tla2tools.jar -workers 1 -fp 0 -lncheck final -config <cfg> RefreshToken.tla` once for `RefreshToken.hold.cfg` and once for `RefreshToken.cfg`. Use `-metadir` in a scratch directory so TLC does not write `states/` here. Report the Java version you used.

Exit 0 means every invariant passed, including `ReuseDoesNotResurrect`.

Exit 1 means an invariant failed. Read the TLC text. Replay the counterexample against the functions in the table. If a step cannot happen, fix the model. If every step can happen, it is a bug in the code. Do not change product code unless the user asks. Do not drop `~reuseDone` from `StoreNew` to hide a `put` that ignores the tombstone.

## When the code changes

If a change touches a file in the table, update the matching action so it still describes the code, then rerun. Change a property only when the change says the promise changed, in a test, a comment, or the ADR.

To see that the check can still fail, delete the `releaseQuietly` call in the retryable branch of `refreshUpstream`, and change the non-reuse branch of `UpstreamDown` to `slot' = "gone"` and `fault' = "outage"`. The holding run must fail `OutageDoesNotBurn`. Put both edits back. Do not leave them in the tree.

After a run that describes the current code, you may set the sync commit above to that commit. Do not move it for a run you could not finish.

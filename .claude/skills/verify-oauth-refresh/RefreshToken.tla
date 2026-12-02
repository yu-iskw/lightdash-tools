---- MODULE RefreshToken ----
\* One refresh-token family, one step per broker step in
\* packages/mcp/src/auth/oauth-broker/refresh-grant.ts
\* and the store methods it calls.
\*
\* Expire and SessionEnds are the client's clock, not broker steps.
\* One completed rotation is the bound. A second sign-in is out of scope.

EXTENDS Integers

VARIABLES
    slot,        \* "gone" | "live" | "held"
    access,      \* "na" | "valid" | "expired"  access token the client already holds
    life,        \* "open" | "over"
    inflight,    \* consume succeeded and Lightdash has not answered
    replay,      \* "none" | "spent"            previous handle after a rotation
    reuseDone,   \* a second presentation has revoked the family
    resurrected, \* put stored a new handle after that revoke
    entered,
    rotations,   \* 0..1
    fault        \* "none" | "rejected" | "lost" | "crash" | "decrypt" | "lifetime" | "replay" | "outage"

vars == <<slot, access, life, inflight, replay, reuseDone, resurrected, entered, rotations, fault>>

TypeOK ==
    /\ slot \in {"gone", "live", "held"}
    /\ access \in {"na", "valid", "expired"}
    /\ life \in {"open", "over"}
    /\ inflight \in BOOLEAN
    /\ replay \in {"none", "spent"}
    /\ reuseDone \in BOOLEAN
    /\ resurrected \in BOOLEAN
    /\ entered \in BOOLEAN
    /\ rotations \in 0..1
    /\ fault \in {"none", "rejected", "lost", "crash", "decrypt", "lifetime", "replay", "outage"}

\* mintMcpAccessToken caps exp at the session end, so a valid access token
\* is still inside the cap.
AccessWithinSession == access = "valid" => life = "open"

\* rotateRefreshGrant's put leaves one live successor of the same family.
RotationLeavesOneLiveHandle ==
    replay = "spent" => slot = "live" /\ access = "valid" /\ ~inflight /\ rotations = 1

\* refreshUpstream's retryable catch calls release. A 503 must not burn the handle
\* unless a reuse already revoked the family.
OutageDoesNotBurn == fault /= "outage"

\* takeUsableRecord's reused branch calls revokeFamily. rotateRefreshGrant's put
\* must not store a usable handle after that revoke.
ReuseDoesNotResurrect == resurrected = FALSE

Init ==
    /\ slot = "gone"
    /\ access = "na"
    /\ life = "open"
    /\ inflight = FALSE
    /\ replay = "none"
    /\ reuseDone = FALSE
    /\ resurrected = FALSE
    /\ entered = FALSE
    /\ rotations = 0
    /\ fault = "none"

\* attachRefreshToken, after the authorization-code grant.
SignIn ==
    /\ ~entered
    /\ slot = "gone"
    /\ ~inflight
    /\ slot' = "live"
    /\ access' = "valid"
    /\ life' = "open"
    /\ inflight' = FALSE
    /\ replay' = "none"
    /\ reuseDone' = FALSE
    /\ resurrected' = FALSE
    /\ entered' = TRUE
    /\ rotations' = 0
    /\ fault' = "none"

\* Client clock. The broker does not do this.
Expire ==
    /\ slot = "live"
    /\ access = "valid"
    /\ ~inflight
    /\ ~resurrected
    /\ rotations = 0
    /\ access' = "expired"
    /\ UNCHANGED <<slot, life, inflight, replay, reuseDone, resurrected, entered, rotations, fault>>

\* Client clock. The broker reads it in takeUsableRecord.
SessionEnds ==
    /\ slot = "live"
    /\ life = "open"
    /\ ~inflight
    /\ ~resurrected
    /\ rotations = 0
    /\ life' = "over"
    /\ access' = "expired"
    /\ UNCHANGED <<slot, inflight, replay, reuseDone, resurrected, entered, rotations, fault>>

\* consumeOrUnavailable: RefreshStoreError. The handle is not taken.
StoreUnavailable ==
    /\ slot = "live"
    /\ ~inflight
    /\ UNCHANGED vars

\* takeUsableRecord: resource mismatch, then release. The handle is usable again.
WrongResource ==
    /\ slot = "live"
    /\ ~inflight
    /\ life = "open"
    /\ UNCHANGED vars

\* Ciphertext does not authenticate. Delete this row. Do not revoke the family.
DecryptFails ==
    /\ slot = "live"
    /\ ~inflight
    /\ life = "open"
    /\ ~resurrected
    /\ rotations = 0
    /\ slot' = "gone"
    /\ fault' = "decrypt"
    /\ UNCHANGED <<access, life, inflight, replay, reuseDone, resurrected, entered, rotations>>

\* takeUsableRecord: consume returns ok. The handle is now single-use.
BeginRefresh ==
    /\ slot = "live"
    /\ ~inflight
    /\ life = "open"
    /\ ~resurrected
    /\ rotations = 0
    /\ slot' = "held"
    /\ inflight' = TRUE
    /\ UNCHANGED <<access, life, replay, reuseDone, resurrected, entered, rotations, fault>>

\* takeUsableRecord: now is past firstIssuedAt + maxSessionSeconds, then revokeFamily.
BeginRefreshExpiredSession ==
    /\ slot = "live"
    /\ ~inflight
    /\ life = "over"
    /\ rotations = 0
    /\ slot' = "gone"
    /\ reuseDone' = TRUE
    /\ fault' = "lifetime"
    /\ UNCHANGED <<access, life, inflight, replay, resurrected, entered, rotations>>

\* refreshUpstream: isRetryableLightdashTokenError, then release.
\* release restores the handle only when revokeFamily has not deleted it.
UpstreamDown ==
    /\ inflight
    /\ inflight' = FALSE
    /\ IF reuseDone
       THEN /\ slot' = slot
            /\ fault' = fault
       ELSE /\ slot' = "live"
            /\ fault' = "none"
    /\ UNCHANGED <<access, life, replay, reuseDone, resurrected, entered, rotations>>

\* refreshUpstream: LightdashTokenRequestError, then delete of that handle.
UpstreamRejects ==
    /\ inflight
    /\ inflight' = FALSE
    /\ slot' = "gone"
    /\ fault' = "rejected"
    /\ UNCHANGED <<access, life, replay, reuseDone, resurrected, entered, rotations>>

\* rotateRefreshGrant: Lightdash has rotated, and put throws RefreshStoreError.
\* The old handle stays consumed.
LostAfterAccept ==
    /\ inflight
    /\ inflight' = FALSE
    /\ slot' = "gone"
    /\ fault' = "lost"
    /\ UNCHANGED <<access, life, replay, reuseDone, resurrected, entered, rotations>>

\* Crash after consume and before Lightdash answers. Accepted trade-off.
LostBeforeUpstream ==
    /\ inflight
    /\ slot = "held"
    /\ ~reuseDone
    /\ inflight' = FALSE
    /\ slot' = "gone"
    /\ fault' = "crash"
    /\ UNCHANGED <<access, life, replay, reuseDone, resurrected, entered, rotations>>

\* rotateRefreshGrant: put of the new handle. firstIssuedAt is the old record's.
\* put throws when revokeFamily has already marked the family, so this
\* cannot run after ConcurrentReuse. LostAfterAccept is that refusal.
StoreNew ==
    /\ inflight
    /\ rotations = 0
    /\ ~reuseDone
    /\ inflight' = FALSE
    /\ rotations' = 1
    /\ slot' = "live"
    /\ replay' = "spent"
    /\ access' = "valid"
    /\ resurrected' = FALSE
    /\ UNCHANGED <<life, reuseDone, entered, fault>>

\* takeUsableRecord: consume returns reused, then revokeFamily.
\* The in-flight request has already passed its own consume.
ConcurrentReuse ==
    /\ inflight
    /\ slot = "held"
    /\ ~reuseDone
    /\ reuseDone' = TRUE
    /\ slot' = "gone"
    /\ fault' = "replay"
    /\ UNCHANGED <<access, life, inflight, replay, resurrected, entered, rotations>>

\* Same reused branch, after StoreNew has stored the successor.
ReplayOld ==
    /\ replay = "spent"
    /\ slot = "live"
    /\ ~inflight
    /\ ~resurrected
    /\ replay' = "none"
    /\ slot' = "gone"
    /\ reuseDone' = TRUE
    /\ fault' = "replay"
    /\ UNCHANGED <<access, life, inflight, resurrected, entered, rotations>>

Done ==
    /\ \/ (entered /\ slot = "gone" /\ ~inflight)
       \/ resurrected
    /\ UNCHANGED vars

Next ==
    \/ SignIn
    \/ Expire
    \/ SessionEnds
    \/ StoreUnavailable
    \/ WrongResource
    \/ DecryptFails
    \/ BeginRefresh
    \/ BeginRefreshExpiredSession
    \/ UpstreamDown
    \/ UpstreamRejects
    \/ LostAfterAccept
    \/ LostBeforeUpstream
    \/ StoreNew
    \/ ConcurrentReuse
    \/ ReplayOld
    \/ Done

Spec == Init /\ [][Next]_vars

====

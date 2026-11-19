# ADR-008: Students hold an HMAC-signed participant token

Status: Accepted (2026-11-19)

## Decision

Students never sign in. Joining a live session by its code with a display name (`POST /api/participants`) creates a row in `participants` and sets a participant token in a cookie. The token is scoped to that one session and is the student's whole identity: reloading the page, or reconnecting the socket, keeps the same participant.

The token is `v1.<payload>.<signature>`. The payload is base64url JSON `{ "p": participantId, "s": sessionId, "e": expiry in Unix seconds }`. The signature is base64url HMAC-SHA256 over `v1.<payload>` with `PARTICIPANT_TOKEN_SECRET`. Verifying compares signatures with `timingSafeEqual`, then checks the expiry (`PARTICIPANT_TOKEN_TTL_SECONDS`, 12 hours by default), and then always looks up the participant by id and session. A valid signature is therefore never enough on its own: deleting a session or a participant revokes its tokens.

The cookie is httpOnly, `SameSite=Lax` and `Path=/`. It is named `__Host-engageed_participant` when `COOKIE_SECURE` is set and `engageed_participant` otherwise, and its Max-Age matches the token's expiry. A browser holds one participant token at a time: joining another session replaces it. The token signs nobody in to an instructor route or to `session:watch`; it only reaches `GET /api/participants/me` and the socket's `student:watch`. `student:watch` joins only the session's shared room, `session:<id>`; a participant token never joins the instructor room, `session:<id>:instructor`, which only `session:watch` joins after its ownership check.

`PARTICIPANT_TOKEN_SECRET` must be at least 32 characters, and every API replica must share it. The default, `dev-only-participant-token-secret-not-for-production`, keeps the compose stack and `npm test` working without set-up. The API refuses to start with the default when `COOKIE_SECURE=true`, which is how a real deployment over HTTPS runs. Generate a real secret with `openssl rand -base64 48`. Changing the secret signs every student out of their session. Rotation with a second, previous secret is left for later.

Joins are rate limited per client address (`JOIN_MAX_PER_IP` in `JOIN_WINDOW_SECONDS`), loosely, because a lecture theatre shares one campus NAT address. With 31 characters in the alphabet and 6 positions, a join code has about 887 million values, so guessing one is not practical under that limit.

## Why

The instructor session (ADR-007) is an opaque id stored hashed in Valkey, with no server secret. For students we chose stateless signing instead. Verifying needs no Valkey round trip, which matters when 300 phones reconnect at once after a Wi-Fi blip. The participant row is read anyway, so revocation still works. The cost is a secret to manage, which the start-up check above keeps from shipping with its default.

A cookie rather than `localStorage` keeps the token out of reach of script on the page, and the socket's handshake sends it without extra client code. CSRF is covered as for instructors: `SameSite=Lax` plus the JSON Content-Type check on every state-changing method.

## Alternatives

An opaque random token stored as its SHA-256 (in Valkey or a `participants.token_hash` column), the same pattern as instructor sessions. It needs no secret, but it adds a lookup keyed by the token and a column or keyspace to expire. A JWT library was rejected: one fixed algorithm and three claims need neither its algorithm negotiation nor the dependency.

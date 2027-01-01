# Threat model

- **Status:** Reviewed against `v2` after EVA-25 merged (`229f5fd`). Recordings below match that code.
- **Ticket:** [EVA-41](https://linear.app/evandros-madness/issue/EVA-41/d-03-security-hardening-review)
- **Scope:** The v2 tree in this repository. `main` and the `legacy-final` tag are not rewritten. The legacy relay zip and `.claude/settings.local.json` stay with the legacy repo until [EVA-44](https://linear.app/evandros-madness/issue/EVA-44/m-03-cutover-switch-dns-retire-legacy-relay-and-repo).

This document says what we are protecting, who can reach it, and which controls hold the line. It is not a procedure for attacking those controls.

## Assets

- A driver's sessions, laps, and live telemetry, scoped to one internal user id.
- Relay device tokens and one-time pairing codes.
- Share codes, and the live view they grant.
- Clerk session tokens. The Clerk subject is stored only on `users.clerk_subject`.
- The web origin and the API origin.

## Trust boundaries

```
browser (Clerk session)  --HTTPS-->  Fastify /api
browser (live ticket)    --WSS---->  Fastify /live
spectator (share code)   --HTTPS-->  POST /share/live-ticket, then /live
desktop relay (device token) --WSS->  /relay/ingest
Fastify                  --SQL---->  Postgres (owner id on every row)
Fastify                  --HTTPS-->  S3-compatible object storage (owner-prefixed keys)
```

The relay and the browser are different callers. A relay token is not a Clerk token, and a share code is not either. Fan-out across server processes waits on EVA-7. Until then, live state and ingest limits are per process.

## Tenant isolation

Every `/api` route requires a Clerk bearer token (`apps/server/src/api.ts`). The internal user id comes from `users.clerk_subject`. Routes then read and write with `ownerUserId` on the query (`getSessionForOwner` and the other `*ForOwner` helpers). Another driver's session, lap, device, or share link is a 404, the same answer as a missing id. Ids in the path are UUIDs.

| Surface             | What a second user can do                                   | Control                                                                                                                   |
| ------------------- | ----------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| HTTP `/api`         | Not read or change the first user's rows                    | Clerk token, then owner predicate                                                                                         |
| `GET /relay/ingest` | Not publish into the first user's session                   | Device token hash, then `canRelayPublishToSession`. A foreign session is 404                                              |
| `GET /live`         | Not attach to a session they do not own                     | Single-use ticket issued only after an owner check or a live share link. Connect checks the session or the link again     |
| Share link          | Watch one live session until the link expires or is revoked | Code is hashed. Unknown, expired, revoked, and ended sessions all answer 404. Spectators do not receive `session.viewers` |
| Recordings          | Not read another driver's frames or objects                 | Owner-prefixed keys. `GET /api/sessions/:id/frames` is owner-only and refuses a key outside that prefix                   |

The ingest gateway stamps `ownerUserId`, `deviceId`, and `sessionId` from the socket, not from the message (`apps/server/src/ingest.ts`). A message whose `sessionId` does not match the socket is rejected. `LiveHub.publish` delivers only to viewers attached to `message.sessionId`. `LiveHub.attach` does not look up a different session than the grant.

Wire `session.info` may include the racer's own display name. Other drivers are already shaped by consent on the protocol: no member id, and no display name without consent. Spectators of a share link see that same live session, which is the point of the link.

## Relay token theft

Pairing codes are 8 characters from a 30-letter alphabet (`XXXX-XXXX`), live 10 minutes, and are stored as SHA-256 (`hashPairingCode`). `POST /relay/pair` is unauthenticated and limited to 10 requests a minute per IP. Unknown, used, and expired codes look the same.

The device token is `pcr_` plus 32 random bytes, base64url. It is returned once. The database stores `hashRelayToken` (SHA-256). Revoking the device clears the socket (`4001`) and later tokens fail authentication. The token is a bearer secret: anyone who copies it can create sessions and publish telemetry for that owner until it is revoked. The relay is expected to keep it on the sim PC. It is not written to request logs; pairing logs the device id only.

## Share-link abuse

Codes are 6 characters from a 32-letter alphabet (about 2^30 values), returned once, stored as SHA-256 (`hashShareCode`). The code travels in the JSON body, not the path, so access logs do not contain it (`apps/server/src/share.ts`). The spectator page is `/[locale]/view`. The code is only in the fragment (`#CODE`), which the browser does not send, so the web host's request log does not contain it either. The page reads `location.hash` and posts that code in the body of `POST /share/live-ticket`. A missing or empty fragment ends the view as not found and does not call the API. `POST /share/live-ticket` allows 10 tries a minute per IP.

A correct code becomes a 30-second, single-use live ticket (`plt_` plus 32 random bytes) bound to that link and session. The ticket is in the socket query because a browser cannot set headers on a WebSocket. The server's request log strips the query (`pathWithoutQuery`). On connect, a revoked, expired, or ended link is refused and the hub closes spectators of a revoked link.

An owner can hold 10 active links, each with at most 25 viewers. The hub also caps spectators per owner (50) and owner tabs per session (8).

Residual: the hash is unsalted. A copy of the database can be searched offline for the 6-character code. Online guessing stays rate limited. A pepper is a follow-up, not a change in this review, because it would change every stored hash.

## Payload DoS

Ingest limits come from ADR 0001's 20 Hz upstream rate (`apps/server/src/ingest.ts`):

- 64 KiB max message. Larger frames close the socket with 1009. The WebSocket server uses the same `maxPayload`.
- 40 messages per second sustained, burst 40. Past that, `session.info` alone may use 1 per second, burst 5.
- 4 stream ids per connection.
- One live connection per relay token. The newest replaces the previous.
- Binary frames, bad JSON, bad versions, and non-relay types are rejected before listeners run. A listener error does not drop the socket.

`/api` allows 120 requests a minute per IP. Share join and relay pairing allow 10. Live sends to browsers are capped at 10–20 Hz, and a viewer that falls behind is skipped or closed.

Rate limits key on the connection IP. `X-Forwarded-For` is ignored unless `TRUST_PROXY` names the proxies, as IPs or CIDRs or a count from 1 to 10. Values that trust everyone are refused, and a count only applies when the connection comes from a private address. Unset behind a reverse proxy, every client shares one bucket, which fails closed.

## Path traversal

No route builds a filesystem path from request input. Session, device, and share-link ids are UUIDs. Share codes are matched against a fixed alphabet and then hashed; they are never joined onto a path. The same rule is required of recordings below.

## Authentication

Clerk session tokens are RS256, exact issuer, `azp` in `AUTH_AUTHORIZED_PARTIES`, required `sub` / `exp` / `iat`, five seconds of clock skew (`apps/server/src/auth.ts`). Production refuses to boot without the issuer and the party list. Development without those variables refuses every token. CORS is an explicit origin list. `*` is rejected. The live socket rejects a browser `Origin` that is not on that list. A missing `Origin` is allowed because non-browser clients do not send one; the ticket is the credential. Browsers always send `Origin`.

## Web headers

`apps/web/proxy.ts` sets the policy from `apps/web/lib/security-headers.ts` on document responses:

- `Content-Security-Policy` with `default-src 'self'`, `object-src 'none'`, `frame-ancestors 'none'`, `base-uri 'self'`, `script-src-attr 'none'`.
- `connect-src` includes `'self'`, the API origin, and the live-socket origin (`NEXT_PUBLIC_API_URL` / `NEXT_PUBLIC_WS_URL`, or `http://localhost:3001` and `ws://localhost:3001` in development).
- `script-src` allows `'unsafe-inline'` so Next.js 16 and Clerk can inject their scripts. A nonce would disable `'unsafe-inline'` and break static pages. `'unsafe-eval'` is added only when `NODE_ENV` is not `production`.
- When a Clerk publishable key decodes to a frontend host, that host is listed as `https://` and `wss://`. Otherwise the Clerk wildcard hosts are listed. Captcha and images are limited to `challenges.cloudflare.com` and `img.clerk.com`.
- There is no `upgrade-insecure-requests`. It would rewrite `ws://` and `http://` and break the live socket.
- `X-Content-Type-Options: nosniff`, `Referrer-Policy: strict-origin-when-cross-origin`, `X-Frame-Options: DENY`, a locked-down `Permissions-Policy`.
- `Cross-Origin-Opener-Policy` is `same-origin`, or `same-origin-allow-popups` when Clerk is on, so an OAuth popup can still close.
- `Strict-Transport-Security` is sent only when `NODE_ENV` is `production`. Browsers ignore it on plain HTTP.

## Recordings

Checked against the merged EVA-25 code (`229f5fd`, [PR #25](https://github.com/evansantos/pitcrew-iracing/pull/25)).

- Chunks are gzipped NDJSON of the wire message, at `{ownerUserId}/sessions/{sessionId}/chunks/`. The owner id is the internal user id, not the Clerk subject. The store signs S3-compatible HTTP itself (`apps/server/src/object-store.ts`). There is no AWS SDK. A custom endpoint uses path-style URLs. Credentials stay in the process environment and are not logged.
- The iRacing identity is `track.id:session.num:session.type` (`SessionUniqueID` is still not on the wire). `findOwnedSessionByIracingKey` matches only a row with `ended_at` null. The unique index is partial on that same condition, so a later race at the same track is a new session and does not append to last week's objects.
- `GET /api/sessions/:id/frames` loads the session with `getSessionForOwner`. Another user's id is 404. The handler refuses a stored key that does not start with `{ownerUserId}/`. The session id in the route is a UUID. The object key comes from the row, not from a path built out of the request, so there is no path traversal into another prefix. Pages use `fromLap`, `toLap`, `every`, `limit`, and `cursor`. A cursor the server cannot read is a 400 with `invalid_cursor` (EVA-71). A cursor names only a chunk file name and line numbers, never the storage path.
- Each chunk has an empty index object at `{ownerUserId}/sessions/{sessionId}/chunk-laps/{chunk}/{lap counts}` (EVA-74). Its key holds only lap numbers and frame counts. Reads use it to skip chunks outside the requested laps. It sits under the same owner prefix, so delete and retention remove it with the chunks.
- Deleting a session first closes the relay recording it and drops the open chunk, then lists and deletes only keys under that owner prefix. Retention (`RECORDING_RETENTION_DAYS`, default 30, not 90) does the same, and also closes an open recording whose `started_at` is older than the window before deleting its objects.
- Served frames null a driver's `displayName` unless `consent` is true, and drop keys that look like a user name or member id. `carScreenName` stays: it is the car, not the driver. The racer's own name may remain. Raw gzip chunks are not a download route.
- Frames that arrive before `session.info` sit in a pending buffer capped at 1 MiB, which goes when the relay socket closes. Frames behind a message the database or store refused are capped at 32 MiB per socket, and a recording that storage does not accept at 64 MiB.

## Track outlines

`track_outlines` holds the shape of a track, rebuilt from a lap its owner drove: points in meters from start/finish, with no time, speed or driver. A layout without a name is never saved, so one cannot be shown for another. It is read only by owner, and goes with the account. Viewers of a live session, share-link spectators included, receive the outline of the track being driven.

## Race calls

Race calls are spoken by the browser. Some voices send the text to the browser's maker, so a voice on the device is preferred, and the text never holds a driver's name. It holds positions, car numbers, gaps, fuel and flags. No microphone is used.

## Dependency audit and secrets

Renovate is `renovate.json` (`config:recommended`, grouped non-major updates, lockfile maintenance, no automerge). CI runs `pnpm audit --audit-level high` in the existing `install, typecheck, lint, test, build` job, so high and critical advisories fail the job. Moderate advisories do not. At review time those were five moderate findings in `esbuild` (dev server), `minimatch`, and `glob`, all transitive. Renovate is the place they get bumped.

CI runs gitleaks 8.30.1 over the full git history (`gitleaks detect`), without rewriting it. A finding fails the job. The scan of this tree found none. `.claude/settings.local.json` on the legacy tree has no keys; it is not part of v2.

## Follow-ups

- Pepper share-code hashes, or lengthen the code, so a database copy is not an offline search of 2^30 values.
- Set `TRUST_PROXY` for the chosen host at the first deploy, after checking which address the proxy connects from and what it writes in `X-Forwarded-For`.
- Bump the moderate `esbuild`, `minimatch`, and `glob` advisories via Renovate.
- Replace `'unsafe-inline'` in `script-src` with a nonce only if every document is rendered per request. Static pages cannot carry a matching nonce.
- Fan-out and ingest limits are per process until EVA-7.

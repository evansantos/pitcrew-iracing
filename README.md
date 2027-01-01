# PitCrew v2

Noncommercial iRacing companion. Decisions for the rebuild are in [docs/adr/0001-rebuild.md](docs/adr/0001-rebuild.md). The security review is in [docs/security/threat-model.md](docs/security/threat-model.md). The legacy app is frozen on `main` and tagged `legacy-final`.

There is no `apps/relay` in this skeleton. The relay runtime is chosen in EVA-7, and the relay package is created after that.

## Layout

```
apps/web        Next.js 16, React 19, Tailwind v4, shadcn/ui
apps/server     Fastify 5
packages/protocol   Zod 4 wire contract, JSON Schema via z.toJSONSchema
packages/core
packages/ibt-parser     placeholder until EVA-9
packages/setup-parser   placeholder until the setup fixture work
```

## Requirements

- Node.js 24 (see `.nvmrc`)
- pnpm 10 (see `packageManager` in `package.json`)
- Postgres 16 or newer, local, for `pnpm dev`
- Optional S3-compatible object storage (`OBJECT_STORAGE_*` in `.env.example`). Production requires it. Recordings are kept for `RECORDING_RETENTION_DAYS` (default 30, not 90). A recording a relay is writing to is never removed.

The server reads the process environment only. It does not load a `.env` file. `.env.example` lists the variables. `DATABASE_URL` is required in every environment, including dev. Production startup (`pnpm --filter @pitcrew/server start`, and the container) also requires `NODE_ENV`. `pnpm dev` sets `NODE_ENV=development` only when it is unset. Host, port, log level, and CORS stay on the Zod defaults. Turbo passes `NODE_ENV`, `HOST`, `PORT`, `LOG_LEVEL`, `CORS_ORIGINS`, `DATABASE_URL`, `DATABASE_POOL_MAX`, `RECORDING_RETENTION_DAYS`, `TRUST_PROXY`, the `OBJECT_STORAGE_*` variables, `CLERK_SECRET_KEY`, and the `AUTH_*` variables through to that dev task when they are already set. Without `OBJECT_STORAGE_*`, dev keeps recordings in memory and loses them at exit. `TRUST_PROXY` is off by default. Behind a reverse proxy, set it to the proxy's IPs or CIDRs (or how many proxies there are), or every client shares one rate limit.

```bash
pnpm install --frozen-lockfile
pnpm typecheck
pnpm lint
pnpm test
pnpm build
```

### Local Postgres

Docker:

```bash
docker run --name pitcrew-postgres --detach --rm --publish 127.0.0.1:5432:5432 \
  --env POSTGRES_USER=pitcrew \
  --env POSTGRES_PASSWORD=pitcrew \
  --env POSTGRES_DB=pitcrew \
  postgres:16-alpine
```

A native Postgres install works too. Create a database named `pitcrew` and a role that can connect to it, then use that role in `DATABASE_URL`.

### Set NODE_ENV and DATABASE_URL

`pnpm dev` fills in `NODE_ENV` when it is unset. The migration command uses the same config as the server, so set both before migrating.

POSIX (bash, zsh):

```bash
export NODE_ENV=development
export DATABASE_URL='postgresql://pitcrew:pitcrew@127.0.0.1:5432/pitcrew'
```

PowerShell:

```powershell
$env:NODE_ENV = 'development'
$env:DATABASE_URL = 'postgresql://pitcrew:pitcrew@127.0.0.1:5432/pitcrew'
```

### Apply migrations, then start the app

From a source checkout, after `pnpm install`, the dev script uses `tsx`:

```bash
pnpm --filter @pitcrew/server db:migrate
pnpm dev
```

That `db:migrate` script is not what deploy runs. The production image has no `tsx` and no `src/`. Deploy applies migrations by running the built CLI inside the packaged server, which contains `dist/db/migrate-cli.js` and the `drizzle/` SQL:

```bash
node dist/db/migrate-cli.js
```

That process needs `NODE_ENV` and `DATABASE_URL`. Set `MIGRATION_DATABASE_URL` when migrations should use a direct connection and the app should keep a pooler URL in `DATABASE_URL`. Unset, the CLI uses `DATABASE_URL`. The image sets `NODE_ENV=production`. It does not choose a database host.

### Sign-in

Clerk signs users in; the server checks every `/api` request itself. Set `AUTH_ISSUER` (your Clerk Frontend API URL) and `AUTH_AUTHORIZED_PARTIES` (the web origins, comma-separated). The server refuses to start in production without them. In development without them, every `/api` route answers 401 and the health checks still work. The migration command does not need them.

A request sends the Clerk session token as `Authorization: Bearer <token>`. On first sign-in the server creates an internal user; every table keys on that user's ID, never on Clerk's. A record you do not own answers 404, the same as one that does not exist. `/api` routes are limited to 120 requests a minute per client IP.

| Route                           | What it does                                                          |
| ------------------------------- | --------------------------------------------------------------------- |
| `GET /api/me`                   | Your user ID and saved `locale` and `units` (null until set)          |
| `PATCH /api/me/preferences`     | Save `locale` (`en`, `pt-BR`) and/or `units` (`metric`, `imperial`)   |
| `GET /api/sessions`             | Your sessions, newest first                                           |
| `GET /api/sessions/:id`         | One of your sessions                                                  |
| `GET /api/sessions/:id/laps`    | Its laps, in lap order                                                |
| `DELETE /api/sessions/:id`      | Delete it with its laps, stints, pit stops, incidents and share links |
| `POST /api/relay/pairing-codes` | A one-time code for pairing a relay, valid 10 minutes                 |
| `GET /api/relay/devices`        | Your paired relays, newest first                                      |
| `DELETE /api/relay/devices/:id` | Revoke a relay so its token stops working and its socket closes       |

### Relay pairing

The desktop relay pairs once with a code from the web app: the user creates a code (shown as `XXXX-XXXX`), types it into the relay, and the relay sends `POST /relay/pair` with `{ "code", "label" }`. The server answers with a device token (`pcr_…`) that the relay keeps and sends as `Authorization: Bearer <token>` from then on; `GET /relay/me` checks it. The server stores only hashes of codes and tokens. A code works once, and unknown, used and expired codes all answer 400. `POST /relay/pair` needs no sign-in, so it is limited to 10 tries a minute per client IP. A relay token only works on relay routes and only reaches its own user's sessions; revoking the device ends it.

### Relay telemetry

With its token, the relay creates a session with `POST /relay/sessions` (`{ "trackName", "carName", "sessionType", "startedAt" }`) and gets back a `sessionId`. It then opens a WebSocket to `GET /relay/ingest?sessionId=<id>` with the same `Authorization` header and sends one JSON wire message per frame: `relay.raw_frame` or `session.info`, each naming that session.

- `session.num` in `session.info` must be iRacing's `SessionNum`, as the frames carry it. Frames with another number wait for their own `session.info`, are recorded nowhere without it, and are not shown to spectators.
- The token decides the owner and the session. A session of another user answers 404 before the upgrade, and a message that names another session closes the socket (1008).
- Every message is checked against `@pitcrew/protocol` before anything else sees it. Bad JSON, binary, invalid, repeated or out-of-order messages are dropped and counted; the socket stays open. The relay gets an `error` message with `message_rejected`, a `reason` such as `rate_limited` or `invalid_message`, and for an invalid message a `detail` naming the fields that failed, never their values. Each reason is repeated at most every 5 seconds. An old protocol version gets an `error` message with `upgrade_required`, then the socket closes.
- Limits per token: 40 messages a second with a burst of 40 (twice the ADR's provisional 20 Hz), 64 KiB per message once unpacked (larger closes with 1009), and 4 streams per connection. When that budget is empty, `session.info` may still use a small one of its own (1 a second, burst of 5). A relay clearing a backlog must pace itself under 40 a second, live frames included, or the rest is dropped.
- One live socket per token: a new connection closes the older one (4000), and revoking the device closes it (4001). Deleting the session it records closes it too (4002). Nothing a new connection sends is used until the server has checked once more that the device is not revoked. When that check fails, takes five seconds, or more than 400 messages or 8 MB are waiting for it, the socket closes (1013) and the relay may try again.
- The server pings every relay and viewer socket each 20 seconds and drops one that sent nothing back by the next ping. A socket the server closes has 1.5 seconds to answer before it is destroyed.

The gateway keeps its state in memory, so it serves one server process. Sharing it across instances waits on the hosting choice (EVA-7).

### Recording storage

The recorder writes each recording's frames as gzipped NDJSON chunks of 64 KiB (uncompressed) under `{ownerUserId}/sessions/{sessionId}/chunks/`. Two relay sockets on the same recording share that buffer, so the chunk size is per recording. Beside each chunk it writes an empty index object whose key holds the chunk's lap counts (`chunk-laps/{chunk}/3x120_4x80`), so a lap read skips chunks without opening them (EVA-74).

A storage request is given up after 10 seconds. While uploads fail, the recorder tries again on the next frame and then after 0.5 to 15 seconds, one chunk per try, and keeps up to 64 MB per recording in memory (about 12 minutes of a 60-car field). When the database refuses a `session.info`, that message and the frames after it wait in order, up to 32 MB (about 6 minutes). While storage or the database is slow, the recorder keeps up to 32 MB of messages waiting per relay, and 256 MB in all for every relay together, counted as JSON. Past a limit it drops frames, and the recording has a gap. A stored chunk that cannot be read is skipped and logged, like a missing one.

Cost at the provisional 20 Hz with the synthetic frame (about 2.2 KB a line, 31 frames a chunk, a chunk every 1.55 s), checked for EVA-76 against [Cloudflare R2 pricing](https://developers.cloudflare.com/r2/pricing/) in December 2026 (Class A, which includes PutObject and ListObjects, is $4.50 per million with 1 million free a month; Class B, which includes GetObject, is $0.36 per million with 10 million free):

- About 2,320 chunk PUTs and 2,320 index PUTs per recorded hour. The index adds about $0.01 per recorded hour past the free tier. The free tier covers about 215 recorded hours a month with the index, 430 without.
- A 2-hour recording has about 9,300 keys, so each frames request lists 10 pages of 1,000 instead of 5. That is about $0.00002 more per lap read.
- Without the index, a lap near the end of that recording reads every chunk before it (about 4,600 GETs and 8 MB of gzip). That gzip figure comes from repetitive synthetic frames; real captures may be larger or smaller. With the index, a 2-minute lap reads about 80.
- The index stays in object storage for now. The lever that cuts both PUT counts is the chunk size (`RECORDING_CHUNK_BYTES`), to be revisited with real captures, since real frames may be larger or smaller than the synthetic one.

### Live sessions in the web app

A signed-in owner asks `POST /api/sessions/<id>/live-ticket` for a ticket, then opens a WebSocket to `GET /live?ticket=<ticket>`. Browsers can't set headers on a WebSocket, so the ticket stands in for the Clerk token in the URL. It works once, for 30 seconds, for that one session. The URL's query is never logged.

- Only the session's owner gets a ticket (404 otherwise). On connect the server checks the ticket (401), the page's origin against `CORS_ORIGINS` (403) and that the session still exists (404).
- The server sends `session.info`, `domain.snapshot`, `strategy.recommendation` and `event.*` messages, each with the session's `sessionId`, on the viewer's own `live` stream with `seq` from 0.
- Snapshots and strategy are latest-wins, at most 15 a second (ADR range 10–20 Hz). A viewer that connects or reconnects gets the latest session info, snapshot and strategy first. Events are sent once, in order, and never replayed. A message already sent is never sent again.
- A backed-up viewer skips snapshots and strategy until it drains, never session info or events, and one far behind is closed (1013). Messages are compressed when the client offers it, as browsers do. Each session takes up to 8 viewers (1013 after that). Deleting the session closes its viewers (4004).
- The relay's `session.info` reaches viewers as sent. Each new raw frame becomes a `domain.snapshot` and a `strategy.recommendation`. Snapshots start once `session.info` has arrived. Their mapping is not yet checked against a real iRacing recording (EVA-9, EVA-16).

### Sharing a live session

An owner can let others watch a running session without an account (EVA-26).

- `POST /api/sessions/<id>/share-links` makes a link with a 6-character code, such as `K7PM2X`. The code is in the response once; the server keeps only its hash. The body may set `maxViewers` (1–25, default 10) and `expiresInMinutes` (5–1440, default 240). An owner can have 10 links that still work; a session that has ended answers 409.
- `GET /api/sessions/<id>/share-links` lists them, without codes, with how many spectators each has now. `DELETE /api/share-links/<id>` revokes one and closes its spectators (4005).
- A spectator sends the code in the body of `POST /share/live-ticket` and gets a live ticket for `GET /live`. Codes are not case-sensitive. Unknown, revoked and expired codes, and codes of sessions that have ended, all answer 404. Each client IP can try 10 codes a minute.
- Spectators get the same messages as the owner. When a link expires its spectators are closed (4006). The owner's tabs get `session.viewers` with the spectator count per link whenever someone joins or leaves. Spectators never see it, and the owner's tabs keep their own cap of 8.

### Live data in the browser

`apps/web/lib/live/` is the dashboard's side of the live socket (EVA-29). Wrap a page in `<LiveSessionProvider source={…} api={…}>` once, with `{ kind: "owner", sessionId }` or `{ kind: "share", code }`, and read values with `useLive(selectRpm)` and the other selectors in `selectors.ts`.

- One socket per provider, on `webEnv.wsUrl`, so it follows the same config as the REST client. Each attempt asks for a fresh ticket.
- Every message is checked with `@pitcrew/protocol`. Repeated or older `seq` values and other sessions' messages are dropped, so the view never shows the wrong racer.
- Dropped sockets reconnect with backoff (0.5 s doubling to 15 s, at least 5 s after a 1013). Codes 4004, 4005 and 4006, a ticket answered 401, 403 or 404, and an `upgrade_required` stop for good and set `endReason`.
- The state lives in a zustand store. Selectors return single values, so a gauge reading RPM does not re-render when only fuel changes.

The live dashboard (EVA-30) is at `/<locale>/sessions/<id>/live`, and the sessions list links to it while a session is open. Its parts are in `apps/web/components/live/`:

- `LiveGauges`: speed and RPM dials, gear, shift lights, throttle and brake. Each part subscribes to its own rounded value.
- `LapTimes`, `SessionInfo` and `DamageIndicator` (hidden until a corner reaches 10% damage).
- `ArcGauge` draws on a canvas from a `requestAnimationFrame` loop that runs only while the needle moves. It never sets React state per frame, and the canvas is resized only when its box changes.
- The protocol has no redline yet, so shift lights use 9000 rpm (`DEFAULT_REDLINE_RPM`).

Component tests use Testing Library and run in jsdom; put `// @vitest-environment jsdom` at the top of a `components/**/*.test.tsx` file. Use `LiveStoreProvider` with a store you drive by hand.

### Replay

The replay page (EVA-33) is at `/<locale>/sessions/<id>/replay`, and the sessions list links to it when a session has a recording. It reads the session and its laps on the server, then pages through `GET /api/sessions/<id>/frames` one lap at a time from the browser (the lap and its neighbours, `fromLap` = lap - 1 to `toLap` = lap + 1, 5000 frames a page). It keeps the lap's frames plus the last 40 of the lap before and the first 40 of the lap after, and stops reading once those have arrived. The client keeps only `relay.raw_frame` items and checks each one with the protocol schema.

- Pick a completed lap, scrub it with the slider, or play it at 0.5x to 4x. Playback picks frames by `SessionTime`, so it keeps the recording's own pace.
- The page opens on the first lap. Recordings from before EVA-64 may list a first lap with no frames; the player then opens the next lap, trying the first three laps at most (EVA-77). A lap picked by hand with no frames says so.
- uPlot draws speed, throttle and brake against `LapDistPct`, with a line at the scrub position. A second lap's speed can be overlaid; it is resampled onto the first lap's distances.
- With a comparison lap, a delta chart shows seconds gained or lost along the lap (positive is slower, zero line in the middle) and a table shows the time per sector (3 sectors), the delta per sector, and the sector where the selected lap lost the most. All of it comes from the lap analysis in `@pitcrew/core` (`splitLaps`, `lapTrace`, `lapDelta`, `analyzeSectors`, `compareSectors`). Core finds a lap by its line crossings, which is why the neighbouring frames are loaded. When core can't analyze a lap (the recording starts or ends mid-lap, a gap, a tow or reset), the page says why instead of drawing a chart.
- Only the player's own car is shown. `CarIdx` arrays are never rendered.
- The logic is in `apps/web/lib/replay.ts` and `apps/web/lib/lap-compare.ts` as pure functions. Component tests mock `uplot`, since jsdom has no canvas.

### Database tests

The server's database tests start a `postgres:16-alpine` container, so they need Docker. Without Docker, point `PITCREW_TEST_DATABASE_URL` at a Postgres 16 server where the tests may create and drop databases (for example `postgresql://pitcrew@127.0.0.1:5432/postgres`). Each test file makes its own database there and drops it afterwards.

- Web: http://localhost:3000 (`/en` and `/pt-BR`; the unit preference is a cookie until the user row exists)
- Server liveness: http://localhost:3001/healthz
- Server readiness: http://localhost:3001/readyz

### Web sign-in

The web app signs users in with Clerk. Copy `apps/web/.env.example` to `apps/web/.env.local` and set `NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY` and `CLERK_SECRET_KEY`. Without them the app still builds and serves its public pages, and the header says sign-in isn't set up. `NEXT_PUBLIC_API_URL` points the app at the server (default `http://localhost:3001` outside production; a production build must set it). Every API and socket URL comes from `apps/web/lib/env.ts`.

For the server to accept the web app's tokens, set the server's `AUTH_ISSUER` to the same Clerk instance and `AUTH_AUTHORIZED_PARTIES` to the web origin (for example `http://localhost:3000`). `/sessions` needs a signed-in user and sends a signed-out visitor to `/<locale>/sign-in`. Clerk's own sign-in screens are in English for now.

Biome is the formatter. `pnpm lint` runs `biome check` and the local
ESLint review rules in `eslint.config.mjs`.

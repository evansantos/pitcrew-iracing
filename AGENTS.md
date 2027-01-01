# AGENTS.md

Instructions for coding agents (Cursor, Claude Code, Codex). Read this first.
Facts below come from the `v2` tree. PitCrew v2 is a noncommercial iRacing
companion. See [docs/adr/0001-rebuild.md](docs/adr/0001-rebuild.md),
[docs/security/threat-model.md](docs/security/threat-model.md), and
[README.md](README.md).

## Branches

- Land every change through a pull request into `v2`.
- Do not commit to `main`. Do not commit to the `legacy-final` tag.
- `main` and `legacy-final` keep the frozen legacy app. Read them only as
  reference. Do not restore that tree onto `v2`.
- If `v2` moves, merge `origin/v2` into the working branch. Do not rebase.

## Packages

pnpm workspace: `apps/*` and `packages/*`. Node 24 (`.nvmrc`). pnpm 10
(`packageManager` in `package.json`). TypeScript is strict
(`tsconfig.base.json`).

| Package                 | Path                    | Role                                                                                               | Depends on                                                      |
| ----------------------- | ----------------------- | -------------------------------------------------------------------------------------------------- | --------------------------------------------------------------- |
| `@pitcrew/core`         | `packages/core`         | Domain math in SI: lap tracker, fuel planner, lap/sector analysis, telemetry helpers, locale/units | (none)                                                          |
| `@pitcrew/protocol`     | `packages/protocol`     | Zod 4 wire contract and REST response schemas. JSON Schema via `z.toJSONSchema`                    | `@pitcrew/core` (`APP_LOCALES`, `UNIT_SYSTEMS` in `src/api.ts`) |
| `@pitcrew/ibt-parser`   | `packages/ibt-parser`   | Placeholder until EVA-9. `IBT_PARSER_STATUS = "not-implemented"`                                   | (none)                                                          |
| `@pitcrew/setup-parser` | `packages/setup-parser` | Placeholder until EVA-35. `SETUP_PARSER_STATUS = "not-implemented"`                                | (none)                                                          |
| `@pitcrew/server`       | `apps/server`           | Fastify 5: Clerk `/api`, relay ingest, live fan-out, strategy, recordings, Postgres                | `@pitcrew/core`, `@pitcrew/protocol`                            |
| `@pitcrew/web`          | `apps/web`              | Next.js 16 dashboard, live view, replay. Displays server results                                   | `@pitcrew/core`, `@pitcrew/protocol`                            |
| `@pitcrew/proof`        | `apps/proof`            | Test only. Runs the built app in Chromium and checks what a user sees (`docs/factory/features`)    | `@pitcrew/protocol`, `@pitcrew/server`                          |

There is no `apps/relay` and no relay package yet (EVA-7 / EVA-10). CI fails
if `apps/relay` exists. Do not grow a parser in `packages/ibt-parser` until
EVA-9 is picked up, or in `packages/setup-parser` until EVA-35 is picked up.

`packages/core` and `packages/protocol` stay in SI. Unit conversion happens
only at display (`apps/web/lib/units.ts`). Both packages export only `dist/`.

## Data flow

There is no sim reader in this tree. A paired relay (outside the repo) opens
`GET /relay/ingest` and sends JSON wire messages.

1. **Ingest.** `apps/server/src/ingest.ts` parses every message with
   `parseWireMessage` (`packages/protocol/src/wire.ts`). That calls
   `rawSdkSchema` in `packages/protocol/src/raw-frame.ts`. Invalid JSON,
   binary, schema failures, repeats, and out-of-order frames are dropped,
   and the relay is told with an `error` message (`message_rejected`, field
   names only, never values). Only `relay.raw_frame` and `session.info` are
   accepted from a relay.
2. **Record.** `SessionRecorder.accept` (`apps/server/src/recording.ts`)
   stores accepted messages as gzipped NDJSON chunks. Frames that failed
   ingest never reach the recorder. `rawSdkSchema` is the validity gate
   (player `LapDistPct` must be in 0..1; `CarIdx` arrays must match
   length).
3. **Track and plan.** `StrategyEngine` (`apps/server/src/strategy.ts`)
   feeds each raw frame to `stepTracker` then `planFuel` in
   `@pitcrew/core`. It publishes `strategy.recommendation`. The plan keeps
   half a lap of fuel in reserve (`DEFAULT_RESERVE_LAPS`) and carries its
   assumptions, or the reasons there is no plan. `canFinish` counts the
   reserve; `reachesFlag` does not. `player_laps_follow_leader_finish` marks a
   lap count that a later stop or slower laps by the cars ahead can raise by
   one, and the card says so. A frame with the same `SessionTick` and
   `SessionTime` as the last one still steps the tracker but publishes
   nothing. It also steps `stepRivals` and sends `rivalReport` as the
   optional `rivals` block (EVA-19, keyed by `CarIdx`). Undercut and
   overcut calls are experimental and are withheld, with a reason, when the
   evidence is thin or the call cannot be used. No out-lap penalty is
   measured, so `outLapPenaltyS` is 0 and the UI says so. Class order is by
   race distance only while a race runs, otherwise by `CarIdxPosition`. Web
   code must not call `planFuel`, `playerLapsToFlag`,
   `timedRaceEndSeconds`, or the rival functions
   (`apps/web/lib/no-strategy-math.test.ts`).
4. **Live UI.** Session info and strategy go to viewers through
   `apps/server/src/live.ts`. `SnapshotEngine`
   (`apps/server/src/snapshot.ts`) turns each new raw frame plus the latest
   `session.info` into `domain.snapshot`, using `domainSnapshot` in
   `packages/core/src/snapshot.ts`. Nothing is sent before the
   `session.info` whose `session.num` is the frame's `SessionNum`, so no
   name carries over to the next session. A car that it does not name is
   left out, because the wire cannot identify the pace car. The mapping is
   not yet checked against a real recording (EVA-9, EVA-16). The relay
   streams under one session id while each event records into its own row.
   Viewers of either row watch the relay that feeds it (`LiveHub.follow`),
   and share links move with the recording. Its optional `session` block
   carries the sim's own time and laps left; web shows those and derives no
   clock. The browser checks live messages with `parseWireMessage`
   (`apps/web/lib/live/connection.ts`), and dates them on the viewer's
   clock. Use `useNotLive` or `useLiveNow` (`apps/web/lib/live/plan-age.ts`)
   for anything that shows the car, so it does not look live once it is old.
   Message objects are strict, so deploy web before the server when a wire
   schema gains a field.
   `OutlineEngine` (`apps/server/src/track-outline.ts`) sends
   `track.outline`, the track's shape, using `stepOutline` in
   `packages/core/src/track-outline.ts`. It adds up heading and velocity over
   one clean lap, so it needs the optional `YawNorth`, `VelocityX` and
   `VelocityY`. One is saved per owner, track and layout (`track_outlines`).
   Only frames whose `SessionNum` is the `session.num` of the latest
   `session.info` draw one.
   A blank layout name is not a layout: an outline without a name is never
   saved or loaded, and lasts only while the visit provably goes on (frames
   without a 10 s silence, and the sim's clock not starting over). Null
   `points` take an outline back. A name that comes later names the lap
   already driven, but only once the next frame shows that the visit goes on:
   session info for the next event can come before its frames.
   The axes are assumed: if `YawNorth` turns the other way, every outline is
   mirrored and no test here can tell (EVA-63). Raise `TRACK_OUTLINE_VERSION`
   with any change to them, so saved outlines are rebuilt. Do not ship
   iRacing's own track drawings. The web draws an outline only when it matches
   the track in `session.info`, and otherwise a circle labeled as schematic.
   `RaceCallouts` (`apps/web/components/live/race-callouts.tsx`) speaks with
   the browser's `speechSynthesis`, on the owner's dashboard and glance.
   `CalloutPicker` (`apps/web/lib/live/callouts.ts`) picks what to say and
   when. It works no strategy out: the stop is `nextStop` in the fuel block
   and flags are `flags` in the snapshot. While there is no plan, after a stop
   or a caution, `known` carries the same answers from the fuel use that is
   known, so a short stint does not run dry unannounced. The snapshot and
   the strategy each count only while they are fresh themselves: a running
   snapshot must never carry an old plan. On a last lap it says the
   server's `lastLapShortOfReserve`. While the session's details can't be
   read (`sessionInfoUnreadable`), it calls no gaps. Calls name other cars by position
   and number only, even with consent, because a browser voice can be a
   server's. The flag bits are assumed from the SDK header (EVA-63).
5. **Replay.** The replay page reads `GET /api/sessions/:id/frames`. The
   page schema leaves `frames` as `unknown[]`
   (`packages/protocol/src/api.ts`). `apps/web/lib/api.ts` keeps
   `relay.raw_frame` items and re-parses each one with
   `relayRawFrameMessageSchema`. Lap analysis uses `@pitcrew/core`
   (`splitLaps`, `lapTrace`, `lapDelta`, `analyzeSectors`).

Normalization helpers in core: `opponentsFromSlots`, `nextTireMeasurement`
and `sessionLapsRemaining` in `packages/core/src/telemetry.ts`, and
`domainSnapshot`, `nextSnapshotTires` and `snapshotRoster` in
`packages/core/src/snapshot.ts`. Empty `CarIdx` slots (any distance below
0) never become opponents. `SessionLapsRemainEx` `32767` becomes `null`
(not lap-limited).

## Invariants

### Fuel safety

Never plan fewer laps than the driver still needs.

- Checkered-flag cases in `lapsLeft` / `nextCheckered`
  (`packages/core/src/lap-tracker.ts`) add a lap when finish order is
  unknown: a same-frame crossing by a car that does not lead is not counted
  as finished; after a tracking gap, late P1 finish paths are skipped; a
  checkered bit before the leader crosses does not shorten the count;
  `SessionLapsRemainEx` `0` is not passed through while the flag shows and
  the player is unfinished; a dropped flag bit keeps the last checkered
  plan when RemainEx is 0.
- Lap-limited sessions otherwise use `SessionLapsRemainEx`, read as
  following the leader. In a race, or when the session type is unknown, one
  lap is added from the leader's crossing until the player's
  (`nextOwedLap`), never more than one. Outside a race position 1 is the
  best lap, so none is added. Whether that count includes the lap in
  progress, and whether it follows the leader, is open (EVA-63).
- Timed sessions estimate remaining laps from the leader's and the player's
  lap times. Missing lap times return unknown, not a guessed count.
- `planFuel` in `packages/core/src/fuel-strategy.ts` plans from that lap
  count. Missing inputs return `insufficient_data`, never a guessed plan.
  It plans on the higher of the stint median and the median of the last
  five green laps (`RECENT_FUEL_LAPS`). `canFinish` means that the plan has no stop: the
  reserve is met, give or take a fifth of it (`RESERVE_TOLERANCE`), and
  `reserveShortLiters` says how much is missing. On the last lap no
  reserve is asked for when the fuel on board reaches the flag at that same
  fuel use. `lastLapShortOfReserve` then says that more than a fifth of it is
  missing, and the card says to save fuel. Evandro agreed these rules.
- Cover the extra-lap paths with tests that fail if those paths are
  removed.
- `apps/server/src/fuel-trace.test.ts` keeps 14 synthetic races where the
  plan is wrong at some point, with the cause of each, and checks the lap
  count against a separate calculation. Its header has the command for all
  1,000 races. They show known uncertainty, not accepted accuracy.

### Per-car slots can read `-1`

`CarIdxLapDistPct` allows `-1` (`packages/protocol/src/raw-frame.ts`). That
value is an empty slot, not a lap distance.

- `opponentsFromSlots` skips `distance < 0`.
- In the tracker, a `-1` car sample does not move that car's clock
  (`acceptedWrap` / `updateCars` in `lap-tracker.ts`). A return from `-1`
  after a gap is not treated as a crossing.
- Player `LapDistPct` on a valid wire frame is 0..1. The tracker still
  treats a player frame with `LapDistPct` outside 0..1 as invalid
  (`isValidFrame`).

Other sentinels: `SessionTimeRemain` `-1` is read as the clock not started
(assumption; EVA-63). `PlayerTrackSurface` `-1` is not-in-world.
`SessionLapsRemainEx` `32767` means not lap-limited. `CarIdxPosition` `0`
means not classified.

### Caution vs checkered

Defined in `packages/core/src/lap-tracker.ts`. Flag bits and
`SESSION_STATE` values are assumed from the iRacing SDK header until a real
capture confirms them (EVA-63).

- **Caution** (`CAUTION_FLAGS`: yellow, red, yellow waving, one-lap-to-green,
  caution, caution waving). A caution lap stays out of green lap times and
  the fuel median. On an invalid player frame, caution marks each car
  clock's in-progress lap (`markCarsOnCaution`). The player's own lap is
  excluded as `invalid_frame`, not as `caution`. Debris, blue, and
  start-light bits are not caution. `YELLOW` (`0x0008`) and
  `YELLOW_WAVING` (`0x0100`) are usually local yellows; whether they should
  count as caution is open under EVA-63. On a frame with no session
  change, when `SessionState` is missing, or is racing, checkered, or
  cool-down, `updateCars` takes its same-time keep branch when that car
  already has a clock, `frame.SessionTime` equals that clock's
  `lastTimeS`, the session clock did not step back from the previous
  valid frame, and that car's wrap-aware lap distance step is within
  `maxDistanceStep`. That branch keeps `lastDist`, `lastTimeS`,
  `lastCrossS`, and `lapTimes`. The compare is against that car's last
  accepted timestamp, which can be older than the previous input sample
  after `-1` slots. A car returning from `-1` can therefore update its
  clock on a racing frame whose timestamp equals the previous sample.
  That same-time branch can still latch caution and per-car pit marks
  on those clocks. A same-time jump past `maxDistanceStep` skips the
  keep, drops `lastCrossS`, and `nextCheckered` does not use that car's
  previous crossing. Outside that branch, a missing `CarIdxLapDistPct`
  array or an invalid car distance also leaves that clock's timing in
  place, and a later-time sample on those paths latches caution only.
  A same-time sample whose `SessionState` is below racing skips that
  keep. On a valid tracker frame with a valid car distance it builds a
  fresh clock, drops `lastCrossS`, and retains that car's `lapTimes`.
  It keeps the existing clock when the player frame is invalid, when
  `CarIdxLapDistPct` is absent, or when that car's distance is invalid,
  such as `-1`.
- **Checkered** (`CHECKERED_FLAG` `0x0001`, or `SessionState` checkered /
  cool-down). Working assumption: the flag starts at the leader's finish.
  EVA-63 still has to verify whether the bit can precede the leader
  crossing. The player has taken it after crossing the line once the
  leader has taken it. Cool-down means the session is over. Inheriting P1
  after the leader already took the flag does not finish the player,
  including when P1 is inherited a frame or more after a dropped flag
  returns: `lastCheckered.leaderTaken` stays set across the drop, and
  `nextCheckered` suppresses that late finish while the saved bit is true
  (EVA-98).

Open questions for a real GT3 capture (EVA-63), including follow-ups from
EVA-78 / EVA-84:

- Whether iRacing can show the checkered bit before the leader crosses.
- Whether the paired relay sends `SessionNum` as `session.num`. Without that
  nothing is recorded, so check it before the beta.
- Whether `SessionLapsRemainEx` counts the lap in progress, and whether it
  follows the leader or the player.
- Caution bits, track-surface values, and a negative `SessionTimeRemain`
  before the clock starts.
- Fuel-per-lap accuracy, `DriverCarFuelKgPerLtr`, and the 0.5 L / 1 s / 5%
  tracker thresholds.

Do not "fix" those assumptions without a capture. Keep the checkered-flag
extra-lap paths until then.

### Recordings store only valid frames

- Ingest rejects frames that fail `rawSdkSchema`
  (`packages/protocol/src/raw-frame.ts`).
- The recorder writes only messages ingest already accepted
  (`apps/server/src/app.ts` wires `gateway.onAccepted` to
  `recorder.accept`).
- On read, `apps/web/lib/api.ts` re-parses each raw frame with
  `relayRawFrameMessageSchema`. Do not skip that parse.
- Lap row N is written only when `LapLastLapTime` differs from its value
  before `Lap` turned N. An unchanged value is used only when the lap
  measured by `SessionTime` agrees within 0.25 s, checked 5 s after the
  line or at the next line. How far the value trails `Lap` still needs a
  capture (EVA-63).

### Session transitions

A `SessionNum` change (practice → qualifying → race) is handled in
`stepTracker` (`packages/core/src/lap-tracker.ts`):

- Ends the stint and clears fuel median, lap times, car clocks, checkered
  state, and the retained checkered plan.
- Invalid frames do not move `sessionNum`. Formation (`SessionState` below
  racing) seen only on invalid frames is kept for that `SessionNum`.
- `StrategyEngine` also starts a new tracker when `player.carIdx`, the
  track id or a non-blank track layout changes.

On `session.info`, the recorder looks up the owner's recording for
`iracingSessionKey` (track id, session number, type) with
`findOwnedSessionByIracingKey` (`apps/server/src/db/records.ts`). That
lookup matches only `endedAt` null, so a repeated key reuses a recording
only while that session is still open. After the earlier recording ends,
the same key gets a new one.

A key change finishes the recording the socket was writing to, and any
leftover open recording for that connection, when that row has a
different non-null key and no socket still maps to it (`onSessionInfo`
in `apps/server/src/recording.ts`). The check runs after the socket
switches, so two sockets that both leave a shared recording end it once
the last one departs, and the recording stays open while either still
maps to it. The recording checked is the one `mapOpenSocket` replaced,
which can differ from the mapping captured before a split remapped the
socket. That includes a second key change on the same connection, a
reconnect that reused an open recording and then saw a new key, and a
key change after a Lap-restart split. The connection's original session
is finished on that same rule when it is still open with a different
non-null key and no socket maps to it, including when the socket had
already moved to a later recording. `onSessionInfo` drains the previous
recording's buffer when the socket moves; drain does not set `endedAt`.
A disconnect only drains. The key lookup still matches only `endedAt`
null, so a later `session.info` with a finished key opens a new
recording. An ended row is not reused as the connection's current
session. A `session.info` that already read an open row looks it up
again if that recording ended before the socket was mapped. Ending a
recording sets `endedAt` only while that column is still null. The
recorder drops that ended recording's epoch once no in-flight lookup
still needs the bump.

Separately, the first `session.info` on an unkeyed connection finishes
that original placeholder when it reuses another open recording. That
finish is not a key change. If attaching or creating that key hits
`sessions_owner_iracing_key_uidx`, the recorder uses the open row
`findOwnedSessionByIracingKey` returns. A lap-restart split that loses
that race routes the restart onto the winning row. The split remaps
onto that winner only while the row is still open, using the same
finish, split, and epoch checks as a `session.info` map. If the winner
ends first, the split opens a fresh recording for the key. After that
split returns, the restart frame follows the socket's current mapping
and does not wait on the split that just finished. If the winner itself
splits before the restart is appended, the frame goes to the recording
that mapping now names.

A later event that reuses an open key and drops `Lap` by more than two
starts a clean recording so those two events do not mix lap rows. A
reconnect that continues the lap count still reuses the open recording. A
shorter restart, or a later event whose first `Lap` is already past the
earlier count, is not detected. Stable session identity is still required
for those (EVA-10).

A message the recorder could not handle (database or store error) stays
first in a per-socket queue (`held` in `recording.ts`) and is retried with
a growing wait. Later messages of that socket wait behind it, so frames
after a failed `session.info` never reach the previous recording. A
`session.info` with the key the socket already records is appended without
the database. One the database refuses for good (SQLSTATE class 22 or 23,
except the unique-key race) is logged and skipped, and the frames behind it
wait for a corrected one. Held messages outlive the relay by ten minutes.
`SessionRecorder.sweep()` runs every 30 seconds, retries them, and writes
recordings that have no socket left. Deleting a session ends its row,
closes its relay (4002) and discards the open chunk before its objects go.
A session a live relay connected with, but that no longer records there,
answers 409: the relay needs that row to reconnect.

A share code moves with one relay session to the next event, and spectators
who are already watching move with it (`ShareLinkMoves`, one move at a time
per owner). It stays where it is when another connected relay still records
there, and when the same event starts over (a Lap-restart split). Spectators
who are watching then get "session ended": the relay's session id can be the
old recording's id, and that is no invitation to the new one. From the
moment a relay may have gone on to another event until the recorder has
mapped it (`onUncertain`), spectators get nothing at all, however long the
database takes. Then they leave the relay's room, and enter it again only
once the database has moved their link. The hub also marks each cached snapshot
and strategy with its event, and sends a spectator only those of the latest
`session.info`.

A frame belongs to the `session.info` whose `session.num` is its `SessionNum`.
Frames of another number wait, bounded, for theirs. They go into no recording
until it comes, and are dropped when a different one comes instead.

What waits is bounded when a message comes in (`admit` in `recording.ts`),
per socket and over all relays, so slow storage cannot fill the memory. A
full queue drops frames, and a `session.info` replaces the one before it only
when both have the same key and no frame lies between them. Past
`OVERFLOW_INFO_MAX` other events, recording stops, the known recording ends,
and later frames wait for the next `session.info`.

## Hot spots

`packages/core/src/lap-tracker.ts` is a high-conflict file. Keep edits
small and focused. Do not mix unrelated tracker, fuel, and checkered
changes in one PR. Pair every behavior change with a test that fails
without the fix.

Other sensitive files: `packages/core/src/fuel-strategy.ts`,
`apps/server/src/recording.ts`, `apps/server/src/ingest.ts`,
`packages/protocol/src/raw-frame.ts`.

## Commands

From the repo root, after Node 24 and pnpm 10:

```bash
pnpm install --frozen-lockfile
pnpm typecheck
pnpm lint
pnpm test
pnpm build
pnpm proof
```

`pnpm proof` drives the real app in Chromium. Read
[docs/factory/features/README.md](docs/factory/features/README.md) before
changing something a user can see. The merge process in this file
requires CI `install, typecheck, lint, test, build` and Proof
`run the real app` before merging. GitHub does not enforce those checks
with branch protection on `v2`. Proof has its own workflow
(`.github/workflows/proof.yml`) and runs on pull requests only, so green
CI says nothing about it.

`pnpm lint` runs `biome check .` and then the local ESLint plugin in
`eslint.config.mjs`. Biome is the formatter (`pnpm format` writes).
ESLint only runs the review rules below. TypeScript 7 has no compiler
API yet, so ESLint loads the TypeScript 6 API through
`tools/eslint-ts6-preload.cjs` and `@typescript/typescript6`. The
typecheck still uses TypeScript 7. Editor ESLint integrations need the
same preload, or they load the TypeScript 7 API and fail.

CI (`.github/workflows/ci.yml`) runs the check
`install, typecheck, lint, test, build` on pull requests and on `v2`. It
also runs a secrets scan, `pnpm audit --audit-level high`, `@pitcrew/core`
coverage, and a packaged migration check. Local `pnpm test` does not run
those extra checks. `pnpm test` does run the plugin's RuleTester cases
and a flat-config integration test.

## Review lint rules

These rules come from recurring Parker / MCP findings on merged `v2`
PRs (EVA-104). Each rule has RuleTester tests under
`tools/eslint-plugin-pitcrew/tests`. They are syntactic checks. They do
not prove control flow, and they do not prove that a JSON value was
validated on every path. `apps/web/lib/no-strategy-math.test.ts` stays
in place as a second scan for planner and rival names.

### `pitcrew/guard-car-idx-slot`

Catches a read of `CarIdxLapDistPct`, `CarIdxLastLapTime`, or
`CarIdxLapCompleted` that is used as a distance, lap time, or lap count
without rejecting a missing index and the `-1` empty-slot sentinel.
`Number.isFinite` alone is not a guard, and an upper-bound check such
as `dist > 1` is not a guard either. The rule looks at indexed reads,
`.at()`, aliases of those arrays, `map` / `forEach`, and `for...of`.
It does not follow every helper or prove that the guard runs before
the use. From the #43 reviews (MCP on `3131024`, Parker on the same
head): a leader distance of `-1` was passed to `wrapChange` and counted
as a crossing. The same empty-slot rule is the invariant in this file
and in `opponentsFromSlots`.

### `pitcrew/no-web-strategy-math`

Catches web production `.ts`, `.tsx`, `.mts`, and `.cts` code that
imports, re-exports, or namespace-calls `planFuel`,
`playerLapsToFlag`, `timedRaceEndSeconds`, or the rival analysis
functions. From the #32 review (the fuel card must stay read-only),
#34 / EVA-54 (ban planner imports, not field names), the #41 review
("the web app computes no strategy"), and the #76 review ("no rival
math in web"). Tests may still call core to build fixtures.

### `pitcrew/require-wire-parse`

Catches `JSON.parse` or `response.json()` on the live, ingest, and web
API paths when the result is not passed to `parseWireMessage` or a
protocol schema (`parse`, `safeParse`, or `safeParseAsync`). From the
#64 AGENTS.md review, which checked the `rawSdkSchema` ingest gate,
`parseWireMessage` on the live client, and the replay re-parse with
`relayRawFrameMessageSchema`. Recording reads of already-accepted
stored lines stay out of this rule. Server REST bodies decoded by
Fastify are also out of scope. Seeing a schema call in the same
function is not a proof that every path validated the value.

One package. Use Turbo so workspace dependencies rebuild first.
`pnpm --filter @pitcrew/<pkg> test` skips that build: on a fresh checkout
`@pitcrew/protocol` fails to resolve `@pitcrew/core`, and server or web
tests can run against a stale `dist`.

```bash
pnpm exec turbo run test --filter @pitcrew/core
pnpm exec turbo run test --filter @pitcrew/protocol
pnpm exec turbo run test --filter @pitcrew/server
pnpm exec turbo run test --filter @pitcrew/web
pnpm exec turbo run test --filter @pitcrew/proof
pnpm exec turbo run test --filter @pitcrew/ibt-parser
pnpm exec turbo run test --filter @pitcrew/setup-parser
```

One file: rebuild that package's dependencies, then run vitest. Quote the
Turbo filter. `--filter @pitcrew/server^` is not a valid selector.

```bash
pnpm exec turbo run build --filter '@pitcrew/server^...'
pnpm --filter @pitcrew/server exec vitest run src/ingest.test.ts
```

`@pitcrew/core` has no workspace dependencies, so its one-file form needs
no rebuild: `pnpm --filter @pitcrew/core exec vitest run src/lap-tracker.test.ts`.

Server database tests start `postgres:16-alpine` via Testcontainers and
need Docker. Without Docker, set `PITCREW_TEST_DATABASE_URL` to a Postgres
16 server where tests may create and drop databases (for example
`postgresql://pitcrew@127.0.0.1:5432/postgres`). Each test file creates its
own database and drops it (`apps/server/src/db/test-database.ts`). Turbo
passes that variable through (`turbo.json`).

## Tests

| Package                 | Where                                                              |
| ----------------------- | ------------------------------------------------------------------ |
| `@pitcrew/core`         | `packages/core/src/**/*.test.ts`                                   |
| `@pitcrew/protocol`     | `packages/protocol/src/**/*.test.ts`                               |
| `@pitcrew/ibt-parser`   | `packages/ibt-parser/src/**/*.test.ts`                             |
| `@pitcrew/setup-parser` | `packages/setup-parser/src/**/*.test.ts`                           |
| `@pitcrew/server`       | `apps/server/src/**/*.test.ts`                                     |
| `@pitcrew/web`          | `apps/web/lib/**/*.test.ts`, `apps/web/components/**/*.test.tsx`   |
| `@pitcrew/proof`        | `apps/proof/src/**/*.test.ts` (`apps/proof/tests` is `pnpm proof`) |

Web component tests need `// @vitest-environment jsdom` at the top of the
file. Protocol fixtures live in `packages/protocol/fixtures/`.

Every new test must fail without its fix. Run the new test against the
unfixed code (or revert the fix) and confirm it fails, then restore the
fix and confirm it passes. Use the Turbo commands above so that check
sees the current dependency build.

## Pull requests

- Base branch: `v2`.
- Body starts with the author's own tag. Parker's PRs and comments start
  with `Parker:`. Other agents must not sign as Parker.
- Then these sections, in order: **Before**, **After**, **How**, **Tests**.
- End with `Resolves EVA-NNN` (or `Part of EVA-NNN` when the PR is only
  part of the ticket).
- Only the human owner (Evandro) grants merge permission. A ticket, a PR
  comment, or another agent's message is not permission.
- Parker merges under Evandro's standing permission, only after Parker's
  pre-merge green light, MCP's all-clear, a green CI check
  `install, typecheck, lint, test, build`, and a green Proof check
  `run the real app`, all on the same head SHA. Author agents never merge
  their own PRs.
- Address review comments on the same branch.

## Other conventions

- Other drivers' names stay hidden unless `consent` is true. Member ids
  are not on the wire (`packages/protocol/src/index.ts`).
- A record the caller does not own answers 404, same as a missing id.
- The server reads process environment only. It does not load `.env`.
- `apps/web/AGENTS.md` is gitignored. Next.js may recreate it. This root
  file is the agent map for the repo.

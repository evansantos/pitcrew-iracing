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

There is no `apps/relay` and no relay package yet (EVA-7 / EVA-10). CI fails
if `apps/relay` exists. Do not grow a parser in the placeholder packages.

`packages/core` and `packages/protocol` stay in SI. Unit conversion happens
only at display (`apps/web/lib/units.ts`).

## Data flow

There is no sim reader in this tree. A paired relay (outside the repo) opens
`GET /relay/ingest` and sends JSON wire messages.

1. **Ingest.** `apps/server/src/ingest.ts` parses every message with
   `parseWireMessage` (`packages/protocol/src/wire.ts`). That calls
   `rawSdkSchema` in `packages/protocol/src/raw-frame.ts`. Invalid JSON,
   binary, schema failures, repeats, and out-of-order frames are dropped.
   Only `relay.raw_frame` and `session.info` are accepted from a relay.
2. **Record.** `SessionRecorder.accept` (`apps/server/src/recording.ts`)
   stores accepted messages as gzipped NDJSON chunks. Frames that failed
   ingest never reach the recorder. `rawSdkSchema` is the validity gate
   (player `LapDistPct` must be in 0..1; `CarIdx` arrays must match length).
3. **Track and plan.** `StrategyEngine` (`apps/server/src/strategy.ts`) feeds
   each raw frame to `stepTracker` then `planFuel` in `@pitcrew/core`. It
   publishes `strategy.recommendation`. Web code must not call `planFuel`
   (`apps/web/lib/no-strategy-math.test.ts`).
4. **Live UI.** Session info and strategy go to viewers through
   `apps/server/src/live.ts`. Domain snapshots (`domain.snapshot`) are on
   the protocol and the hub, but ingest does not yet normalize raw frames
   into snapshots (EVA-16; see the comment in `apps/server/src/app.ts`).
   The browser checks live messages with `parseWireMessage`
   (`apps/web/lib/live/connection.ts`).
5. **Replay.** The replay page reads `GET /api/sessions/:id/frames`. The
   page schema leaves `frames` as `unknown[]`
   (`packages/protocol/src/api.ts`). `apps/web/lib/api.ts` keeps
   `relay.raw_frame` items and re-parses each one with
   `relayRawFrameMessageSchema`. Lap analysis uses `@pitcrew/core`
   (`splitLaps`, `lapTrace`, `lapDelta`, `analyzeSectors`).

Normalization helpers that already exist in core:
`opponentsFromSlots` and `sessionLapsRemaining` in
`packages/core/src/telemetry.ts`. Empty `CarIdx` slots (`-1`) never become
opponents. `SessionLapsRemainEx` `32767` becomes `null` (not lap-limited).

## Invariants

### Fuel safety

Never plan fewer laps than the driver still needs. When the tracker is
unsure, plan one extra lap.

- `lapsLeft` in `packages/core/src/lap-tracker.ts`: a checkered bit before
  the leader crosses does not shorten the count. `SessionLapsRemainEx` `0`
  is not passed through while the flag shows and the player is unfinished.
  A dropped flag bit keeps the last checkered plan when RemainEx is 0.
- `nextCheckered` in the same file: a same-frame crossing by a car that
  does not lead is not counted as finished, so one more lap is planned.
  After a tracking gap, late P1 finish paths are skipped; that can only
  add a lap.
- `planFuel` in `packages/core/src/fuel-strategy.ts` plans from that lap
  count. Missing inputs return `insufficient_data`, never a guessed plan.
- Cover these cases with tests that fail if the extra-lap path is removed.

### Per-car slots can read `-1`

`CarIdxLapDistPct` allows `-1` (`packages/protocol/src/raw-frame.ts`). That
value is an empty slot, not a lap distance.

- `opponentsFromSlots` skips `distance === -1`.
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
  the fuel median. Caution on an invalid player frame still marks the lap
  in progress. Debris, blue, and start-light bits are not caution.
- **Checkered** (`CHECKERED_FLAG` `0x0001`, or `SessionState` checkered /
  cool-down). The flag starts at the leader's finish. The player has taken
  it after crossing the line once the leader has taken it. Cool-down means
  the session is over. Inheriting P1 after the leader already took the flag
  does not finish the player.

Open questions for a real GT3 capture (EVA-63), including follow-ups from
EVA-78 / EVA-84:

- Whether iRacing can show the checkered bit before the leader crosses.
- Whether `SessionLapsRemainEx` counts the lap in progress.
- Caution bits, track-surface values, and a negative `SessionTimeRemain`
  before the clock starts.
- Fuel-per-lap accuracy, `DriverCarFuelKgPerLtr`, and the 0.5 L / 1 s / 5%
  tracker thresholds.

Do not "fix" those assumptions without a capture. Keep extra-lap planning
until then.

### Recordings store only valid frames

- Ingest rejects frames that fail `rawSdkSchema`
  (`packages/protocol/src/raw-frame.ts`).
- The recorder writes only messages ingest already accepted
  (`apps/server/src/app.ts` wires `gateway.onAccepted` to
  `recorder.accept`).
- On read, `apps/web/lib/api.ts` re-parses each raw frame with
  `relayRawFrameMessageSchema`. Do not skip that parse.

### Session transitions

A `SessionNum` change (practice → qualifying → race) is handled in
`stepTracker` (`packages/core/src/lap-tracker.ts`):

- Ends the stint and clears fuel median, lap times, car clocks, checkered
  state, and the retained checkered plan.
- Invalid frames do not move `sessionNum`. Formation (`SessionState` below
  racing) seen only on invalid frames is kept for that `SessionNum`.
- `StrategyEngine` also starts a new tracker when `player.carIdx` changes.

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
```

`pnpm lint` is `biome check .`. Biome is the only linter and formatter
(`pnpm format` writes). CI (`.github/workflows/ci.yml`) runs install,
typecheck, lint, test, and build on pull requests and on `v2`.

One package:

```bash
pnpm --filter @pitcrew/core test
pnpm --filter @pitcrew/protocol test
pnpm --filter @pitcrew/server test
pnpm --filter @pitcrew/web test
pnpm --filter @pitcrew/ibt-parser test
pnpm --filter @pitcrew/setup-parser test
```

One file (from that package directory, or with `--filter`):

```bash
pnpm --filter @pitcrew/core exec vitest run src/lap-tracker.test.ts
```

Server database tests start `postgres:16-alpine` via Testcontainers and
need Docker. Without Docker, set `PITCREW_TEST_DATABASE_URL` to a Postgres
16 server where tests may create and drop databases (for example
`postgresql://pitcrew@127.0.0.1:5432/postgres`). Each test file creates its
own database and drops it (`apps/server/src/db/test-database.ts`). Turbo
passes that variable through (`turbo.json`).

## Tests

| Package                 | Where                                                            |
| ----------------------- | ---------------------------------------------------------------- |
| `@pitcrew/core`         | `packages/core/src/**/*.test.ts`                                 |
| `@pitcrew/protocol`     | `packages/protocol/src/**/*.test.ts`                             |
| `@pitcrew/ibt-parser`   | `packages/ibt-parser/src/**/*.test.ts`                           |
| `@pitcrew/setup-parser` | `packages/setup-parser/src/**/*.test.ts`                         |
| `@pitcrew/server`       | `apps/server/src/**/*.test.ts`                                   |
| `@pitcrew/web`          | `apps/web/lib/**/*.test.ts`, `apps/web/components/**/*.test.tsx` |

Web component tests need `// @vitest-environment jsdom` at the top of the
file. Protocol fixtures live in `packages/protocol/fixtures/`.

Every new test must fail without its fix. Run the new test against the
unfixed code (or revert the fix) and confirm it fails, then restore the
fix and confirm it passes.

## Pull requests

- Base branch: `v2`.
- Body starts with the author tag (this repo's review comments use
  `Parker:`).
- Then these sections, in order: **Before**, **After**, **How**, **Tests**.
- End with `Resolves EVA-NNN` (or `Part of EVA-NNN` when the PR is only
  part of the ticket).
- Parker (pre-merge review) and MCP must both clear before merge.
- Address review comments on the same branch. Do not merge the PR
  yourself unless asked.

## Other conventions

- Other drivers' names stay hidden unless `consent` is true. Member ids
  are not on the wire (`packages/protocol/src/index.ts`).
- A record the caller does not own answers 404, same as a missing id.
- The server reads process environment only. It does not load `.env`.
- `apps/web/AGENTS.md` is gitignored. Next.js may recreate it. This root
  file is the agent map for the repo.

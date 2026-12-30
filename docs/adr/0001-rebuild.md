# ADR 0001: Rebuild PitCrew as v2

- **Status:** Accepted (decisions agreed by Evandro; this record is the write-up)
- **Date:** 2026-12-03
- **Ticket:** [EVA-5](https://linear.app/evandros-madness/issue/EVA-5/f-01-write-rebuild-adr-scope-parity-list-and-what-we-drop)

## Context

PitCrew is an iRacing companion: a Windows sim-PC relay sends telemetry to a server, and a Next.js dashboard shows it. The app on `main` grew through several "waves." Much of that code never reached a driver. Strategy math in the server is not what the UI actually computed. Several relays overlap. Parsers and schemas drifted (`avgWear` / `wear`, `InlineStrategy` / `StrategyRecommendation`).

Evandro decided v2 is a rebuild in this repository, on a long-lived `v2` branch. `main` stays frozen. The commit `v2` was cut from is tagged `legacy-final`.

## Decision

### Where the code lives

`v2` is a new monorepo. It is not an edit of the legacy app.

The legacy tree is removed on `v2` in the pull request that adds this ADR. It is preserved, unchanged, at the `legacy-final` tag and on `main`. Later work should not mix "delete the old app" with new code, and nobody should port a file just because it is still in the tree.

Parity means **feature behavior**, checked against independently worked expectations. It does not mean keeping legacy implementations, and it is not a bit-for-bit match with `fuel-calculator.ts`. The legacy app stays the reference and the fallback until v2 outputs match those expectations.

### Audience and scope

PitCrew v2 is a **noncommercial iRacing companion**. The core stays noncommercial and free.

The beta ([EVA-43](https://linear.app/evandros-madness/issue/EVA-43/m-02-beta-with-real-races-and-parity-sign-off)) is invite-only. Data is owner-scoped, with cross-user isolation tests, because share-link viewers can see a session they do not own.

Any future charge is only for the AI engineer and for endurance or team features, and only after iRacing agrees in writing. There are no billing tickets, plans, or limits until then.

### Product parity (keep the behavior)

These features are in scope. Their legacy code is not automatically in scope.

- Live dashboard
- Strategy (fuel, tires, pit window)
- Opponents
- Track map
- Damage
- Recording and replay
- Analysis
- Spectator share
- Glance
- AI engineer

### What we drop until there is demand

Unwired wave features, from the legacy review (§4.1 and §5) and the follow-up read of the tree:

- Social: Discord, team radio, commentary, annotations
- Driver scoring
- AI cost tracker
- Racing line
- Offline cache and service worker
- Drizzle remnants that are not part of a real schema
- The four overlapping relays
- The dead TypeScript relay in `tools/relay` (it never ran)
- `relay-client.ts`
- `SessionManager`
- `TelemetryService`

### What we actually port

Port only these proven pieces. Everything else is rewritten.

- Python per-stint median fuel model
- `analyzeGapTrend`
- Share-code generator
- `FileStore`'s NDJSON-plus-lap-index format
- The `AIProvider` interface
- Gauge visuals
- Relay field mapping in `windows-relay-server-socketio.py`
- Lap-delta and sector analyzer
- Track map and glance

Strategy is rebuilt. Nothing outside `services/strategy/*` imported `StrategyEngine`, `PitModel`, `optimizeStints`, or `LapPredictor`. Drivers saw inline maths in `socket-handlers.ts` (about lines 205–290) and web-side recomputation with fixed defaults (2.5 L/lap, 100 L, 50 laps). That folder also has real bugs ([EVA-17](https://linear.app/evandros-madness/issue/EVA-17/c-02-lapstint-tracker-and-fuel-model) and the related fuel, tire, and pit-window tickets). Parity for strategy means the features, checked against independently worked expectations, never the legacy numbers.

The IBT parser is rewritten against real fixtures ([EVA-9](https://linear.app/evandros-madness/issue/EVA-9/f-05-rewrite-ibt-parser-against-real-fixtures)). The setup path follows the `.sto` fixture result in [EVA-35](https://linear.app/evandros-madness/issue/EVA-35/w-08-tools-ibt-import-and-setup-compare).

### Tooling and formats

- **Linter and formatter:** Biome is the formatter. Prettier stays out. EVA-6 started from one linter; EVA-104 adds a local ESLint plugin for recurring review findings (`pitcrew/guard-car-idx-slot`, `pitcrew/no-web-strategy-math`, `pitcrew/require-wire-parse`). Those rules are syntactic checks. They do not prove control flow or JSON validation.
- **Schemas:** Zod 4. JSON Schema is exported with `z.toJSONSchema` so a non-TypeScript relay can validate the same contract ([EVA-8](https://linear.app/evandros-madness/issue/EVA-8/f-04-define-versioned-wire-protocol-in-packagesprotocol)). The protocol package does not depend on the relay runtime, so the relay-language spike does not block the contract.
- **Auth:** Clerk authenticates web users ([EVA-24](https://linear.app/evandros-madness/issue/EVA-24/s-04-authentication-web-users-and-authorization)). PitCrew owns authorization. The internal user id is the foreign key everywhere. Clerk's subject sits in one unique column. Product data stays in our Postgres and object storage.
- **i18n:** English (`en`) and Brazilian Portuguese (`pt-BR`) from day one, with **next-intl** as the catalog library ([EVA-48](https://linear.app/evandros-madness/issue/EVA-48/f-06-i18n-and-units-foundation-en-pt-br)). `packages/core` and `packages/protocol` stay in SI. Unit conversion happens only at display. The user's locale is the language for AI replies and voice ([EVA-27](https://linear.app/evandros-madness/issue/EVA-27/s-07-ai-race-engineer-v2-per-user-provider-agnostic)).
- **Recordings:** versioned, chunked, gzipped NDJSON, exactly as received on the wire ([EVA-25](https://linear.app/evandros-madness/issue/EVA-25/s-05-session-recording-to-object-storage-plus-sessionslapsframes-api)). Parquet only if analysis needs it.

### iRacing terms guardrails

These apply to the opponents table, spectator view, recordings, share links, and AI output.

- Other drivers' display names and member IDs are hidden by default. Surfaces show anonymized labels (car number, position, or "Driver 7") unless that driver has given explicit, affirmative, revocable consent (October 2026 iRacing EULA). The racer's own name may be shown.
- The web app shows a visible "not affiliated with iRacing" notice (footer or about). iRacing is a trademark of iRacing.com Motorsport Simulations.
- No scraping of iracing.com.
- Do not assume "Sign in with iRacing." OAuth client IDs are paused.

### Budgets

| Budget              | Target           | Notes                                                                                                                                                                |
| ------------------- | ---------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Sim to dashboard    | p95 under 250 ms | Ingest to fan-out under 50 ms locally ([EVA-14](https://linear.app/evandros-madness/issue/EVA-14/r-06-server-ingest-gateway-validate-rate-limit-route-by-session))   |
| Capture             | up to 60 Hz      |                                                                                                                                                                      |
| UI                  | 10–20 Hz         |                                                                                                                                                                      |
| Upstream send       | 20 Hz            | **Provisional.** Locked once [EVA-7](https://linear.app/evandros-madness/issue/EVA-7/f-02-spike-relay-runtime-realtime-hosting-decision) measures the real send rate |
| Recording retention | 90 days          | **Provisional.** Locked once EVA-7 reports real recording sizes                                                                                                      |

### First playable slice

One recorded GT3 stint goes through a `packages/core` fuel and pit recommendation and lands on one read-only dashboard card. The same path then runs on one real Windows session.

### Beta gate

[EVA-43](https://linear.app/evandros-madness/issue/EVA-43/m-02-beta-with-real-races-and-parity-sign-off) does not open until all of these exist:

- Live ingest from the relay
- Server-side fuel recommendations
- A durable recording that survives a redeploy
- Reconnect after a drop
- The fuel card ([EVA-31](https://linear.app/evandros-madness/issue/EVA-31/w-04-strategy-hub-ui-fuel-tires-pit-window-display-only))
- Invite-only accounts, plus share-link viewers

### Cutover gate

[EVA-44](https://linear.app/evandros-madness/issue/EVA-44/m-03-cutover-switch-dns-retire-legacy-relay-and-repo) also requires:

- Tires and a combined pit window ([EVA-45](https://linear.app/evandros-madness/issue/EVA-45/c-06-strategy-engine-v2-tires-and-pit-window))
- The full strategy hub ([EVA-47](https://linear.app/evandros-madness/issue/EVA-47/w-09-strategy-hub-full-view-tires-and-pit-window))
- Opponents and track map
- Replay and analysis
- Glance and spectator view
- AI engineer with voice ([EVA-27](https://linear.app/evandros-madness/issue/EVA-27/s-07-ai-race-engineer-v2-per-user-provider-agnostic))
- The measurable race-by-race bar on EVA-43

## Consequences

- New work lands on `v2` through pull requests. `main` is not a place to keep developing the old app.
- Agents and reviewers use `legacy-final` when they need the old source. They do not restore it onto `v2`.
- The monorepo skeleton ([EVA-6](https://linear.app/evandros-madness/issue/EVA-6/f-03-new-monorepo-skeleton-pnpm-turborepo-strict-ts-one-linter)) starts from this empty tree: `apps/web`, `apps/server`, `packages/protocol`, `packages/core`, `packages/ibt-parser`, `packages/setup-parser`. There is no `apps/relay` until EVA-7 picks the runtime.
- Billing and a commercial iRacing permission stay out of the foundation milestone.
- Two numbers in the budget table are explicitly provisional. Do not treat 20 Hz or 90 days as final.

## References

- [EVA-5](https://linear.app/evandros-madness/issue/EVA-5/f-01-write-rebuild-adr-scope-parity-list-and-what-we-drop) — this record
- Legacy review attached to EVA-5 (`review.md` §4.1 and §5)
- Tag `legacy-final` and frozen branch `main`

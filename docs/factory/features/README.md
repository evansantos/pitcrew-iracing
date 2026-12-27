# Feature map

What a person can do in PitCrew, and whether a proof run shows it working. One file per area. Agents read this before they change something a user can see.

## Run it

```bash
pnpm --filter @pitcrew/proof exec playwright install chromium   # once
pnpm proof                                                      # everything, about a minute
pnpm --filter @pitcrew/proof proof --grep @watch-fuel-plan      # one feature, after a build
```

It needs Docker for a throwaway Postgres, or `PITCREW_TEST_DATABASE_URL`, the same as the server's tests. It builds the server and the web app, starts both on ports 43100 and 43101, and stops only what it started. The ports are fixed, so runs in other worktrees on the same machine wait for their turn. "Nothing was tested" in an error means the run never started, not that PitCrew is broken. `next build` output in `apps/web/.next` ends up pointing at port 43101, so build again before you use `pnpm --filter @pitcrew/web start` yourself.

The evidence is in `apps/proof/evidence/`: `summary.md`, one folder per feature with each screenshot and the page as text, and both logs. In CI the **Proof** workflow puts the summary on the run's page, the text in its log and everything in its `proof-evidence` artifact.

## What is real and what is not

- **Real:** the built server, the built web app, migrations, Postgres, relay pairing, both WebSockets, the lap tracker, the fuel plan and Chromium.
- **Seeded:** the owner, the pairing code and the share code. A signed-in owner makes those, and sign-in needs Clerk keys that a proof run doesn't have. They are written with the server's own record functions.
- **Made up:** the race. `apps/proof/src/relay.ts` drives 20 laps in round numbers so every value on the card can be checked by hand. It says nothing about real iRacing data; that waits on a real capture (EVA-63).

## Rules

1. Every row is a feature a person would recognize, with an ID that never changes.
2. The last column is `Proven`, or `Not proven: ` and the reason. A gap with a reason is fine. A missing row is not.
3. A proof has one tag, its ID here. The run fails if the map and the proofs disagree, if two proofs share an ID, or if a proof was skipped.
4. Work the expected numbers out by hand and write how, in the test. Never paste what the app printed.
5. Look at the screenshots. A passing check can still be a broken page.

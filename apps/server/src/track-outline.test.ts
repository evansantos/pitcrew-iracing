import { readFileSync } from "node:fs";
import { OUTLINE_POINTS, TRACK_OUTLINE_VERSION } from "@pitcrew/core";
import {
  parseWireMessage,
  type RelayRawFrameMessage,
  type SessionInfoMessage,
  type TrackOutlineMessage,
} from "@pitcrew/protocol";
import type { FastifyBaseLogger } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { AppDatabase } from "./db/client.js";
import {
  createUser,
  findTrackOutline,
  saveTrackOutline,
} from "./db/records.js";
import { startTestDatabase } from "./db/test-database.js";
import { OutlineEngine, type OutlineEngineOptions } from "./track-outline.js";

const canonical = JSON.parse(
  readFileSync(
    new URL(
      "../../../packages/protocol/fixtures/canonical.json",
      import.meta.url,
    ),
    "utf8",
  ),
) as { relayRawFrame: RelayRawFrameMessage; sessionInfo: SessionInfoMessage };

type Outline = TrackOutlineMessage & {
  payload: { points: [number, number][] };
};

const SPA = { name: "Spa", id: 163, configName: "Grand Prix" };
/** A circle this long, driven at 50 m/s, takes 40 s. */
const LENGTH = 2000;

function info(track: Partial<SessionInfoMessage["payload"]["track"]> = {}) {
  return {
    ...canonical.sessionInfo,
    payload: {
      ...canonical.sessionInfo.payload,
      track: { ...SPA, lengthMeters: LENGTH, ...track },
    },
  };
}

/** 20 Hz around a circle to the left, starting at 95% of a lap. */
function* lap(startS = 0, laps = 1): Generator<RelayRawFrameMessage> {
  for (let i = 0; i <= (laps + 0.06) * 40 * 20; i += 1) {
    const progress = 0.95 + i / 800;
    yield {
      ...canonical.relayRawFrame,
      seq: i,
      payload: {
        ...canonical.relayRawFrame.payload,
        SessionTime: startS + i / 20,
        SessionTick: i,
        LapDistPct: progress % 1,
        YawNorth: 2 * Math.PI * progress,
        VelocityX: 50,
        VelocityY: 0,
      },
    };
  }
}

const silent = {
  info() {},
  warn() {},
  error() {},
} as unknown as FastifyBaseLogger;

describe("OutlineEngine", () => {
  let db: AppDatabase;
  let close: () => Promise<void> = async () => {};
  let users = 0;

  beforeAll(async () => {
    const test = await startTestDatabase();
    db = test.db;
    close = test.close;
  }, 120_000);

  afterAll(async () => {
    await close();
  });

  async function owner() {
    users += 1;
    return (await createUser(db, `clerk_outline_${users}`)).id;
  }

  function engine(options: Partial<OutlineEngineOptions> = {}) {
    /** Outlines sent, and every message, withdrawals included. */
    const sent: Outline[] = [];
    const all: TrackOutlineMessage[] = [];
    return {
      sent,
      all,
      engine: new OutlineEngine({
        db,
        log: silent,
        publish: (message) => {
          expect(parseWireMessage(message).ok).toBe(true);
          expect(message.seq).toBe(all.length);
          all.push(message);
          const { points } = message.payload;
          if (points !== null) {
            sent.push({ ...message, payload: { ...message.payload, points } });
          }
        },
        ...options,
      }),
    };
  }

  async function waitFor<T>(check: () => Promise<T | null> | T | null) {
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      const value = await check();
      if (value !== null) {
        return value;
      }
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    throw new Error("timed out");
  }

  const key = (ownerUserId: string, configName = SPA.configName) => ({
    ownerUserId,
    trackId: SPA.id,
    configName,
  });

  function driveLap(target: OutlineEngine, ownerUserId: string) {
    for (const frame of lap()) {
      target.accept(ownerUserId, frame);
    }
  }

  it("builds the outline from the first clean lap, sends it once and saves it", async () => {
    const me = await owner();
    const test = engine();
    test.engine.accept(me, info());
    for (const frame of lap(0, 2)) {
      test.engine.accept(me, frame);
    }
    expect(test.sent).toHaveLength(1);
    const { payload, sessionId } = test.sent[0] as Outline;
    expect(sessionId).toBe(canonical.sessionInfo.sessionId);
    expect(payload).toMatchObject({ trackId: 163, configName: "Grand Prix" });
    expect(payload.points).toHaveLength(OUTLINE_POINTS);
    // A left-hand circle of this length, starting north: it lies to the west.
    const [x, y] = payload.points[OUTLINE_POINTS / 2] ?? [0, 0];
    expect(x).toBeCloseTo(-LENGTH / Math.PI, 0);
    expect(Math.abs(y)).toBeLessThan(1);

    const saved = await waitFor(() => findTrackOutline(db, key(me)));
    expect(saved.points).toEqual(payload.points);
  });

  it("sends a saved outline as soon as the track is known", async () => {
    const me = await owner();
    const first = engine();
    first.engine.accept(me, info());
    driveLap(first.engine, me);
    await waitFor(() => findTrackOutline(db, key(me)));

    const later = engine();
    later.engine.accept(me, info());
    await waitFor(() => later.sent[0] ?? null);
    expect(later.sent[0]?.payload).toEqual(first.sent[0]?.payload);
    // It is known, so another lap neither builds nor sends it again.
    driveLap(later.engine, me);
    expect(later.sent).toHaveLength(1);
  });

  it("does not use another driver's outline, another layout's, or an outdated one", async () => {
    const other = await owner();
    const points = Array.from({ length: 100 }, (_, i): [number, number] => [
      i,
      0,
    ]);
    const good = {
      lengthMeters: LENGTH,
      version: TRACK_OUTLINE_VERSION,
      points,
    };
    await saveTrackOutline(db, key(other), good);
    const cases: [Partial<typeof good>, string][] = [
      [{}, "National"],
      [{ version: TRACK_OUTLINE_VERSION + 1 }, SPA.configName],
      [{ lengthMeters: LENGTH * 1.05 }, SPA.configName],
      [{ points: [[0, 0]] }, SPA.configName],
    ];
    for (const [change, configName] of cases) {
      const me = await owner();
      await saveTrackOutline(db, key(me, configName), { ...good, ...change });
      const test = engine();
      test.engine.accept(me, info());
      // Long enough for the lookup, which the last case shows does work.
      await new Promise((resolve) => setTimeout(resolve, 60));
      expect(test.sent, JSON.stringify([change, configName])).toEqual([]);
      // The next clean lap gives a new one, and replaces it.
      driveLap(test.engine, me);
      expect(test.sent).toHaveLength(1);
    }
    const mine = await owner();
    await saveTrackOutline(db, key(mine), good);
    const test = engine();
    test.engine.accept(mine, info());
    await waitFor(() => test.sent[0] ?? null);
  });

  it("starts again on another track, and not on repeated session info", async () => {
    const me = await owner();
    const test = engine();
    test.engine.accept(me, info());
    let i = 0;
    for (const frame of lap()) {
      i += 1;
      if (i % 100 === 0) {
        // A roster change sends the same track again, mid-lap. Its layout can
        // be blank for a moment.
        test.engine.accept(me, info(i === 300 ? { configName: "" } : {}));
      }
      test.engine.accept(me, frame);
    }
    expect(test.sent).toHaveLength(1);
    expect(test.sent[0]?.payload.configName).toBe("Grand Prix");

    test.engine.accept(me, info({ id: 200, name: "Imola", configName: "" }));
    driveLap(test.engine, me);
    expect(test.sent).toHaveLength(2);
    expect(test.sent[1]).toMatchObject({
      payload: { trackId: 200, configName: "" },
    });
  });

  it("keeps the lap when the layout's name comes late", async () => {
    const me = await owner();
    const test = engine();
    test.engine.accept(me, info({ configName: "" }));
    for (const [i, frame] of [...lap()].entries()) {
      if (i === 400) {
        test.engine.accept(me, info());
      }
      test.engine.accept(me, frame);
    }
    expect(test.sent).toHaveLength(1);
    expect(test.sent[0]?.payload.configName).toBe("Grand Prix");
  });

  it("drops a lap in progress when the track changes", async () => {
    const me = await owner();
    const test = engine();
    test.engine.accept(me, info());
    const frames = [...lap()];
    for (const [i, frame] of frames.entries()) {
      if (i === 400) {
        test.engine.accept(me, info({ configName: "National" }));
      }
      test.engine.accept(me, frame);
    }
    expect(test.sent).toEqual([]);
  });

  /** What a viewer has: the last outline, unless it was taken back. */
  function shown(all: TrackOutlineMessage[]) {
    const last = all.at(-1)?.payload;
    return last === undefined || last.points === null ? null : last;
  }

  const LOOKUP_MS = 60;
  const wait = (ms: number) =>
    new Promise<void>((resolve) => {
      setTimeout(resolve, ms);
    });

  describe("a layout whose name is blank", () => {
    const NATIONAL = { configName: "National", lengthMeters: LENGTH * 1.005 };

    /** An engine whose clock runs with the sim, and can be moved on. */
    function visit(options: Partial<OutlineEngineOptions> = {}) {
      let atMs = Date.UTC(2026, 5, 1);
      const test = engine({ now: () => new Date(atMs), ...options });
      return {
        ...test,
        away(ms: number) {
          atMs += ms;
        },
        /** One clean lap. Returns the sim's time after it. */
        drive(me: string, startS = 0, sessionNum = 0): number {
          let timeS = startS;
          for (const frame of lap(startS)) {
            atMs += 50;
            timeS = frame.payload.SessionTime;
            test.engine.accept(me, {
              ...frame,
              payload: { ...frame.payload, SessionNum: sessionNum },
            });
          }
          return timeS;
        },
      };
    }

    it("is not looked up, and its named layout is", async () => {
      const me = await owner();
      const points = Array.from({ length: 100 }, (_, i): [number, number] => [
        i,
        0,
      ]);
      const row = { version: TRACK_OUTLINE_VERSION, points };
      await saveTrackOutline(db, key(me, ""), { ...row, lengthMeters: LENGTH });
      await saveTrackOutline(db, key(me, "National"), {
        ...row,
        lengthMeters: NATIONAL.lengthMeters,
      });
      const test = visit();
      test.engine.accept(me, info({ ...NATIONAL, configName: "" }));
      await wait(LOOKUP_MS);
      expect(shown(test.all)).toBeNull();
      test.engine.accept(me, info(NATIONAL));
      await waitFor(() => shown(test.all));
      expect(shown(test.all)?.configName).toBe("National");
    });

    it("shows its outline for the visit, without saving it", async () => {
      const me = await owner();
      const test = visit();
      test.engine.accept(me, info({ configName: "" }));
      const timeS = test.drive(me);
      expect(shown(test.all)?.configName).toBe("");
      // The race follows practice, on its own clock, and is the same visit.
      test.engine.accept(me, info({ configName: "" }));
      test.drive(me, 5, 1);
      test.drive(me, timeS + 100, 1);
      expect(shown(test.all)?.configName).toBe("");
      expect(test.sent).toHaveLength(1);
      await wait(LOOKUP_MS);
      expect(await findTrackOutline(db, key(me, ""))).toBeNull();
    });

    it("keeps and saves its outline under a name that comes in the same visit", async () => {
      const me = await owner();
      const test = visit();
      test.engine.accept(me, info({ configName: "" }));
      test.drive(me);
      test.engine.accept(me, info());
      expect(shown(test.all)?.configName).toBe("Grand Prix");
      expect(test.sent[1]?.payload.points).toEqual(
        test.sent[0]?.payload.points,
      );
      const saved = await waitFor(() => findTrackOutline(db, key(me)));
      expect(saved.points).toEqual(test.sent[0]?.payload.points);
    });

    it.each<[string, number, number]>([
      ["the relay was silent", 11_000, 500],
      ["the sim's clock started again", 0, 0],
    ])(
      "takes its outline back on another visit, seen because %s",
      async (_why, awayMs, startS) => {
        const me = await owner();
        const test = visit();
        test.engine.accept(me, info({ configName: "" }));
        test.drive(me);
        const first = shown(test.all)?.points;
        expect(first).toBeTruthy();

        test.away(awayMs);
        test.engine.accept(me, info({ ...NATIONAL, configName: "" }));
        test.engine.accept(me, {
          ...canonical.relayRawFrame,
          payload: {
            ...canonical.relayRawFrame.payload,
            SessionNum: 0,
            SessionTime: startS,
          },
        });
        expect(shown(test.all)).toBeNull();
        test.engine.accept(me, info(NATIONAL));
        expect(shown(test.all)).toBeNull();
        // The first visit's lap was saved for neither.
        await wait(LOOKUP_MS);
        expect(await findTrackOutline(db, key(me, "National"))).toBeNull();
        test.drive(me, 1000);
        expect(shown(test.all)?.configName).toBe("National");
      },
    );

    it("is the known layout for a moment, but not on another visit", async () => {
      const me = await owner();
      const test = visit();
      test.engine.accept(me, info());
      const timeS = test.drive(me);
      test.engine.accept(me, info({ configName: "" }));
      test.drive(me, timeS + 1);
      expect(shown(test.all)?.configName).toBe("Grand Prix");

      test.engine.accept(me, info());
      test.away(11_000);
      test.drive(me, timeS + 100);
      expect(shown(test.all)?.configName).toBe("Grand Prix");
      // Named again after the gap, a blank can again be a moment's.
      test.engine.accept(me, info());
      test.engine.accept(me, info({ configName: "" }));
      expect(shown(test.all)?.configName).toBe("Grand Prix");

      test.engine.accept(me, info());
      test.away(11_000);
      test.drive(me, timeS + 200);
      test.engine.accept(me, info({ configName: "" }));
      expect(shown(test.all)).toBeNull();
    });

    it("takes back what a viewer still has from before a server lost track", async () => {
      const test = visit();
      test.engine.accept(await owner(), info({ configName: "" }));
      expect(test.all).toHaveLength(1);
      expect(shown(test.all)).toBeNull();
    });
  });

  it("starts over when the same layout comes with another length", async () => {
    const me = await owner();
    const test = engine();
    test.engine.accept(me, info());
    driveLap(test.engine, me);
    // Rounding makes no difference.
    test.engine.accept(me, info({ lengthMeters: LENGTH * 1.002 }));
    expect(shown(test.all)).toBeTruthy();
    test.engine.accept(me, info({ lengthMeters: LENGTH * 1.03 }));
    expect(shown(test.all)).toBeNull();
    driveLap(test.engine, me);
    expect(shown(test.all)?.lengthMeters).toBe(LENGTH * 1.03);
  });

  it("still draws the map when the database fails", async () => {
    const warned: string[] = [];
    const broken = new Proxy({} as AppDatabase, {
      get() {
        throw new Error("no database");
      },
    });
    const test = engine({
      db: broken,
      log: {
        ...silent,
        warn(_: unknown, message: string) {
          warned.push(message);
        },
      } as unknown as FastifyBaseLogger,
    });
    test.engine.accept("someone", info());
    driveLap(test.engine, "someone");
    expect(test.sent).toHaveLength(1);
    await waitFor(() => (warned.length === 2 ? true : null));
    expect(warned.sort()).toEqual([
      "track outline not loaded",
      "track outline not saved",
    ]);
  });

  it("sends nothing for a relay without heading, or before session info", async () => {
    const me = await owner();
    const test = engine();
    driveLap(test.engine, me);
    test.engine.accept(me, info());
    for (const frame of lap()) {
      const { YawNorth: _, ...payload } = frame.payload;
      test.engine.accept(me, { ...frame, payload });
    }
    expect(test.sent).toEqual([]);
  });

  it("keeps a lap through a short relay drop, then forgets the session", async () => {
    const me = await owner();
    const pending: (() => void)[] = [];
    const test = engine({
      timers: {
        set: (callback) => pending.push(callback),
        clear: () => {
          pending.length = 0;
        },
      },
    });
    test.engine.accept(me, info());
    for (const [i, frame] of [...lap()].entries()) {
      if (i === 300) {
        test.engine.releaseLater(frame.sessionId);
        expect(pending).toHaveLength(1);
      }
      test.engine.accept(me, frame);
      expect(pending).toEqual([]);
    }
    expect(test.sent).toHaveLength(1);
    test.engine.releaseLater(canonical.sessionInfo.sessionId);
    pending[0]?.();
    expect(test.engine.size).toBe(0);
  });
});

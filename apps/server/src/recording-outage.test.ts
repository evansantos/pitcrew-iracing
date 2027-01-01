import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import type { FastifyBaseLogger } from "fastify";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { buildServer, RECORDER_SWEEP_MS } from "./app.js";
import { loadConfig } from "./config.js";
import type { AppDatabase } from "./db/client.js";
import {
  createRelayDevice,
  createSession,
  createUser,
  listLapsForOwner,
  listSessionsForOwner,
} from "./db/records.js";
import { startTestDatabase, type TestDatabase } from "./db/test-database.js";
import type { IngestedMessage } from "./ingest.js";
import { MemoryObjectStore } from "./object-store.js";
import {
  applyRetention,
  HELD_AFTER_RELEASE_MS,
  readRecordingLines,
  recordingPrefix,
  SessionRecorder,
} from "./recording.js";

const fixture = (
  JSON.parse(
    readFileSync(
      new URL(
        "../../../packages/protocol/fixtures/synthetic/SYNTHETIC-race-lap-limited-64.json",
        import.meta.url,
      ),
      "utf8",
    ),
  ) as { message: { payload: Record<string, unknown> } }
).message;

function logger() {
  const lines: string[] = [];
  const at = (level: string) => (_fields: unknown, message: string) => {
    lines.push(`${level} ${message}`);
  };
  const log = {
    error: at("error"),
    warn: at("warn"),
    info: at("info"),
  } as unknown as FastifyBaseLogger;
  return { log, lines };
}

/** A store whose uploads fail while `down`, and that remembers each try. */
class FlakyStore extends MemoryObjectStore {
  down = false;
  /** While set, uploads and reads wait for it and then work. */
  slow: Promise<void> | null = null;
  /** Uncompressed size of each chunk upload tried. */
  readonly tries: number[] = [];

  override async put(
    key: string,
    body: Uint8Array,
    contentType: string,
  ): Promise<void> {
    if (key.includes("/chunks/")) {
      this.tries.push(gunzipSync(body).length);
    }
    if (this.slow !== null) {
      await this.slow;
    }
    if (this.down) {
      throw new Error("503");
    }
    return super.put(key, body, contentType);
  }
}

type Query = "select" | "insert" | "update";

/** A database that refuses the queries named in `down`. */
function flakyDatabase(db: AppDatabase) {
  const down = new Set<Query>();
  const refused = { count: 0 };
  const proxy = new Proxy(db, {
    get(target, property) {
      if (down.has(property as Query)) {
        return () => {
          refused.count += 1;
          throw new Error("connection terminated");
        };
      }
      const value: unknown = Reflect.get(target, property);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  return { db: proxy as AppDatabase, down, refused };
}

const CHUNK = 64 * 1024;

/** What two relays on one server share. */
interface Server {
  recorder: SessionRecorder;
  store: FlakyStore;
  flaky: ReturnType<typeof flakyDatabase>;
  logs: string[];
  clock: { ms: number };
}

describe("recording through an outage", () => {
  let database: TestDatabase;
  let owners = 0;

  beforeAll(async () => {
    database = await startTestDatabase();
  }, 120_000);

  afterAll(async () => {
    await database?.close();
  });

  /** A recorder with a clock the test moves. */
  function newServer(options: {
    chunkBytes?: number;
    bufferMaxBytes?: number;
    heldMaxBytes?: number;
    queueMaxBytes?: number;
    totalMaxBytes?: number;
  }): Server {
    const store = new FlakyStore();
    const flaky = flakyDatabase(database.db);
    const { log, lines: logs } = logger();
    const clock = { ms: Date.parse("2026-06-01T12:00:00.000Z") };
    const recorder = new SessionRecorder(
      flaky.db,
      store,
      log,
      options.chunkBytes ?? CHUNK,
      undefined,
      () => new Date(clock.ms),
      undefined,
      options.bufferMaxBytes,
      options.heldMaxBytes,
      options.queueMaxBytes,
      options.totalMaxBytes,
    );
    return { recorder, store, flaky, logs, clock };
  }

  /** One relay socket. `beside` puts it on that relay's server and owner. */
  async function rig(
    options: {
      server?: Server;
      beside?: { server: Server; ownerId: string };
      firstTick?: number;
      chunkBytes?: number;
      bufferMaxBytes?: number;
      heldMaxBytes?: number;
      queueMaxBytes?: number;
      totalMaxBytes?: number;
      startedAt?: Date;
    } = {},
  ) {
    owners += 1;
    const owner =
      options.beside === undefined
        ? await createUser(database.db, `clerk_outage_${owners}`)
        : { id: options.beside.ownerId };
    const device = await createRelayDevice(database.db, owner.id, "rig");
    const session = await createSession(database.db, {
      ownerUserId: owner.id,
      relayDeviceId: device.id,
      trackName: "Spa",
      carName: "GT3",
      sessionType: "race",
      startedAt: options.startedAt ?? new Date("2026-06-01T12:00:00.000Z"),
      recordingObjectKey: null,
    });
    const server =
      options.beside?.server ?? options.server ?? newServer(options);
    const { recorder, store, clock } = server;
    let tick = (options.firstTick ?? 1) - 1;
    const firstTicks = new Map<number, number>();
    const send = (type: string, payload: unknown) => {
      recorder.accept({
        ownerUserId: owner.id,
        deviceId: device.id,
        sessionId: session.id,
        message: {
          version: 1,
          type,
          streamId: "relay-stream",
          sessionId: session.id,
          seq: tick,
          sentAt: "2026-06-01T12:00:00.000Z",
          payload,
        },
        receivedAt: 0,
      } as unknown as IngestedMessage);
    };
    return {
      ...server,
      server,
      ownerId: owner.id,
      sessionId: session.id,
      info(trackId: number, name = `Track ${trackId}`, driver = "Ada") {
        firstTicks.set(trackId, tick + 1);
        send("session.info", {
          track: {
            name,
            configName: null,
            id: trackId,
            lengthMeters: 7000,
          },
          session: {
            num: 0,
            type: "race",
            name: "Race",
            laps: 20,
            timeSeconds: null,
          },
          player: {
            carIdx: 1,
            carNumber: "7",
            carScreenName: "GT3",
            displayName: driver,
          },
          drivers: [],
        });
      },
      /** Sends one frame and does not wait for it. */
      push(lap: number, lastLap = -1, sessionNum = 0) {
        tick += 1;
        send("relay.raw_frame", {
          ...fixture.payload,
          SessionNum: sessionNum,
          SessionTick: tick,
          SessionTime: tick / 20,
          Lap: lap,
          LapLastLapTime: lastLap,
        });
        clock.ms += 50;
      },
      /** Sends one frame and moves the clock by a 20 Hz step. */
      async frame(lap: number, lastLap = -1) {
        this.push(lap, lastLap);
        await recorder.settled();
      },
      lastTick: () => tick,
      /** The first tick sent after this track's session.info. */
      tickOf: (trackId: number) => firstTicks.get(trackId),
      /** Drivers' names in the stored session.info lines, by recording. */
      async names(recordingId: string) {
        const lines = await readRecordingLines(
          store,
          recordingPrefix(owner.id, recordingId),
        );
        return lines
          .map((line) => JSON.parse(line))
          .filter((line) => line.type === "session.info")
          .map((line) => line.payload.player.displayName as string);
      },
      /** Stored frame ticks by recording, oldest recording first. */
      async ticks() {
        const rows = await listSessionsForOwner(database.db, owner.id);
        const recordings = [];
        for (const row of rows) {
          const lines = await readRecordingLines(
            store,
            recordingPrefix(owner.id, row.id),
          );
          recordings.push({
            track: row.iracingSessionKey?.split(":")[0] ?? null,
            ended: row.endedAt !== null,
            ticks: lines
              .map((line) => JSON.parse(line))
              .filter((line) => line.type === "relay.raw_frame")
              .map((line) => line.payload.SessionTick as number),
          });
        }
        return recordings.sort((a, b) => (a.ticks[0] ?? 0) - (b.ticks[0] ?? 0));
      },
      async laps() {
        const rows = await listLapsForOwner(database.db, owner.id, session.id);
        return rows
          .map((row): [number, number] => [row.lapNumber, row.lapTimeSeconds])
          .sort((a, b) => a[0] - b[0]);
      },
    };
  }

  const range = (from: number, to: number) =>
    Array.from({ length: to - from + 1 }, (_, index) => from + index);

  it("bounds the work of a minute without storage and then stores every frame", async () => {
    const r = await rig();
    r.info(1);
    await r.frame(1);
    r.store.down = true;
    for (let i = 2; i <= 1200; i += 1) {
      await r.frame(1);
    }
    // Two tries at once, then after 0.5, 1, 2, 4, 8, 15, 15 and 15 seconds.
    expect(r.store.tries.length).toBeGreaterThan(5);
    expect(r.store.tries.length).toBeLessThanOrEqual(10);
    // A try holds one chunk, not the whole backlog.
    const frameBytes = Buffer.byteLength(JSON.stringify(fixture)) + 200;
    expect(Math.max(...r.store.tries)).toBeLessThan(CHUNK + frameBytes);

    r.store.down = false;
    for (let i = 1201; i <= 1600; i += 1) {
      await r.frame(1);
    }
    // The backlog went out with the frames: at most one chunk is still open.
    const stored = (await r.ticks())[0]?.ticks.length ?? 0;
    expect((1600 - stored) * 2000).toBeLessThan(CHUNK + frameBytes);
    await r.recorder.flushAll();
    expect((await r.ticks()).map((recording) => recording.ticks)).toEqual([
      range(1, 1600),
    ]);
    expect(r.logs).toEqual([
      "error recording upload failed",
      "info recording upload recovered",
    ]);
  });

  it("writes on release without waiting for the next retry", async () => {
    const r = await rig({ chunkBytes: 1 });
    r.info(1);
    r.store.down = true;
    for (let i = 0; i < 5; i += 1) {
      await r.frame(1);
    }
    const tries = r.store.tries.length;
    r.store.down = false;
    r.recorder.release(r.ownerId, r.sessionId);
    await r.recorder.settled();
    expect(r.store.tries.length).toBeGreaterThan(tries);
    expect((await r.ticks())[0]?.ticks).toEqual(range(1, 5));
    expect(r.recorder.bufferCount()).toBe(0);
  });

  it("stops at the buffer cap with one warning and records on after it", async () => {
    const size = Buffer.byteLength(
      JSON.stringify({ ...fixture, streamId: "relay-stream" }),
    );
    const r = await rig({ chunkBytes: size * 2, bufferMaxBytes: size * 10 });
    r.info(1);
    r.store.down = true;
    for (let i = 0; i < 100; i += 1) {
      await r.frame(1);
    }
    r.store.down = false;
    r.clock.ms += 60_000;
    for (let i = 0; i < 100; i += 1) {
      await r.frame(1);
    }
    await r.recorder.flushAll();
    const ticks = (await r.ticks())[0]?.ticks ?? [];
    const kept = ticks.filter((tick) => tick <= 100);
    expect(kept.length).toBeGreaterThan(5);
    expect(kept).toEqual(range(1, kept.length));
    expect(ticks.slice(-90)).toEqual(range(111, 200));
    expect(r.logs.filter((line) => line.startsWith("warn"))).toEqual([
      "warn recording buffer full, dropping frames",
    ]);
  });

  it("writes the lap rows while uploads fail", async () => {
    const r = await rig({ chunkBytes: 5000 });
    r.info(1);
    for (let lap = 1; lap <= 6; lap += 1) {
      for (let i = 0; i < 20; i += 1) {
        // From the middle of lap 2 to the middle of lap 4.
        const at = (lap - 1) * 20 + i;
        r.store.down = at >= 30 && at < 70;
        await r.frame(lap, lap === 1 ? -1 : 88 + lap);
      }
      if (lap === 3) {
        expect(await r.laps()).toEqual([
          [2, 90],
          [3, 91],
        ]);
      }
    }
    expect(await r.laps()).toEqual([
      [2, 90],
      [3, 91],
      [4, 92],
      [5, 93],
      [6, 94],
    ]);
  });

  it("writes a lap row later when the database refuses it", async () => {
    const r = await rig();
    r.info(1);
    await r.frame(1);
    await r.frame(2, 90);
    r.flaky.down.add("insert");
    for (let i = 0; i < 200; i += 1) {
      await r.frame(3, 91);
    }
    // Ten seconds: at once, on the next frame, after 0.5, 1, 2 and 4 seconds.
    expect(r.flaky.refused.count).toBe(6);
    r.flaky.down.clear();
    expect(await r.laps()).toEqual([[2, 90]]);
    for (let i = 0; i < 200; i += 1) {
      await r.frame(3, 91);
    }
    await r.frame(4, 92);
    expect(await r.laps()).toEqual([
      [2, 90],
      [3, 91],
      [4, 92],
    ]);
    expect(r.logs).toEqual([
      "error recording lap row failed",
      "info recording lap rows recovered",
    ]);
  });

  it("holds the race until its session.info gets through", async () => {
    const r = await rig();
    r.info(1);
    await r.frame(5);
    await r.frame(5);
    r.flaky.down.add("select");
    r.info(2);
    // Three minutes, longer than the megabyte kept for a relay with no
    // session.info at all.
    for (let i = 0; i < 3600; i += 1) {
      await r.frame(1);
    }
    // At once, on the next frame, after 0.5, 1, 2, 4 and 8 seconds, and then
    // every 15 seconds: at most 20 tries in three minutes.
    expect(r.flaky.refused.count).toBeLessThanOrEqual(20);
    r.flaky.down.clear();
    for (let i = 0; i < 301; i += 1) {
      await r.frame(1);
    }
    await r.recorder.flushAll();
    expect(await r.ticks()).toEqual([
      { track: "1", ended: true, ticks: [1, 2] },
      { track: "2", ended: false, ticks: range(3, 3903) },
    ]);
    expect(r.logs).toEqual([
      "error recording failed",
      "info recording resumed",
    ]);
  }, 60_000);

  /** JSON the recorder keeps in memory, wherever it waits. */
  const waiting = (recorder: SessionRecorder) =>
    (recorder as unknown as { waitingBytes(): number }).waitingBytes();

  function gate() {
    let open = () => {};
    const closed = new Promise<void>((resolve) => {
      open = resolve;
    });
    return { closed, open: () => open() };
  }

  /** Lets everything run that does not wait for the gate. */
  const breathe = () => new Promise((resolve) => setTimeout(resolve, 50));

  it("bounds what waits for a store that is slow but works", async () => {
    const limit = 200_000;
    const r = await rig({ queueMaxBytes: limit });
    r.info(1);
    await r.frame(1);
    const { closed, open } = gate();
    r.store.slow = closed;
    let most = 0;
    for (let i = 0; i < 2000; i += 1) {
      r.push(1);
      // The upload is on its way before the queue fills up.
      if (i % 100 === 0 || (i < 40 && i % 5 === 0)) {
        await breathe();
      }
      most = Math.max(most, waiting(r.recorder));
    }
    // The queue, and the chunk being written with the line that made it due.
    expect(most).toBeLessThan(limit + CHUNK + 10_000);
    r.store.slow = null;
    open();
    await r.recorder.settled();
    expect(waiting(r.recorder)).toBeLessThan(CHUNK);
    // It goes on as before, with the hole where the frames were dropped.
    await r.frame(1);
    await r.recorder.flushAll();
    const [recording, ...others] = await r.ticks();
    expect(others).toEqual([]);
    const kept = (recording?.ticks.length ?? 0) - 1;
    expect(kept).toBeGreaterThan(20);
    expect(recording?.ticks).toEqual([...range(1, kept), 2002]);
    expect(r.logs).toEqual([
      "warn recording queue full, dropping frames",
      "warn recording has a gap, messages were dropped",
    ]);
  }, 30_000);

  it("shares one limit among all relays", async () => {
    const limit = 300_000;
    const first = await rig({ totalMaxBytes: limit });
    const second = await rig({ server: first.server, firstTick: 5000 });
    first.info(1);
    second.info(2);
    await first.recorder.settled();
    const { closed, open } = gate();
    first.store.slow = closed;
    for (let i = 0; i < 500; i += 1) {
      first.push(1);
      second.push(1);
      if (i % 100 === 0) {
        await breathe();
      }
      expect(waiting(first.recorder)).toBeLessThan(limit + 20_000);
    }
    first.store.slow = null;
    open();
    await first.recorder.settled();
    await second.frame(1);
    expect((await second.ticks())[0]?.track).toBe("2");
  }, 30_000);

  it.each([
    ["database", "queued behind it"],
    ["store", "in the buffer"],
  ])(
    "bounds roster updates while the %s is down, %s",
    async (part) => {
      const limit = 40_000;
      const r = await rig({ heldMaxBytes: limit, bufferMaxBytes: limit });
      if (part === "database") {
        r.flaky.down.add("select");
        r.info(1);
      } else {
        r.info(1);
        await r.frame(1);
        r.store.down = true;
      }
      for (let i = 0; i < 60; i += 1) {
        await r.frame(1);
      }
      for (let i = 0; i < 400; i += 1) {
        r.info(1, "Track 1", `Driver ${i}`);
        await r.recorder.settled();
        expect(waiting(r.recorder)).toBeLessThan(limit + 2000);
      }
      r.flaky.down.clear();
      r.store.down = false;
      r.clock.ms += 60_000;
      await r.frame(1);
      await r.recorder.flushAll();
      const recordings = await r.ticks();
      expect(recordings.map(({ track }) => track)).toEqual(["1"]);
      const names = await r.names(r.sessionId);
      expect(names.at(-1)).toBe("Driver 399");
    },
    30_000,
  );

  it.each([
    [{ queueMaxBytes: 30_000 }, "slow"],
    [{ heldMaxBytes: 30_000 }, "down"],
  ] as const)(
    "stops at more events than it can keep, and mixes none (%j)",
    async (options, how) => {
      const r = await rig(options);
      r.info(1);
      await r.frame(3);
      const { closed, open } = gate();
      if (how === "slow") {
        // The next frame is due for upload, and everything waits behind it.
        r.store.slow = closed;
        for (let i = 0; i < 40; i += 1) {
          r.push(3);
        }
      } else {
        r.flaky.down.add("select");
      }
      let most = 0;
      for (let track = 2; track < 300; track += 1) {
        r.info(track);
        r.push(3);
        if (how === "down") {
          await r.recorder.settled();
        }
        most = Math.max(most, waiting(r.recorder));
      }
      expect(most).toBeLessThan(CHUNK + 60_000);
      // The first event again, though not the same evening's.
      r.info(1);
      r.push(3);
      const lastTick = r.lastTick();
      open();
      r.store.slow = null;
      r.flaky.down.clear();
      r.clock.ms += 60_000;
      await r.recorder.settled();
      // Nobody knows whose frames these are, until the next session.info.
      await r.frame(3);
      await r.frame(3);
      r.info(500);
      const next = lastTick + 3;
      await r.frame(3);
      await r.recorder.flushAll();

      const recordings = await r.ticks();
      const known = recordings.find(({ track }) => track === "500");
      expect(known).toEqual({ track: "500", ended: false, ticks: [next] });
      const all = recordings.flatMap(({ ticks }) => ticks);
      expect(all).not.toContain(lastTick);
      expect(all).not.toContain(lastTick + 1);
      expect(all).not.toContain(lastTick + 2);
      // Every other event has ended, with only its own frames.
      expect(
        recordings.filter(({ ended }) => !ended).map(({ track }) => track),
      ).toEqual(["500"]);
      for (const { track, ticks } of recordings) {
        const own = Number(track);
        if (own > 1 && own < 300 && ticks.length > 0) {
          expect(ticks, `track ${track}`).toEqual([r.tickOf(own)]);
        }
      }
      expect(r.logs).toContain(
        "error recording stopped until the next session.info, queue full",
      );
    },
    30_000,
  );

  it("opens a new recording for an event it knew before it lost count", async () => {
    const r = await rig({ heldMaxBytes: 1 });
    r.flaky.down.add("select");
    for (let track = 1; track < 60; track += 1) {
      r.info(track);
    }
    await r.recorder.settled();
    r.flaky.down.clear();
    r.clock.ms += 60_000;
    await r.frame(3);
    const known = Math.max(
      ...(await r.ticks()).map((row) => Number(row.track)),
    );
    expect(known).toBeLessThan(59);
    // The last event it knew, driven again after others it never saw.
    r.info(known);
    await r.frame(3);
    await r.recorder.flushAll();
    const rows = (await r.ticks()).filter((row) => row.track === `${known}`);
    expect(rows).toHaveLength(2);
    expect(rows).toContainEqual({ track: `${known}`, ended: true, ticks: [] });
    expect(rows).toContainEqual({
      track: `${known}`,
      ended: false,
      ticks: [2],
    });
  });

  it("keeps frames of an event it knows nothing of out of every recording", async () => {
    const limit = 40_000;
    const r = await rig({ heldMaxBytes: limit });
    r.info(1);
    await r.frame(3);
    // Session 5 never gets a session.info, and the limit still holds.
    for (let i = 0; i < 100; i += 1) {
      r.push(3, -1, 5);
      await r.recorder.settled();
      expect(waiting(r.recorder)).toBeLessThan(limit + 10_000);
    }
    // Session 0 is known, and goes on where it was.
    await r.frame(3);
    r.info(2);
    await r.frame(3);
    await r.recorder.flushAll();
    expect(await r.ticks()).toEqual([
      { track: "1", ended: true, ticks: [1, 102] },
      { track: "2", ended: false, ticks: [103] },
    ]);
    expect(r.logs).toContain(
      "warn recording frames dropped, their session.info never came",
    );
  });

  it("does not save them under the last event at shutdown either", async () => {
    const r = await rig();
    r.info(1);
    await r.frame(3);
    r.push(3, -1, 5);
    await r.recorder.settled();
    await expect(r.recorder.flushAll()).rejects.toThrow();
    expect(await r.ticks()).toEqual([{ track: "1", ended: false, ticks: [1] }]);
  });

  it("drops frames past the hold limit but keeps every session.info", async () => {
    const r = await rig({ heldMaxBytes: 20_000 });
    r.flaky.down.add("select");
    r.info(1);
    for (let i = 0; i < 100; i += 1) {
      await r.frame(1);
    }
    r.info(2);
    await r.recorder.settled();
    r.flaky.down.clear();
    r.recorder.release(r.ownerId, r.sessionId);
    await r.recorder.settled();
    const [first, ...rest] = await r.ticks();
    expect(first?.track === "1" || rest[0]?.track === "1").toBe(true);
    const spa = [first, ...rest].find((recording) => recording?.track === "1");
    expect(spa?.ticks.length).toBeGreaterThan(3);
    expect(spa?.ticks.length).toBeLessThan(100);
    expect(spa?.ticks).toEqual(range(1, spa?.ticks.length ?? 0));
    expect([first, ...rest].map((recording) => recording?.track)).toContain(
      "2",
    );
    expect(r.logs.filter((line) => line.startsWith("warn"))).toEqual([
      "warn recording queue full, dropping frames",
      "warn recording has a gap, messages were dropped",
    ]);
  });

  it("still ends the recording it left when that step failed", async () => {
    const r = await rig();
    r.info(1);
    await r.frame(1);
    r.info(2);
    await r.frame(1);
    // The switch to the third event works, and the next query fails.
    r.recorder.onMapped = () => r.flaky.down.add("select");
    r.info(3);
    await r.recorder.settled();
    expect(r.flaky.refused.count).toBe(1);
    r.recorder.onMapped = null;
    r.flaky.down.clear();
    await r.frame(1);
    await r.recorder.flushAll();
    expect(await r.ticks()).toEqual([
      { track: "1", ended: true, ticks: [1] },
      { track: "2", ended: true, ticks: [2] },
      { track: "3", ended: false, ticks: [3] },
    ]);
  });

  it("opens the new recording after a lap restart that failed halfway", async () => {
    const r = await rig();
    r.info(1);
    for (const lap of [4, 5, 6]) {
      await r.frame(lap);
    }
    // The old recording ends, and the new row cannot be created.
    r.flaky.down.add("insert");
    await r.frame(1);
    r.flaky.down.clear();
    await r.frame(1);
    await r.frame(1);
    await r.recorder.flushAll();
    expect(await r.ticks()).toEqual([
      { track: "1", ended: true, ticks: [1, 2, 3] },
      { track: "1", ended: false, ticks: [4, 5, 6] },
    ]);
  });

  it("stores frames that waited for session.info once and in order", async () => {
    const r = await rig({ chunkBytes: 8000 });
    for (let i = 0; i < 20; i += 1) {
      await r.frame(1);
    }
    // One upload fails while the waiting frames are written.
    r.store.down = true;
    r.info(1);
    await r.recorder.settled();
    r.store.down = false;
    for (let i = 0; i < 20; i += 1) {
      await r.frame(1);
    }
    r.info(1);
    await r.recorder.flushAll();
    expect((await r.ticks()).map((recording) => recording.ticks)).toEqual([
      range(1, 40),
    ]);
  });

  it("goes on from the waiting frame that failed", async () => {
    const r = await rig();
    // The lap count restarts among the waiting frames, so writing them opens
    // a second recording, and that insert is refused.
    for (const lap of [5, 6, 7, 1, 1]) {
      await r.frame(lap);
    }
    r.flaky.down.add("insert");
    r.info(1);
    await r.recorder.settled();
    expect(r.flaky.refused.count).toBeGreaterThan(0);
    r.flaky.down.clear();
    await r.frame(1);
    await r.recorder.flushAll();
    expect(await r.ticks()).toEqual([
      { track: "1", ended: true, ticks: [1, 2, 3] },
      { track: "1", ended: false, ticks: [4, 5, 6] },
    ]);
  });

  it("saves every other recording at shutdown when one fails or hangs", async () => {
    const failing = await rig();
    const { server } = failing;
    const hanging = await rig({ server });
    const refusedOnce = await rig({ server });
    const healthy = await rig({ server });
    for (const r of [failing, hanging, refusedOnce, healthy]) {
      r.info(1);
      await r.frame(1);
    }
    const put = server.store.put.bind(server.store);
    let refusals = 1;
    let letGo = () => {};
    const hung = new Promise<void>((resolve) => {
      letGo = resolve;
    });
    server.store.put = async (key, body, type) => {
      if (key.startsWith(hanging.ownerId)) {
        await hung;
      }
      if (
        key.startsWith(failing.ownerId) ||
        (key.startsWith(refusedOnce.ownerId) && refusals-- > 0)
      ) {
        throw new Error("503");
      }
      return put(key, body, type);
    };
    const flushed = server.recorder.flushAll().then(
      () => "saved",
      (error: Error) => error.message,
    );
    // While one upload hangs, the other two are already saved.
    const saved = async () =>
      (await healthy.ticks())[0]?.ticks.length === 1 &&
      (await refusedOnce.ticks())[0]?.ticks.length === 1;
    for (let i = 0; i < 200 && !(await saved()); i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    expect(await saved()).toBe(true);
    expect((await hanging.ticks())[0]?.ticks).toEqual([]);
    letGo();
    expect(await flushed).toBe("1 recordings were not saved completely");
    expect((await hanging.ticks())[0]?.ticks).toEqual([1]);
    expect(server.logs).toContain("error recording not saved");
  });

  it("leaves a recording a relay is writing to out of retention", async () => {
    const old = new Date("2026-04-01T12:00:00.000Z");
    const live = await rig({ startedAt: old, chunkBytes: 1 });
    const { server } = live;
    const gone = await rig({ startedAt: old, server });
    for (const r of [live, gone]) {
      r.info(1);
      await r.frame(1);
    }
    gone.recorder.release(gone.ownerId, gone.sessionId);
    await gone.recorder.settled();
    const now = new Date("2026-06-01T12:00:00.000Z");
    await applyRetention(database.db, server.store, 30, now, (id) =>
      server.recorder.isRecording(id),
    );
    expect(await live.ticks()).toMatchObject([{ ended: false, ticks: [1] }]);
    expect(await gone.ticks()).toMatchObject([{ ended: true, ticks: [] }]);
  });

  it("needs no database for a session.info that changes only the roster", async () => {
    const r = await rig();
    r.info(1);
    await r.frame(1);
    r.flaky.down.add("select").add("insert").add("update");
    r.info(1);
    for (let i = 0; i < 49; i += 1) {
      await r.frame(1);
    }
    r.recorder.release(r.ownerId, r.sessionId);
    await r.recorder.settled();
    expect(r.flaky.refused.count).toBe(0);
    expect(await r.ticks()).toEqual([
      { track: "1", ended: false, ticks: range(1, 50) },
    ]);
    const lines = await readRecordingLines(
      r.store,
      recordingPrefix(r.ownerId, r.sessionId),
    );
    const types = lines.map((line) => JSON.parse(line).type);
    // Before frame 1, and between frames 1 and 2.
    expect(types.indexOf("session.info")).toBe(0);
    expect(types.lastIndexOf("session.info")).toBe(2);
    expect(r.logs).toEqual([]);
  });

  it("goes on without a session.info the database never takes", async () => {
    const r = await rig();
    r.info(1);
    await r.frame(1);
    // Postgres refuses a NUL in text with 22021.
    r.info(2, "Spa\u0000");
    for (let i = 0; i < 40; i += 1) {
      await r.frame(1);
    }
    r.info(2);
    for (let i = 0; i < 5; i += 1) {
      await r.frame(1);
    }
    await r.recorder.flushAll();
    expect(await r.ticks()).toEqual([
      { track: "1", ended: true, ticks: [1] },
      { track: "2", ended: false, ticks: range(2, 46) },
    ]);
    expect(r.logs).toEqual(["error recording session.info refused, skipped"]);
  });

  it("stores no frame of a refused session under another one", async () => {
    const r = await rig();
    r.info(1);
    await r.frame(1);
    r.info(2, "Spa\u0000");
    await r.frame(1);
    await r.frame(1);
    r.info(3);
    await r.frame(1);
    r.info(4, "Spa\u0000");
    await r.frame(1);
    await expect(r.recorder.flushAll()).rejects.toThrow(
      "1 recordings were not saved completely",
    );
    expect(await r.ticks()).toEqual([
      { track: "1", ended: true, ticks: [1] },
      { track: "3", ended: false, ticks: [4] },
    ]);
    expect(r.logs).toContain(
      "error recording frames lost, session.info refused",
    );
  });

  it("stores held messages after the relay has left", async () => {
    const r = await rig();
    r.info(1);
    await r.frame(1);
    r.flaky.down.add("select");
    r.info(2);
    for (let i = 0; i < 3; i += 1) {
      await r.frame(1);
    }
    r.recorder.release(r.ownerId, r.sessionId);
    await r.recorder.settled();
    r.clock.ms += HELD_AFTER_RELEASE_MS - 1;
    await r.recorder.sweep();
    r.flaky.down.clear();
    r.clock.ms += 60_000;
    await r.recorder.sweep();
    expect(await r.ticks()).toEqual([
      { track: "1", ended: true, ticks: [1] },
      { track: "2", ended: false, ticks: [2, 3, 4] },
    ]);
    expect(r.recorder.socketCount()).toBe(0);
    expect(r.recorder.bufferCount()).toBe(0);
  });

  it("puts a relay that comes back behind its held messages", async () => {
    const r = await rig();
    r.info(1);
    await r.frame(1);
    r.flaky.down.add("select");
    r.info(2);
    await r.frame(1);
    r.recorder.release(r.ownerId, r.sessionId);
    // The new connection sends a frame first. It waits for its session.info,
    // as after any reconnect, and is not taken for the second event's.
    await r.frame(1);
    r.info(3);
    await r.frame(1);
    // The relay is back, so its messages have no time limit.
    r.clock.ms += HELD_AFTER_RELEASE_MS * 2;
    await r.recorder.sweep();
    r.flaky.down.clear();
    r.clock.ms += 60_000;
    await r.recorder.sweep();
    await r.frame(1);
    await r.recorder.flushAll();
    expect(await r.ticks()).toEqual([
      { track: "1", ended: true, ticks: [1] },
      { track: "2", ended: false, ticks: [2] },
      { track: "3", ended: false, ticks: [3, 4, 5] },
    ]);
  });

  it("stores held messages of a relay that left at shutdown", async () => {
    const r = await rig();
    r.flaky.down.add("select");
    r.info(1);
    await r.frame(1);
    r.recorder.release(r.ownerId, r.sessionId);
    await r.recorder.settled();
    // Still refused: logged, and the shutdown goes on.
    await r.recorder.flushAll();
    expect(r.logs.at(-1)).toBe("error recording not saved");
    r.flaky.down.clear();
    await r.recorder.flushAll();
    expect(await r.ticks()).toEqual([{ track: "1", ended: false, ticks: [1] }]);
  });

  it("gives up held messages ten minutes after the relay left", async () => {
    const r = await rig();
    r.info(1);
    await r.frame(1);
    r.flaky.down.add("select");
    r.info(2);
    await r.frame(1);
    r.recorder.release(r.ownerId, r.sessionId);
    await r.recorder.settled();
    // What needs only the store is not kept waiting.
    expect((await r.ticks()).map(({ ticks }) => ticks)).toEqual([[1]]);
    r.clock.ms += 10 * 60 * 1000;
    await r.recorder.sweep();
    expect(r.logs.at(-1)).toBe("error recording frames lost, never accepted");
    expect(r.recorder.socketCount()).toBe(0);
    expect(r.recorder.bufferCount()).toBe(0);
    r.flaky.down.clear();
    await r.recorder.flushAll();
    expect((await r.ticks()).map(({ ticks }) => ticks)).toEqual([[1]]);
  });

  it("writes a recording left during a storage outage once storage is back", async () => {
    const r = await rig();
    r.info(1);
    r.store.down = true;
    for (let i = 0; i < 50; i += 1) {
      await r.frame(1);
    }
    r.info(2);
    await r.frame(1);
    await r.recorder.sweep();
    expect(r.recorder.bufferCount()).toBe(2);
    r.store.down = false;
    await r.recorder.sweep();
    // The open recording keeps its chunk until that is full.
    expect((await r.ticks()).map(({ ticks }) => ticks)).toEqual(
      expect.arrayContaining([range(1, 50), []]),
    );
    expect(r.recorder.bufferCount()).toBe(1);
  });

  it("keeps a second relay's race through a lap restart that failed halfway", async () => {
    const a = await rig();
    const b = await rig({ beside: a, firstTick: 101 });
    a.info(1);
    b.info(1);
    await a.frame(10);
    await b.frame(10);
    // The old recording ends, and the new row cannot be created.
    a.flaky.down.add("insert");
    await a.frame(1);
    a.flaky.down.clear();
    await b.frame(1);
    await b.frame(1);
    await a.frame(1);
    a.info(2);
    b.info(2);
    await b.frame(1);
    await a.recorder.flushAll();
    // The second relay's own row stays empty: it joined the first one's.
    const recordings = (await a.ticks())
      .filter(({ ticks }) => ticks.length > 0)
      .map(({ track, ticks }) => ({
        track,
        ticks: ticks.sort((x, y) => x - y),
      }));
    expect(recordings).toHaveLength(3);
    expect(recordings).toEqual(
      expect.arrayContaining([
        { track: "1", ticks: [1, 101] },
        { track: "1", ticks: [2, 3, 102, 103] },
        { track: "2", ticks: [104] },
      ]),
    );
  });

  it("sweeps on a timer that stops with the server", async () => {
    const sweep = vi
      .spyOn(SessionRecorder.prototype, "sweep")
      .mockResolvedValue();
    const start = vi.spyOn(globalThis, "setInterval");
    const stop = vi.spyOn(globalThis, "clearInterval");
    try {
      const app = await buildServer(
        loadConfig({
          NODE_ENV: "test",
          LOG_LEVEL: "silent",
          DATABASE_URL: "postgresql://unused:unused@127.0.0.1:9/unused",
        }),
        { database: database.db, objectStore: new MemoryObjectStore() },
      );
      expect(RECORDER_SWEEP_MS).toBe(30_000);
      const at = start.mock.calls.findIndex(([, ms]) => ms === 30_000);
      const timer = start.mock.results[at]?.value as NodeJS.Timeout;
      expect(timer.hasRef()).toBe(false);
      start.mock.calls[at]?.[0]();
      expect(sweep).toHaveBeenCalledTimes(1);
      await app.close();
      expect(stop).toHaveBeenCalledWith(timer);
    } finally {
      vi.restoreAllMocks();
    }
  });
});

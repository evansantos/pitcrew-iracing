import { readFileSync } from "node:fs";
import type { FastifyBaseLogger } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createRelayDevice,
  createSession,
  createUser,
  listLapsForOwner,
} from "./db/records.js";
import { startTestDatabase, type TestDatabase } from "./db/test-database.js";
import type { IngestedMessage } from "./ingest.js";
import { MemoryObjectStore } from "./object-store.js";
import { emptyLapRowState, nextLapRow, SessionRecorder } from "./recording.js";

const silentLog = {
  error() {},
  info() {},
  warn() {},
} as unknown as FastifyBaseLogger;

/** A lap the car drove. `posted` is what iRacing says about it, if anything. */
interface DrivenLap {
  seconds: number;
  posted: number | null;
}

interface Frame {
  Lap: number;
  LapLastLapTime: number;
  SessionTime: number;
}

const HZ = 20;

function timed(...seconds: number[]): DrivenLap[] {
  return seconds.map((value) => ({ seconds: value, posted: value }));
}

/**
 * What a car sends at 20 Hz: `Lap` rises on the first frame after each line,
 * and `LapLastLapTime` follows `lag` frames later. Lap 1 starts at time 0 and
 * the last lap is followed by ten more seconds.
 */
function drive(laps: readonly DrivenLap[], lag: number): Frame[] {
  const lines: Array<{ frame: number; posted: number | null }> = [];
  let end = 0;
  for (const lap of laps) {
    end += lap.seconds;
    lines.push({ frame: Math.ceil(end * HZ), posted: lap.posted });
  }
  const frames: Frame[] = [];
  for (let frame = 0; frame <= (end + 10) * HZ; frame += 1) {
    let value = -1;
    for (const line of lines) {
      if (line.posted !== null && frame >= line.frame + lag) {
        value = line.posted;
      }
    }
    frames.push({
      Lap: 1 + lines.filter((line) => frame >= line.frame).length,
      LapLastLapTime: value,
      SessionTime: 1000 + frame / HZ,
    });
  }
  return frames;
}

function rowsOf(frames: readonly Frame[]): Array<[number, number]> {
  let state = emptyLapRowState();
  const rows: Array<[number, number]> = [];
  for (const frame of frames) {
    const next = nextLapRow(state, frame);
    state = next.state;
    if (next.row !== null) {
      rows.push([next.row.lapNumber, next.row.lapTimeSeconds]);
    }
  }
  return rows;
}

const LAGS = [0, 1, 10, 30];

describe("lap times that follow the line", () => {
  it.each(LAGS)("gives each lap its own time, %i frames late", (lag) => {
    expect(rowsOf(drive(timed(27.359, 24.17, 26.273, 23.149), lag))).toEqual([
      [2, 27.359],
      [3, 24.17],
      [4, 26.273],
      [5, 23.149],
    ]);
  });

  it.each(LAGS)("keeps two equal lap times, %i frames late", (lag) => {
    expect(rowsOf(drive(timed(27.359, 24.17, 24.17, 23.149), lag))).toEqual([
      [2, 27.359],
      [3, 24.17],
      [4, 24.17],
      [5, 23.149],
    ]);
  });

  it.each(LAGS)(
    "writes no row for a lap iRacing did not time, %i frames late",
    (lag) => {
      const laps = [
        ...timed(27.359, 24.17),
        { seconds: 61.2, posted: null },
        ...timed(23.149),
      ];
      expect(rowsOf(drive(laps, lag))).toEqual([
        [2, 27.359],
        [3, 24.17],
        [5, 23.149],
      ]);
      const cleared = laps.map((lap) => ({
        ...lap,
        posted: lap.posted ?? -1,
      }));
      expect(rowsOf(drive(cleared, lag))).toEqual([
        [2, 27.359],
        [3, 24.17],
        [5, 23.149],
      ]);
    },
  );

  it.each(LAGS)("settles a short lap at the next line, %i late", (lag) => {
    // The third lap is over before the settle window, and untimed.
    const laps = [
      ...timed(27.359, 24.17),
      { seconds: 3, posted: null },
      ...timed(23.149),
    ];
    expect(rowsOf(drive(laps, lag)).map(([lap]) => lap)).toEqual([2, 3, 5]);
  });

  it("does not time a lap across missing frames", () => {
    // Equal times, but the frames around the second line are gone, so the
    // unchanged value cannot be checked and may be the lap before's.
    const frames = drive(timed(27.359, 24.17, 24.17, 23.149), 0).filter(
      (frame) =>
        Math.abs(frame.SessionTime - 1000 - 27.359 - 24.17 - 24.17) > 1,
    );
    expect(rowsOf(frames)).toEqual([
      [2, 27.359],
      [3, 24.17],
      [5, 23.149],
    ]);
  });
});

describe("lap times across a reopened buffer", () => {
  let database: TestDatabase;

  beforeAll(async () => {
    database = await startTestDatabase();
  }, 120_000);

  afterAll(async () => {
    await database?.close();
  });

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
  let owners = 0;

  /** Records the frames, with a server restart before each of `cuts`. */
  async function record(frames: readonly Frame[], cuts: readonly number[]) {
    owners += 1;
    const owner = await createUser(database.db, `clerk_lap_times_${owners}`);
    const device = await createRelayDevice(database.db, owner.id, "rig");
    const session = await createSession(database.db, {
      ownerUserId: owner.id,
      relayDeviceId: device.id,
      trackName: "Spa",
      carName: "GT3",
      sessionType: "race",
      startedAt: new Date("2026-06-01T12:00:00.000Z"),
      recordingObjectKey: null,
    });
    const store = new MemoryObjectStore();
    const reads = { count: 0 };
    const get = store.get.bind(store);
    store.get = (key) => {
      reads.count += 1;
      return get(key);
    };
    let seq = 0;
    const connect = () => {
      const recorder = new SessionRecorder(database.db, store, silentLog);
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
            seq: seq++,
            sentAt: "2026-06-01T12:00:00.000Z",
            payload,
          },
          receivedAt: 0,
        } as unknown as IngestedMessage);
      };
      send("session.info", {
        track: { name: "Spa", configName: null, id: 1, lengthMeters: 7000 },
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
          displayName: "Ada",
        },
        drivers: [],
      });
      return { recorder, send };
    };
    let relay = connect();
    for (const [index, frame] of frames.entries()) {
      if (cuts.includes(index)) {
        relay.recorder.release(owner.id, session.id);
        await relay.recorder.settled();
        relay = connect();
      }
      relay.send("relay.raw_frame", {
        ...fixture.payload,
        SessionNum: 0,
        ...frame,
      });
    }
    relay.recorder.release(owner.id, session.id);
    await relay.recorder.settled();
    const laps = await listLapsForOwner(database.db, owner.id, session.id);
    return {
      rows: laps
        .map((lap): [number, number] => [lap.lapNumber, lap.lapTimeSeconds])
        .sort((a, b) => a[0] - b[0]),
      reads: reads.count,
    };
  }

  /** The first frame of each lap after the first. */
  const linesOf = (frames: readonly Frame[]) =>
    frames.flatMap((frame, index) =>
      index > 0 && frame.Lap !== frames[index - 1]?.Lap ? [index] : [],
    );

  it("does not take the old time after a restart between the line and the time", async () => {
    const frames = drive(timed(17.359, 14.17, 16.273), 30);
    // Ten frames after each line, twenty before the time changes.
    const cuts = linesOf(frames).map((line) => line + 10);
    const { rows, reads } = await record(frames, cuts);
    expect(rows).toEqual([
      [2, 17.359],
      [3, 14.17],
      [4, 16.273],
    ]);
    // At most six chunks a reopen, however long the recording is.
    expect(reads).toBeLessThanOrEqual(6 * cuts.length);
  });

  it("keeps equal times when a restart falls inside the lap", async () => {
    const frames = drive(timed(17.359, 14.17, 14.17, 16.273), 10);
    const [, second = 0, third = 0] = linesOf(frames);
    const { rows } = await record(frames, [second + 100, third + 5]);
    expect(rows).toEqual([
      [2, 17.359],
      [3, 14.17],
      [4, 14.17],
      [5, 16.273],
    ]);
  });

  it("writes no row for an untimed lap after a restart", async () => {
    const frames = drive(
      [
        ...timed(17.359, 14.17),
        { seconds: 41.2, posted: null },
        ...timed(16.273),
      ],
      10,
    );
    const [, , third = 0] = linesOf(frames);
    const { rows } = await record(frames, [third + 5, third + 200]);
    expect(rows).toEqual([
      [2, 17.359],
      [3, 14.17],
      [5, 16.273],
    ]);
  });
});

import { gunzipSync } from "node:zlib";
import type { FastifyInstance } from "fastify";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import type { WebSocket } from "ws";
import { buildServer } from "./app.js";
import { type AuthVerifier, InvalidTokenError } from "./auth.js";
import { loadConfig } from "./config.js";
import type { AppDatabase } from "./db/client.js";
import {
  createPairingCode,
  createSession,
  createUser,
  redeemPairingCode,
} from "./db/records.js";
import { startTestDatabase } from "./db/test-database.js";
import { MemoryObjectStore } from "./object-store.js";
import { sortChunkKeys } from "./recording.js";

/**
 * A synthetic practice and race through the real relay socket, database and
 * object store, with a server restart in the race, then read back and replayed.
 * The car burns exactly 3 L a lap and every lap takes 10 s.
 */
const LAP_S = 10;
const LITERS_PER_LAP = 3;
const RACE_LAPS = 20;
const TANK_LITERS = 60;
/** Under the tracker's 1 s and 5% limits for a gap in the data. */
const STEP_S = 0.4;

const verifier: AuthVerifier = {
  async verify(token) {
    if (!token.startsWith("user.")) {
      throw new InvalidTokenError("not a test token");
    }
    return { subject: token.slice("user.".length) };
  },
};

let database: AppDatabase;
let closeDatabase: () => Promise<void> = async () => {};
const apps: FastifyInstance[] = [];

beforeAll(async () => {
  const test = await startTestDatabase();
  database = test.db;
  closeDatabase = test.close;
}, 120_000);

afterEach(async () => {
  await Promise.all(apps.splice(0).map(async (app) => app.close()));
});

afterAll(async () => {
  await closeDatabase();
});

const TIRES = ["LF", "RF", "LR", "RR"].flatMap((corner) => [
  ...["CL", "CM", "CR"].map((part) => [`${corner}temp${part}`, 80]),
  ...["L", "M", "R"].map((part) => [`${corner}wear${part}`, 0.9]),
]);

function frame(num: number, seconds: number, startLiters: number) {
  const laps = seconds / LAP_S;
  const lap = Math.floor(laps);
  const fuel = startLiters - laps * LITERS_PER_LAP;
  // Real lap times differ, which is how the recorder knows a new one is in.
  const reported = lap === 0 ? -1 : LAP_S + lap / 100;
  return {
    ...Object.fromEntries(TIRES),
    SessionTime: seconds,
    SessionTick: Math.round(seconds * 60),
    SessionNum: num,
    SessionState: 4,
    SessionFlags: 0,
    SessionTimeRemain: 604_800,
    SessionLapsRemainEx: RACE_LAPS - lap,
    Speed: 60,
    RPM: 6000,
    Gear: 4,
    Throttle: 1,
    Brake: 0,
    Clutch: 0,
    SteeringWheelAngle: 0,
    Lap: lap + 1,
    LapDistPct: laps - lap,
    LapCurrentLapTime: seconds - lap * LAP_S,
    LapLastLapTime: reported,
    LapBestLapTime: lap === 0 ? -1 : LAP_S + 0.01,
    FuelLevel: fuel,
    FuelLevelPct: fuel / TANK_LITERS,
    TrackTemp: 30,
    AirTemp: 20,
    PlayerCarPosition: 1,
    PlayerCarClassPosition: 1,
    PlayerCarMyIncidentCount: 0,
    PlayerCarInPitStall: false,
    PlayerTrackSurface: 3,
    OnPitRoad: false,
    PitRepairLeft: 0,
    PitOptRepairLeft: 0,
    CarIdxLapDistPct: [laps - lap],
    CarIdxPosition: [1],
    CarIdxOnPitRoad: [false],
    CarIdxLastLapTime: [reported],
    CarIdxLapCompleted: [lap],
    OilTemp: null,
  };
}

/** Sample times from lap `from` up to, not including, lap `to`. */
function times(from: number, to: number): number[] {
  const first = Math.round((from * LAP_S) / STEP_S);
  const end = Math.round((to * LAP_S) / STEP_S);
  return Array.from({ length: end - first }, (_, index) =>
    Number(((first + index) * STEP_S).toFixed(6)),
  );
}

function info(num: number, type: "practice" | "race") {
  return {
    track: { name: "Synthetic", configName: "", id: 7, lengthMeters: 5000 },
    session: { num, type, name: type, laps: RACE_LAPS, timeSeconds: null },
    player: {
      carIdx: 0,
      carNumber: "1",
      carScreenName: "GT3",
      displayName: "Test Driver",
    },
    drivers: [],
  };
}

interface Plan {
  status: string;
  litersPerLap: number | null;
  litersToAdd?: number;
  reserveLiters?: number;
}

it("records a race weekend across a restart and replays to the same plan", async () => {
  const user = await createUser(database, "user_weekend");
  const { code } = await createPairingCode(database, user.id);
  const paired = await redeemPairingCode(database, { code, label: "Rig" });
  if (paired === null) {
    throw new Error("pairing failed");
  }
  const store = new MemoryObjectStore();

  async function serve() {
    const app = await buildServer(
      loadConfig({
        NODE_ENV: "test",
        LOG_LEVEL: "silent",
        DATABASE_URL: "postgresql://unused@127.0.0.1:1/unused",
      }),
      { database, verifier, objectStore: store },
    );
    apps.push(app);
    await app.ready();
    return app;
  }

  async function relaySession() {
    const session = await createSession(database, {
      ownerUserId: user.id,
      relayDeviceId: paired?.device.id ?? null,
      trackName: "Synthetic",
      carName: "GT3",
      sessionType: "practice",
      startedAt: new Date(),
      recordingObjectKey: null,
    });
    return session.id;
  }

  /** One relay connection. `plan` is the last fuel block an owner saw. */
  async function connect(app: FastifyInstance, sessionId: string) {
    const headers = { authorization: `Bearer ${paired?.token}` };
    const socket: WebSocket = await app.injectWS(
      `/relay/ingest?sessionId=${sessionId}`,
      { headers, socket: { remoteAddress: "127.0.0.1" } } as never,
    );
    const ticket = await app.inject({
      method: "POST",
      url: `/api/sessions/${sessionId}/live-ticket`,
      headers: { authorization: "Bearer user.user_weekend" },
    });
    let plan: Plan | null = null;
    const viewer: WebSocket = await app.injectWS(
      `/live?ticket=${ticket.json().ticket}`,
      { headers: {}, socket: { remoteAddress: "127.0.0.1" } } as never,
      {
        onInit(ws) {
          ws.on("message", (data) => {
            const message = JSON.parse(String(data));
            if (message.type === "strategy.recommendation") {
              plan = message.payload.fuel;
            }
          });
        },
      },
    );
    let seq = 0;
    const sent: { type: string; payload: unknown }[] = [];
    return {
      sent,
      plan: () => plan,
      async send(type: string, payload: unknown) {
        socket.send(
          JSON.stringify({
            version: 1,
            type,
            streamId: "relay",
            sessionId,
            seq,
            sentAt: new Date().toISOString(),
            payload,
          }),
        );
        seq += 1;
        sent.push({ type, payload });
        // Under the 40 messages a second a relay may send.
        await new Promise((resolve) => setTimeout(resolve, 26));
      },
      async close() {
        // Past the throttle, so the last plan has reached the viewer.
        await new Promise((resolve) => setTimeout(resolve, 150));
        viewer.close();
        socket.close();
      },
    };
  }

  async function recorded(type: string) {
    const app = await serve();
    const list = await app.inject({
      method: "GET",
      url: "/api/sessions",
      headers: { authorization: "Bearer user.user_weekend" },
    });
    const sessions = (
      list.json().sessions as { id: string; sessionType: string }[]
    ).filter((session) => session.sessionType === type);
    expect(sessions).toHaveLength(1);
    const id = sessions[0]?.id ?? "";
    const laps = await app.inject({
      method: "GET",
      url: `/api/sessions/${id}/laps`,
      headers: { authorization: "Bearer user.user_weekend" },
    });
    await app.close();
    const lines = sortChunkKeys(
      [...store.objects.keys()].filter((key) => key.includes(`${id}/chunks/`)),
    ).flatMap((key) =>
      gunzipSync(store.objects.get(key) ?? new Uint8Array())
        .toString("utf8")
        .split("\n")
        .filter((line) => line !== "")
        .map((line) => {
          const { type: kind, payload } = JSON.parse(line);
          return { type: kind as string, payload };
        }),
    );
    return {
      lines,
      laps: laps.json().laps as { lapNumber: number; lapTimeSeconds: number }[],
    };
  }

  const relayId = await relaySession();
  const first = await serve();
  const before = await connect(first, relayId);
  await before.send("session.info", info(0, "practice"));
  for (const time of times(0, 1.2)) {
    await before.send("relay.raw_frame", frame(0, time, 40));
  }
  const practice = before.sent.length;
  await before.send("session.info", info(2, "race"));
  const startLiters = 40;
  for (const time of times(0, 2.52)) {
    await before.send("relay.raw_frame", frame(2, time, startLiters));
  }
  // A deploy in the middle of the race, with frames still in the open chunk.
  await before.close();
  await first.close();

  const second = await serve();
  const after = await connect(second, relayId);
  await after.send("session.info", info(2, "race"));
  for (const time of times(2.52, 5.52)) {
    await after.send("relay.raw_frame", frame(2, time, startLiters));
  }
  await after.close();
  const plan = after.plan() as Plan | null;
  await second.close();

  // At lap 5.48: 14.52 laps to go need 43.56 L, and 40 - 16.44 = 23.56 L are
  // on board, so 20 L are missing. Any reserve is on top.
  expect(plan?.status).toBe("estimated");
  expect(plan?.litersPerLap).toBeCloseTo(3, 6);
  expect((plan?.litersToAdd ?? 0) - (plan?.reserveLiters ?? 0)).toBeCloseTo(
    20,
    6,
  );

  // Nothing sent is missing, repeated, reordered or in the wrong recording.
  const practiceRecording = await recorded("practice");
  expect(practiceRecording.lines).toEqual(before.sent.slice(0, practice));
  const raceRecording = await recorded("race");
  expect(raceRecording.lines).toEqual([
    ...before.sent.slice(practice),
    ...after.sent,
  ]);
  // Row N holds the time of the lap before it.
  expect(
    raceRecording.laps.map((lap) => [lap.lapNumber, lap.lapTimeSeconds]),
  ).toEqual([
    [2, 10.01],
    [3, 10.02],
    [4, 10.03],
    [5, 10.04],
    [6, 10.05],
  ]);

  // The recording is a fixture: sent again, it gives the same plan.
  const third = await serve();
  const replay = await connect(third, await relaySession());
  for (const line of raceRecording.lines) {
    await replay.send(line.type, line.payload);
  }
  await replay.close();
  expect(replay.plan()).toEqual(plan);
}, 120_000);

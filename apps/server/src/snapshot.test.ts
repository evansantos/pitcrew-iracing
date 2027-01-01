import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import {
  type DomainSnapshotMessage,
  parseWireMessage,
  type RawSdkFrame,
  type RelayRawFrameMessage,
  type SessionInfoMessage,
  type SessionInfoPayload,
} from "@pitcrew/protocol";
import type { FastifyBaseLogger, FastifyInstance } from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { WebSocket } from "ws";
import { buildServer } from "./app.js";
import { loadConfig } from "./config.js";
import { IngestGateway } from "./ingest.js";
import { LiveHub, type LiveSocket } from "./live.js";
import { SnapshotEngine } from "./snapshot.js";
import { RELEASE_GRACE_MS, type StrategyTimers } from "./strategy.js";

const canonical = JSON.parse(
  readFileSync(
    new URL(
      "../../../packages/protocol/fixtures/canonical.json",
      import.meta.url,
    ),
    "utf8",
  ),
) as { relayRawFrame: RelayRawFrameMessage; sessionInfo: SessionInfoMessage };

const SESSION = "session-1";

const silentLog = {
  info() {},
  debug() {},
  warn() {},
  error() {},
} as unknown as FastifyBaseLogger;

function info(
  change: (payload: SessionInfoPayload) => void = () => {},
): SessionInfoMessage {
  const payload = structuredClone(canonical.sessionInfo.payload);
  change(payload);
  return { ...canonical.sessionInfo, sessionId: SESSION, payload };
}

/** Frame `i` of a 20 Hz stream. */
function frame(
  i: number,
  overrides: Partial<RawSdkFrame> = {},
): RelayRawFrameMessage {
  return {
    ...canonical.relayRawFrame,
    sessionId: SESSION,
    seq: i,
    payload: {
      ...canonical.relayRawFrame.payload,
      SessionTick: 1000 + i * 3,
      SessionTime: 100 + i / 20,
      ...overrides,
    },
  };
}

const wear = (value: number) => ({
  LFwearL: value,
  LFwearM: value,
  LFwearR: value,
});

function published(
  engine: SnapshotEngine,
  message: RelayRawFrameMessage,
): DomainSnapshotMessage {
  const snapshot = engine.accept(message);
  if (snapshot === null) {
    throw new Error("expected a snapshot");
  }
  return snapshot;
}

class ManualTimers implements StrategyTimers {
  private next = 0;
  readonly pending = new Map<number, { callback: () => void; ms: number }>();
  set(callback: () => void, ms: number): number {
    this.next += 1;
    this.pending.set(this.next, { callback, ms });
    return this.next;
  }
  clear(handle: unknown): void {
    this.pending.delete(handle as number);
  }
  runAll(): void {
    const due = [...this.pending.values()];
    this.pending.clear();
    for (const { callback } of due) {
      callback();
    }
  }
}

describe("SnapshotEngine", () => {
  it("sends nothing until session info names the driver", () => {
    const engine = new SnapshotEngine();
    expect(engine.accept(frame(0))).toBeNull();
    expect(engine.accept(info())).toBeNull();
    const first = published(engine, frame(1));
    expect(first).toMatchObject({ sessionId: SESSION, seq: 0 });
    expect(first.payload.player.displayName).toBe("PitCrew Dev");
  });

  it("carries the sim's time and laps left in a message the wire accepts", () => {
    const engine = new SnapshotEngine();
    engine.accept(info());
    const left = (i: number, time: number, laps: number) => {
      const message = published(
        engine,
        frame(i, { SessionTimeRemain: time, SessionLapsRemainEx: laps }),
      );
      expect(parseWireMessage(message).ok).toBe(true);
      return message.payload.session;
    };
    expect(left(0, 180, 17)).toEqual({
      timeRemainSeconds: 180,
      lapsRemaining: 17,
    });
    expect(left(1, -1, 32767)).toEqual({
      timeRemainSeconds: null,
      lapsRemaining: null,
    });
  });

  it("skips a repeated frame, and one that is only half the same is new", () => {
    const engine = new SnapshotEngine();
    engine.accept(info());
    const first = published(engine, frame(0));
    expect(engine.accept(frame(0))).toBeNull();
    // Same tick, later time, then the same time on the next tick.
    const second = published(engine, frame(0, { SessionTime: 100.01 }));
    const third = published(
      engine,
      frame(0, { SessionTime: 100.01, SessionTick: 1001 }),
    );
    expect([first.seq, second.seq, third.seq]).toEqual([0, 1, 2]);
    expect(third.streamId).toBe(first.streamId);
  });

  it("puts no name of the last session on a car of the next one", () => {
    const engine = new SnapshotEngine();
    const slot = canonical.sessionInfo.payload.drivers[0]?.carIdx ?? -1;
    const infoFor = (num: number, displayName: string | null) =>
      info((payload) => {
        payload.session.num = num;
        payload.drivers = payload.drivers.map((driver) =>
          driver.carIdx !== slot
            ? driver
            : displayName === null
              ? { ...driver, consent: false, displayName: null }
              : { ...driver, consent: true, displayName },
        );
      });
    const text = (message: DomainSnapshotMessage) =>
      JSON.stringify(message.payload);

    engine.accept(infoFor(2, "Consented Before"));
    expect(text(published(engine, frame(0)))).toContain("Consented Before");
    // The next session's frames come first, also after a reconnect.
    expect(engine.accept(frame(1, { SessionNum: 3 }))).toBeNull();
    engine.releaseLater(SESSION);
    expect(engine.accept(frame(2, { SessionNum: 3 }))).toBeNull();
    engine.accept(infoFor(3, null));
    const next = text(published(engine, frame(3, { SessionNum: 3 })));
    expect(next).not.toContain("Consented Before");
    // Info that comes before its session's first frame is kept for it.
    engine.accept(infoFor(4, "Consented Later"));
    expect(engine.accept(frame(4, { SessionNum: 3 }))).toBeNull();
    expect(text(published(engine, frame(5, { SessionNum: 4 })))).toContain(
      "Consented Later",
    );
    engine.close();
  });

  it("stops showing a name on a paused frame once consent is withdrawn", () => {
    const engine = new SnapshotEngine();
    const consent = (given: boolean) =>
      info((payload) => {
        payload.drivers = [
          {
            carIdx: 1,
            carNumber: "12",
            carClass: "GT3",
            carScreenName: "Test GT3",
            ...(given
              ? { consent: true, displayName: "Rival" }
              : { consent: false, displayName: null }),
          },
        ];
      });
    engine.accept(consent(true));
    expect(published(engine, frame(0)).payload.opponents[0]?.displayName).toBe(
      "Rival",
    );
    engine.accept(consent(false));
    expect(
      published(engine, frame(0)).payload.opponents[0]?.displayName,
    ).toBeNull();
  });

  /** Stall reading 0.5 on lap 5, then a frame on track that reads 0.4. */
  function afterStall(between: (engine: SnapshotEngine) => void, next = {}) {
    const engine = new SnapshotEngine();
    engine.accept(info());
    engine.accept(
      frame(0, { ...wear(0.5), Lap: 5, PlayerCarInPitStall: true }),
    );
    between(engine);
    const { lf } = published(
      engine,
      frame(1, { ...wear(0.4), Lap: 6, ...next }),
    ).payload.tires;
    return [Number(lf.wearRemaining.toFixed(6)), lf.measuredOnLap];
  }

  it("keeps the stall's tyre wear until the session, car or track changes", () => {
    expect(afterStall(() => {})).toEqual([0.5, 5]);
    // The same car again, as the relay sends when a driver joins.
    expect(afterStall((engine) => engine.accept(info()))).toEqual([0.5, 5]);
    // A blank layout name says nothing about the layout.
    expect(
      afterStall((engine) =>
        engine.accept(
          info((payload) => {
            payload.track.configName = "";
          }),
        ),
      ),
    ).toEqual([0.5, 5]);
    // Session info usually comes between the two sessions' frames.
    expect(
      afterStall(
        (engine) =>
          engine.accept(
            info((payload) => {
              payload.session.num = 3;
            }),
          ),
        { SessionNum: 3 },
      ),
    ).toEqual([0.4, null]);
    const changes: ((payload: SessionInfoPayload) => void)[] = [
      (payload) => {
        payload.track.id += 1;
      },
      (payload) => {
        payload.track.configName = "Another layout";
      },
      (payload) => {
        payload.player.carIdx = 1;
      },
      (payload) => {
        payload.player.carScreenName = "Another car";
      },
    ];
    for (const change of changes) {
      expect(afterStall((engine) => engine.accept(info(change)))).toEqual([
        0.4,
        null,
      ]);
    }
  });

  it("outlives a relay reconnect, and starts a new stream after the grace", () => {
    const timers = new ManualTimers();
    let connected = false;
    const engine = new SnapshotEngine({
      timers,
      isConnected: () => connected,
    });
    engine.accept(info());
    const first = published(engine, frame(0));

    engine.releaseLater(SESSION);
    expect([...timers.pending.values()].map(({ ms }) => ms)).toEqual([
      RELEASE_GRACE_MS,
    ]);
    // Back within the grace, by a message or by a connection alone.
    expect(published(engine, frame(1))).toMatchObject({
      streamId: first.streamId,
      seq: 1,
    });
    expect(timers.pending.size).toBe(0);
    engine.releaseLater(SESSION);
    connected = true;
    timers.runAll();
    expect(engine.size).toBe(1);

    connected = false;
    engine.releaseLater(SESSION);
    timers.runAll();
    expect(engine.size).toBe(0);
    engine.accept(info());
    const again = published(engine, frame(2));
    expect(again.seq).toBe(0);
    expect(again.streamId).not.toBe(first.streamId);

    engine.releaseLater(SESSION);
    engine.close();
    engine.releaseLater(SESSION);
    expect(timers.pending.size).toBe(0);
  });
});

/**
 * A 64-slot race at 20 Hz: car 0 is a pace car session info doesn't name,
 * cars 1 to 39 race, car 7 is the player and slots 40 to 63 are empty. Car
 * `n` starts n hundredths of a lap round and laps in 60 + n / 10 seconds.
 */
const PLAYER = 7;
const FIELD = 40;

function raceInfo(num: number): SessionInfoMessage {
  return info((payload) => {
    payload.session.num = num;
    payload.player.carIdx = PLAYER;
    payload.drivers = [];
    for (let carIdx = 1; carIdx < FIELD; carIdx += 1) {
      const car = {
        carIdx,
        carNumber: carIdx === 9 ? "" : String(carIdx),
        carClass: "GT3",
        carScreenName: "Test GT3",
      };
      if (carIdx !== PLAYER) {
        payload.drivers.push(
          carIdx % 5 === 0
            ? { ...car, consent: true, displayName: `Driver ${carIdx}` }
            : { ...car, consent: false, displayName: null },
        );
      }
    }
  });
}

function progressOf(carIdx: number, i: number): number {
  return carIdx / 100 + i / 20 / (60 + carIdx / 10);
}

function raceFrame(i: number, num: number): RelayRawFrameMessage {
  const own = progressOf(PLAYER, i);
  const lap = Math.floor(own);
  const slots = Array.from({ length: 64 }, (_, carIdx) => carIdx);
  return frame(i, {
    SessionNum: num,
    Lap: lap,
    LapDistPct: own - lap,
    // No lap time before the first one, as the SDK reports it.
    LapLastLapTime: lap < 2 ? -1 : 60.7,
    LapBestLapTime: lap < 2 ? 0 : 60.7,
    PlayerCarPosition: lap < 1 ? 0 : 33,
    PlayerCarClassPosition: lap < 1 ? 0 : 33,
    CarIdxLapDistPct: slots.map((carIdx) =>
      carIdx < FIELD ? progressOf(carIdx, i) % 1 : -1,
    ),
    CarIdxPosition: slots.map((carIdx) =>
      carIdx > 0 && carIdx < FIELD && lap >= 1 ? carIdx : 0,
    ),
    CarIdxOnPitRoad: slots.map(() => false),
    CarIdxLastLapTime: slots.map(() => -1),
  });
}

describe("a synthetic race", () => {
  it("gives a snapshot the wire contract accepts for every frame", () => {
    const engine = new SnapshotEngine();
    engine.accept(raceInfo(1));
    // 3 laps of practice at 60.7 s, then a race: 3 * 60.7 * 20 = 3642 frames.
    const count = 3700;
    for (let i = 0; i < count * 2; i += 1) {
      const num = i < count ? 1 : 2;
      if (i === count) {
        engine.accept(raceInfo(2));
      }
      const raw = raceFrame(i % count, num);
      const message = published(engine, raw);
      expect(message.seq).toBe(i);
      const parsed = parseWireMessage(message);
      if (!parsed.ok) {
        throw new Error(`frame ${i} refused`);
      }
      const { player, opponents } = message.payload;
      const lap = raw.payload.Lap;
      expect(player.position).toBe(lap < 1 ? null : 33);
      expect(player.lastLapSeconds).toBe(lap < 2 ? null : 60.7);
      // 39 cars race and one of them is the player.
      expect(opponents).toHaveLength(38);
    }
    const last = published(engine, raceFrame(count, 2)).payload.opponents;
    expect(last.map((car) => car.carIdx)).not.toContain(0);
    expect(last.map((car) => car.carIdx)).not.toContain(PLAYER);
    expect(last.find((car) => car.carIdx === 9)?.carNumber).toBe("-");
    expect(
      last.filter((car) => car.displayName !== null).map((car) => car.carIdx),
    ).toEqual([5, 10, 15, 20, 25, 30, 35]);
  });
});

/** Enough of a `ws` socket for the gateway. */
class FakeRelaySocket extends EventEmitter {
  private seq = 0;
  send(): void {}
  close(code = 1000): void {
    this.emit("close", code);
  }
  deliver(message: object): void {
    const stamped = { ...message, streamId: "relay", seq: this.seq };
    this.seq += 1;
    this.emit("message", Buffer.from(JSON.stringify(stamped)), false);
  }
}

class Viewer implements LiveSocket {
  readonly readyState = 1;
  readonly bufferedAmount = 0;
  readonly sent: DomainSnapshotMessage[] = [];
  send(data: string): void {
    const message = JSON.parse(data);
    if (message.type === "domain.snapshot") {
      this.sent.push(message);
    }
  }
  close(): void {}
  on(): this {
    return this;
  }
}

describe("live snapshot wiring", () => {
  const apps: FastifyInstance[] = [];

  afterEach(async () => {
    vi.useRealTimers();
    await Promise.all(apps.splice(0).map(async (app) => app.close()));
  });

  it("sends relay frames to viewers as snapshots, at most 15 a second", async () => {
    let clock = 0;
    const gateway = new IngestGateway(undefined, () => clock);
    const hub = new LiveHub(undefined, () => clock);
    apps.push(
      await buildServer(
        loadConfig({
          NODE_ENV: "test",
          LOG_LEVEL: "silent",
          DATABASE_URL: "postgresql://unused@127.0.0.1:1/unused",
        }),
        { ingestGateway: gateway, liveHub: hub },
      ),
    );
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const viewer = new Viewer();
    hub.attach(viewer, { userId: "user-1", sessionId: SESSION }, silentLog);
    const connect = () => {
      const socket = new FakeRelaySocket();
      gateway.attach(
        socket as unknown as WebSocket,
        { ownerUserId: "user-1", deviceId: "device-1", sessionId: SESSION },
        silentLog,
      );
      return socket;
    };
    const relay = connect();

    relay.deliver(info());
    // Two seconds at 20 Hz.
    for (let i = 0; i < 40; i += 1) {
      relay.deliver(frame(i, { RPM: 5000 + i }));
      clock += 50;
      vi.advanceTimersByTime(50);
    }
    clock += 1000;
    vi.advanceTimersByTime(1000);

    expect(viewer.sent.length).toBeGreaterThanOrEqual(20);
    expect(viewer.sent.length).toBeLessThanOrEqual(31);
    // Latest wins, so the last frame always arrives.
    expect(viewer.sent.at(-1)?.payload.player.rpm).toBe(5039);
    expect(viewer.sent[0]?.payload.player.speedMps).toBe(62.4);

    // Within the grace the driver is still known. After it, a frame has to
    // wait for session info again.
    const rpmAfter = (awayMs: number, rpm: number) => {
      connect().close();
      clock += awayMs;
      vi.advanceTimersByTime(awayMs);
      connect().deliver(frame(rpm, { RPM: rpm }));
      clock += 1000;
      vi.advanceTimersByTime(1000);
      return viewer.sent.at(-1)?.payload.player.rpm;
    };
    expect(rpmAfter(RELEASE_GRACE_MS - 5000, 6000)).toBe(6000);
    expect(rpmAfter(RELEASE_GRACE_MS + 5000, 7000)).toBe(6000);
  });
});

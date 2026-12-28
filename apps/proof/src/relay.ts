import { readFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type {
  RelayRawFrameMessage,
  SessionInfoMessage,
} from "@pitcrew/protocol";
import { API_URL } from "./addresses.js";
import { REPO_ROOT } from "./paths.js";

const canonical = JSON.parse(
  readFileSync(
    join(REPO_ROOT, "packages/protocol/fixtures/canonical.json"),
    "utf8",
  ),
) as { relayRawFrame: RelayRawFrameMessage; sessionInfo: SessionInfoMessage };

/**
 * The race every proof drives, in round numbers so the fuel card can be
 * checked by hand: 20 laps, 2.5 L a lap, a 60 L tank, 40 L at the start of
 * lap 1, and one stop on lap 5 that adds 12 L.
 */
export const RACE = {
  laps: 20,
  litersPerLap: 2.5,
  tankLiters: 60,
  startLiters: 40,
  pitIn: 4.7,
  fillAt: 4.9,
  pitOut: 5.1,
  fillLiters: 12,
} as const;

const FRAMES_PER_LAP = 100;
const LAP_SECONDS = 90;
/** Under the server's 40 a second. A 90 s lap takes about 3 s. */
const FRAMES_PER_SECOND = 35;

/** Liters on board `progress` laps in, where 1 is the start of lap 1. */
export function fuelAt(progress: number): number {
  const filled = progress >= RACE.fillAt ? RACE.fillLiters : 0;
  return RACE.startLiters - (progress - 1) * RACE.litersPerLap + filled;
}

/** A desktop relay as the server sees one: it pairs, opens a session, streams. */
export class FakeRelay {
  private socket: WebSocket | null = null;
  private seq = 0;
  /** The next frame, in hundredths of a lap from the start of lap 1. */
  private frame = 0;

  private constructor(
    private readonly token: string,
    readonly sessionId: string,
  ) {}

  static async pair(code: string): Promise<Response> {
    return post("/relay/pair", { code, label: "Proof run" });
  }

  static async start(pairingCode: string): Promise<FakeRelay> {
    const paired = await FakeRelay.pair(pairingCode);
    const { token } = (await expectCreated(paired)) as { token: string };
    const created = await post(
      "/relay/sessions",
      {
        trackName: canonical.sessionInfo.payload.track.name,
        carName: canonical.sessionInfo.payload.player.carScreenName,
        sessionType: "race",
        startedAt: new Date().toISOString(),
      },
      token,
    );
    const { sessionId } = (await expectCreated(created)) as {
      sessionId: string;
    };
    return new FakeRelay(token, sessionId);
  }

  async connect(): Promise<void> {
    const url = `${API_URL.replace(/^http/, "ws")}/relay/ingest?sessionId=${this.sessionId}`;
    // Node's WebSocket takes headers. The browser's does not.
    const socket = new WebSocket(url, {
      headers: { authorization: `Bearer ${this.token}` },
    });
    await new Promise<void>((resolve, reject) => {
      socket.addEventListener("open", () => resolve(), { once: true });
      socket.addEventListener(
        "error",
        () => reject(new Error("the server refused the relay socket")),
        { once: true },
      );
    });
    this.socket = socket;
    this.send({ ...canonical.sessionInfo, ...this.envelope() });
  }

  async disconnect(): Promise<void> {
    const socket = this.socket;
    this.socket = null;
    if (socket === null) {
      return;
    }
    const closed = new Promise<void>((resolve) => {
      socket.addEventListener("close", () => resolve(), { once: true });
    });
    socket.close();
    await closed;
  }

  /** Streams frames up to and including `progress` laps. */
  async driveTo(progress: number): Promise<void> {
    const last = Math.round((progress - 1) * FRAMES_PER_LAP);
    let due = performance.now();
    for (; this.frame <= last; this.frame += 1) {
      await sleep(Math.max(0, due - performance.now()));
      this.send(this.rawFrame(1 + this.frame / FRAMES_PER_LAP));
      // After a stall, carry on at the same pace. Catching up in a burst would
      // go over the server's limit, and it drops frames without saying so.
      due = Math.max(due + 1000 / FRAMES_PER_SECOND, performance.now());
    }
  }

  private rawFrame(progress: number): RelayRawFrameMessage {
    const lap = 1 + Math.floor(this.frame / FRAMES_PER_LAP);
    const lapDistPct = (this.frame % FRAMES_PER_LAP) / FRAMES_PER_LAP;
    const fuel = fuelAt(progress);
    const onPitRoad = progress >= RACE.pitIn && progress < RACE.pitOut;
    return {
      ...canonical.relayRawFrame,
      ...this.envelope(),
      payload: {
        ...canonical.relayRawFrame.payload,
        SessionTime: (this.frame * LAP_SECONDS) / FRAMES_PER_LAP,
        SessionTick: this.frame,
        // iRacing counts the lap in progress: lap 4 of 20 leaves 17.
        SessionLapsRemainEx: RACE.laps - lap + 1,
        Lap: lap,
        LapDistPct: lapDistPct,
        FuelLevel: fuel,
        FuelLevelPct: fuel / RACE.tankLiters,
        CarIdxLapDistPct: [lapDistPct, (lapDistPct + 0.5) % 1],
        CarIdxOnPitRoad: [onPitRoad, false],
      },
    };
  }

  private envelope() {
    const seq = this.seq;
    this.seq += 1;
    return {
      sessionId: this.sessionId,
      seq,
      sentAt: new Date().toISOString(),
    };
  }

  private send(message: RelayRawFrameMessage | SessionInfoMessage): void {
    if (this.socket?.readyState !== WebSocket.OPEN) {
      throw new Error("the relay socket is not open");
    }
    this.socket.send(JSON.stringify(message));
  }
}

function post(path: string, body: unknown, token?: string): Promise<Response> {
  return fetch(`${API_URL}${path}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(token === undefined ? {} : { authorization: `Bearer ${token}` }),
    },
    body: JSON.stringify(body),
  });
}

async function expectCreated(response: Response): Promise<unknown> {
  if (response.status === 429) {
    throw new Error(
      `${response.url} is out of tries: the server allows 10 a minute per address, and every proof shares one. See the gotchas in docs/factory/features/watch.md.`,
    );
  }
  if (response.status !== 201) {
    throw new Error(`${response.url} answered ${response.status}`);
  }
  return response.json();
}

import { randomUUID } from "node:crypto";
import {
  type FuelStrategyResult,
  fuelUseRate,
  initialTrackerState,
  type LapTrackerState,
  lapsLeft,
  planFuel,
  playerLapTimeS,
  stepTracker,
  stintFuelPerLap,
} from "@pitcrew/core";
import {
  CURRENT_PROTOCOL_VERSION,
  type RawSdkFrame,
  type StrategyMessage,
  type StrategyPayload,
} from "@pitcrew/protocol";
import type { RelayMessage } from "./ingest.js";

/**
 * Below this `FuelLevelPct` the tank size is not read from the frame: the
 * ratio gets noisy near empty. The last size read stays in use.
 */
export const MIN_TANK_READ_PCT = 0.05;

interface SessionStrategy {
  /** `player.carIdx` from session info. Null until session info arrives. */
  playerCarIdx: number | null;
  /** `player.fuelKgPerLiter` from session info. Null when not sent. */
  fuelKgPerLiter: number | null;
  tracker: LapTrackerState;
  /** Liters, read as `FuelLevel / FuelLevelPct`. Null until a frame gives it. */
  tankLiters: number | null;
  /**
   * Fresh per session state, so a session that was released and comes back
   * is not dropped by LiveHub as a repeat of an earlier seq.
   */
  streamId: string;
  seq: number;
}

/**
 * Runs the core lap tracker on each live session's raw frames and turns its
 * per-stint fuel median into `strategy.recommendation` (EVA-61).
 *
 * One tracker per session, in memory. The player's car index comes from
 * session info and is what lets the tracker read `CarIdxOnPitRoad`. A new car
 * index starts a new tracker and forgets the tank size. A `SessionNum` change
 * is handled by the tracker itself, which clears everything measured in the
 * old session. `release` frees a session once its relay is gone.
 *
 * Every frame costs one `stepTracker` and one `planFuel`; nothing is
 * recomputed over history. LiveHub throttles what reaches viewers.
 */
export class StrategyEngine {
  private readonly sessions = new Map<string, SessionStrategy>();
  private readonly now: () => Date;

  constructor(now: () => Date = () => new Date()) {
    this.now = now;
  }

  /** Sessions with a tracker in memory. */
  get size(): number {
    return this.sessions.size;
  }

  /**
   * Feeds one accepted relay message. Returns the recommendation for a raw
   * frame, or null for session info.
   */
  accept(message: RelayMessage): StrategyMessage | null {
    const state = this.stateFor(message.sessionId);
    if (message.type === "session.info") {
      const { carIdx, fuelKgPerLiter } = message.payload.player;
      if (carIdx !== state.playerCarIdx) {
        state.playerCarIdx = carIdx;
        state.tracker = initialTrackerState({ playerCarIdx: carIdx });
        state.tankLiters = null;
      }
      state.fuelKgPerLiter = fuelKgPerLiter ?? null;
      return null;
    }
    return this.onFrame(message.sessionId, state, message.payload);
  }

  /** Forgets a session's tracker. */
  release(sessionId: string): void {
    this.sessions.delete(sessionId);
  }

  /** The session's tracker state, for tests and diagnostics. */
  trackerFor(sessionId: string): LapTrackerState | null {
    return this.sessions.get(sessionId)?.tracker ?? null;
  }

  private stateFor(sessionId: string): SessionStrategy {
    let state = this.sessions.get(sessionId);
    if (state === undefined) {
      state = {
        playerCarIdx: null,
        fuelKgPerLiter: null,
        tracker: initialTrackerState(),
        tankLiters: null,
        streamId: `strategy-${randomUUID()}`,
        seq: 0,
      };
      this.sessions.set(sessionId, state);
    }
    return state;
  }

  private onFrame(
    sessionId: string,
    state: SessionStrategy,
    frame: RawSdkFrame,
  ): StrategyMessage {
    state.tracker = stepTracker(state.tracker, frame).state;
    state.tankLiters = tankFrom(frame) ?? state.tankLiters;

    const fuel = fuelBlock(state, frame);
    const sentAt = this.now().toISOString();
    const message: StrategyMessage = {
      version: CURRENT_PROTOCOL_VERSION,
      type: "strategy.recommendation",
      streamId: state.streamId,
      sessionId,
      seq: state.seq,
      sentAt,
      payload: {
        generatedAt: sentAt,
        fuel,
        tires: null,
        pitWindow: null,
      },
    };
    state.seq += 1;
    return message;
  }
}

/** Usable tank size from the frame, or null when it can't be read. */
export function tankFrom(frame: RawSdkFrame): number | null {
  if (!(frame.FuelLevelPct >= MIN_TANK_READ_PCT && frame.FuelLevel > 0)) {
    return null;
  }
  const liters = frame.FuelLevel / frame.FuelLevelPct;
  return Number.isFinite(liters) && liters > 0 ? liters : null;
}

/**
 * The planner's result as the wire's fuel block. Without a tank size or a
 * race distance there is nothing to plan on, so the block says
 * `insufficient_data`, as `planFuel` does when the median is not ready.
 */
function fuelBlock(
  state: SessionStrategy,
  frame: RawSdkFrame,
): StrategyPayload["fuel"] {
  const lapTimeS = playerLapTimeS(state.tracker);
  const distance = lapsLeft(state.tracker, frame);
  let result: FuelStrategyResult | null = null;
  if (state.tankLiters !== null && distance.status === "ok") {
    result = planFuel({
      currentLap: frame.Lap,
      player: {
        lapTimeS,
        lapFraction: frame.LapDistPct >= 1 ? 0 : frame.LapDistPct,
      },
      fuelLiters: frame.FuelLevel,
      tankLiters: state.tankLiters,
      fuelPerLap: stintFuelPerLap(state.tracker),
      distance: distance.distance,
    });
  }

  const rate = fuelUseRate(
    frame.FuelUsePerHour,
    state.fuelKgPerLiter,
    lapTimeS,
  );
  const extra =
    rate.status === "ok"
      ? {
          fuelUseRate: {
            kgPerHour: rate.kgPerHour,
            litersPerHour: rate.litersPerHour,
            litersPerLap: rate.litersPerLap,
          },
        }
      : {};

  if (result === null || result.status !== "ok") {
    return {
      status: "insufficient_data",
      litersRemaining: frame.FuelLevel,
      litersPerLap: null,
      ...extra,
    };
  }
  return {
    status: "estimated",
    litersRemaining: frame.FuelLevel,
    litersPerLap: result.fuelPerLapLiters,
    litersToAdd: result.fuelToAddLiters,
    lapsUntilEmpty: result.lapsOfFuel,
    canFinish: result.stops.length === 0,
    ...extra,
  };
}

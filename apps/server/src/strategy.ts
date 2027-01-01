import { randomUUID } from "node:crypto";
import {
  defaultReserveLiters,
  type FuelPerLapSample,
  type FuelPlan,
  forgetRivals,
  fuelUseRate,
  type InsufficientReason,
  initialRivalState,
  initialTrackerState,
  knownFuelPerLap,
  type LapsLeft,
  type LapsLeftUnknownReason,
  type LapTrackerState,
  lapsLeft,
  MIN_SAMPLE_LAPS,
  noteDriverChange,
  planFuel,
  plannedFuelPerLap,
  playerLapTimeS,
  type RivalCarInfo,
  type RivalContext,
  type RivalState,
  rivalReport,
  stepRivals,
  stepTracker,
} from "@pitcrew/core";
import {
  CURRENT_PROTOCOL_VERSION,
  type RawSdkFrame,
  type SessionInfoPayload,
  type StrategyMessage,
  type StrategyPayload,
} from "@pitcrew/protocol";
import type { RelayMessage } from "./ingest.js";

/**
 * Below this `FuelLevelPct` the tank size is not read from the frame: the
 * ratio gets noisy near empty. The last size read stays in use.
 */
export const MIN_TANK_READ_PCT = 0.05;

/**
 * How long a session's tracker is kept after its last relay connection
 * closes, so a relay reconnect keeps the fuel median and the plan.
 */
export const RELEASE_GRACE_MS = 60_000;

/** Timer functions, injectable so tests decide when a grace ends. */
export interface StrategyTimers {
  set(callback: () => void, ms: number): unknown;
  clear(handle: unknown): void;
}

/** Real timers. Unref'd, so a pending grace never keeps the process alive. */
export const nodeTimers: StrategyTimers = {
  set(callback, ms) {
    const timer = setTimeout(callback, ms);
    timer.unref();
    return timer;
  },
  clear(handle) {
    clearTimeout(handle as ReturnType<typeof setTimeout>);
  },
};

export interface StrategyEngineOptions {
  /** Clock for `sentAt` and `generatedAt`. */
  now?: () => Date;
  /** Defaults to `RELEASE_GRACE_MS`. */
  releaseGraceMs?: number;
  /** Defaults to Node's timers, unref'd. */
  timers?: StrategyTimers;
  /**
   * Whether a relay connection for the session is open now. A session that
   * still has one is never released at the end of a grace. Defaults to
   * never connected.
   */
  isConnected?: (sessionId: string) => boolean;
}

interface SessionStrategy {
  /** `player.carIdx` from session info. Null until session info arrives. */
  playerCarIdx: number | null;
  /**
   * `player.displayName` from session info. A change on the same car is a
   * driver swap: the next stint starts even if the pit edges were missed.
   * Session info has no user id (member ids are dropped on the wire), so
   * a swap that keeps the same display name is not seen here.
   */
  playerDisplayName: string | null;
  /** Track the tracker's laps belong to. Null until session info arrives. */
  track: TrackKey | null;
  /** The latest session info payload as JSON, to tell a repeat from a change. */
  infoJson: string | null;
  /**
   * `SessionTick` and `SessionTime` of the last frame a recommendation was
   * made from. Null when session info has changed since.
   */
  lastSample: { tick: number; timeS: number } | null;
  /** `player.fuelKgPerLiter` from session info. Null when not sent. */
  fuelKgPerLiter: number | null;
  tracker: LapTrackerState;
  /** Opponent analysis state (EVA-19), stepped beside the tracker. */
  rivals: RivalState;
  /**
   * Classes, car numbers and consented names from the latest session info,
   * by CarIdx. Null until session info arrives.
   */
  rivalInfo: RivalInfo | null;
  /** Liters, read as `FuelLevel / FuelLevelPct`. Null until a frame gives it. */
  tankLiters: number | null;
  /**
   * Fresh per session state, so a session that was released and comes back
   * is not dropped by LiveHub as a repeat of an earlier seq.
   */
  streamId: string;
  seq: number;
  /** Pending `releaseLater` timer. Null when none is pending. */
  releaseTimer: unknown;
}

interface TrackKey {
  id: number;
  configName: string;
}

/**
 * Another track, or another layout of it. A blank layout name does not say
 * which layout it is, so it differs from none.
 */
function trackChanged(before: TrackKey | null, now: TrackKey): boolean {
  return (
    before !== null &&
    (before.id !== now.id ||
      (before.configName.trim() !== "" &&
        now.configName.trim() !== "" &&
        before.configName !== now.configName))
  );
}

type RivalSlotEntry = Pick<
  SessionInfoPayload["drivers"][number],
  "carNumber" | "carClass" | "carScreenName"
>;

interface RivalInfo {
  context: RivalContext;
  /** `session.num`: the `SessionNum` that `context.isRace` is about. */
  sessionNum: number;
  /**
   * The car last seen in each slot, kept after it leaves session info, so
   * whoever takes the slot next is told apart from it.
   */
  entries: ReadonlyMap<number, RivalSlotEntry>;
  /** Display name for drivers whose session info says `consent: true`. */
  names: ReadonlyMap<number, string>;
}

/**
 * The player's class: `player.carClass` when the relay sends it, otherwise
 * null, and the block says `player_class_unknown`. Nothing else in session
 * info says it: `drivers` holds the other cars, not the player's, and the
 * protocol does not tie a car model to one class, so a guess from other
 * drivers can confidently pick the wrong class (Parker and MCP, #74). A
 * blank class is no class either, even when every car's is blank.
 */
export function playerClassFrom(info: SessionInfoPayload): string | null {
  const { carClass } = info.player;
  return carClass === undefined || carClass.trim() === "" ? null : carClass;
}

/**
 * Shown where iRacing leaves a class or number blank. The player's class is
 * never this, so a car without a class is never one they race for position.
 */
const BLANK_LABEL = "-";
const orBlank = (value: string) => (value.trim() === "" ? BLANK_LABEL : value);

/**
 * Another number, class or car in the slot is another entry. A blank on
 * either side says nothing. A driver swap in one car keeps all three, and
 * the car's stops and stint with them.
 */
function sameEntry(a: RivalSlotEntry, b: RivalSlotEntry): boolean {
  return (["carNumber", "carClass", "carScreenName"] as const).every(
    (key) => a[key].trim() === "" || b[key].trim() === "" || a[key] === b[key],
  );
}

/**
 * The entry to remember for a slot. A blank keeps what was known about the
 * same car, so it can't hide the next one. Another car's entry starts over.
 */
function rememberedEntry(
  before: RivalSlotEntry | undefined,
  now: RivalSlotEntry,
): RivalSlotEntry {
  if (before === undefined || !sameEntry(before, now)) {
    return now;
  }
  const keep = (key: keyof RivalSlotEntry) =>
    now[key].trim() === "" ? before[key] : now[key];
  return {
    carNumber: keep("carNumber"),
    carClass: keep("carClass"),
    carScreenName: keep("carScreenName"),
  };
}

/** Slots that hold another entry than they last did. */
function retakenSlots(
  before: RivalInfo | null,
  info: SessionInfoPayload,
): number[] {
  return info.drivers
    .filter((driver) => {
      const entry = before?.entries.get(driver.carIdx);
      return entry !== undefined && !sameEntry(entry, driver);
    })
    .map((driver) => driver.carIdx);
}

function rivalInfoFrom(
  info: SessionInfoPayload,
  before: RivalInfo | null,
): RivalInfo {
  const cars = new Map<number, RivalCarInfo>();
  const names = new Map<number, string>();
  const entries = new Map(before?.entries);
  for (const driver of info.drivers) {
    cars.set(driver.carIdx, {
      carNumber: orBlank(driver.carNumber),
      carClass: orBlank(driver.carClass),
    });
    entries.set(
      driver.carIdx,
      rememberedEntry(before?.entries.get(driver.carIdx), driver),
    );
    if (driver.consent) {
      names.set(driver.carIdx, driver.displayName);
    }
  }
  return {
    context: {
      playerCarIdx: info.player.carIdx,
      cars,
      playerClass: playerClassFrom(info),
      // The cars are still ranked as in a race while the type is unknown, but
      // no pit call is made.
      isRace:
        info.session.type === "unknown" ? null : info.session.type === "race",
    },
    sessionNum: info.session.num,
    entries,
    names,
  };
}

/**
 * Whether this frame is planned as a race. Session info for another
 * `SessionNum` says nothing about this frame's session, so that is read as a
 * race: after practice, the race's first frames can arrive before its info.
 */
function isRaceFrame(state: SessionStrategy, frame: RawSdkFrame): boolean {
  const info = state.rivalInfo;
  return (
    info === null ||
    info.sessionNum !== frame.SessionNum ||
    info.context.isRace !== false
  );
}

function sessionLapsLeft(state: SessionStrategy, frame: RawSdkFrame): LapsLeft {
  return lapsLeft(state.tracker, frame, { isRace: isRaceFrame(state, frame) });
}

/**
 * The core rival report as the wire's rivals block. Rivals go by label
 * ("#" + car number); a display name is added only where session info
 * says the driver consents. Member ids never reach the server. No out-lap
 * penalty is passed: none is measured yet, so gains carry
 * `outLapPenaltyS: 0` and the web says no out-lap loss is included.
 */
function rivalsBlock(
  state: SessionStrategy,
  frame: RawSdkFrame,
): StrategyPayload["rivals"] {
  // After a session change the frames can come before their session info. The
  // cars, classes and names of the last one say nothing about these slots.
  if (
    state.rivalInfo === null ||
    state.rivalInfo.sessionNum !== frame.SessionNum
  ) {
    return { status: "insufficient_data", reason: "no_session_info" };
  }
  const distance = sessionLapsLeft(state, frame);
  const report = rivalReport(state.rivals, state.rivalInfo.context, {
    lapsRemaining: distance.status === "ok" ? distance.lapsRemaining : null,
  });
  if (report.status !== "ok") {
    return { status: "insufficient_data", reason: report.reason };
  }
  const { names } = state.rivalInfo;
  return {
    ...report,
    rivals: report.rivals.map((rival) => {
      const name = names.get(rival.carIdx);
      return name === undefined
        ? { ...rival, consent: false as const, displayName: null }
        : { ...rival, consent: true as const, displayName: name };
    }),
  };
}

/**
 * Runs the core lap tracker on each live session's raw frames and turns its
 * per-stint fuel median into `strategy.recommendation` (EVA-61).
 *
 * One tracker per session, in memory. The player's car index comes from
 * session info and is what lets the tracker read `CarIdxOnPitRoad`. A new car
 * index or another track starts a new tracker and forgets the tank size. A
 * `SessionNum` change
 * is handled by the tracker itself, which clears everything measured in the
 * old session. `releaseLater` frees a session once its relay has been gone
 * for a grace period, so a reconnect keeps the plan; `release` frees it at
 * once, as when the session is deleted.
 *
 * Every frame costs one `stepTracker`, one `planFuel`, one `stepRivals`
 * and one `rivalReport`; nothing is recomputed over history. LiveHub
 * throttles what reaches viewers.
 */
export class StrategyEngine {
  private readonly sessions = new Map<string, SessionStrategy>();
  private readonly now: () => Date;
  private readonly releaseGraceMs: number;
  private readonly timers: StrategyTimers;
  private readonly isConnected: (sessionId: string) => boolean;
  private closed = false;

  constructor(options: StrategyEngineOptions = {}) {
    this.now = options.now ?? (() => new Date());
    this.releaseGraceMs = options.releaseGraceMs ?? RELEASE_GRACE_MS;
    this.timers = options.timers ?? nodeTimers;
    this.isConnected = options.isConnected ?? (() => false);
  }

  /** Sessions with a tracker in memory. */
  get size(): number {
    return this.sessions.size;
  }

  /**
   * Feeds one accepted relay message. Returns the recommendation for a raw
   * frame. Null for session info, and for a frame of the sim tick already
   * answered: a frozen sim must not look like live advice.
   */
  accept(message: RelayMessage): StrategyMessage | null {
    const state = this.stateFor(message.sessionId);
    // A message means the session is live again: keep its tracker.
    this.cancelRelease(state);
    if (message.type === "session.info") {
      const { carIdx, fuelKgPerLiter, displayName } = message.payload.player;
      const { id, configName } = message.payload.track;
      const changedTrack = trackChanged(state.track, { id, configName });
      if (carIdx !== state.playerCarIdx || changedTrack) {
        state.playerCarIdx = carIdx;
        state.tracker = initialTrackerState({ playerCarIdx: carIdx });
        state.rivals = initialRivalState();
        state.tankLiters = null;
      } else if (
        state.playerDisplayName !== null &&
        displayName !== state.playerDisplayName
      ) {
        state.tracker = noteDriverChange(state.tracker).state;
      }
      state.playerDisplayName = displayName;
      if (state.track === null || changedTrack || configName.trim() !== "") {
        state.track = { id, configName };
      }
      const infoJson = JSON.stringify(message.payload);
      if (infoJson !== state.infoJson) {
        // Names, classes or the car may differ: answer the next frame even
        // if the sim has not moved on.
        state.infoJson = infoJson;
        state.lastSample = null;
      }
      state.fuelKgPerLiter = fuelKgPerLiter ?? null;
      state.rivals = forgetRivals(
        state.rivals,
        retakenSlots(state.rivalInfo, message.payload),
      );
      state.rivalInfo = rivalInfoFrom(message.payload, state.rivalInfo);
      return null;
    }
    return this.onFrame(message.sessionId, state, message.payload);
  }

  /** Forgets a session's tracker now, and any pending `releaseLater`. */
  release(sessionId: string): void {
    const state = this.sessions.get(sessionId);
    if (state !== undefined) {
      this.cancelRelease(state);
      this.sessions.delete(sessionId);
    }
  }

  /**
   * Forgets a session's tracker once the grace has passed, unless a message
   * for it arrives first or a relay connection for it is open by then. Call
   * when a relay connection for the session closes. Starts the grace over
   * if one is already pending.
   */
  releaseLater(sessionId: string): void {
    const state = this.sessions.get(sessionId);
    if (this.closed || state === undefined || this.isConnected(sessionId)) {
      return;
    }
    this.cancelRelease(state);
    state.releaseTimer = this.timers.set(() => {
      state.releaseTimer = null;
      // A newer state for the id means this one was already released.
      if (
        this.sessions.get(sessionId) === state &&
        !this.isConnected(sessionId)
      ) {
        this.sessions.delete(sessionId);
      }
    }, this.releaseGraceMs);
  }

  /**
   * Cancels every pending grace and starts no new one, for shutdown. Relay
   * sockets that finish closing after this leave their trackers in memory,
   * which goes with the process.
   */
  close(): void {
    this.closed = true;
    for (const state of this.sessions.values()) {
      this.cancelRelease(state);
    }
  }

  /** The session's rival state, for tests and diagnostics. */
  rivalsFor(sessionId: string): RivalState | null {
    return this.sessions.get(sessionId)?.rivals ?? null;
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
        playerDisplayName: null,
        track: null,
        infoJson: null,
        lastSample: null,
        fuelKgPerLiter: null,
        tracker: initialTrackerState(),
        rivals: initialRivalState(),
        rivalInfo: null,
        tankLiters: null,
        streamId: `strategy-${randomUUID()}`,
        seq: 0,
        releaseTimer: null,
      };
      this.sessions.set(sessionId, state);
    }
    return state;
  }

  private cancelRelease(state: SessionStrategy): void {
    if (state.releaseTimer !== null) {
      this.timers.clear(state.releaseTimer);
      state.releaseTimer = null;
    }
  }

  private onFrame(
    sessionId: string,
    state: SessionStrategy,
    frame: RawSdkFrame,
  ): StrategyMessage | null {
    state.tracker = stepTracker(state.tracker, frame).state;
    // Before session info the player's slot is unknown: track every car,
    // with no player to measure gap trends against.
    state.rivals = stepRivals(state.rivals, frame, {
      playerCarIdx: state.playerCarIdx ?? -1,
    });
    state.tankLiters = tankFrom(frame) ?? state.tankLiters;

    // After the steps above, which still latch pit road and caution bits.
    const sample = { tick: frame.SessionTick, timeS: frame.SessionTime };
    if (
      state.lastSample?.tick === sample.tick &&
      state.lastSample.timeS === sample.timeS
    ) {
      return null;
    }
    state.lastSample = sample;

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
        rivals: rivalsBlock(state, frame),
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

type FuelBlock = StrategyPayload["fuel"];
type FuelPlanReason = NonNullable<
  Extract<FuelBlock, { status: "insufficient_data" }>["reasons"]
>[number];

/** Core's reasons for no lap count or no plan, as the wire names them. */
const WIRE_REASON: Record<
  LapsLeftUnknownReason | InsufficientReason,
  FuelPlanReason
> = {
  clock_not_started: "clock_not_started",
  unlimited_time: "unlimited_time",
  no_positions: "leader_unknown",
  leader_unknown: "leader_unknown",
  leader_not_in_frame: "leader_unknown",
  no_session_laps: "no_race_distance",
  invalid_session_laps: "no_race_distance",
  no_time_remaining: "no_race_distance",
  unknown_leader_lap_time: "unknown_lap_time",
  unknown_player_lap_time: "unknown_lap_time",
  no_fuel_per_lap: "no_fuel_per_lap",
  too_few_sample_laps: "too_few_sample_laps",
  stale_fuel_per_lap: "stale_fuel_per_lap",
  tank_below_one_lap: "tank_below_one_lap",
  invalid_input: "invalid_input",
};

/**
 * The planner's result as the wire's fuel block. Without a tank size or a
 * race distance there is nothing to plan on, so the block says
 * `insufficient_data`, as `planFuel` does when the median is not ready. It
 * then says why, and carries the fuel use when that is known.
 */
/**
 * In a lap-limited race a car behind drives until the leader finishes. A stop
 * or slower laps by the cars ahead can still give it one lap more, which no
 * count can know in advance. Timed races carry this from the planner.
 */
function lapCountFollowsLeader(
  state: SessionStrategy,
  frame: RawSdkFrame,
  distance: LapsLeft,
): boolean {
  const player = state.tracker.options.playerCarIdx;
  const leader = frame.CarIdxPosition?.indexOf(1) ?? -1;
  return (
    distance.status === "ok" &&
    distance.kind === "laps" &&
    isRaceFrame(state, frame) &&
    player !== null &&
    leader >= 0 &&
    leader !== player
  );
}

/** The pit entry can be this much of a lap before the line. */
const PIT_ENTRY_LAPS = 0.1;

/** What a driver has to do about a plan, for the wire. */
function stopAdvice(result: FuelPlan, frame: RawSdkFrame) {
  // A stop planned at the finish line only fills the reserve. It is not one.
  const stop = result.stops.find(
    ({ inLap }) => inLap + 1 < frame.Lap + result.lapsRemaining,
  );
  return {
    canFinish: result.stops.length === 0,
    reachesFlag: result.dryOnLap === null,
    dryBeforeNextPit: result.dryBeforeNextPit,
    mayReachPits:
      !result.dryBeforeNextPit ||
      result.lapsOfFuel + PIT_ENTRY_LAPS >= 1 - frame.LapDistPct,
    nextStop:
      stop === undefined
        ? null
        : {
            inLap: stop.inLap,
            lapsFromNow: Math.max(0, stop.inLap - frame.Lap),
            addLiters: stop.addLiters,
          },
  };
}

function fuelBlock(state: SessionStrategy, frame: RawSdkFrame): FuelBlock {
  const lapTimeS = playerLapTimeS(state.tracker);
  const distance = sessionLapsLeft(state, frame);
  const fuelPerLap = plannedFuelPerLap(state.tracker);
  const { tankLiters } = state;
  const planOn = (sample: FuelPerLapSample | null) =>
    tankLiters === null || distance.status !== "ok"
      ? null
      : planFuel({
          currentLap: frame.Lap,
          player: {
            lapTimeS,
            lapFraction: frame.LapDistPct >= 1 ? 0 : frame.LapDistPct,
          },
          fuelLiters: frame.FuelLevel,
          tankLiters,
          fuelPerLap: sample,
          distance: distance.distance,
          reserveLiters:
            sample === null
              ? 0
              : defaultReserveLiters(sample.liters, tankLiters),
        });
  const result = planOn(fuelPerLap);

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
    const reasons: FuelPlanReason[] = [];
    if (distance.status !== "ok") {
      reasons.push(...distance.reasons.map((reason) => WIRE_REASON[reason]));
    }
    if (result !== null) {
      reasons.push(...result.reasons.map((reason) => WIRE_REASON[reason]));
    } else if (fuelPerLap === null) {
      reasons.push("no_fuel_per_lap");
    }
    if (state.tankLiters === null) {
      reasons.push("no_tank_size");
    }
    const known = knownFuelPerLap(state.tracker);
    // No plan is not a reason to let a car run dry. For the laps after a stop
    // or a caution, the stop comes from the fuel use that is known.
    const rough =
      known === null
        ? null
        : planOn({
            liters: known.litersPerLap,
            laps: MIN_SAMPLE_LAPS,
            lastSampleLap: frame.Lap - 1,
          });
    return {
      status: "insufficient_data",
      litersRemaining: frame.FuelLevel,
      litersPerLap: null,
      reasons: [...new Set(reasons)],
      known:
        known === null
          ? null
          : {
              litersPerLap: known.litersPerLap,
              lapsUntilEmpty: frame.FuelLevel / known.litersPerLap,
              source: known.source,
              ...(rough?.status === "ok" ? stopAdvice(rough, frame) : {}),
            },
      ...extra,
    };
  }
  const assumptions = new Set(result.assumptions);
  if (distance.status === "ok" && "assumptions" in distance) {
    for (const assumption of distance.assumptions ?? []) {
      assumptions.add(assumption);
    }
  }
  if (lapCountFollowsLeader(state, frame, distance)) {
    assumptions.add("player_laps_follow_leader_finish");
  }
  return {
    status: "estimated",
    litersRemaining: frame.FuelLevel,
    litersPerLap: result.fuelPerLapLiters,
    litersToAdd: result.fuelToAddLiters,
    lapsUntilEmpty: result.lapsOfFuel,
    ...stopAdvice(result, frame),
    reserveLiters: result.reserveLiters,
    reserveShortLiters: result.reserveShortLiters,
    lastLapShortOfReserve: result.lastLapShortOfReserve,
    assumptions: [...assumptions],
    ...extra,
  };
}

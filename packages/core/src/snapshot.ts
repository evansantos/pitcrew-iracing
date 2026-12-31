/**
 * One relay frame plus the latest session info as the snapshot a dashboard
 * shows (EVA-16). Pure, and everything stays in SI. The shapes match
 * `domain.snapshot` in `@pitcrew/protocol`, which this package can't import.
 *
 * SDK sentinels end here: position 0 (not classified), a lap time at or below
 * zero (none set yet), an empty car slot, a clock not started and a session
 * without a limit never reach a viewer.
 */
import {
  CAUTION_FLAGS,
  CHECKERED_FLAG,
  UNLIMITED_TIME_CUTOFF_S,
} from "./lap-tracker.js";
import {
  nextTireMeasurement,
  opponentsFromSlots,
  sessionLapsRemaining,
  type TireMeasurement,
} from "./telemetry.js";

/** The fields of a `relay.raw_frame` payload the snapshot reads. SDK names. */
export interface SnapshotFrame {
  SessionTime: number;
  SessionTimeRemain: number;
  SessionFlags: number;
  SessionLapsRemainEx: number;
  Speed: number;
  RPM: number;
  Gear: number;
  Throttle: number;
  Brake: number;
  Lap: number;
  LapDistPct: number;
  LapLastLapTime: number;
  LapBestLapTime: number;
  FuelLevel: number;
  FuelLevelPct: number;
  TrackTemp: number;
  AirTemp: number;
  PlayerCarPosition: number;
  PlayerCarClassPosition: number;
  PlayerCarMyIncidentCount: number;
  PlayerCarInPitStall: boolean;
  /** Missing until the relay sends it. */
  OnPitRoad?: boolean | undefined;
  CarIdxLapDistPct: readonly number[];
  CarIdxPosition: readonly number[];
  LFtempCL: number;
  LFtempCM: number;
  LFtempCR: number;
  RFtempCL: number;
  RFtempCM: number;
  RFtempCR: number;
  LRtempCL: number;
  LRtempCM: number;
  LRtempCR: number;
  RRtempCL: number;
  RRtempCM: number;
  RRtempCR: number;
  LFwearL: number;
  LFwearM: number;
  LFwearR: number;
  RFwearL: number;
  RFwearM: number;
  RFwearR: number;
  LRwearL: number;
  LRwearM: number;
  LRwearR: number;
  RRwearL: number;
  RRwearM: number;
  RRwearR: number;
}

/** The fields of a `session.info` payload the snapshot reads. */
export interface SnapshotSessionInfo {
  player: { carIdx: number; displayName: string };
  drivers: readonly {
    carIdx: number;
    carNumber: string;
    consent: boolean;
    displayName: string | null;
  }[];
}

export type SnapshotIdentity = { carNumber: string } & (
  | { consent: true; displayName: string }
  | { consent: false; displayName: null }
);

/** Who is in each car. Built once per session info, not once per frame. */
export interface SnapshotRoster {
  playerCarIdx: number;
  playerName: string;
  /** The other cars, by CarIdx. */
  cars: ReadonlyMap<number, SnapshotIdentity>;
}

export interface SnapshotTires {
  lf: TireMeasurement;
  rf: TireMeasurement;
  lr: TireMeasurement;
  rr: TireMeasurement;
}

/**
 * The flags a driver acts on, by their irsdk_Flags bits from the iRacing SDK
 * header. Assumed; to confirm against a real capture (EVA-63).
 */
const SHOWN_FLAGS = {
  red: CAUTION_FLAGS.RED,
  yellow: CAUTION_FLAGS.YELLOW | CAUTION_FLAGS.YELLOW_WAVING,
  caution: CAUTION_FLAGS.CAUTION | CAUTION_FLAGS.CAUTION_WAVING,
  oneLapToGreen: CAUTION_FLAGS.ONE_LAP_TO_GREEN,
  green: 0x0004,
  blue: 0x0020,
  white: 0x0002,
  checkered: CHECKERED_FLAG,
  black: 0x0001_0000,
  disqualified: 0x0002_0000,
  repair: 0x0010_0000,
} as const;

export type SessionFlag = keyof typeof SHOWN_FLAGS;

/** The flags out now, from `SessionFlags`. */
export function shownFlags(bits: number): SessionFlag[] {
  return (Object.keys(SHOWN_FLAGS) as SessionFlag[]).filter(
    (flag) => (bits & SHOWN_FLAGS[flag]) !== 0,
  );
}

export interface DomainSnapshot {
  sessionTimeSeconds: number;
  lap: number;
  lapDistPct: number;
  /** The sim's own counts, not the planner's. Null when it gives none. */
  session: { timeRemainSeconds: number | null; lapsRemaining: number | null };
  flags: SessionFlag[];
  onPitRoad: boolean;
  player: {
    speedMps: number;
    rpm: number;
    gear: number;
    throttle: number;
    brake: number;
    fuelLiters: number;
    fuelPct: number;
    lastLapSeconds: number | null;
    bestLapSeconds: number | null;
    position: number | null;
    classPosition: number | null;
    incidentCount: number;
    displayName: string;
  };
  track: { tempCelsius: number; airTempCelsius: number };
  tires: SnapshotTires;
  opponents: ({
    carIdx: number;
    position: number | null;
    lapDistPct: number;
  } & SnapshotIdentity)[];
  /** The raw frame has no corner damage, and 0 would claim there is none. */
  damage: null;
}

/** Shown for a car whose number iRacing left blank. */
const BLANK_CAR_NUMBER = "-";

/** A name is kept only where session info says the driver consents. */
export function snapshotRoster(info: SnapshotSessionInfo): SnapshotRoster {
  const cars = new Map<number, SnapshotIdentity>();
  for (const driver of info.drivers) {
    const carNumber =
      driver.carNumber.trim() === "" ? BLANK_CAR_NUMBER : driver.carNumber;
    cars.set(
      driver.carIdx,
      driver.consent && driver.displayName !== null
        ? { carNumber, consent: true, displayName: driver.displayName }
        : { carNumber, consent: false, displayName: null },
    );
  }
  return {
    playerCarIdx: info.player.carIdx,
    playerName: info.player.displayName,
    cars,
  };
}

/**
 * The four tyres after this frame. Each is the mean of its left, middle and
 * right readings. Feed every frame, or a pit-stall wear reading is missed.
 */
export function nextSnapshotTires(
  previous: SnapshotTires | null,
  frame: SnapshotFrame,
): SnapshotTires {
  const tire = (
    before: TireMeasurement | undefined,
    temps: readonly [number, number, number],
    wear: readonly [number, number, number],
  ) =>
    nextTireMeasurement(before ?? null, {
      tempCelsius: mean(temps),
      wearRemaining: mean(wear),
      lap: frame.Lap,
      inPitStall: frame.PlayerCarInPitStall,
    });
  return {
    lf: tire(
      previous?.lf,
      [frame.LFtempCL, frame.LFtempCM, frame.LFtempCR],
      [frame.LFwearL, frame.LFwearM, frame.LFwearR],
    ),
    rf: tire(
      previous?.rf,
      [frame.RFtempCL, frame.RFtempCM, frame.RFtempCR],
      [frame.RFwearL, frame.RFwearM, frame.RFwearR],
    ),
    lr: tire(
      previous?.lr,
      [frame.LRtempCL, frame.LRtempCM, frame.LRtempCR],
      [frame.LRwearL, frame.LRwearM, frame.LRwearR],
    ),
    rr: tire(
      previous?.rr,
      [frame.RRtempCL, frame.RRtempCM, frame.RRtempCR],
      [frame.RRwearL, frame.RRwearM, frame.RRwearR],
    ),
  };
}

/**
 * The snapshot for one frame. An occupied slot that session info doesn't name
 * is left out: the wire has no pace car flag, so it may be the pace car.
 */
export function domainSnapshot(
  frame: SnapshotFrame,
  roster: SnapshotRoster,
  tires: SnapshotTires,
): DomainSnapshot {
  const opponents: DomainSnapshot["opponents"] = [];
  for (const slot of opponentsFromSlots({
    lapDistPct: frame.CarIdxLapDistPct,
    position: frame.CarIdxPosition,
    playerCarIdx: roster.playerCarIdx,
  })) {
    const identity = roster.cars.get(slot.carIdx);
    if (identity !== undefined) {
      opponents.push({ ...slot, ...identity });
    }
  }
  return {
    sessionTimeSeconds: frame.SessionTime,
    lap: frame.Lap,
    lapDistPct: frame.LapDistPct,
    session: {
      timeRemainSeconds:
        frame.SessionTimeRemain >= UNLIMITED_TIME_CUTOFF_S
          ? null
          : nonNegativeOrNull(frame.SessionTimeRemain),
      lapsRemaining: nonNegativeOrNull(
        sessionLapsRemaining(frame.SessionLapsRemainEx),
      ),
    },
    flags: shownFlags(frame.SessionFlags),
    onPitRoad: frame.OnPitRoad === true || frame.PlayerCarInPitStall,
    player: {
      speedMps: frame.Speed,
      rpm: frame.RPM,
      gear: frame.Gear,
      throttle: frame.Throttle,
      brake: frame.Brake,
      fuelLiters: frame.FuelLevel,
      fuelPct: frame.FuelLevelPct,
      lastLapSeconds: positiveOrNull(frame.LapLastLapTime),
      bestLapSeconds: positiveOrNull(frame.LapBestLapTime),
      position: positiveOrNull(frame.PlayerCarPosition),
      classPosition: positiveOrNull(frame.PlayerCarClassPosition),
      incidentCount: frame.PlayerCarMyIncidentCount,
      displayName: roster.playerName,
    },
    track: { tempCelsius: frame.TrackTemp, airTempCelsius: frame.AirTemp },
    tires,
    opponents,
    damage: null,
  };
}

function mean([a, b, c]: readonly [number, number, number]): number {
  return (a + b + c) / 3;
}

function nonNegativeOrNull(value: number | null): number | null {
  return value !== null && value >= 0 ? value : null;
}

function positiveOrNull(value: number): number | null {
  return value > 0 ? value : null;
}

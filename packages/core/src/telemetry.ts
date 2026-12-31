/** iRacing sends this when the session is timed, not lap-limited. */
export const NOT_LAP_LIMITED = 32767;

export interface SnapshotOpponent {
  carIdx: number;
  lapDistPct: number;
  position: number | null;
}

export interface TireMeasurement {
  wearRemaining: number;
  tempCelsius: number;
  /** Null until the first pit-stall reading. A mid-stint join is not a stall measurement. */
  measuredOnLap: number | null;
}

export interface TireSample {
  wearRemaining: number;
  tempCelsius: number;
  lap: number;
  inPitStall: boolean;
}

export interface OpponentSlots {
  lapDistPct: readonly number[];
  position: readonly number[];
  /** `DriverInfo.DriverCarIdx` from session info. */
  playerCarIdx: number;
  /**
   * Car index of the `DriverInfo.Drivers` entry with `CarIsPaceCar: 1`.
   * Omit when the session has no pace car. Do not assume car index 0.
   */
  paceCarIdx?: number;
}

/**
 * Empty slots (lap distance -1) never become opponents. The wire allows any
 * value from -1 up, and no distance below 0 is a place on track.
 * The player's own car and the pace car are not opponents.
 * Position 0 is "not classified" and becomes null, so the sentinel stays off the UI.
 */
export function opponentsFromSlots(slots: OpponentSlots): SnapshotOpponent[] {
  const { lapDistPct, position, playerCarIdx, paceCarIdx } = slots;
  if (lapDistPct.length !== position.length) {
    throw new Error("CarIdx arrays must be the same length");
  }

  const opponents: SnapshotOpponent[] = [];
  for (let carIdx = 0; carIdx < lapDistPct.length; carIdx += 1) {
    const distance = lapDistPct[carIdx];
    const rawPosition = position[carIdx];
    if (distance === undefined || rawPosition === undefined) {
      continue;
    }
    if (distance < 0 || carIdx === playerCarIdx || carIdx === paceCarIdx) {
      continue;
    }
    opponents.push({
      carIdx,
      lapDistPct: distance,
      position: rawPosition === 0 ? null : rawPosition,
    });
  }
  return opponents;
}

/** 32767 never leaves core. Callers render null as "not lap-limited". */
export function sessionLapsRemaining(
  sessionLapsRemainEx: number,
): number | null {
  if (sessionLapsRemainEx === NOT_LAP_LIMITED) {
    return null;
  }
  return sessionLapsRemainEx;
}

/**
 * Wear is a pit-stall measurement. A sample between stops keeps the last stall
 * reading and its lap. It is not blended toward the next stop. Temperature is live.
 */
export function nextTireMeasurement(
  previous: TireMeasurement | null,
  sample: TireSample,
): TireMeasurement {
  if (sample.inPitStall) {
    return {
      wearRemaining: sample.wearRemaining,
      tempCelsius: sample.tempCelsius,
      measuredOnLap: sample.lap,
    };
  }

  if (previous === null) {
    return {
      wearRemaining: sample.wearRemaining,
      tempCelsius: sample.tempCelsius,
      measuredOnLap: null,
    };
  }

  return {
    wearRemaining: previous.wearRemaining,
    tempCelsius: sample.tempCelsius,
    measuredOnLap: previous.measuredOnLap,
  };
}

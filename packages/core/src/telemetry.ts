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
  measuredOnLap: number;
}

export interface TireSample {
  wearRemaining: number;
  tempCelsius: number;
  lap: number;
  inPitStall: boolean;
}

/**
 * Empty slots (lap distance -1) never become opponents.
 * Position 0 is "not classified" and becomes null, so the sentinel stays off the UI.
 */
export function opponentsFromSlots(
  lapDistPct: readonly number[],
  position: readonly number[],
): SnapshotOpponent[] {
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
    if (distance === -1) {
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
  if (previous === null || sample.inPitStall) {
    return {
      wearRemaining: sample.wearRemaining,
      tempCelsius: sample.tempCelsius,
      measuredOnLap: sample.lap,
    };
  }

  return {
    wearRemaining: previous.wearRemaining,
    tempCelsius: sample.tempCelsius,
    measuredOnLap: previous.measuredOnLap,
  };
}

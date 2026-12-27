import {
  analyzeSectors,
  compareSectors,
  DEFAULT_SECTOR_COUNT,
  type DroppedLapReason,
  type LapDelta,
  type LapInsufficientReason,
  lapDelta,
  lapTrace,
  type RecordedLap,
  splitLaps,
} from "@pitcrew/core";
import type { LoadedLap } from "./replay";

/**
 * Lap comparison for the replay page (EVA-33). Every number here comes from
 * the lap analysis in `@pitcrew/core`; this file only picks the loaded lap
 * out of core's result and shapes it for the chart and the sector table.
 */

/**
 * Core's reasons, plus `truncated`: the read stopped partway through a very
 * long lap (`LoadedLap.truncated`), so its end line was never loaded.
 */
export type LapUnavailableReason =
  | DroppedLapReason
  | LapInsufficientReason
  | "truncated";

export type LoadedLapAnalysis =
  | { status: "ok"; lap: RecordedLap }
  | { status: "unavailable"; reason: LapUnavailableReason };

/**
 * The loaded lap as core sees it, line to line.
 *
 * A lap's own frames start just after the line and end just before it, so
 * they hold no crossing and core would drop the lap. The frames of the
 * neighbouring laps supply the samples on the far side of each crossing.
 * Those neighbours come back from core as dropped fragments and are ignored.
 *
 * When the read was truncated, core can't see the lap reach the line and
 * says the recording ended there (`no_end_crossing`). That would mislead, so
 * the reason becomes `truncated` (EVA-81). Other reasons are kept.
 */
export function analyzeLoadedLap(
  loaded: Pick<LoadedLap, "before" | "frames" | "after"> &
    Partial<Pick<LoadedLap, "truncated">>,
  lap: number,
): LoadedLapAnalysis {
  const analysis = analyzeLapFrames(loaded, lap);
  if (
    loaded.truncated === true &&
    analysis.status === "unavailable" &&
    analysis.reason === "no_end_crossing"
  ) {
    return { status: "unavailable", reason: "truncated" };
  }
  return analysis;
}

function analyzeLapFrames(
  loaded: Pick<LoadedLap, "before" | "frames" | "after">,
  lap: number,
): LoadedLapAnalysis {
  const split = splitLaps([
    ...loaded.before,
    ...loaded.frames,
    ...loaded.after,
  ]);
  if (split.status === "ok") {
    const found = split.laps.find((candidate) => candidate.lap === lap);
    if (found !== undefined) {
      return { status: "ok", lap: found };
    }
  }
  const dropped = split.dropped.find((fragment) => fragment.lap === lap);
  if (dropped !== undefined) {
    return { status: "unavailable", reason: dropped.reason };
  }
  if (split.status !== "ok") {
    return {
      status: "unavailable",
      reason: split.reasons[0] ?? "no_complete_lap",
    };
  }
  return { status: "unavailable", reason: "no_complete_lap" };
}

export interface SectorRow {
  /** 0-based. */
  sector: number;
  timeS: number;
  compareTimeS: number;
  /** Selected minus comparison. Positive is slower. */
  deltaS: number;
  /** The one sector where the selected lap lost the most time, if it lost any. */
  weakest: boolean;
}

export interface LapComparison {
  /** Selected lap against the comparison lap on core's distance grid. */
  delta: LapDelta;
  sectors: SectorRow[];
  lapTimeS: number;
  compareLapTimeS: number;
}

/** The selected lap against the comparison lap: delta trace and sectors. */
export function compareLaps(
  selected: RecordedLap,
  comparison: RecordedLap,
  sectorCount: number = DEFAULT_SECTOR_COUNT,
): LapComparison {
  const delta = lapDelta(lapTrace(selected), lapTrace(comparison));
  const analysis = analyzeSectors([selected, comparison], sectorCount);
  const sectors: SectorRow[] = [];
  if (analysis.status === "ok") {
    const own = analysis.laps[0]?.splits ?? [];
    const reference = analysis.laps[1]?.splits ?? [];
    for (const entry of compareSectors(own, reference)) {
      const split = own.find((item) => item.sector === entry.sector);
      const match = reference.find((item) => item.sector === entry.sector);
      if (split === undefined || match === undefined) {
        continue;
      }
      sectors.push({
        sector: entry.sector,
        timeS: split.timeS,
        compareTimeS: match.timeS,
        deltaS: entry.deltaS,
        weakest: entry.weakest,
      });
    }
  }
  return {
    delta,
    sectors,
    lapTimeS: selected.lapTimeS,
    compareLapTimeS: comparison.lapTimeS,
  };
}

/** Series for uPlot: lap distance, then seconds gained or lost. */
export function deltaChartData(delta: LapDelta): [number[], number[]] {
  return [delta.distance, delta.deltaS];
}

/** Smallest half-height of the delta chart, in seconds. */
const MIN_DELTA_RANGE_S = 0.1;

/**
 * The delta chart's y range: symmetric around zero, so the zero line sits in
 * the middle and gains and losses read at the same scale.
 */
export function deltaRange(min: number, max: number): [number, number] {
  const extent = Math.max(
    Math.abs(Number.isFinite(min) ? min : 0),
    Math.abs(Number.isFinite(max) ? max : 0),
    MIN_DELTA_RANGE_S,
  );
  return [-extent, extent];
}

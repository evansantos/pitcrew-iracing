/**
 * Lap delta and sector analysis from recorded frames (EVA-20, C-05).
 *
 * Input is the player's samples from `relay.raw_frame` payloads, in the order
 * they were recorded. Everything is seconds, meters per second and lap
 * distance as a fraction of the lap (0 to 1). Written fresh against
 * hand-worked goldens; the legacy `lap-delta.ts` and `sector-analyzer.ts`
 * were read as reference only.
 *
 * How a lap is found: lap distance is unwrapped into continuous progress
 * (distance plus the number of times it wrapped past the line), so a lap is
 * the stretch from progress k to k + 1. The line crossing time is
 * interpolated between the two samples on either side of the line. The SDK
 * `Lap` counter only labels a lap; it never moves the line, because it can
 * tick a sample before or after the distance wraps.
 *
 * Small backwards steps in lap distance (jitter, or the car rolling back)
 * never count as progress: time at a distance is the first time the car got
 * there, so time along a lap never goes backwards.
 *
 * A bad sample (see `invalid_sample`) is treated as if it were missing
 * (EVA-81). When the good samples either side of a hole of bad samples are
 * close enough to follow each other anyway (within `maxSampleGapS` in time
 * and `maxDistanceStep` in distance, across the line too), the hole is
 * skipped and nothing breaks, so a bad sample at the line costs no lap and
 * the crossing is interpolated from the good neighbours. This holds anywhere
 * in a lap, not only at the line. A longer hole still breaks.
 *
 * Frames that never reached the recording leave the same kind of hole with no
 * bad sample in it. A stored recording only has this kind, because ingest
 * rejects invalid frames. It is found from the time step: two or more frames
 * missing at the frame rate around it is a hole (EVA-100), one is not (see
 * `MIN_MISSING_FRAMES` and `RATE_WINDOW_STEPS`). The count is an estimate
 * until a real capture shows how even the frames are (EVA-63).
 *
 * A bridged hole is recorded on the lap (`bridged`, `bridgedSamples`) so a
 * lap with an interpolated stretch cannot silently become the best lap or a
 * sector best (EVA-87). `LapDistPct` below 0 is iRacing's out-of-world
 * reading (tow, reset, not in the car). Those samples are never bridged:
 * a short -1 blip can hide a nearby reset that returns within 5% of a lap.
 */

/** The fields of a `relay.raw_frame` payload this module reads. SDK names. */
export interface LapSample {
  /** Seconds since session start. */
  SessionTime: number;
  /** SDK lap counter. Only used to label laps. */
  Lap: number;
  /** Lap distance, 0 to 1. */
  LapDistPct: number;
  /** Meters per second. */
  Speed: number;
  /** 0 to 1. */
  Throttle: number;
  /** 0 to 1. */
  Brake: number;
}

export interface LapSplitOptions {
  /** A completed lap with fewer samples than this is dropped. Defaults to 50. */
  minSamplesPerLap?: number;
  /**
   * A step in `SessionTime` longer than this, or any step backwards, breaks
   * the recording there. Defaults to 1 second.
   */
  maxSampleGapS?: number;
  /**
   * A single step in lap distance larger than this fraction of a lap, either
   * way, is a jump (tow, reset, teleport) and breaks the recording there.
   * Must be below 0.5. Defaults to 0.05.
   */
  maxDistanceStep?: number;
}

/** One point along a lap. */
export interface LapPoint {
  /** Lap distance, 0 to 1. */
  distance: number;
  /** Seconds since this lap's line crossing. */
  timeS: number;
  speed: number;
  throttle: number;
  brake: number;
}

/** A lap that started and finished at the line with no break in between. */
export interface RecordedLap {
  /** SDK `Lap` value during this lap. */
  lap: number;
  /** `SessionTime` at the start line crossing, interpolated. */
  startSessionTimeS: number;
  /** Line to line, interpolated at both ends. */
  lapTimeS: number;
  /**
   * Samples recorded during the lap, including any skipped as backwards.
   * Bad samples in a bridged hole are not counted.
   */
  sampleCount: number;
  /** Samples skipped because lap distance stepped backwards. */
  backwardSamples: number;
  /**
   * True when a short hole was bridged on this lap, including a hole that
   * straddles the start or finish line. A hole is one or more invalid
   * samples, or at least two missing frames in a row. A single missing frame
   * is interpolated without a mark.
   */
  bridged: boolean;
  /**
   * Samples missing from the bridged holes that overlap this lap: the
   * invalid samples skipped, or for a hole with none, the number of frames
   * the time step had room for. A hole on the line counts on both laps it
   * interpolates.
   */
  bridgedSamples: number;
  /**
   * Distance strictly increasing from 0 (the start crossing) to 1 (the
   * finish crossing). Time never decreases.
   */
  points: LapPoint[];
}

export type DroppedLapReason =
  /** The recording began mid-lap: recording start, out-lap from the pits. */
  | "no_start_crossing"
  /** The lap never reached the line: recording end, in-lap to the pits. */
  | "no_end_crossing"
  /**
   * `SessionTime` jumped past `maxSampleGapS` or went backwards. Also a
   * shorter run of missing frames in which the car, at its last speed, covers
   * more than `maxDistanceStep`, as on a short oval.
   */
  | "time_gap"
  /** Lap distance jumped past `maxDistanceStep` in one sample. */
  | "position_jump"
  /**
   * A sample with a field that is not a finite number, or lap distance
   * outside 0 to 1, in a hole too long to bridge: the good samples either
   * side are further apart than `maxSampleGapS` or `maxDistanceStep`. Bad
   * samples are always skipped; a short hole is bridged without a break.
   * `LapDistPct` below 0 is out of the world and always breaks, even when
   * the hole is short.
   */
  | "invalid_sample"
  /** Line to line, but fewer samples than `minSamplesPerLap`. */
  | "too_few_samples";

export interface DroppedLap {
  /** SDK `Lap` value during the fragment. */
  lap: number;
  reason: DroppedLapReason;
  /** First point of the fragment (a line crossing or the first sample). */
  startSessionTimeS: number;
  /** Last point of the fragment (a line crossing or the last sample). */
  endSessionTimeS: number;
  sampleCount: number;
}

export type LapInsufficientReason =
  | "no_samples"
  /** The recording is one sample long. */
  | "single_sample"
  | "no_complete_lap"
  /**
   * Options out of range, or fewer than two good samples left once bad ones
   * are skipped (so one good sample among bad ones is this, not
   * `single_sample`).
   */
  | "invalid_input";

export interface LapsInsufficient {
  status: "insufficient_data";
  reasons: LapInsufficientReason[];
  /** Why each fragment was dropped, when the samples got that far. */
  dropped: DroppedLap[];
}

export interface LapSplit {
  status: "ok";
  /** Completed laps in recording order. */
  laps: RecordedLap[];
  dropped: DroppedLap[];
}

export type LapSplitResult = LapSplit | LapsInsufficient;

/** Distance-resampled lap, columns on a fixed grid. Ready for a chart. */
export interface LapTrace {
  lap: number;
  lapTimeS: number;
  /** Grid of lap distance, 0 to 1 inclusive, evenly spaced. */
  distance: number[];
  /** Seconds since the line at each grid point. Never decreases. */
  timeS: number[];
  speed: number[];
  throttle: number[];
  brake: number[];
}

export interface LapDelta {
  lap: number;
  referenceLap: number;
  distance: number[];
  /** Lap time minus reference time at each grid point. Positive is slower. */
  deltaS: number[];
  /** Lap time minus reference lap time. Equals the last `deltaS`. */
  finalDeltaS: number;
}

/** A sector count (equal distance) or the interior boundaries in (0, 1). */
export type SectorSpec = number | readonly number[];

export interface SectorSplit {
  /** 0-based sector index. */
  sector: number;
  startDistance: number;
  endDistance: number;
  timeS: number;
  /** Speed at the start boundary, interpolated. */
  entrySpeed: number;
  /** Lowest speed in the sector, boundaries included. */
  minSpeed: number;
  /** Speed at the end boundary, interpolated. */
  exitSpeed: number;
}

export interface LapSectors {
  /** Index into the laps passed in. */
  lapIndex: number;
  lap: number;
  lapTimeS: number;
  splits: SectorSplit[];
}

export interface SectorBest {
  sector: number;
  timeS: number;
  /** Earliest lap with this time, as an index into the laps passed in. */
  lapIndex: number;
  lap: number;
}

export interface SectorAnalysis {
  status: "ok";
  /** Full boundary list, from 0 to 1. */
  boundaries: number[];
  laps: LapSectors[];
  best: SectorBest[];
  /** Sum of the best sector times. */
  theoreticalBestS: number;
}

export type SectorAnalysisResult = SectorAnalysis | LapsInsufficient;

export interface SectorDelta {
  sector: number;
  /** Sector time minus reference sector time. Positive is slower. */
  deltaS: number;
  /** True for the single sector that lost the most time, if any lost time. */
  weakest: boolean;
}

export interface LapAnalysisOptions extends LapSplitOptions {
  /** Grid points for traces and deltas. At least 2. Defaults to 501. */
  gridPoints?: number;
  /** Defaults to 3 equal sectors. */
  sectors?: SectorSpec;
}

export interface LapAnalysis {
  status: "ok";
  laps: RecordedLap[];
  dropped: DroppedLap[];
  /**
   * Fastest completed lap that was not bridged, earliest on a tie. Index
   * into `laps`. Bridged laps stay in `laps` but are not picked. When every
   * lap was bridged, the fastest of those is used so analysis still has a
   * reference.
   */
  bestLapIndex: number;
  /** One trace per lap, in the same order as `laps`. */
  traces: LapTrace[];
  /** Each lap against the best lap, in the same order as `laps`. */
  deltas: LapDelta[];
  sectors: SectorAnalysis;
}

export type LapAnalysisResult = LapAnalysis | LapsInsufficient;

export const DEFAULT_GRID_POINTS = 501;
export const DEFAULT_SECTOR_COUNT = 3;
const DEFAULT_MIN_SAMPLES_PER_LAP = 50;
const DEFAULT_MAX_SAMPLE_GAP_S = 1;
const DEFAULT_MAX_DISTANCE_STEP = 0.05;
/**
 * Frames missing in a row before a step counts as a hole. One is not enough:
 * at 20 Hz a single lost message, or one sent late, would mark nearly every
 * lap, and once every lap is bridged the best lap falls back to the fastest
 * bridged one.
 */
const MIN_MISSING_FRAMES = 2;
/**
 * Steps looked at on each side of a step to find the frame rate around it.
 * The replay page loads one lap with 40 frames of each neighbour
 * (`NEIGHBOUR_FRAMES` in apps/web/lib/replay.ts). 20 is well inside that, so
 * a step of the lap, the ones over its lines included, sees the same steps
 * there as in the whole recording, and gets the same mark. The exception is a
 * car that stands still at the line for longer than those 40 frames: the page
 * then doesn't load all of the step's surroundings, or of the lap.
 */
const RATE_WINDOW_STEPS = 20;
/** How much faster than its last step a car may have gone while frames were missing. */
const MAX_DROPOUT_PACE = 1.5;

interface ResolvedSplitOptions {
  minSamplesPerLap: number;
  maxSampleGapS: number;
  maxDistanceStep: number;
}

function resolveSplitOptions(
  options: LapSplitOptions,
): ResolvedSplitOptions | null {
  const minSamplesPerLap =
    options.minSamplesPerLap ?? DEFAULT_MIN_SAMPLES_PER_LAP;
  const maxSampleGapS = options.maxSampleGapS ?? DEFAULT_MAX_SAMPLE_GAP_S;
  const maxDistanceStep = options.maxDistanceStep ?? DEFAULT_MAX_DISTANCE_STEP;
  const valid =
    Number.isInteger(minSamplesPerLap) &&
    minSamplesPerLap >= 2 &&
    Number.isFinite(maxSampleGapS) &&
    maxSampleGapS > 0 &&
    Number.isFinite(maxDistanceStep) &&
    maxDistanceStep > 0 &&
    maxDistanceStep < 0.5;
  return valid ? { minSamplesPerLap, maxSampleGapS, maxDistanceStep } : null;
}

function isValidSample(sample: LapSample): boolean {
  return (
    Number.isFinite(sample.SessionTime) &&
    Number.isFinite(sample.Lap) &&
    Number.isFinite(sample.LapDistPct) &&
    sample.LapDistPct >= 0 &&
    sample.LapDistPct <= 1 &&
    Number.isFinite(sample.Speed) &&
    Number.isFinite(sample.Throttle) &&
    Number.isFinite(sample.Brake)
  );
}

/**
 * iRacing reports `LapDistPct` below 0 when the car is not in the world
 * (tow, reset, garage). That is a real event, not a dropped frame.
 */
function isOutOfWorld(sample: LapSample): boolean {
  return Number.isFinite(sample.LapDistPct) && sample.LapDistPct < 0;
}

type BreakReason = "time_gap" | "position_jump" | "invalid_sample";

/** From one good sample to the next one in the same run. */
interface Step {
  /** `SessionTime` of the good sample before the step. */
  afterS: number;
  /** `SessionTime` of the good sample after the step. */
  beforeS: number;
  /** Bad samples skipped in between. */
  skipped: number;
}

/** A step over a short hole that was bridged without breaking the run. */
interface BridgedHole extends Step {
  /** Bad samples skipped, or frames missing. Never 0. */
  skipped: number;
}

interface Run {
  samples: LapSample[];
  startBreak: BreakReason | null;
  endBreak: BreakReason | null;
  /** One entry per pair of neighbouring `samples`. */
  steps: Step[];
}

/** Wrap count change for a step in lap distance: +1 past the line, -1 back. */
export function wrapChange(previous: number, current: number): number {
  const step = current - previous;
  if (step < -0.5) {
    return 1;
  }
  if (step > 0.5) {
    return -1;
  }
  return 0;
}

function splitRuns(
  samples: readonly LapSample[],
  options: ResolvedSplitOptions,
): Run[] {
  const runs: Run[] = [];
  let current: Run | null = null;
  let previous: LapSample | null = null;
  // Count of bad samples since the last good one. The hole only cuts once a
  // good sample follows, and only when that sample could not have followed
  // the last good one anyway, or when the hole includes an out-of-world
  // reading. A short hole of other bad samples is bridged. Bad samples at
  // either end of the recording leave the end reasons alone.
  let skipped = 0;
  let outOfWorld = false;
  for (const sample of samples) {
    if (!isValidSample(sample)) {
      skipped += 1;
      if (isOutOfWorld(sample)) {
        outOfWorld = true;
      }
      continue;
    }
    if (current === null || previous === null) {
      current = {
        samples: [sample],
        startBreak: null,
        endBreak: null,
        steps: [],
      };
      runs.push(current);
      previous = sample;
      skipped = 0;
      outOfWorld = false;
      continue;
    }
    const dt = sample.SessionTime - previous.SessionTime;
    const unwrappedStep =
      sample.LapDistPct +
      wrapChange(previous.LapDistPct, sample.LapDistPct) -
      previous.LapDistPct;
    const timeBreak = dt < 0 || dt > options.maxSampleGapS;
    const distanceBreak = Math.abs(unwrappedStep) > options.maxDistanceStep;
    let cut: BreakReason | null = null;
    if (skipped > 0 && (outOfWorld || timeBreak || distanceBreak)) {
      cut = "invalid_sample";
    } else if (timeBreak) {
      cut = "time_gap";
    } else if (distanceBreak) {
      cut = drovePastLimit(current, dt, unwrappedStep)
        ? "time_gap"
        : "position_jump";
    }
    if (cut !== null) {
      current.endBreak = cut;
      current = {
        samples: [sample],
        startBreak: cut,
        endBreak: null,
        steps: [],
      };
      runs.push(current);
    } else {
      current.samples.push(sample);
      current.steps.push({
        afterS: previous.SessionTime,
        beforeS: sample.SessionTime,
        skipped,
      });
    }
    previous = sample;
    skipped = 0;
    outOfWorld = false;
  }
  return runs;
}

/**
 * Whether missing frames explain a long distance step: the car went no more
 * than `MAX_DROPOUT_PACE` times as far as the last step's pace takes it. The
 * recording has no track length, so `Speed` can't answer this.
 */
function drovePastLimit(run: Run, dt: number, distanceStep: number): boolean {
  const [a, b] = run.samples.slice(-2);
  if (a === undefined || b === undefined) {
    return false;
  }
  const lastDt = b.SessionTime - a.SessionTime;
  const lastStep =
    b.LapDistPct + wrapChange(a.LapDistPct, b.LapDistPct) - a.LapDistPct;
  return (
    lastDt > 0 &&
    missingFrames(dt, lastDt) >= MIN_MISSING_FRAMES &&
    distanceStep > 0 &&
    distanceStep <= MAX_DROPOUT_PACE * (lastStep / lastDt) * dt
  );
}

/** Frames that would fit in a step of `dt` seconds, at one per `interval`. */
function missingFrames(dt: number, interval: number): number {
  return Math.round(dt / interval) - 1;
}

/**
 * The steps of one run that were bridged over a hole.
 *
 * The normal time between frames around a step is the median of the steps up
 * to `RATE_WINDOW_STEPS` either side and the step itself. A few holes don't
 * move it, and when the frame rate changes, each part longer than
 * `RATE_WINDOW_STEPS` is judged by its own rate. A shorter slow part looks the
 * same as a few holes in a row and is marked. A stretch where more than half
 * of those steps are long reads as a slower frame rate, not as holes. Steps of
 * 0 (a repeated `SessionTime`) say nothing about the rate and are left out.
 */
function bridgedHoles(steps: readonly Step[]): BridgedHole[] {
  const times = steps.map((step) => step.beforeS - step.afterS);
  const holes: BridgedHole[] = [];
  for (const [index, step] of steps.entries()) {
    if (step.skipped > 0) {
      holes.push(step);
      continue;
    }
    const dt = step.beforeS - step.afterS;
    const nearby = times
      .slice(
        Math.max(0, index - RATE_WINDOW_STEPS),
        index + RATE_WINDOW_STEPS + 1,
      )
      .filter((time) => time > 0);
    // A step is a hole against the median only if it is one against more than
    // half of the steps. Counting those first saves sorting for every step.
    const muchShorter = nearby.filter(
      (time) => missingFrames(dt, time) >= MIN_MISSING_FRAMES,
    ).length;
    if (muchShorter <= nearby.length / 2) {
      continue;
    }
    nearby.sort((a, b) => a - b);
    const interval = nearby[Math.floor(nearby.length / 2)];
    if (interval !== undefined) {
      holes.push({ ...step, skipped: missingFrames(dt, interval) });
    }
  }
  return holes;
}

interface Fragment {
  /** Progress at the fragment's line, so local distance is progress - base. */
  base: number;
  /** Absolute times (SessionTime) until the lap is closed. */
  points: LapPoint[];
  lapValues: number[];
  sampleCount: number;
  backwardSamples: number;
  hasStart: boolean;
}

function newFragment(base: number, hasStart: boolean): Fragment {
  return {
    base,
    points: [],
    lapValues: [],
    sampleCount: 0,
    backwardSamples: 0,
    hasStart,
  };
}

function labelLap(fragment: Fragment): number {
  const middle = fragment.lapValues[Math.floor(fragment.lapValues.length / 2)];
  return middle ?? 0;
}

function lerp(a: number, b: number, f: number): number {
  return a + f * (b - a);
}

function lerpPoint(a: LapPoint, b: LapPoint, f: number): LapPoint {
  return {
    distance: lerp(a.distance, b.distance, f),
    timeS: lerp(a.timeS, b.timeS, f),
    speed: lerp(a.speed, b.speed, f),
    throttle: lerp(a.throttle, b.throttle, f),
    brake: lerp(a.brake, b.brake, f),
  };
}

function splitRun(
  run: Run,
  options: ResolvedSplitOptions,
  laps: RecordedLap[],
  dropped: DroppedLap[],
): void {
  const first = run.samples[0];
  if (first === undefined) {
    return;
  }
  const holes = bridgedHoles(run.steps);
  let wraps = 0;
  let previousDistance = first.LapDistPct;
  // `best` is the last sample that set a new high in progress, with its
  // distance held as absolute progress.
  let best: LapPoint | null = null;
  let fragment = newFragment(Math.floor(first.LapDistPct), false);

  const closeAsDropped = (
    reason: DroppedLapReason,
    endSessionTimeS: number,
  ): void => {
    dropped.push({
      lap: labelLap(fragment),
      reason,
      startSessionTimeS: fragment.points[0]?.timeS ?? endSessionTimeS,
      endSessionTimeS,
      sampleCount: fragment.sampleCount,
    });
  };

  for (const sample of run.samples) {
    wraps += wrapChange(previousDistance, sample.LapDistPct);
    previousDistance = sample.LapDistPct;
    const progress = sample.LapDistPct + wraps;
    const point: LapPoint = {
      distance: progress,
      timeS: sample.SessionTime,
      speed: sample.Speed,
      throttle: sample.Throttle,
      brake: sample.Brake,
    };

    if (best !== null && progress <= best.distance) {
      fragment.sampleCount += 1;
      fragment.backwardSamples += 1;
      fragment.lapValues.push(sample.Lap);
      continue;
    }

    const line = fragment.base + 1;
    if (best !== null && progress >= line) {
      const crossing = lerpPoint(
        best,
        point,
        (line - best.distance) / (progress - best.distance),
      );
      crossing.distance = line;
      fragment.points.push(crossing);
      if (!fragment.hasStart) {
        closeAsDropped(run.startBreak ?? "no_start_crossing", crossing.timeS);
      } else if (fragment.sampleCount < options.minSamplesPerLap) {
        closeAsDropped("too_few_samples", crossing.timeS);
      } else {
        laps.push(closeLap(fragment, holes));
      }
      fragment = newFragment(line, true);
      fragment.points.push({ ...crossing });
    }

    fragment.sampleCount += 1;
    fragment.lapValues.push(sample.Lap);
    if (fragment.points.length === 0 || progress > fragment.base) {
      fragment.points.push(point);
    }
    best = point;
  }

  const lastTime =
    run.samples[run.samples.length - 1]?.SessionTime ?? first.SessionTime;
  if (run.endBreak !== null) {
    closeAsDropped(run.endBreak, lastTime);
  } else if (fragment.hasStart) {
    closeAsDropped("no_end_crossing", lastTime);
  } else {
    closeAsDropped(run.startBreak ?? "no_start_crossing", lastTime);
  }
}

function holeOverlapsLap(
  hole: BridgedHole,
  startS: number,
  endS: number,
): boolean {
  // Strict bounds: a hole that ends on a good sample sitting on the finish
  // line interpolates only the lap that finishes there. The next lap starts
  // on that good sample, so it is not marked. The same holds in reverse when
  // the last good sample before a hole sits on the start line.
  return hole.afterS < endS && hole.beforeS > startS;
}

function closeLap(
  fragment: Fragment,
  holes: readonly BridgedHole[],
): RecordedLap {
  const start = fragment.points[0];
  const end = fragment.points[fragment.points.length - 1];
  const startTime = start?.timeS ?? 0;
  const endTime = end?.timeS ?? startTime;
  const points = fragment.points.map((point) => ({
    ...point,
    distance: point.distance - fragment.base,
    timeS: point.timeS - startTime,
  }));
  // Pin the ends so the lap runs exactly from 0 to 1.
  const firstPoint = points[0];
  const lastPoint = points[points.length - 1];
  if (firstPoint !== undefined) {
    firstPoint.distance = 0;
    firstPoint.timeS = 0;
  }
  if (lastPoint !== undefined) {
    lastPoint.distance = 1;
  }
  const overlapping = holes.filter((hole) =>
    holeOverlapsLap(hole, startTime, endTime),
  );
  const bridgedSamples = overlapping.reduce(
    (sum, hole) => sum + hole.skipped,
    0,
  );
  return {
    lap: labelLap(fragment),
    startSessionTimeS: startTime,
    lapTimeS: endTime - startTime,
    sampleCount: fragment.sampleCount,
    backwardSamples: fragment.backwardSamples,
    bridged: overlapping.length > 0,
    bridgedSamples,
    points,
  };
}

/**
 * Splits recorded samples into completed laps, line to line. Fragments that
 * are not a full lap come back in `dropped` with the reason.
 *
 * A bad sample (see `invalid_sample`) is skipped. A short hole of bad
 * samples is bridged, except when any of those samples has `LapDistPct`
 * below 0 (out of the world). A longer hole, or any out-of-world hole,
 * breaks the recording where it sits, so it costs only the lap or laps it
 * falls in. Two or more frames missing in a row are bridged the same way,
 * within the same limits. Bridged laps are kept and marked. With fewer than
 * two good samples the result is `invalid_input`, or `single_sample` when
 * the recording is one sample long.
 */
export function splitLaps(
  samples: readonly LapSample[],
  options: LapSplitOptions = {},
): LapSplitResult {
  const resolved = resolveSplitOptions(options);
  if (resolved === null) {
    return {
      status: "insufficient_data",
      reasons: ["invalid_input"],
      dropped: [],
    };
  }
  if (samples.length === 0) {
    return {
      status: "insufficient_data",
      reasons: ["no_samples"],
      dropped: [],
    };
  }
  const validCount = samples.filter(isValidSample).length;
  if (validCount < 2) {
    return {
      status: "insufficient_data",
      reasons: [
        validCount === samples.length ? "single_sample" : "invalid_input",
      ],
      dropped: [],
    };
  }
  const laps: RecordedLap[] = [];
  const dropped: DroppedLap[] = [];
  for (const run of splitRuns(samples, resolved)) {
    splitRun(run, resolved, laps, dropped);
  }
  if (laps.length === 0) {
    return {
      status: "insufficient_data",
      reasons: ["no_complete_lap"],
      dropped,
    };
  }
  return { status: "ok", laps, dropped };
}

function assertGridPoints(gridPoints: number): void {
  if (!(Number.isInteger(gridPoints) && gridPoints >= 2)) {
    throw new RangeError("gridPoints must be an integer of at least 2");
  }
}

/** Index of the first point at or beyond `distance`. Points are increasing. */
function firstAtOrBeyond(
  points: readonly LapPoint[],
  distance: number,
): number {
  let low = 0;
  let high = points.length - 1;
  while (low < high) {
    const mid = (low + high) >> 1;
    const point = points[mid];
    if (point !== undefined && point.distance < distance) {
      low = mid + 1;
    } else {
      high = mid;
    }
  }
  return low;
}

/**
 * The lap's point at a distance, interpolated linearly between samples.
 * Distance is clamped to 0..1.
 */
export function pointAtDistance(lap: RecordedLap, at: number): LapPoint {
  const distance = Math.min(1, Math.max(0, at));
  const { points } = lap;
  const index = firstAtOrBeyond(points, distance);
  const after = points[index];
  const before = points[index - 1];
  if (after === undefined) {
    throw new RangeError("lap has no points");
  }
  if (before === undefined || after.distance === distance) {
    return { ...after, distance };
  }
  const f = (distance - before.distance) / (after.distance - before.distance);
  return { ...lerpPoint(before, after, f), distance };
}

/** Evenly spaced grid over 0..1 inclusive. */
export function distanceGrid(
  gridPoints: number = DEFAULT_GRID_POINTS,
): number[] {
  assertGridPoints(gridPoints);
  const last = gridPoints - 1;
  return Array.from({ length: gridPoints }, (_, i) => i / last);
}

/**
 * Resamples a lap onto a fixed distance grid. Time steps are never negative.
 * Throws a RangeError when `gridPoints` is not an integer of at least 2.
 */
export function lapTrace(
  lap: RecordedLap,
  gridPoints: number = DEFAULT_GRID_POINTS,
): LapTrace {
  const distance = distanceGrid(gridPoints);
  const timeS: number[] = [];
  const speed: number[] = [];
  const throttle: number[] = [];
  const brake: number[] = [];
  let previousTime = 0;
  for (const x of distance) {
    const point = pointAtDistance(lap, x);
    // Rounding could put one interpolated time an ulp past the next sample.
    previousTime = Math.min(lap.lapTimeS, Math.max(previousTime, point.timeS));
    timeS.push(previousTime);
    speed.push(point.speed);
    throttle.push(point.throttle);
    brake.push(point.brake);
  }
  return {
    lap: lap.lap,
    lapTimeS: lap.lapTimeS,
    distance,
    timeS,
    speed,
    throttle,
    brake,
  };
}

/**
 * Time gained or lost against a reference lap at each grid point. Both traces
 * must share a grid. Throws a RangeError when they do not.
 */
export function lapDelta(trace: LapTrace, reference: LapTrace): LapDelta {
  if (trace.distance.length !== reference.distance.length) {
    throw new RangeError("traces must share a distance grid");
  }
  const deltaS = trace.timeS.map(
    (time, i) => time - (reference.timeS[i] ?? Number.NaN),
  );
  return {
    lap: trace.lap,
    referenceLap: reference.lap,
    distance: [...trace.distance],
    deltaS,
    finalDeltaS: trace.lapTimeS - reference.lapTimeS,
  };
}

/**
 * True when at least one lap was not bridged, so best-lap and sector-best
 * selection can ignore interpolated laps.
 */
function hasUnbridgedLap(laps: readonly RecordedLap[]): boolean {
  return laps.some((lap) => !lap.bridged);
}

/**
 * Index of the fastest lap, earliest on a tie. Bridged laps are skipped
 * when any unbridged lap exists, so an interpolated lap cannot become the
 * best. Null when there are none.
 */
export function bestLapIndex(laps: readonly RecordedLap[]): number | null {
  const skipBridged = hasUnbridgedLap(laps);
  let bestIndex: number | null = null;
  let bestTime = Number.POSITIVE_INFINITY;
  for (let index = 0; index < laps.length; index += 1) {
    const lap = laps[index];
    if (lap === undefined || (skipBridged && lap.bridged)) {
      continue;
    }
    if (lap.lapTimeS < bestTime) {
      bestTime = lap.lapTimeS;
      bestIndex = index;
    }
  }
  return bestIndex;
}

/**
 * Full boundary list from 0 to 1. A count gives equal-distance sectors; an
 * array gives the interior boundaries, strictly increasing inside (0, 1).
 * Null when the spec is not valid.
 */
export function sectorBoundaries(
  spec: SectorSpec = DEFAULT_SECTOR_COUNT,
): number[] | null {
  if (typeof spec === "number") {
    if (!(Number.isInteger(spec) && spec >= 1)) {
      return null;
    }
    return Array.from({ length: spec + 1 }, (_, i) => i / spec);
  }
  const boundaries = [0, ...spec, 1];
  for (let i = 1; i < boundaries.length; i += 1) {
    const previous = boundaries[i - 1] ?? Number.NaN;
    const current = boundaries[i] ?? Number.NaN;
    if (!(Number.isFinite(current) && current > previous)) {
      return null;
    }
  }
  return boundaries;
}

function isBoundaryList(boundaries: readonly number[]): boolean {
  return (
    boundaries.length >= 2 &&
    boundaries[0] === 0 &&
    boundaries[boundaries.length - 1] === 1 &&
    sectorBoundaries(boundaries.slice(1, -1)) !== null
  );
}

/**
 * Sector times for one lap. Boundary times are interpolated, so the sectors
 * add up to the lap time. `boundaries` is a full list from
 * `sectorBoundaries`; throws a RangeError otherwise.
 */
export function sectorSplits(
  lap: RecordedLap,
  boundaries: readonly number[],
): SectorSplit[] {
  if (!isBoundaryList(boundaries)) {
    throw new RangeError(
      "boundaries must run from 0 to 1, strictly increasing",
    );
  }
  const atBoundary = boundaries.map((distance) =>
    pointAtDistance(lap, distance),
  );
  const splits: SectorSplit[] = [];
  for (let sector = 0; sector < boundaries.length - 1; sector += 1) {
    const entry = atBoundary[sector];
    const exit = atBoundary[sector + 1];
    if (entry === undefined || exit === undefined) {
      continue;
    }
    let minSpeed = Math.min(entry.speed, exit.speed);
    for (const point of lap.points) {
      if (point.distance > entry.distance && point.distance < exit.distance) {
        minSpeed = Math.min(minSpeed, point.speed);
      }
    }
    splits.push({
      sector,
      startDistance: entry.distance,
      endDistance: exit.distance,
      timeS: exit.timeS - entry.timeS,
      entrySpeed: entry.speed,
      minSpeed,
      exitSpeed: exit.speed,
    });
  }
  return splits;
}

function sectorAnalysis(
  laps: readonly RecordedLap[],
  boundaries: number[],
): SectorAnalysis {
  const perLap: LapSectors[] = laps.map((lap, lapIndex) => ({
    lapIndex,
    lap: lap.lap,
    lapTimeS: lap.lapTimeS,
    splits: sectorSplits(lap, boundaries),
  }));
  const skipBridged = hasUnbridgedLap(laps);
  const best: SectorBest[] = [];
  for (let sector = 0; sector < boundaries.length - 1; sector += 1) {
    let pick: SectorBest | null = null;
    for (const entry of perLap) {
      const lap = laps[entry.lapIndex];
      if (skipBridged && lap?.bridged === true) {
        continue;
      }
      const split = entry.splits[sector];
      if (split !== undefined && (pick === null || split.timeS < pick.timeS)) {
        pick = {
          sector,
          timeS: split.timeS,
          lapIndex: entry.lapIndex,
          lap: entry.lap,
        };
      }
    }
    if (pick !== null) {
      best.push(pick);
    }
  }
  return {
    status: "ok",
    boundaries,
    laps: perLap,
    best,
    theoreticalBestS: best.reduce((sum, entry) => sum + entry.timeS, 0),
  };
}

/**
 * Sector times for every lap, the best time per sector across laps, and the
 * theoretical best (the sum of the best sectors). Bridged laps stay in the
 * per-lap list but are not picked as a sector best when any unbridged lap
 * exists.
 */
export function analyzeSectors(
  laps: readonly RecordedLap[],
  spec: SectorSpec = DEFAULT_SECTOR_COUNT,
): SectorAnalysisResult {
  const boundaries = sectorBoundaries(spec);
  if (boundaries === null) {
    return {
      status: "insufficient_data",
      reasons: ["invalid_input"],
      dropped: [],
    };
  }
  if (laps.length === 0) {
    return {
      status: "insufficient_data",
      reasons: ["no_complete_lap"],
      dropped: [],
    };
  }
  return sectorAnalysis(laps, boundaries);
}

/**
 * Sector by sector against a reference. Sectors match by index; a sector
 * missing from the reference is left out. The sector that lost the most time
 * is marked weakest, only when it lost time, earliest on a tie.
 */
export function compareSectors(
  splits: readonly SectorSplit[],
  reference: readonly SectorSplit[],
): SectorDelta[] {
  const deltas: SectorDelta[] = [];
  for (const split of splits) {
    const match = reference.find((entry) => entry.sector === split.sector);
    if (match !== undefined) {
      deltas.push({
        sector: split.sector,
        deltaS: split.timeS - match.timeS,
        weakest: false,
      });
    }
  }
  let weakest: SectorDelta | null = null;
  for (const delta of deltas) {
    if (
      delta.deltaS > 0 &&
      (weakest === null || delta.deltaS > weakest.deltaS)
    ) {
      weakest = delta;
    }
  }
  if (weakest !== null) {
    weakest.weakest = true;
  }
  return deltas;
}

/**
 * Everything the analysis page needs from one recording: completed laps,
 * why the rest were dropped, the best unbridged lap, a trace per lap, each
 * lap's delta to that best lap, and sector analysis. Bridged laps stay in
 * `laps` and still get a trace.
 */
export function analyzeLaps(
  samples: readonly LapSample[],
  options: LapAnalysisOptions = {},
): LapAnalysisResult {
  const gridPoints = options.gridPoints ?? DEFAULT_GRID_POINTS;
  const boundaries = sectorBoundaries(options.sectors ?? DEFAULT_SECTOR_COUNT);
  if (
    !(Number.isInteger(gridPoints) && gridPoints >= 2) ||
    boundaries === null
  ) {
    return {
      status: "insufficient_data",
      reasons: ["invalid_input"],
      dropped: [],
    };
  }
  const split = splitLaps(samples, options);
  if (split.status !== "ok") {
    return split;
  }
  const { laps, dropped } = split;
  const bestIndex = bestLapIndex(laps) ?? 0;
  const traces = laps.map((lap) => lapTrace(lap, gridPoints));
  const reference = traces[bestIndex];
  const deltas =
    reference === undefined
      ? []
      : traces.map((trace) => lapDelta(trace, reference));
  return {
    status: "ok",
    laps,
    dropped,
    bestLapIndex: bestIndex,
    traces,
    deltas,
    sectors: sectorAnalysis(laps, boundaries),
  };
}

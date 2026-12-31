import type { UnitSystem } from "@pitcrew/core";
import type { ApiLap, RawSdkFrame } from "@pitcrew/protocol";
import type { ApiClient } from "./api";
import { displaySpeed } from "./units";

/**
 * Pure rules for the replay page (EVA-33). Components pick frames and state
 * and hand them here, so the logic runs in node tests without a canvas.
 */

export const PLAYBACK_RATES = [0.5, 1, 2, 4] as const;
export type PlaybackRate = (typeof PLAYBACK_RATES)[number];

/** Frames per request. The server's maximum. */
export const FRAME_PAGE_LIMIT = 5000;

/**
 * Pages to read for one lap before giving up. A 60 Hz lap of 10 minutes is
 * 36,000 frames, so this leaves room for very long laps without looping
 * forever on a server that keeps answering with a cursor.
 */
export const MAX_FRAME_PAGES = 20;

/** Longest step one animation frame may take, so a hidden tab doesn't jump. */
export const MAX_PLAYBACK_STEP_SECONDS = 0.25;

export interface ReplayLap {
  /** The iRacing `Lap` value its frames carry. */
  lap: number;
  lapTimeSeconds: number;
  isValid: boolean;
}

/**
 * Completed laps the replay offers, in lap order.
 *
 * The server writes lap row N when the frames' `Lap` turns N, with that
 * frame's `LapLastLapTime` (see `nextLapRow` in apps/server/src/recording.ts).
 * That time belongs to the lap that just ended, whose frames carry `Lap` N-1.
 * Since EVA-64 a row is written only once `Lap` turns inside the recording,
 * so the first lap here, which the player opens by default, has frames even
 * when the recording started mid-session. Recordings made before that may
 * list a first lap with no frames; the player then opens the next lap
 * (`nextDefaultLap`). A lap picked by hand that has no frames says so.
 */
export function replayLaps(laps: readonly ApiLap[]): ReplayLap[] {
  const byLap = new Map<number, ReplayLap>();
  for (const lap of laps) {
    const frameLap = lap.lapNumber - 1;
    if (frameLap < 0 || byLap.has(frameLap)) {
      continue;
    }
    byLap.set(frameLap, {
      lap: frameLap,
      lapTimeSeconds: lap.lapTimeSeconds,
      isValid: lap.isValid,
    });
  }
  return [...byLap.values()].sort((a, b) => a.lap - b.lap);
}

/**
 * Laps the player tries on its own when the lap it opened has no frames.
 * Recordings from before EVA-64 have at most one such lap at the start;
 * a few more covers a relay that missed laps there, without reading a
 * long recording lap by lap.
 */
export const DEFAULT_LAP_ATTEMPTS = 3;

/**
 * The lap to open after the default lap came back with no frames, or null
 * to stay and say the lap is empty. Only the first `DEFAULT_LAP_ATTEMPTS`
 * laps are tried.
 */
export function nextDefaultLap(
  laps: readonly ReplayLap[],
  emptyLap: number,
): number | null {
  const position = laps.findIndex((lap) => lap.lap === emptyLap);
  if (position === -1 || position + 1 >= DEFAULT_LAP_ATTEMPTS) {
    return null;
  }
  return laps[position + 1]?.lap ?? null;
}

/**
 * Frames kept from each neighbouring lap. Core's lap split finds a lap's
 * start and end by the line crossings, and the samples on the far side of
 * each crossing carry the next or previous `Lap` value. Two seconds at the
 * relay's 20 Hz, which also covers the few frames iRacing stamps with the
 * wrong lap around the line.
 */
export const NEIGHBOUR_FRAMES = 40;

export interface LoadedLap {
  /** The lap's frames by session time. */
  frames: RawSdkFrame[];
  /** The last frames of the previous lap, by session time. For lap analysis. */
  before: RawSdkFrame[];
  /** The first frames of the next lap, by session time. For lap analysis. */
  after: RawSdkFrame[];
  /** True when the reads ran past `MAX_FRAME_PAGES` before the lap's end. */
  truncated: boolean;
}

/**
 * Reads one lap's recorded frames with a few from the laps either side.
 *
 * The server sends only the last `NEIGHBOUR_FRAMES` of the previous lap and
 * the first `NEIGHBOUR_FRAMES` of the next, and ends the read after those.
 * The trim below still runs, so a page with more neighbour frames than asked
 * gives the same lap.
 */
export async function loadLapFrames(
  api: Pick<ApiClient, "frames">,
  sessionId: string,
  lap: number,
): Promise<LoadedLap> {
  const frames: RawSdkFrame[] = [];
  let nextLapFrames = 0;
  let cursor: string | null = null;
  for (let page = 0; page < MAX_FRAME_PAGES; page += 1) {
    const result = await api.frames(sessionId, {
      fromLap: lap,
      toLap: lap,
      neighbourFrames: NEIGHBOUR_FRAMES,
      limit: FRAME_PAGE_LIMIT,
      cursor,
    });
    for (const message of result.frames) {
      frames.push(message.payload);
      if (message.payload.Lap === lap + 1) {
        nextLapFrames += 1;
      }
    }
    cursor = result.nextCursor;
    if (cursor === null || nextLapFrames >= NEIGHBOUR_FRAMES) {
      return withNeighbours(frames, lap, false);
    }
  }
  return withNeighbours(frames, lap, true);
}

function withNeighbours(
  frames: readonly RawSdkFrame[],
  lap: number,
  truncated: boolean,
): LoadedLap {
  return {
    frames: framesOfLap(frames, lap),
    before:
      lap > 0 ? framesOfLap(frames, lap - 1).slice(-NEIGHBOUR_FRAMES) : [],
    after: framesOfLap(frames, lap + 1).slice(0, NEIGHBOUR_FRAMES),
    truncated,
  };
}

/**
 * Laps the replay keeps in memory. A long lap is tens of thousands of
 * frames, so a session of many laps must not keep them all.
 */
export const LAP_CACHE_SIZE = 8;

/**
 * Remembers each lap's request so switching back and forth reads it once.
 * Only the `LAP_CACHE_SIZE` most recently used laps are kept. A failed
 * request is forgotten, so picking the lap again retries it. So is one that
 * may have caught the recording still being written.
 */
export function cachedLapLoader(
  load: (lap: number) => Promise<LoadedLap>,
): (lap: number) => Promise<LoadedLap> {
  // A Map keeps insertion order, so the first key is the least recently used.
  const cache = new Map<number, Promise<LoadedLap>>();
  return (lap) => {
    const cached = cache.get(lap);
    if (cached !== undefined) {
      cache.delete(lap);
      cache.set(lap, cached);
      return cached;
    }
    const request = load(lap);
    cache.set(lap, request);
    const forget = () => {
      if (cache.get(lap) === request) {
        cache.delete(lap);
      }
    };
    request.then((loaded) => {
      if (endsEarly(loaded)) {
        forget();
      }
    }, forget);
    while (cache.size > LAP_CACHE_SIZE) {
      const oldest = cache.keys().next().value;
      if (oldest === undefined) {
        break;
      }
      cache.delete(oldest);
    }
    return request;
  };
}

/**
 * True when the recording stopped before the frames read after the lap. The
 * server stores frames in batches, so a lap opened as it ends can miss its
 * last ones until the next batch. While storage is down it can miss them all,
 * though the lap is listed. The last lap of a finished recording looks the
 * same and is read again each time it is picked.
 */
function endsEarly(loaded: LoadedLap): boolean {
  return !loaded.truncated && loaded.after.length < NEIGHBOUR_FRAMES;
}

/** One lap's frames by session time. Frames of other laps are dropped. */
export function framesOfLap(
  frames: readonly RawSdkFrame[],
  lap: number,
): RawSdkFrame[] {
  return frames
    .filter((frame) => frame.Lap === lap)
    .sort((a, b) => a.SessionTime - b.SessionTime);
}

/** The index of the last value at or before `value` in an increasing list. 0 before the first. */
export function indexAtOrBefore(
  values: readonly number[],
  value: number,
): number {
  let low = 0;
  let high = values.length - 1;
  let found = 0;
  while (low <= high) {
    const middle = (low + high) >> 1;
    const candidate = values[middle] ?? Number.POSITIVE_INFINITY;
    if (candidate <= value) {
      found = middle;
      low = middle + 1;
    } else {
      high = middle - 1;
    }
  }
  return found;
}

export interface PlaybackStep {
  /** Session time of the replay clock after the step. */
  time: number;
  index: number;
  /** True when the clock reached the lap's last frame. */
  ended: boolean;
}

/**
 * Advances the replay clock by real seconds times the rate. Frames are picked
 * by `SessionTime`, so playback keeps the recording's own pace even when the
 * relay sampled unevenly.
 */
export function stepPlayback(
  times: readonly number[],
  time: number,
  elapsedSeconds: number,
  rate: number,
): PlaybackStep {
  const last = times.at(-1);
  if (last === undefined) {
    return { time, index: 0, ended: true };
  }
  const step = Math.min(Math.max(elapsedSeconds, 0), MAX_PLAYBACK_STEP_SECONDS);
  const next = time + step * rate;
  if (next >= last) {
    return { time: last, index: times.length - 1, ended: true };
  }
  return { time: next, index: indexAtOrBefore(times, next), ended: false };
}

export interface LapTrace {
  /** LapDistPct, strictly increasing. */
  distance: number[];
  /** In the user's display unit. */
  speed: number[];
  /** 0 to 100. */
  throttle: number[];
  /** 0 to 100. */
  brake: number[];
}

/** A drop this large between two frames is the start/finish line. */
const LINE_CROSSING_DROP = 0.5;

/**
 * One lap's samples ordered by distance, for charts against LapDistPct.
 *
 * iRacing can stamp a few frames around the line with the wrong lap: the
 * first frames of a lap may still read 0.99, and the last may already read
 * 0.01. Those are cut at the crossing. Samples that do not move forward (a
 * stopped or reversing car) are skipped so the distance axis only increases.
 */
export function lapTrace(
  frames: readonly RawSdkFrame[],
  units: UnitSystem,
): LapTrace {
  let start = 0;
  let end = frames.length;
  for (let index = 1; index < frames.length; index += 1) {
    const previous = frames[index - 1]?.LapDistPct ?? 0;
    const current = frames[index]?.LapDistPct ?? 0;
    if (previous - current <= LINE_CROSSING_DROP) {
      continue;
    }
    if (index <= frames.length / 2) {
      start = Math.max(start, index);
    } else {
      end = Math.min(end, index);
    }
  }

  const trace: LapTrace = { distance: [], speed: [], throttle: [], brake: [] };
  let lastDistance = Number.NEGATIVE_INFINITY;
  for (let index = start; index < end; index += 1) {
    const frame = frames[index];
    if (frame === undefined || frame.LapDistPct <= lastDistance) {
      continue;
    }
    lastDistance = frame.LapDistPct;
    trace.distance.push(frame.LapDistPct);
    trace.speed.push(displaySpeed(frame.Speed, units).value);
    trace.throttle.push(frame.Throttle * 100);
    trace.brake.push(frame.Brake * 100);
  }
  return trace;
}

/**
 * The value of a series at `x`, by straight lines between samples. Null
 * outside the samples, so a partial lap leaves a gap instead of a flat line.
 * `xs` must be increasing.
 */
export function interpolateAt(
  xs: readonly number[],
  ys: readonly number[],
  x: number,
): number | null {
  const first = xs[0];
  const last = xs.at(-1);
  if (first === undefined || last === undefined || x < first || x > last) {
    return null;
  }
  const index = indexAtOrBefore(xs, x);
  const x0 = xs[index] ?? first;
  const y0 = ys[index] ?? null;
  const x1 = xs[index + 1];
  const y1 = ys[index + 1];
  if (y0 === null) {
    return null;
  }
  if (x1 === undefined || y1 === undefined || x1 === x0) {
    return y0;
  }
  return y0 + ((y1 - y0) * (x - x0)) / (x1 - x0);
}

/** Series for uPlot: one shared x array, then one array per line. */
export type ChartData = [number[], ...(number | null)[][]];

/**
 * Speed against distance. The comparison lap is resampled onto the selected
 * lap's distances, because uPlot draws every series against one x array.
 */
export function speedChartData(
  primary: LapTrace,
  compare: LapTrace | null,
): ChartData {
  if (compare === null) {
    return [primary.distance, primary.speed];
  }
  return [
    primary.distance,
    primary.speed,
    primary.distance.map((x) =>
      interpolateAt(compare.distance, compare.speed, x),
    ),
  ];
}

export function inputChartData(primary: LapTrace): ChartData {
  return [primary.distance, primary.throttle, primary.brake];
}

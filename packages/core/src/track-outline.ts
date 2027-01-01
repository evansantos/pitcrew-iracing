import { TRACK_SURFACE } from "./lap-tracker.js";

/**
 * Rebuilds a track's outline from the driver's own telemetry. Heading and
 * velocity give each step the car took; adding them up over one lap gives its
 * path. `LapDistPct` labels every point, so any car can be placed on it.
 *
 * The outline is the line this driver drove, not the edges of the track.
 *
 * Assumed until a real capture confirms it (EVA-63): `YawNorth` is 0 facing
 * north and grows to the left, `VelocityX` points forward and `VelocityY` to
 * the left. If the turning direction is wrong, every outline comes out
 * mirrored, and no check here can tell. Raise `TRACK_OUTLINE_VERSION` with
 * any fix, so outlines saved before it are not used.
 */
export const TRACK_OUTLINE_VERSION = 1;

/** Points in an outline, evenly spaced by lap distance. */
export const OUTLINE_POINTS = 400;

/** iRacing rounds the length, so two readings of one layout can differ a bit. */
const SAME_LENGTH = 0.01;

/** Whether two lengths, in meters, can be of the same layout. */
export function isSameTrackLength(a: number, b: number): boolean {
  return Math.abs(a / b - 1) <= SAME_LENGTH;
}

/** East and north, in meters. */
export type OutlinePoint = readonly [x: number, y: number];

export interface OutlineFrame {
  /** Seconds. */
  SessionTime: number;
  LapDistPct: number;
  /** Radians. */
  YawNorth?: number | undefined;
  /** Meters per second, along the car. */
  VelocityX?: number | undefined;
  /** Meters per second, across the car. */
  VelocityY?: number | undefined;
  OnPitRoad?: boolean | undefined;
  PlayerCarInPitStall?: boolean | undefined;
  PlayerTrackSurface?: number | undefined;
}

interface Sample {
  timeS: number;
  pct: number;
  /** Velocity to the east and north, m/s. */
  east: number;
  north: number;
}

interface PathPoint {
  pct: number;
  x: number;
  y: number;
}

export interface OutlineState {
  last: Sample | null;
  /** The lap in progress from the line, or null while waiting for one. */
  lap: { path: PathPoint[]; lengthM: number; offTrackS: number } | null;
}

export function initialOutlineState(): OutlineState {
  return { last: null, lap: null };
}

/** A longer hole than this hides what the car did. */
const MAX_GAP_S = 1;
/** A larger step around the lap than this is a tow or a reset. */
const MAX_PCT_STEP = 0.05;
/** A smaller step than this adds nothing to a 400-point outline. */
const MIN_PCT_STEP = 1 / 4000;
/** Rolling back this far spoils the lap. Less is a spin or timing noise. */
const MAX_PCT_BACK = 0.005;
const MAX_OFF_TRACK_S = 2;
/** The driven line and iRacing's rounded length differ by a few percent. */
const LENGTH_TOLERANCE = 0.05;
/**
 * A lap this far inside or outside the measured line, all the way around, is
 * `2 * PI` times that shorter or longer. On a short oval that is over 5%.
 */
const MAX_ASIDE_M = 8;
/** How far from its start a lap may end, as a share of the track's length. */
const MAX_CLOSURE_MISS = 0.01;

function finite(value: number | undefined): value is number {
  return value !== undefined && Number.isFinite(value);
}

function sampleOf(frame: OutlineFrame): Sample | null {
  const { YawNorth: yaw, VelocityX: ahead, VelocityY: left } = frame;
  const { SessionTime: timeS, LapDistPct: pct } = frame;
  if (
    !finite(yaw) ||
    !finite(ahead) ||
    !finite(left) ||
    !finite(timeS) ||
    !(pct >= 0 && pct <= 1)
  ) {
    return null;
  }
  const sin = Math.sin(yaw);
  const cos = Math.cos(yaw);
  return {
    timeS,
    pct,
    east: -sin * ahead - cos * left,
    north: cos * ahead - sin * left,
  };
}

function inPits(frame: OutlineFrame): boolean {
  return (
    frame.OnPitRoad === true ||
    frame.PlayerCarInPitStall === true ||
    frame.PlayerTrackSurface === TRACK_SURFACE.IN_PIT_STALL ||
    frame.PlayerTrackSurface === TRACK_SURFACE.NOT_IN_WORLD
  );
}

/**
 * Feeds one frame of the player's car. Returns the outline when that frame
 * completes a clean lap, from start/finish to start/finish. A lap is dropped
 * for a gap, a tow, the pits, a long time off track, or a path that does not
 * close or does not fit the track's length. The next lap then gets its try.
 *
 * The state is changed in place. It is one lap of points, many times a second.
 */
export function stepOutline(
  state: OutlineState,
  frame: OutlineFrame,
  lengthMeters: number,
): OutlinePoint[] | null {
  const sample = sampleOf(frame);
  const { last } = state;
  if (sample === null || inPits(frame)) {
    state.last = null;
    state.lap = null;
    return null;
  }
  if (last === null) {
    state.last = sample;
    return null;
  }
  const dt = sample.timeS - last.timeS;
  state.last = sample;
  if (dt < 0 || dt > MAX_GAP_S) {
    state.lap = null;
    return null;
  }

  const crossed = last.pct > 0.9 && sample.pct < 0.1;
  const step = sample.pct - last.pct + (crossed ? 1 : 0);
  if (step > MAX_PCT_STEP || step < -MAX_PCT_BACK) {
    state.lap = null;
    return null;
  }
  // The trapezoid rule: the mean of the two velocities, over the time between.
  const dx = ((last.east + sample.east) / 2) * dt;
  const dy = ((last.north + sample.north) / 2) * dt;
  const offTrackS =
    frame.PlayerTrackSurface === TRACK_SURFACE.OFF_TRACK ? dt : 0;
  if (!crossed) {
    if (state.lap !== null) {
      advance(state.lap, sample.pct, dx, dy, offTrackS);
    }
    return null;
  }

  // The line fell inside this step. One lap ends there and the next begins.
  const before = step === 0 ? 0 : (1 - last.pct) / step;
  const done = state.lap;
  let outline: OutlinePoint[] | null = null;
  if (done !== null) {
    advance(done, 1, dx * before, dy * before, offTrackS);
    outline = closeLap(done, lengthMeters);
  }
  state.lap = {
    path: [{ pct: 0, x: 0, y: 0 }],
    lengthM: 0,
    offTrackS: 0,
  };
  advance(state.lap, sample.pct, dx * (1 - before), dy * (1 - before), 0);
  return outline;
}

/** Moves the end of the path, and adds a point once it is far enough on. */
function advance(
  lap: NonNullable<OutlineState["lap"]>,
  pct: number,
  dx: number,
  dy: number,
  offTrackS: number,
): void {
  const end = lap.path[lap.path.length - 1];
  const previous = lap.path[lap.path.length - 2];
  if (end === undefined) {
    return;
  }
  const next = { pct: Math.max(end.pct, pct), x: end.x + dx, y: end.y + dy };
  lap.lengthM += Math.hypot(dx, dy);
  lap.offTrackS += offTrackS;
  if (previous !== undefined && end.pct - previous.pct < MIN_PCT_STEP) {
    lap.path[lap.path.length - 1] = next;
  } else {
    lap.path.push(next);
  }
}

function closeLap(
  { path, lengthM, offTrackS }: NonNullable<OutlineState["lap"]>,
  trackM: number,
): OutlinePoint[] | null {
  const end = path[path.length - 1];
  if (
    end === undefined ||
    offTrackS > MAX_OFF_TRACK_S ||
    !(
      Math.abs(lengthM - trackM) <=
      Math.max(trackM * LENGTH_TOLERANCE, 2 * Math.PI * MAX_ASIDE_M)
    ) ||
    !(Math.hypot(end.x, end.y) <= trackM * MAX_CLOSURE_MISS)
  ) {
    return null;
  }
  // A lap ends where it began. The small miss is spread over the whole lap.
  const outline: OutlinePoint[] = [];
  let after = 1;
  for (let i = 0; i < OUTLINE_POINTS; i += 1) {
    const pct = i / OUTLINE_POINTS;
    while (after < path.length - 1 && (path[after]?.pct ?? 1) < pct) {
      after += 1;
    }
    const a = path[after - 1];
    const b = path[after];
    if (a === undefined || b === undefined) {
      return null;
    }
    const share = b.pct > a.pct ? (pct - a.pct) / (b.pct - a.pct) : 0;
    outline.push([
      toDecimeter(a.x + (b.x - a.x) * share - end.x * pct),
      toDecimeter(a.y + (b.y - a.y) * share - end.y * pct),
    ]);
  }
  return outline;
}

function toDecimeter(meters: number): number {
  // Adding 0 turns -0, which JSON cannot carry, into 0.
  return Math.round(meters * 10) / 10 + 0;
}

/** Where a car is on an outline, from its `LapDistPct`. */
export function pointOnOutline(
  outline: readonly OutlinePoint[],
  lapDistPct: number,
): OutlinePoint {
  const place = (((lapDistPct % 1) + 1) % 1) * outline.length;
  const index = Math.floor(place) % outline.length;
  const a = outline[index];
  const b = outline[(index + 1) % outline.length];
  if (a === undefined || b === undefined) {
    throw new Error("an outline needs points");
  }
  const share = place - Math.floor(place);
  return [a[0] + (b[0] - a[0]) * share, a[1] + (b[1] - a[1]) * share];
}

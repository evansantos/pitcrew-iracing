/**
 * Opponent analysis (EVA-19): per-car gaps, intervals, recent pace, pit
 * stops, tyre degradation and undercut/overcut against the car directly
 * ahead in the player's class.
 *
 * Pure functions over an explicit state, like the lap tracker. The server's
 * StrategyEngine steps the state on every raw frame and sends the report on
 * the wire; web code only renders it.
 *
 * Everything is keyed by CarIdx (the SDK slot), never by an index into the
 * session-info drivers list. Values are SI: seconds and lap fractions. Time is
 * `SessionTime`; nothing reads the wall clock.
 *
 * Positions. Each car keeps a local position: line crossings counted since
 * it was first seen (or since it came back from an empty slot) plus its lap
 * distance. An integer `anchor` turns that into an absolute race position
 * (laps completed + distance) shared by every car. The anchor comes from
 * `CarIdxLapCompleted` when the frame has it (source "sdk"), or else from
 * overall position order the first time the car is classified (source
 * "inferred"; see `anchorInferred`). Inferred anchors are solved again as
 * cars cross the line, when their `CarIdxPosition` is fresh (see
 * `observeWraps` and `solveAnchors`).
 *
 * Gaps. Every car records the session time at which it crossed each of
 * `MARKERS_PER_LAP` distance markers, keyed by absolute race distance
 * (laps * M + marker), interpolated between frames. The gap of B behind A is
 * the time B crossed its latest marker minus the time A crossed that same
 * marker, like a timing loop. Because the key includes laps, a car two or
 * more laps down gets its true time gap (laps included), as long as A still
 * holds that marker in its bounded history (`HISTORY_LAPS`).
 *
 * Holes. Markers crossed between two samples more than `MAX_SAMPLE_GAP_S`
 * apart get no time: the car could have crossed them at almost any moment
 * of the hole. A gap is only read at a marker both cars crossed on samples
 * (see `rivalGapS`), so across a hole it is null until both have. A pit-road
 * entry or exit inside a hole still counts, but its stop gets no pit-lane
 * time and no pit-loss sample (see `advanceCar`).
 */

import {
  CAUTION_FLAGS,
  CHECKERED_FLAG,
  median,
  SESSION_STATE,
} from "./lap-tracker.js";

/** Distance markers per lap for timing-loop gaps. */
export const MARKERS_PER_LAP = 100;
/** Laps of marker history each car keeps. Gaps larger than this are null. */
export const HISTORY_LAPS = 5;
/** A lap-distance drop larger than this is a line crossing. */
export const WRAP_DROP = 0.5;
/**
 * A frame gap above this many seconds is a hole: the lap stays out of green
 * laps, markers crossed in it get no time, and a pit-road edge in it is not
 * timed.
 */
export const MAX_SAMPLE_GAP_S = 2;
/** Green laps in the recent-pace median. */
export const RECENT_PACE_LAPS = 3;
/**
 * Gap samples (one per lap) fed to the gap trend, at most. Fewer right
 * after the rival and the player swap places.
 */
export const TREND_SAMPLES = 5;
/** Least green laps (with a known stint lap) before a degradation fit. */
export const MIN_DEGRADATION_LAPS = 6;
/** Least within-stint spread, sum of (stintLap - mean)^2, before a fit. */
export const MIN_DEGRADATION_SPREAD = 2;
/**
 * Least laps in the current stint, once outliers are out, before a car's pace
 * is used in a call. With fewer, one slow lap cannot be told from a slow car.
 */
export const MIN_PACE_LAPS = 3;
/** Default margin an undercut or overcut must beat the interval by. */
export const DEFAULT_MANEUVER_MARGIN_S = 0.5;
/** Default longest window searched for the smallest viable k. */
export const DEFAULT_MANEUVER_MAX_LAPS = 5;
/**
 * Seconds `CarIdxPosition` may take to settle after a line crossing. A
 * crossing's positions are read this long after it (`observeWraps`).
 */
export const POSITION_SETTLE_S = 1;
/**
 * A pit-road exit counts only once the car has stayed off pit road this
 * long. Back on pit road sooner, it is the same stop (a dropped frame).
 */
export const PIT_EXIT_DEBOUNCE_S = 1;

const LAP_RECORDS = 12;
const PIT_LOSS_SAMPLES = 5;
const EPS = 1e-9;
const CAUTION_MASK = Object.values(CAUTION_FLAGS).reduce((a, b) => a | b, 0);
/**
 * The caution bits that slow the whole field. The plain yellow bits are left
 * out: they are usually local, and green pace goes on elsewhere.
 */
const FULL_COURSE_MASK =
  CAUTION_FLAGS.RED |
  CAUTION_FLAGS.ONE_LAP_TO_GREEN |
  CAUTION_FLAGS.CAUTION |
  CAUTION_FLAGS.CAUTION_WAVING;
/** irsdk_white: the leader is on the last lap. Assumed, like the other bits. */
const WHITE_FLAG = 0x0002;
/** Laps a pit call needs besides the k compared: this lap and the last out lap. */
const LAPS_AROUND_MANEUVER = 2;
/**
 * A lap this many standard deviations off its stint's pace is no sample of
 * it: a spin, damage or traffic. Never closer than `MIN_OUTLIER_S`.
 */
const OUTLIER_SIGMAS = 3.5;
const MIN_OUTLIER_S = 0.2;
/** Median of |a - b| for two draws of a normal with standard deviation 1. */
const MEDIAN_ABS_DIFFERENCE = 0.954;
/**
 * How long the lap counter may be a lap off the distance near the line. Past
 * that it is not lagging a crossing: the car was towed to a stall there.
 */
const LAP_COUNT_LAG_S = 2;

export type LapCountSource = "sdk" | "inferred";

/** The raw-frame fields this module reads. A `RawSdkFrame` fits. */
export interface RivalFrame {
  SessionTime: number;
  SessionNum?: number;
  SessionState?: number;
  SessionFlags?: number;
  /** -1 is an empty slot: that car neither moves nor wraps this frame. */
  CarIdxLapDistPct: readonly number[];
  /** Overall position. 0 is not classified. */
  CarIdxPosition: readonly number[];
  CarIdxOnPitRoad: readonly boolean[];
  /** Laps completed per slot. -1 for an empty slot. Optional. */
  CarIdxLapCompleted?: readonly number[] | undefined;
}

export interface RivalCarInfo {
  carNumber: string;
  carClass: string;
}

export interface RivalContext {
  /** `DriverInfo.DriverCarIdx`. */
  playerCarIdx: number;
  /** Other cars from session info, by CarIdx. Cars missing here are not reported. */
  cars: ReadonlyMap<number, RivalCarInfo>;
  /** Null when unknown: the report then says `player_class_unknown`. */
  playerClass: string | null;
  /** Car index of the pace car, when known. It is never tracked. */
  paceCarIdx?: number | undefined;
  /**
   * False in practice, qualifying and warmup, where cars rank by best lap.
   * Null when the session's type is unknown: cars rank as in a race, but no
   * pit call is made. Taken as a race when left out.
   */
  isRace?: boolean | null | undefined;
}

interface Markers {
  /** Local marker index of `times[0]`. */
  readonly base: number;
  /** Crossing times. Null for a marker crossed inside a hole. */
  readonly times: readonly (number | null)[];
}

interface LapRecord {
  /** Absolute crossing number that ended the lap. */
  readonly absLap: number;
  readonly timeS: number;
  /** No pit road, caution, empty slot or long frame gap during the lap. */
  readonly green: boolean;
  readonly stint: number;
  /**
   * Laps on these tyres before this one: 0 on the out lap, and on lap 1
   * from a race start. Null when unknown.
   */
  readonly stintLap: number | null;
}

interface WrapSnapshot {
  readonly timeS: number;
  /** Local race position (local laps + distance) of every car, by CarIdx. */
  readonly local: readonly (number | null)[];
  /** The same on the frame before, so the crossing instant is bracketed. */
  readonly before: readonly (number | null)[];
}

/** A pit-road entry or exit, as seen on the first frame that shows it. */
interface PitEdge {
  readonly timeS: number;
  readonly local: number;
  /**
   * False when the edge (or, for an exit, the time it took to be confirmed)
   * fell in a hole or while the car was not seen: its time is unknown.
   */
  readonly timed: boolean;
  /** False when the lap it happened on is unknown. */
  readonly lapKnown: boolean;
}

interface CarTrack {
  readonly localLaps: number;
  /** Last lap distance. Null after an empty-slot sample. */
  readonly dist: number | null;
  readonly timeS: number;
  readonly anchor: number | null;
  readonly source: LapCountSource | null;
  /** Since when `sdkLaps` overrules the lap counter; null while they agree. */
  readonly countOffSinceS: number | null;
  /** Valid sample on the latest frame. */
  readonly visible: boolean;
  /** `CarIdxPosition` on the latest frame; 0 when not visible. */
  readonly position: number;
  readonly markers: Markers;
  /**
   * Time of the first sample after this car's latest hole; null when it has
   * had none. A marker time before it predates the hole, so `rivalGapS`
   * does not read a current gap from it.
   */
  readonly holeEndS: number | null;
  /** Interpolated time of the last line crossing; null when not seen. */
  readonly lapStartS: number | null;
  readonly lapGreen: boolean;
  readonly laps: readonly LapRecord[];
  readonly onPit: boolean | null;
  readonly pitEntry: PitEdge | null;
  /** A pit-road exit not yet past `PIT_EXIT_DEBOUNCE_S`. */
  readonly pitExit: PitEdge | null;
  readonly stops: number;
  readonly lastStopLap: number | null;
  readonly lastPitLaneS: number | null;
  readonly pitLossSamples: readonly number[];
  readonly stint: number;
  /** Absolute position where the current tyres went on. Null when unknown. */
  readonly stintStartAbs: number | null;
  /** First seen on the grid or at lap 0: the stint starts at race start. */
  readonly pendingRaceStart: boolean;
  /**
   * Signed gap-to-player samples, one per lap of this car, since it last
   * swapped places with the player. Feeds `gapTrend` (on |gap|).
   */
  readonly gapSamples: readonly number[];
  /**
   * Local positions of every car on the frame this car last crossed the
   * line, until it is read `POSITION_SETTLE_S` later (`observeWraps`).
   */
  readonly wrap: WrapSnapshot | null;
  /**
   * By CarIdx j: the largest `anchor - anchor_j` seen to be possible while
   * this car was shown behind car j just after a line crossing. Holds as
   * long as both cars' local lap counts do.
   */
  readonly hard: readonly (number | null)[];
  /** The same bound from the first-sight inference, which may be stale. */
  readonly soft: readonly (number | null)[];
}

export interface RivalState {
  readonly sessionNum: number | null;
  readonly lastTimeS: number | null;
  /** `SessionState` and `SessionFlags` of the latest frame. */
  readonly sessionState: number | null;
  readonly flags: number;
  /** The checkered flag was shown, even if its bit has dropped since. */
  readonly finished: boolean;
  readonly cars: readonly (CarTrack | null)[];
}

export function initialRivalState(): RivalState {
  return {
    sessionNum: null,
    lastTimeS: null,
    sessionState: null,
    flags: 0,
    finished: false,
    cars: [],
  };
}

function markerIndex(pos: number): number {
  return Math.floor(pos * MARKERS_PER_LAP + EPS);
}

function lastMarker(markers: Markers): number | null {
  return markers.times.length === 0
    ? null
    : markers.base + markers.times.length - 1;
}

function markerTime(markers: Markers, local: number): number | null {
  const i = local - markers.base;
  if (i < 0 || i >= markers.times.length) {
    return null;
  }
  return markers.times[i] ?? null;
}

const EMPTY_MARKERS: Markers = { base: 0, times: [] };

function absPos(car: CarTrack): number | null {
  if (car.anchor === null || car.dist === null) {
    return null;
  }
  return car.anchor + car.localLaps + car.dist;
}

/**
 * Laps completed from `CarIdxLapCompleted`. Near the line the counter and
 * the distance can wrap on different frames, so there a count one off is
 * taken when it agrees with the wrap-predicted position. Mid-lap the SDK
 * count is used as sent.
 */
function sdkLaps(sdk: number, dist: number, predicted: number | null): number {
  if (predicted === null || (dist >= 0.1 && dist <= 0.9)) {
    return sdk;
  }
  let best = sdk;
  let bestErr = Math.abs(sdk + dist - predicted);
  for (const candidate of [sdk - 1, sdk + 1]) {
    const err = Math.abs(candidate + dist - predicted);
    if (err < bestErr - EPS) {
      best = candidate;
      bestErr = err;
    }
  }
  return best;
}

interface Draft {
  car: CarTrack;
  completed: { localLap: number; timeS: number; green: boolean }[];
  /** A pit entry this frame: its local position and whether its lap is known. */
  pitEntry: { local: number; lapKnown: boolean } | null;
  /** A pit exit confirmed this frame, when its lap is known. */
  pitExitLocal: number | null;
  /** Crossed the line forward this frame. */
  wrapped: boolean;
  /** Local laps started over: bounds and snapshots naming this car go. */
  reset: boolean;
}

function freshCar(time: number, pendingRaceStart: boolean): CarTrack {
  return {
    localLaps: 0,
    dist: null,
    timeS: time,
    anchor: null,
    source: null,
    countOffSinceS: null,
    visible: false,
    position: 0,
    markers: EMPTY_MARKERS,
    holeEndS: null,
    lapStartS: null,
    lapGreen: false,
    laps: [],
    onPit: null,
    pitEntry: null,
    pitExit: null,
    stops: 0,
    lastStopLap: null,
    lastPitLaneS: null,
    pitLossSamples: [],
    stint: 0,
    stintStartAbs: null,
    pendingRaceStart,
    gapSamples: [],
    wrap: null,
    hard: [],
    soft: [],
  };
}

function recentPace(laps: readonly LapRecord[]): number | null {
  const green = laps.filter((lap) => lap.green).slice(-RECENT_PACE_LAPS);
  return green.length === 0 ? null : median(green.map((lap) => lap.timeS));
}

/**
 * Closes the stop of a confirmed pit-road exit: pit-lane time, a pit-loss
 * sample and a new stint. Returns the exit's local position too, or null
 * when the lap it happened on is unknown. The pit-lane time and the sample
 * need both edges timed; otherwise the stop's pit-lane time is null.
 */
function finishStop(car: CarTrack): {
  car: CarTrack;
  exitLocal: number | null;
} {
  const exit = car.pitExit;
  if (exit === null) {
    return { car, exitLocal: null };
  }
  const entry = car.pitEntry;
  let { pitLossSamples } = car;
  let lastPitLaneS: number | null = null;
  if (entry?.timed === true && exit.timed && exit.timeS > entry.timeS) {
    lastPitLaneS = exit.timeS - entry.timeS;
    const span = exit.local - entry.local;
    const pace = recentPace(car.laps);
    if (pace !== null && span > 0) {
      pitLossSamples = [...pitLossSamples, lastPitLaneS - pace * span].slice(
        -PIT_LOSS_SAMPLES,
      );
    }
  }
  return {
    car: {
      ...car,
      pitEntry: null,
      pitExit: null,
      lastPitLaneS,
      pitLossSamples,
      stint: car.stint + 1,
      stintStartAbs: null,
      pendingRaceStart: false,
    },
    exitLocal: exit.lapKnown ? exit.local : null,
  };
}

function untimed(edge: PitEdge | null): PitEdge | null {
  return edge === null ? null : { ...edge, timed: false };
}

function sameLap(a: number, b: number): boolean {
  return Math.floor(a + EPS) === Math.floor(b + EPS);
}

/**
 * Moves one car from its last sample to this one: line crossings, marker
 * crossings with interpolated times, completed laps and pit-road edges.
 *
 * A hole is a gap of more than `MAX_SAMPLE_GAP_S` since the car's last
 * sample. A car seen on the frame before has its last sample there, so a
 * gap between frames is a hole for every such car (a car not seen there
 * starts over, as below). Markers crossed in a hole get no time.
 *
 * A pit-road edge first seen after a hole, or on the first sample back from
 * an empty slot, is counted but not timed, and its lap is unknown if the car
 * may have crossed the line meanwhile. So is an exit whose
 * `PIT_EXIT_DEBOUNCE_S` ran out unseen, since the car may have been back on
 * pit road and left again later. An untimed stop has no pit-lane time and
 * gives no pit-loss sample. A stop is counted at its pit-road entry: an
 * entry in a hole counts, and a car on pit road on both sides of a hole is
 * one stop. A stop wholly inside a hole (off pit road on both sides) is not
 * seen and not counted.
 */
function advanceCar(
  prev: CarTrack,
  dist: number,
  time: number,
  onPit: boolean,
  caution: boolean,
): Draft {
  const draft: Draft = {
    car: prev,
    completed: [],
    pitEntry: null,
    pitExitLocal: null,
    wrapped: false,
    reset: false,
  };
  if (prev.dist === null) {
    draft.reset = true;
    // First sample, or back from an empty slot: no crossing can be timed.
    // Local laps start over, so earlier markers and the anchor no longer
    // match; pit stats, laps and the stint carry on. A pending pit exit is
    // taken as it stands, untimed (the car was not seen while it would have
    // been confirmed); its position is in the old local laps, so the new
    // stint's start is unknown.
    draft.car = {
      ...finishStop({ ...prev, pitExit: untimed(prev.pitExit) }).car,
      localLaps: 0,
      dist,
      timeS: time,
      anchor: null,
      source: null,
      markers: EMPTY_MARKERS,
      // Markers start over, so no hole before this sample can matter.
      holeEndS: null,
      lapStartS: null,
      lapGreen: false,
      pitEntry: null,
      wrap: null,
      hard: [],
      soft: [],
      onPit: prev.onPit === null ? onPit : prev.onPit,
    };
    if (prev.onPit === null) {
      return draft;
    }
  }
  const car = draft.car;
  const prevDist = car.dist ?? dist;
  const delta = dist - prevDist;
  const localLaps =
    car.localLaps + (delta < -WRAP_DROP ? 1 : delta > WRAP_DROP ? -1 : 0);
  const p0 = car.localLaps + prevDist;
  const p1 = localLaps + dist;
  const dt = time - car.timeS;
  const hole = dt > MAX_SAMPLE_GAP_S;
  // Not seen since the last sample: a pit-road edge now is not timed.
  const unseen = hole || prev.dist === null;
  const edgeLapKnown = prev.dist !== null && (!hole || sameLap(p0, p1));
  const bad = caution || onPit || car.onPit === true || unseen;

  let times = car.markers.times;
  let base = car.markers.base;
  let lapStartS = car.lapStartS;
  let lapGreen = car.lapGreen && !bad;
  if (p1 > p0 && dt >= 0) {
    const last = lastMarker(car.markers);
    const from = Math.max(
      markerIndex(p0) + 1,
      last === null ? -Infinity : last + 1,
    );
    const to = markerIndex(p1);
    if (to >= from) {
      const added: (number | null)[] = [];
      for (let k = from; k <= to; k += 1) {
        const tk = car.timeS + ((k / MARKERS_PER_LAP - p0) / (p1 - p0)) * dt;
        // Inside a hole the crossing could be anywhere in it: no time.
        added.push(hole ? null : tk);
        if (k % MARKERS_PER_LAP === 0) {
          const localLap = k / MARKERS_PER_LAP;
          if (lapStartS !== null && tk > lapStartS) {
            draft.completed.push({
              localLap,
              timeS: tk - lapStartS,
              green: lapGreen,
            });
          }
          lapStartS = tk;
          lapGreen = !bad;
        }
      }
      if (times.length === 0) {
        base = from;
      }
      times = [...times, ...added];
      const cap = HISTORY_LAPS * MARKERS_PER_LAP;
      if (times.length > cap) {
        base += times.length - cap;
        times = times.slice(times.length - cap);
      }
    }
  }

  let next: CarTrack = {
    ...car,
    localLaps,
    dist,
    timeS: time,
    markers:
      base === car.markers.base && times === car.markers.times
        ? car.markers
        : { base, times },
    holeEndS: hole ? time : car.holeEndS,
    lapStartS,
    lapGreen,
  };
  draft.wrapped = localLaps > car.localLaps;

  if (car.onPit === false && onPit) {
    if (car.pitExit !== null) {
      // Back on pit road before the exit was confirmed: the same stop.
      next = { ...next, onPit: true, pitExit: null };
    } else {
      draft.pitEntry = { local: p1, lapKnown: edgeLapKnown };
      next = {
        ...next,
        onPit: true,
        pitEntry: {
          timeS: time,
          local: p1,
          timed: !unseen,
          lapKnown: edgeLapKnown,
        },
        stops: next.stops + 1,
      };
    }
  } else if (car.onPit === true && !onPit) {
    next = {
      ...next,
      onPit: false,
      pitExit: {
        timeS: time,
        local: p1,
        timed: !unseen,
        lapKnown: edgeLapKnown,
      },
    };
  } else {
    next = { ...next, onPit };
    if (unseen && car.pitExit !== null) {
      // Off pit road on both sides of the hole after an exit not yet
      // confirmed: the car may have been back on pit road in the hole (the
      // drop the debounce is for) and left later, past the line if it
      // crossed it meanwhile.
      next = {
        ...next,
        pitExit: {
          ...car.pitExit,
          timed: false,
          lapKnown: car.pitExit.lapKnown && sameLap(car.pitExit.local, p1),
        },
      };
    }
  }
  if (
    next.pitExit !== null &&
    time - next.pitExit.timeS >= PIT_EXIT_DEBOUNCE_S - EPS
  ) {
    const done = finishStop(next);
    next = done.car;
    draft.pitExitLocal = done.exitLocal;
  }
  draft.car = next;
  return draft;
}

/**
 * Gives every visible, classified car without an anchor the smallest lap
 * deficit consistent with overall position order: walking cars in position
 * order, each sits behind the nearest anchored car ahead of it, on that
 * car's lap or one lap down. A car with no anchored car ahead sits just
 * ahead of the nearest anchored car behind it. With no anchored car at
 * all, the first car is put on lap 0.
 *
 * This is exact only when consecutive cars in position order are less than
 * a lap apart, and when `CarIdxPosition` is current. A car two laps behind
 * the car directly ahead of it in position order is read as one lap down.
 * iRacing may move `CarIdxPosition` only at the line, so a car that passed
 * another mid-lap can be read a lap down too; `solveAnchors` corrects that
 * once fresh positions say otherwise. That is why every rival carries its
 * `lapCountSource`. The placement is kept as a soft bound for that solve.
 */
function anchorInferred(cars: (CarTrack | null)[]): void {
  const pending = cars
    .map((car, idx) => ({ car, idx }))
    .filter(
      (entry): entry is { car: CarTrack; idx: number } =>
        entry.car?.visible === true &&
        entry.car.position > 0 &&
        entry.car.anchor === null,
    )
    .sort((a, b) => a.car.position - b.car.position);
  for (const { car, idx } of pending) {
    const dist = car.dist ?? 0;
    let ahead: { pos: number; abs: number; idx: number } | null = null;
    let behind: { pos: number; abs: number; idx: number } | null = null;
    for (let j = 0; j < cars.length; j += 1) {
      const other = cars[j];
      if (other === null || other === undefined) {
        continue;
      }
      const abs = absPos(other);
      if (!other.visible || other.position <= 0 || abs === null) {
        continue;
      }
      if (
        other.position < car.position &&
        (ahead === null || other.position > ahead.pos)
      ) {
        ahead = { pos: other.position, abs, idx: j };
      }
      if (
        other.position > car.position &&
        (behind === null || other.position < behind.pos)
      ) {
        behind = { pos: other.position, abs, idx: j };
      }
    }
    let laps = 0;
    let from: number | null = null;
    if (ahead !== null) {
      // Largest lap count that keeps this car at or behind the car ahead.
      laps = Math.floor(ahead.abs - dist + EPS);
      from = ahead.idx;
    } else if (behind !== null) {
      laps = Math.ceil(behind.abs - dist - EPS);
      from = behind.idx;
    }
    const anchor = laps - car.localLaps;
    let placed: CarTrack = { ...car, anchor, source: "inferred" };
    const ref = from === null ? null : cars[from];
    if (from !== null && ref?.anchor != null) {
      if (ahead !== null) {
        placed = withBound(placed, "soft", from, anchor - ref.anchor);
      } else {
        cars[from] = withBound(ref, "soft", idx, ref.anchor - anchor);
      }
    }
    cars[idx] = placed;
  }
}

/** Sets `car[kind][j]` to `u`, or to the tighter of the two. */
function withBound(
  car: CarTrack,
  kind: "hard" | "soft",
  j: number,
  u: number,
): CarTrack {
  const old = car[kind][j];
  if (old !== null && old !== undefined && old <= u) {
    return car;
  }
  const next = [...car[kind]];
  while (next.length < j) {
    next.push(null);
  }
  next[j] = u;
  return { ...car, [kind]: next };
}

function localPos(car: CarTrack): number | null {
  return car.dist === null ? null : car.localLaps + car.dist;
}

/**
 * Moves a car's anchor by `shift` laps. Markers and the local lap count are
 * the car's own and stay valid; everything keyed by absolute laps moves
 * with the anchor. Gap-trend samples taken against the old anchor go.
 */
function shiftAnchor(car: CarTrack, shift: number): CarTrack {
  return {
    ...car,
    anchor: (car.anchor ?? 0) + shift,
    laps: car.laps.map((lap) => ({ ...lap, absLap: lap.absLap + shift })),
    stintStartAbs:
      car.stintStartAbs === null ? null : car.stintStartAbs + shift,
    lastStopLap: car.lastStopLap === null ? null : car.lastStopLap + shift,
    gapSamples: [],
  };
}

/**
 * Drops every bound and snapshot entry that names car `idx`: its local lap
 * count started over or was corrected, so they no longer hold.
 */
function forgetCar(cars: (CarTrack | null)[], idx: number): void {
  cars.forEach((car, j) => {
    if (car === null) {
      return;
    }
    if (j === idx) {
      cars[j] = { ...car, hard: [], soft: [], wrap: null };
      return;
    }
    const named = (list: readonly (number | null)[]) =>
      list[idx] !== null && list[idx] !== undefined;
    if (named(car.hard) || named(car.soft) || named(car.wrap?.local ?? [])) {
      const drop = (list: readonly (number | null)[]) =>
        list.map((value, k) => (k === idx ? null : value));
      cars[j] = {
        ...car,
        hard: drop(car.hard),
        soft: drop(car.soft),
        wrap:
          car.wrap === null
            ? null
            : {
                ...car.wrap,
                local: drop(car.wrap.local),
                before: drop(car.wrap.before),
              },
      };
    }
  });
}

/**
 * Drops everything known about these slots: another car has taken each of
 * them, and the stops, pace and stint there are not its own.
 */
export function forgetRivals(
  state: RivalState,
  slots: readonly number[],
): RivalState {
  const known = slots.filter((idx) => (state.cars[idx] ?? null) !== null);
  if (known.length === 0) {
    return state;
  }
  const cars = [...state.cars];
  for (const idx of known) {
    cars[idx] = null;
    forgetCar(cars, idx);
  }
  return { ...state, cars };
}

/**
 * Snapshots local positions for cars that crossed the line this frame, on
 * this frame and the one before. Cars that started their local count over
 * this frame have no position before.
 */
function snapshotWraps(
  cars: (CarTrack | null)[],
  previous: readonly (CarTrack | null)[],
  drafts: ReadonlyMap<number, Draft>,
  time: number,
): void {
  let snapshot: WrapSnapshot | null = null;
  for (const [idx, draft] of drafts) {
    const car = cars[idx];
    if (draft.wrapped && car !== null && car !== undefined) {
      snapshot ??= {
        timeS: time,
        local: cars.map((other) =>
          other === null || !other.visible ? null : localPos(other),
        ),
        before: cars.map((_, j) => {
          const prev = previous[j];
          return prev === null ||
            prev === undefined ||
            !prev.visible ||
            drafts.get(j)?.reset === true
            ? null
            : localPos(prev);
        }),
      };
      cars[idx] = { ...car, wrap: snapshot };
    }
  }
}

/**
 * Turns line crossings into hard bounds. iRacing may update
 * `CarIdxPosition` only at the line. Right after car X crosses, its
 * position against every other car matches the race order at that moment
 * (standings rank by laps completed, then by when), so `POSITION_SETTLE_S`
 * later X's position against car Y says which of the two was ahead on the
 * crossing. "Y behind X" means `anchorY + localY < anchorX + localX`, a
 * bound on `anchorY - anchorX`; with the cars' own lap counts unchanged it
 * holds for good. The crossing falls between two frames, so a pair whose
 * local positions crossed a whole lap between the frame before it and the
 * read may have swapped places; it is skipped. Returns whether any bound
 * got tighter.
 */
function observeWraps(cars: (CarTrack | null)[], time: number): boolean {
  let changed = false;
  cars.forEach((_, x) => {
    const car = cars[x];
    if (
      car === null ||
      car === undefined ||
      car.wrap === null ||
      time - car.wrap.timeS < POSITION_SETTLE_S - EPS
    ) {
      return;
    }
    const snapshot = car.wrap;
    cars[x] = { ...car, wrap: null };
    const xThen = snapshot.local[x];
    const xBefore = snapshot.before[x];
    const xNow = localPos(car);
    if (
      xThen === null ||
      xThen === undefined ||
      xBefore === null ||
      xBefore === undefined ||
      xNow === null ||
      !car.visible ||
      car.position <= 0
    ) {
      return;
    }
    cars.forEach((_other, y) => {
      const other = cars[y];
      const yThen = snapshot.local[y];
      const yBefore = snapshot.before[y];
      if (
        y === x ||
        other === null ||
        other === undefined ||
        !other.visible ||
        other.position <= 0 ||
        other.position === car.position ||
        yThen === null ||
        yThen === undefined ||
        yBefore === null ||
        yBefore === undefined
      ) {
        return;
      }
      const yNow = localPos(other);
      if (yNow === null) {
        return;
      }
      const d = xNow - yNow;
      const lap = Math.floor(d);
      if (
        Math.floor(xThen - yThen) !== lap ||
        Math.floor(xBefore - yBefore) !== lap
      ) {
        return;
      }
      const ahead = other.position > car.position ? x : y;
      const behind = ahead === x ? y : x;
      const span = ahead === x ? d : -d;
      // Largest whole number below `span`: anchorBehind - anchorAhead.
      const u = Math.ceil(span - EPS) - 1;
      const target = cars[behind];
      if (target === null || target === undefined) {
        return;
      }
      const next = withBound(target, "hard", ahead, u);
      if (next !== target) {
        cars[behind] = next;
        changed = true;
      }
    });
  });
  return changed;
}

/**
 * Solves the anchors of inferred cars from the bounds: the largest anchors
 * that keep every `anchorY - anchorX <= u`, which is the smallest-deficit
 * rule of `anchorInferred` applied to every bound at once. It is a
 * shortest-path problem (Bellman-Ford over visible, classified cars). SDK
 * anchors are fixed. Without any, the car shown P1, and any car no bound
 * reaches from it, starts at its current anchor and the rest start
 * unbounded; bounds then lower them. Only differences between cars are
 * fixed by the bounds, so which car of a pair moves is arbitrary.
 *
 * Hard bounds come from fresh positions; soft ones from first sight, which
 * may be stale. A cycle of bounds that cannot all hold drops the soft
 * bounds on it; one with none drops every bound (a lap count is wrong
 * somewhere) and moves nothing.
 *
 * Limits: positions give order, not lap counts, so a car more than a lap
 * behind every car it has been seen behind is placed within a lap of
 * them (two laps down read as one), as at first sight; and bounds assume
 * positions settle within `POSITION_SETTLE_S` of a crossing. Returns the
 * cars it moved.
 */
function solveAnchors(cars: (CarTrack | null)[]): number[] {
  const nodes: number[] = [];
  cars.forEach((car, idx) => {
    if (car?.visible === true && car.position > 0 && car.anchor !== null) {
      nodes.push(idx);
    }
  });
  const carAt = (idx: number): CarTrack => cars[idx] as CarTrack;
  if (!nodes.some((idx) => carAt(idx).source === "inferred")) {
    return [];
  }
  const bound = (y: number, x: number): number | null => {
    const car = carAt(y);
    const hard = car.hard[x] ?? null;
    const soft = car.soft[x] ?? null;
    return hard === null ? soft : soft === null ? hard : Math.min(hard, soft);
  };
  for (let attempt = 0; attempt <= nodes.length; attempt += 1) {
    const fixed = nodes.filter((idx) => carAt(idx).source === "sdk");
    const sources = new Set(fixed);
    if (sources.size === 0) {
      const top = nodes.reduce((a, b) =>
        carAt(b).position < carAt(a).position ? b : a,
      );
      sources.add(top);
    }
    const reached = new Set(sources);
    const queue = [...sources];
    while (queue.length > 0) {
      const x = queue.shift() as number;
      for (const y of nodes) {
        if (!reached.has(y) && bound(y, x) !== null) {
          reached.add(y);
          queue.push(y);
        }
      }
    }
    const dist = new Map<number, number>();
    const pred = new Map<number, number>();
    for (const idx of nodes) {
      dist.set(
        idx,
        sources.has(idx) || !reached.has(idx)
          ? (carAt(idx).anchor ?? 0)
          : Number.POSITIVE_INFINITY,
      );
    }
    let last: number | null = null;
    for (let round = 0; round <= nodes.length; round += 1) {
      last = null;
      for (const y of nodes) {
        if (carAt(y).source === "sdk") {
          continue;
        }
        for (const x of nodes) {
          const u = bound(y, x);
          const dx = dist.get(x) ?? Number.POSITIVE_INFINITY;
          if (u === null || x === y || !Number.isFinite(dx)) {
            continue;
          }
          if (dx + u < (dist.get(y) ?? Number.POSITIVE_INFINITY)) {
            dist.set(y, dx + u);
            pred.set(y, x);
            last = y;
          }
        }
      }
      if (last === null) {
        break;
      }
    }
    if (last === null) {
      const moved: number[] = [];
      for (const idx of nodes) {
        const car = carAt(idx);
        const shift = (dist.get(idx) ?? 0) - (car.anchor ?? 0);
        if (car.source === "inferred" && shift !== 0) {
          cars[idx] = shiftAnchor(car, shift);
          moved.push(idx);
        }
      }
      return moved;
    }
    // A cycle that cannot hold. Walk back onto it, then drop its soft bounds.
    let y = last;
    for (let i = 0; i < nodes.length; i += 1) {
      y = pred.get(y) ?? y;
    }
    let droppedSoft = false;
    const start = y;
    do {
      const x = pred.get(y);
      if (x === undefined) {
        break;
      }
      const car = carAt(y);
      const soft = car.soft[x] ?? null;
      const hard = car.hard[x] ?? null;
      if (soft !== null && (hard === null || soft < hard)) {
        cars[y] = {
          ...car,
          soft: car.soft.map((value, k) => (k === x ? null : value)),
        };
        droppedSoft = true;
      }
      y = x;
    } while (y !== start);
    if (!droppedSoft) {
      for (const idx of nodes) {
        cars[idx] = { ...carAt(idx), hard: [], soft: [] };
      }
      return [];
    }
  }
  return [];
}

/**
 * Stint lap of the lap that ends at crossing `absLap`: laps on these tyres
 * before it. The lap that ends at the first crossing after the tyres went
 * on is stint lap 0, whether they went on at a pit exit mid-lap (the out
 * lap) or at the race start (lap 1, from the grid). A stint that starts
 * exactly on the line starts with the lap that begins there.
 */
function stintLapOf(
  absLap: number,
  stintStartAbs: number | null,
): number | null {
  if (stintStartAbs === null) {
    return null;
  }
  return absLap - (Math.floor(stintStartAbs + EPS) + 1);
}

/**
 * Steps the rival state with one raw frame. Returns a new state; the input
 * is not changed. A `SessionNum` change, or `SessionTime` going backwards,
 * starts over.
 */
export function stepRivals(
  state: RivalState,
  frame: RivalFrame,
  context: Pick<RivalContext, "playerCarIdx" | "paceCarIdx">,
): RivalState {
  const time = frame.SessionTime;
  if (!Number.isFinite(time) || time < 0) {
    return state;
  }
  let base = state;
  if (
    (state.sessionNum !== null &&
      frame.SessionNum !== undefined &&
      frame.SessionNum !== state.sessionNum) ||
    (state.lastTimeS !== null && time < state.lastTimeS)
  ) {
    base = initialRivalState();
  }
  const flags = frame.SessionFlags ?? 0;
  const caution = (flags & CAUTION_MASK) !== 0;
  const beforeRacing =
    frame.SessionState !== undefined &&
    frame.SessionState < SESSION_STATE.RACING;
  const slots = frame.CarIdxLapDistPct.length;
  const cars: (CarTrack | null)[] = [];
  const drafts = new Map<number, Draft>();

  for (let idx = 0; idx < slots; idx += 1) {
    const prev = base.cars[idx] ?? null;
    const raw = frame.CarIdxLapDistPct[idx];
    if (idx === context.paceCarIdx) {
      cars.push(null);
      continue;
    }
    if (raw === undefined || !Number.isFinite(raw) || raw < 0 || raw > 1) {
      // Empty slot: the car does not move or wrap. Its lap in progress can
      // no longer be timed.
      cars.push(
        prev === null
          ? null
          : {
              ...prev,
              visible: false,
              position: 0,
              dist: null,
              lapStartS: null,
              lapGreen: false,
            },
      );
      continue;
    }
    const dist = raw >= 1 ? 0 : raw;
    const sdk = frame.CarIdxLapCompleted?.[idx];
    const sdkCount =
      sdk !== undefined && Number.isInteger(sdk) && sdk >= 0 ? sdk : null;
    const start =
      prev ??
      freshCar(time, beforeRacing || (sdkCount !== null && sdkCount <= 0));
    const draft = advanceCar(
      start,
      dist,
      time,
      frame.CarIdxOnPitRoad[idx] === true,
      caution,
    );
    let car: CarTrack = {
      ...draft.car,
      visible: true,
      position: frame.CarIdxPosition[idx] ?? 0,
    };
    if (sdkCount !== null) {
      const predicted =
        car.anchor === null ? null : car.anchor + car.localLaps + dist;
      let laps = sdkLaps(sdkCount, dist, predicted);
      const countOffSinceS =
        laps === sdkCount ? null : (car.countOffSinceS ?? time);
      if (countOffSinceS !== null && time - countOffSinceS > LAP_COUNT_LAG_S) {
        laps = sdkCount;
      }
      const anchor = laps - car.localLaps;
      if (car.anchor !== null && anchor !== car.anchor) {
        // The counter disagrees with the wraps counted here (a missed wrap,
        // say). Markers keyed by the old anchor would be a lap off, and so
        // would bounds taken against the old local count.
        draft.reset = true;
        car = {
          ...car,
          markers: EMPTY_MARKERS,
          lapStartS: null,
          lapGreen: false,
        };
        draft.completed = [];
      }
      car = { ...car, anchor, source: "sdk", countOffSinceS };
    }
    cars.push(car);
    drafts.set(idx, draft);
  }

  for (const [idx, draft] of drafts) {
    if (draft.reset) {
      forgetCar(cars, idx);
    }
  }
  anchorInferred(cars);
  let reanchored: number[] = [];
  if (cars.some((car) => car?.source === "inferred")) {
    snapshotWraps(cars, base.cars, drafts, time);
    reanchored = observeWraps(cars, time) ? solveAnchors(cars) : [];
  }
  if (reanchored.includes(context.playerCarIdx)) {
    // Every gap-to-player sample was taken against the player's old anchor.
    cars.forEach((car, idx) => {
      if (car !== null && car.gapSamples.length > 0) {
        cars[idx] = { ...car, gapSamples: [] };
      }
    });
  }

  // Absolute bookkeeping now that anchors are known.
  for (const [idx, draft] of drafts) {
    let car = cars[idx];
    if (car === null || car === undefined) {
      continue;
    }
    const anchor = car.anchor;
    if (car.pendingRaceStart && anchor !== null) {
      car = { ...car, stintStartAbs: 0, pendingRaceStart: false };
    }
    if (draft.completed.length > 0) {
      const added: LapRecord[] = draft.completed.map((lap) => {
        const absLap = anchor === null ? lap.localLap : anchor + lap.localLap;
        return {
          absLap,
          timeS: lap.timeS,
          green: lap.green,
          stint: car?.stint ?? 0,
          stintLap:
            anchor === null
              ? null
              : stintLapOf(absLap, car?.stintStartAbs ?? null),
        };
      });
      car = { ...car, laps: [...car.laps, ...added].slice(-LAP_RECORDS) };
    }
    if (draft.pitEntry !== null) {
      car = {
        ...car,
        lastStopLap:
          anchor === null || !draft.pitEntry.lapKnown
            ? null
            : Math.floor(anchor + draft.pitEntry.local) + 1,
      };
    }
    if (draft.pitExitLocal !== null) {
      car = {
        ...car,
        stintStartAbs: anchor === null ? null : anchor + draft.pitExitLocal,
      };
    }
    cars[idx] = car;
  }

  let next: RivalState = {
    sessionNum: frame.SessionNum ?? base.sessionNum,
    lastTimeS: time,
    sessionState: frame.SessionState ?? null,
    flags,
    finished:
      base.finished ||
      (flags & CHECKERED_FLAG) !== 0 ||
      (frame.SessionState ?? 0) >= SESSION_STATE.CHECKERED,
    cars,
  };

  // One gap-to-player sample per rival lap, for the gap trend. The trend is
  // on |gap|, so samples from both sides of a pass would read as closing
  // then opening around it: they start over when the sign flips.
  const player = cars[context.playerCarIdx];
  if (player !== null && player !== undefined) {
    const updated = [...cars];
    let changed = false;
    for (const [idx, draft] of drafts) {
      const car = cars[idx];
      if (
        idx === context.playerCarIdx ||
        car === null ||
        car === undefined ||
        draft.completed.length === 0
      ) {
        continue;
      }
      const gap = gapToPlayerS(next, idx, context.playerCarIdx);
      if (gap !== null) {
        const last = car.gapSamples.at(-1);
        const swapped = last !== undefined && last * gap < 0;
        updated[idx] = {
          ...car,
          gapSamples: swapped
            ? [gap]
            : [...car.gapSamples, gap].slice(-TREND_SAMPLES),
        };
        changed = true;
      }
    }
    if (changed) {
      next = { ...next, cars: updated };
    }
  }
  return next;
}

/** Absolute race position (laps completed + lap distance), or null. */
export function rivalRacePosition(
  state: RivalState,
  carIdx: number,
): number | null {
  const car = state.cars[carIdx];
  return car === null || car === undefined ? null : absPos(car);
}

/**
 * Timing-loop gap of `behindIdx` behind `aheadIdx`, in seconds: the time
 * the car behind crossed its latest distance marker minus the time the car
 * ahead crossed that same marker. Laps are part of the marker key, so a
 * car two laps down gets about two lap times plus the rest. Null when
 * either car has no anchor or markers, when the car "ahead" has not passed
 * that marker, or when it no longer holds it (more than `HISTORY_LAPS`).
 *
 * Only crossings timed on samples count. When the car ahead crossed the
 * marker in a hole, the gap is read at the latest earlier marker both cars
 * timed, walking back only over markers the car behind timed: if the car
 * behind crossed its latest marker in a hole, or meets one walking back,
 * the gap is null, because anything older predates that hole and would be
 * reported as current. The same holds when the car behind crossed no
 * marker at all in its latest hole (stopped, or moving less than a
 * marker): its latest timed marker predates the hole, so the gap is null
 * until it times a marker after it.
 */
export function rivalGapS(
  state: RivalState,
  behindIdx: number,
  aheadIdx: number,
): number | null {
  const behind = state.cars[behindIdx];
  const ahead = state.cars[aheadIdx];
  if (
    behind === null ||
    behind === undefined ||
    ahead === null ||
    ahead === undefined ||
    behind.anchor === null ||
    ahead.anchor === null
  ) {
    return null;
  }
  const last = lastMarker(behind.markers);
  const aheadLast = lastMarker(ahead.markers);
  // A marker local to the car behind, as a marker local to the car ahead.
  const offset = (behind.anchor - ahead.anchor) * MARKERS_PER_LAP;
  if (last === null || aheadLast === null || aheadLast < last + offset) {
    return null;
  }
  for (let k = last; k >= behind.markers.base; k -= 1) {
    const tBehind = markerTime(behind.markers, k);
    if (
      tBehind === null ||
      (behind.holeEndS !== null && tBehind < behind.holeEndS) ||
      k + offset < ahead.markers.base
    ) {
      return null;
    }
    const tAhead = markerTime(ahead.markers, k + offset);
    if (tAhead !== null) {
      return tBehind - tAhead;
    }
  }
  return null;
}

/**
 * `rivalGapS` as reported. A car that stands still crosses no markers, so its
 * last crossing says less and less. It will reach its next marker no sooner
 * than now, which puts a floor under the gap while the race runs: the gap
 * grows as the car stands. A gap that still comes out negative means the car
 * behind was first at the marker (the two just swapped places), and is null.
 */
function shownGapS(
  state: RivalState,
  behindIdx: number,
  aheadIdx: number,
): number | null {
  const gap = rivalGapS(state, behindIdx, aheadIdx);
  if (gap === null) {
    return null;
  }
  const floor = state.finished
    ? null
    : standingGapS(state, behindIdx, aheadIdx);
  const shown = floor === null ? gap : Math.max(gap, floor);
  return shown < -EPS ? null : Math.max(0, shown);
}

/**
 * Least gap of a car that has crossed no marker for longer than a frame gap:
 * now minus when the car ahead passed the marker this one has yet to reach.
 */
function standingGapS(
  state: RivalState,
  behindIdx: number,
  aheadIdx: number,
): number | null {
  const behind = state.cars[behindIdx];
  const ahead = state.cars[aheadIdx];
  const last = behind == null ? null : lastMarker(behind.markers);
  if (
    behind?.anchor == null ||
    ahead?.anchor == null ||
    behind.dist === null ||
    last === null
  ) {
    return null;
  }
  const next = last + 1 + (behind.anchor - ahead.anchor) * MARKERS_PER_LAP;
  const tLast = markerTime(behind.markers, last);
  const tNext = markerTime(ahead.markers, next);
  return tLast === null ||
    tNext === null ||
    behind.timeS - tLast <= MAX_SAMPLE_GAP_S
    ? null
    : behind.timeS - tNext;
}

/** Signed: positive when the rival is ahead of the player, negative behind. */
function gapToPlayerS(
  state: RivalState,
  carIdx: number,
  playerCarIdx: number,
): number | null {
  const rival = rivalRacePosition(state, carIdx);
  const player = rivalRacePosition(state, playerCarIdx);
  if (rival === null || player === null) {
    return null;
  }
  if (rival >= player) {
    return shownGapS(state, playerCarIdx, carIdx);
  }
  const gap = shownGapS(state, carIdx, playerCarIdx);
  return gap === null ? null : -gap;
}

export type GapTrend = "closing" | "opening" | "stable";

/**
 * Least-squares slope of the recent gaps, seconds per lap. Ported from the
 * legacy undercut analyzer: under 3 samples is stable at 0; a slope below
 * -0.1 is closing and above 0.1 is opening.
 */
export function analyzeGapTrend(gaps: readonly number[]): {
  trend: GapTrend;
  rateSPerLap: number;
} {
  if (gaps.length < 3) {
    return { trend: "stable", rateSPerLap: 0 };
  }
  const n = gaps.length;
  let sumX = 0;
  let sumY = 0;
  let sumXY = 0;
  let sumX2 = 0;
  gaps.forEach((y, x) => {
    sumX += x;
    sumY += y;
    sumXY += x * y;
    sumX2 += x * x;
  });
  const denominator = n * sumX2 - sumX * sumX;
  if (denominator === 0) {
    return { trend: "stable", rateSPerLap: 0 };
  }
  const slope = (n * sumXY - sumX * sumY) / denominator;
  const trend: GapTrend =
    slope < -0.1 ? "closing" : slope > 0.1 ? "opening" : "stable";
  return { trend, rateSPerLap: slope };
}

export interface DegradationLap {
  /** Groups laps that share an intercept: one car's one stint. */
  group: string;
  stintLap: number;
  timeS: number;
}

export interface DegradationModel {
  /** Seconds per lap of tyre age, shared by every car in the class. */
  sPerLap: number;
  /** Lap time at stint lap 0, per group. */
  intercepts: ReadonlyMap<string, number>;
  /** Laps used, outliers left out. */
  laps: number;
  /** Laps used per group and their mean stint lap. */
  groups: ReadonlyMap<string, { laps: number; meanStintLap: number }>;
  /** Spread of the used laps' stint laps around their group means, squared. */
  spread: number;
  /** Standard deviation of one lap about the model. Null with no laps to spare. */
  lapSdS: number | null;
  /** Laps used beyond the numbers fitted (one per group, and the slope). */
  spareLaps: number;
}

/** Value at half the total weight, between two values when it falls there. */
function weightedMedian(
  items: { value: number; weight: number }[],
): number | null {
  items.sort((a, b) => a.value - b.value);
  const half = items.reduce((sum, item) => sum + item.weight, 0) / 2;
  let sum = 0;
  for (const [i, item] of items.entries()) {
    sum += item.weight;
    if (sum > half + EPS) {
      return item.value;
    }
    if (sum >= half - EPS) {
      return (item.value + (items[i + 1]?.value ?? item.value)) / 2;
    }
  }
  return null;
}

function byGroup(
  laps: readonly DegradationLap[],
): Map<string, DegradationLap[]> {
  const groups = new Map<string, DegradationLap[]>();
  for (const lap of laps) {
    const list = groups.get(lap.group);
    if (list === undefined) {
      groups.set(lap.group, [lap]);
    } else {
      list.push(lap);
    }
  }
  return groups;
}

/**
 * The laps that follow their stint's pace. A spin or damage lap counts as
 * green, and in plain least squares one of them moves the slope of the whole
 * class. The first slope is the weighted median of the slopes between every
 * two laps of a group (Theil-Sen, longer spans counting more), which such
 * laps barely move. The lap noise comes from the same pairs, and laps too far
 * from their group's median are left out. When that is more than a third of
 * them, the car has no steady pace to be off, and the whole group goes:
 * what is left would only be the half of its laps nearest each other.
 */
function withoutOutliers(laps: readonly DegradationLap[]): DegradationLap[] {
  const groups = byGroup(laps);
  const pairs: { ds: number; dt: number }[] = [];
  for (const list of groups.values()) {
    list.forEach((a, i) => {
      for (const b of list.slice(i + 1)) {
        pairs.push({ ds: b.stintLap - a.stintLap, dt: b.timeS - a.timeS });
      }
    });
  }
  const slope = weightedMedian(
    pairs
      .filter(({ ds }) => ds !== 0)
      .map(({ ds, dt }) => ({ value: dt / ds, weight: Math.abs(ds) })),
  );
  const difference = median(
    pairs.map(({ ds, dt }) => Math.abs(dt - (slope ?? 0) * ds)),
  );
  if (slope === null || difference === null) {
    return [...laps];
  }
  const cut = Math.max(
    MIN_OUTLIER_S,
    (OUTLIER_SIGMAS * difference) / MEDIAN_ABS_DIFFERENCE,
  );
  return [...groups.values()].flatMap((list) => {
    const base = median(list.map((lap) => lap.timeS - slope * lap.stintLap));
    const steady = list.filter(
      (lap) =>
        base !== null &&
        Math.abs(lap.timeS - slope * lap.stintLap - base) <= cut,
    );
    return 3 * steady.length >= 2 * list.length ? steady : [];
  });
}

/**
 * Fits `lapTime = intercept[group] + sPerLap * stintLap`, one slope shared
 * by all groups. Laps off their stint's pace go first (`withoutOutliers`);
 * the rest get least squares. The slope is the pooled within-group
 * regression; each intercept is its group's mean time minus slope times its
 * mean stint lap. Null below `MIN_DEGRADATION_LAPS` laps or when the
 * within-group spread of stint laps is under `MIN_DEGRADATION_SPREAD`.
 */
export function fitClassDegradation(
  allLaps: readonly DegradationLap[],
): DegradationModel | null {
  if (allLaps.length < MIN_DEGRADATION_LAPS) {
    return null;
  }
  const laps = withoutOutliers(allLaps);
  if (laps.length < MIN_DEGRADATION_LAPS) {
    return null;
  }
  const byStint = byGroup(laps);
  const means = new Map<string, { s: number; t: number }>();
  let sxx = 0;
  let sxy = 0;
  for (const [group, list] of byStint) {
    const s = list.reduce((a, lap) => a + lap.stintLap, 0) / list.length;
    const t = list.reduce((a, lap) => a + lap.timeS, 0) / list.length;
    means.set(group, { s, t });
    for (const lap of list) {
      sxx += (lap.stintLap - s) ** 2;
      sxy += (lap.stintLap - s) * (lap.timeS - t);
    }
  }
  if (sxx < MIN_DEGRADATION_SPREAD) {
    return null;
  }
  const slope = sxy / sxx;
  const intercepts = new Map<string, number>();
  const groups = new Map<string, { laps: number; meanStintLap: number }>();
  let squares = 0;
  for (const [group, list] of byStint) {
    const mean = means.get(group) ?? { s: 0, t: 0 };
    const intercept = mean.t - slope * mean.s;
    intercepts.set(group, intercept);
    groups.set(group, { laps: list.length, meanStintLap: mean.s });
    for (const lap of list) {
      squares += (lap.timeS - intercept - slope * lap.stintLap) ** 2;
    }
  }
  const spareLaps = laps.length - byStint.size - 1;
  return {
    sPerLap: slope,
    intercepts,
    laps: laps.length,
    groups,
    spread: sxx,
    lapSdS: spareLaps > 0 ? Math.sqrt(squares / spareLaps) : null,
    spareLaps,
  };
}

/**
 * How far off the gain per lap of a maneuver can be, seconds: about a 95%
 * bound from the scatter of the fitted laps, wider with few laps to spare
 * (close to Student's t). The gain compares two cars' mean lap times and
 * carries them over `|slopeLaps|` laps of tyre age with the shared slope, so
 * both errors count. Infinite when the scatter is unknown.
 */
function gainUncertaintyS(
  model: DegradationModel,
  me: { laps: number; meanStintLap: number },
  ahead: { laps: number; meanStintLap: number },
  /** Tyre age compared: the car ahead's in an undercut, minus the player's in an overcut. */
  stintLaps: number,
): number {
  if (model.lapSdS === null) {
    return Number.POSITIVE_INFINITY;
  }
  const slopeLaps = stintLaps - ahead.meanStintLap + me.meanStintLap;
  return (
    2 *
    (1 + 2 / model.spareLaps) *
    model.lapSdS *
    Math.sqrt(1 / me.laps + 1 / ahead.laps + slopeLaps ** 2 / model.spread)
  );
}

export interface ManeuverInput {
  /** Current interval to the car directly ahead in class, seconds. */
  intervalS: number;
  degSPerLap: number;
  /** Player's lap time at stint lap 0. */
  baseMeS: number;
  /** Car ahead's lap time at stint lap 0. */
  baseAheadS: number;
  /** Stint lap of the player's lap in progress. */
  stintLapsMe: number;
  /** Stint lap of the car ahead's lap in progress. */
  stintLapsAhead: number;
  /** Extra time on a cold-tyre out lap. An input, not measured. */
  outLapPenaltyS: number;
  marginS: number;
  maxLaps: number;
  /**
   * How far off the gain can be, per lap compared. A gain must beat the
   * interval and margin by this much too. Default 0.
   */
  uncertaintySPerLap?: number;
}

export interface ManeuverNumbers {
  laps: number;
  gainS: number;
  intervalS: number;
  deficitAfterS: number;
  viable: boolean;
  /** Smallest k in 1..maxLaps that is viable, or null. */
  smallestViableLaps: number | null;
}

function maneuver(
  input: ManeuverInput,
  gain: (k: number) => number,
): ManeuverNumbers {
  const uncertaintyS = input.uncertaintySPerLap ?? 0;
  const viableAt = (k: number) =>
    gain(k) - k * uncertaintyS > input.intervalS + input.marginS;
  let smallest: number | null = null;
  for (let k = 1; k <= input.maxLaps; k += 1) {
    if (viableAt(k)) {
      smallest = k;
      break;
    }
  }
  const gainS = gain(1);
  return {
    laps: 1,
    gainS,
    intervalS: input.intervalS,
    deficitAfterS: input.intervalS - gainS,
    viable: viableAt(1),
    smallestViableLaps: smallest,
  };
}

/**
 * Undercut: the player pits this lap, the car ahead pits k laps later.
 * Compared when the car ahead rejoins. Both pay the same pit loss, so it
 * cancels. Over those k laps the player is on fresh tyres (stint lap j) and
 * the car ahead on old ones (stint lap sAhead + j):
 *
 *   gain(k) = sum_{j=0}^{k-1} [(baseAhead + deg*(sAhead + j)) - (baseMe + deg*j)]
 *             - outLapPenalty
 *
 * Viable when gain > interval + margin.
 */
export function evaluateUndercut(input: ManeuverInput): ManeuverNumbers {
  return maneuver(input, (k) => {
    let sum = 0;
    for (let j = 0; j < k; j += 1) {
      sum +=
        input.baseAheadS +
        input.degSPerLap * (input.stintLapsAhead + j) -
        (input.baseMeS + input.degSPerLap * j);
    }
    return sum - input.outLapPenaltyS;
  });
}

/**
 * Overcut: the car ahead pits now, the player stays out k laps. Compared
 * when the player rejoins. Pit loss cancels as above. The car ahead is on
 * fresh tyres (stint lap j, with the out-lap penalty on j = 0) and the
 * player on old ones (stint lap sMe + j):
 *
 *   gain(k) = sum_{j=0}^{k-1} [(baseAhead + deg*j + (j = 0 ? outLapPenalty : 0))
 *                              - (baseMe + deg*(sMe + j))]
 *
 * Viable when gain > interval + margin.
 */
export function evaluateOvercut(input: ManeuverInput): ManeuverNumbers {
  return maneuver(input, (k) => {
    let sum = 0;
    for (let j = 0; j < k; j += 1) {
      sum +=
        input.baseAheadS +
        input.degSPerLap * j +
        (j === 0 ? input.outLapPenaltyS : 0) -
        (input.baseMeS + input.degSPerLap * (input.stintLapsMe + j));
    }
    return sum;
  });
}

export type ManeuverReason =
  | "player_not_classified"
  | "no_car_ahead"
  | "no_gap"
  | "no_degradation_model"
  | "no_pace"
  | "stint_unknown"
  | "not_racing"
  | "caution"
  | "in_pits"
  | "too_few_laps_left"
  | "session_type_unknown"
  | "distance_unknown";

export type ManeuverAssumption =
  | "equal_pit_loss"
  | "linear_degradation"
  | "out_lap_penalty_input"
  | "no_traffic"
  | "inferred_lap_count"
  | "not_same_lap";

export type ManeuverResult =
  | ({
      status: "ok";
      targetCarIdx: number;
      sameLap: boolean;
      outLapPenaltyS: number;
      marginS: number;
      assumptions: ManeuverAssumption[];
    } & ManeuverNumbers)
  | {
      status: "insufficient_data";
      reason: ManeuverReason;
      targetCarIdx: number | null;
    };

export interface PitStatus {
  stops: number;
  /** Lap in progress at the last pit entry (1-based). Relative when inferred. */
  lastStopLap: number | null;
  inPitLane: boolean;
  lastPitLaneTimeS: number | null;
  /**
   * Stint lap of the lap in progress (0 on the out lap and on lap 1 from a
   * race start); null when the stint start is unknown.
   */
  stintLaps: number | null;
}

export interface Standing {
  carIdx: number;
  carClass: string;
  overallPosition: number;
  classPosition: number;
  lapCountSource: LapCountSource | null;
  gapToClassLeaderS: number | null;
  intervalToCarAheadS: number | null;
  lapsToClassLeader: number | null;
  recentPaceS: number | null;
  pit: PitStatus;
}

export interface RivalEntry extends Standing {
  carNumber: string;
  /** Anonymized label, "#" + car number. */
  label: string;
  /** Positive when the rival is ahead of the player, negative behind. */
  gapToPlayerS: number | null;
  lapsAheadOfPlayer: number | null;
  lapsBehindPlayer: number | null;
  /**
   * Trend of |gap to the player| over the rival's last laps (up to
   * `TREND_SAMPLES`): closing means the two cars are getting closer,
   * whether the rival is ahead or behind. Samples start over when the
   * rival and the player swap places, so a trend never spans a pass.
   */
  gapTrend: { trend: GapTrend; rateSPerLap: number };
}

export interface RivalReportOptions {
  /** Cold-tyre out-lap penalty, seconds. Default 0 (flagged as an assumption). */
  outLapPenaltyS?: number;
  marginS?: number;
  maxLaps?: number;
  /**
   * Laps the player still has to complete, counting the one in progress.
   * Null when that can't be told, and then no call is made. Left out, it is
   * not looked at.
   */
  lapsRemaining?: number | null;
  /** Fixes the pit loss instead of estimating it from observed stops. */
  pitLossOverrideS?: number;
}

export type RivalReport =
  | { status: "insufficient_data"; reason: "player_class_unknown" }
  | {
      status: "ok";
      playerClass: string;
      /** Null while the player's car is not classified. */
      player: Standing | null;
      rivals: RivalEntry[];
      pitLoss: {
        valueS: number;
        source: "observed" | "override";
        stops: number;
      } | null;
      degradation: { sPerLap: number; laps: number } | null;
      undercut: ManeuverResult;
      overcut: ManeuverResult;
    };

function stintLapsNow(
  abs: number,
  stintStartAbs: number | null,
): number | null {
  const lap = stintLapOf(Math.floor(abs + EPS) + 1, stintStartAbs);
  return lap === null ? null : Math.max(0, lap);
}

function pitStatus(car: CarTrack): PitStatus {
  const abs = absPos(car);
  return {
    stops: car.stops,
    lastStopLap: car.lastStopLap,
    inPitLane: car.onPit === true,
    lastPitLaneTimeS: car.lastPitLaneS,
    stintLaps: abs === null ? null : stintLapsNow(abs, car.stintStartAbs),
  };
}

/**
 * The last fit for a class, by the first car's laps array. Laps arrays are
 * never changed in place, so the same arrays mean the same laps, and the fit
 * is only worth redoing when some car completes a lap.
 */
const fits = new WeakMap<
  readonly LapRecord[],
  { from: (readonly LapRecord[])[]; model: DegradationModel | null }
>();

function classModel(
  classCars: readonly { idx: number; car: CarTrack }[],
): DegradationModel | null {
  const first = classCars[0]?.car.laps;
  if (first === undefined) {
    return null;
  }
  const known = fits.get(first);
  if (
    known?.from.length === classCars.length &&
    classCars.every(({ car }, i) => known.from[i] === car.laps)
  ) {
    return known.model;
  }
  const model = fitClassDegradation(
    classCars.flatMap(({ idx, car }) =>
      car.laps
        .filter((lap) => lap.green && lap.stintLap !== null)
        .map((lap) => ({
          group: `${idx}:${lap.stint}`,
          stintLap: lap.stintLap ?? 0,
          timeS: lap.timeS,
        })),
    ),
  );
  fits.set(first, { from: classCars.map(({ car }) => car.laps), model });
  return model;
}

/**
 * The report for the latest frame. Only visible, classified cars that
 * session info describes (plus the player) are ranked; the pace car is
 * never tracked. While a race runs, class position is by race position when
 * every car in the class has an anchor. Otherwise, and before the start,
 * after the checkered flag and outside a race, it is by overall position:
 * distance driven says nothing about the order there. Outside a race the
 * order is by best lap, so there are no gaps to the cars ahead in it.
 */
export function rivalReport(
  state: RivalState,
  context: RivalContext,
  options: RivalReportOptions = {},
): RivalReport {
  const { playerClass, playerCarIdx } = context;
  if (playerClass === null) {
    return { status: "insufficient_data", reason: "player_class_unknown" };
  }
  const isRace = context.isRace !== false;
  const racing =
    isRace &&
    !state.finished &&
    (state.sessionState ?? SESSION_STATE.RACING) === SESSION_STATE.RACING;
  const classOf = (idx: number): string | null =>
    idx === playerCarIdx
      ? playerClass
      : (context.cars.get(idx)?.carClass ?? null);

  const byClass = new Map<string, { idx: number; car: CarTrack }[]>();
  state.cars.forEach((car, idx) => {
    if (car === null || !car.visible || car.position <= 0) {
      return;
    }
    const carClass = classOf(idx);
    if (carClass === null) {
      return;
    }
    const list = byClass.get(carClass) ?? [];
    list.push({ idx, car });
    byClass.set(carClass, list);
  });

  const standings = new Map<number, Standing>();
  for (const [carClass, list] of byClass) {
    const byDistance =
      racing && list.every((entry) => entry.car.anchor !== null);
    list.sort((a, b) => {
      if (byDistance) {
        const diff = (absPos(b.car) ?? 0) - (absPos(a.car) ?? 0);
        if (diff !== 0) {
          return diff;
        }
      }
      return a.car.position - b.car.position || a.idx - b.idx;
    });
    const leader = list[0];
    list.forEach(({ idx, car }, rank) => {
      const ahead = rank > 0 ? list[rank - 1] : undefined;
      const abs = absPos(car);
      const leaderAbs = leader === undefined ? null : absPos(leader.car);
      standings.set(idx, {
        carIdx: idx,
        carClass,
        overallPosition: car.position,
        classPosition: rank + 1,
        lapCountSource: car.source,
        gapToClassLeaderS:
          rank === 0
            ? 0
            : leader === undefined || !isRace
              ? null
              : shownGapS(state, idx, leader.idx),
        intervalToCarAheadS:
          ahead === undefined || !isRace
            ? null
            : shownGapS(state, idx, ahead.idx),
        lapsToClassLeader:
          abs === null || leaderAbs === null || !isRace
            ? null
            : Math.max(0, Math.floor(leaderAbs - abs + EPS)),
        recentPaceS: recentPace(car.laps),
        pit: pitStatus(car),
      });
    });
  }

  const playerCar = state.cars[playerCarIdx] ?? null;
  const playerAbs = playerCar === null ? null : absPos(playerCar);
  const rivals: RivalEntry[] = [];
  for (const [idx, standing] of standings) {
    const info = context.cars.get(idx);
    const car = state.cars[idx];
    if (
      idx === playerCarIdx ||
      info === undefined ||
      car === null ||
      car === undefined
    ) {
      continue;
    }
    const abs = absPos(car);
    const diff = abs === null || playerAbs === null ? null : abs - playerAbs;
    rivals.push({
      ...standing,
      carNumber: info.carNumber,
      label: `#${info.carNumber}`,
      gapToPlayerS: gapToPlayerS(state, idx, playerCarIdx),
      lapsAheadOfPlayer:
        diff === null ? null : diff > 0 ? Math.floor(diff + EPS) : 0,
      lapsBehindPlayer:
        diff === null ? null : diff < 0 ? Math.floor(-diff + EPS) : 0,
      gapTrend: analyzeGapTrend(car.gapSamples.map(Math.abs)),
    });
  }
  rivals.sort(
    (a, b) => a.overallPosition - b.overallPosition || a.carIdx - b.carIdx,
  );

  // Pit loss and degradation from every tracked car of the player's class.
  const classCars: { idx: number; car: CarTrack }[] = [];
  state.cars.forEach((car, idx) => {
    if (car !== null && classOf(idx) === playerClass) {
      classCars.push({ idx, car });
    }
  });
  const lossSamples = classCars.flatMap(({ car }) => car.pitLossSamples);
  const observedLoss = median(lossSamples);
  const pitLoss =
    options.pitLossOverrideS !== undefined
      ? {
          valueS: options.pitLossOverrideS,
          source: "override" as const,
          stops: lossSamples.length,
        }
      : observedLoss !== null
        ? {
            valueS: observedLoss,
            source: "observed" as const,
            stops: lossSamples.length,
          }
        : null;
  const model = classModel(classCars);

  const player = standings.get(playerCarIdx) ?? null;
  const outLapPenaltyS = options.outLapPenaltyS ?? 0;
  const marginS = options.marginS ?? DEFAULT_MANEUVER_MARGIN_S;
  const lapsLeft = options.lapsRemaining ?? null;
  const maxLaps = Math.min(
    options.maxLaps ?? DEFAULT_MANEUVER_MAX_LAPS,
    lapsLeft === null ? Infinity : lapsLeft - LAPS_AROUND_MANEUVER,
  );
  /** Why no call can be used now, whatever the numbers say. */
  const unusable = (target: CarTrack): ManeuverReason | null =>
    !racing
      ? "not_racing"
      : (state.flags & FULL_COURSE_MASK) !== 0
        ? "caution"
        : playerCar?.onPit === true || target.onPit === true
          ? "in_pits"
          : maxLaps < 1 || (state.flags & WHITE_FLAG) !== 0
            ? "too_few_laps_left"
            : context.isRace === null
              ? "session_type_unknown"
              : options.lapsRemaining === null
                ? "distance_unknown"
                : null;

  const evaluate = (kind: "undercut" | "overcut"): ManeuverResult => {
    if (player === null || playerCar === null) {
      return {
        status: "insufficient_data",
        reason: "player_not_classified",
        targetCarIdx: null,
      };
    }
    const list = byClass.get(playerClass) ?? [];
    const target = list[player.classPosition - 2];
    if (target === undefined) {
      return {
        status: "insufficient_data",
        reason: "no_car_ahead",
        targetCarIdx: null,
      };
    }
    const targetCarIdx = target.idx;
    const reason = unusable(target.car);
    if (reason !== null) {
      return { status: "insufficient_data", reason, targetCarIdx };
    }
    const intervalS = player.intervalToCarAheadS;
    if (intervalS === null) {
      return { status: "insufficient_data", reason: "no_gap", targetCarIdx };
    }
    if (model === null) {
      return {
        status: "insufficient_data",
        reason: "no_degradation_model",
        targetCarIdx,
      };
    }
    const groupMe = `${playerCarIdx}:${playerCar.stint}`;
    const groupAhead = `${targetCarIdx}:${target.car.stint}`;
    const baseMeS = model.intercepts.get(groupMe);
    const baseAheadS = model.intercepts.get(groupAhead);
    const fitMe = model.groups.get(groupMe);
    const fitAhead = model.groups.get(groupAhead);
    if (
      baseMeS === undefined ||
      baseAheadS === undefined ||
      fitMe === undefined ||
      fitAhead === undefined ||
      fitMe.laps < MIN_PACE_LAPS ||
      fitAhead.laps < MIN_PACE_LAPS
    ) {
      return { status: "insufficient_data", reason: "no_pace", targetCarIdx };
    }
    const stintLapsMe = player.pit.stintLaps;
    const stintLapsAhead = standings.get(targetCarIdx)?.pit.stintLaps ?? null;
    if (stintLapsMe === null || stintLapsAhead === null) {
      return {
        status: "insufficient_data",
        reason: "stint_unknown",
        targetCarIdx,
      };
    }
    const uncertaintySPerLap = gainUncertaintyS(
      model,
      fitMe,
      fitAhead,
      kind === "undercut" ? stintLapsAhead : -stintLapsMe,
    );
    const input: ManeuverInput = {
      intervalS,
      degSPerLap: model.sPerLap,
      baseMeS,
      baseAheadS,
      stintLapsMe,
      stintLapsAhead,
      outLapPenaltyS,
      marginS,
      maxLaps,
      uncertaintySPerLap,
    };
    const numbers =
      kind === "undercut" ? evaluateUndercut(input) : evaluateOvercut(input);
    // A gain that only clears the bar with luck is no call. Neither is one
    // that falls short of it by less than an error larger than the margin.
    const neededS = intervalS + marginS;
    const unclear =
      numbers.gainS > neededS
        ? !numbers.viable
        : uncertaintySPerLap >= marginS &&
          numbers.gainS + uncertaintySPerLap > neededS;
    if (unclear) {
      return {
        status: "insufficient_data",
        reason: "no_degradation_model",
        targetCarIdx,
      };
    }
    const targetAbs = absPos(target.car);
    const sameLap =
      playerAbs !== null && targetAbs !== null && targetAbs - playerAbs < 1;
    const assumptions: ManeuverAssumption[] = [
      "equal_pit_loss",
      "linear_degradation",
      "out_lap_penalty_input",
      "no_traffic",
    ];
    if (playerCar.source === "inferred" || target.car.source === "inferred") {
      assumptions.push("inferred_lap_count");
    }
    if (!sameLap) {
      assumptions.push("not_same_lap");
    }
    return {
      status: "ok",
      targetCarIdx,
      sameLap,
      outLapPenaltyS,
      marginS,
      assumptions,
      ...numbers,
    };
  };

  return {
    status: "ok",
    playerClass,
    player,
    rivals,
    pitLoss,
    degradation:
      model === null ? null : { sPerLap: model.sPerLap, laps: model.laps },
    undercut: evaluate("undercut"),
    overcut: evaluate("overcut"),
  };
}

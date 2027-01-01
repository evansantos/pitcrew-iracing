import type { SessionFlag, StrategyPayload } from "@pitcrew/protocol";
import { isFresh } from "./plan-age";
import type { LiveState } from "./store";

/**
 * Decides what the race calls say, and when. It reads values the server sent
 * and works nothing out: laps of fuel, the stop and the gaps are the same ones
 * the cards show. The words and the rounding are in `race-callouts.tsx`.
 */

/** Another car as it is spoken: never by name, whatever the driver allows. */
export interface SpokenCar {
  position: number;
  carNumber: string;
}

interface Gap {
  car: SpokenCar;
  carIdx: number;
  seconds: number;
  closing: boolean;
}

type PlannedFuel = Extract<StrategyPayload["fuel"], { status: "estimated" }>;

/**
 * The plan, or, for the laps after a stop or a caution when there is none,
 * what the server works out from the fuel use it knows. The answers are
 * missing when the race distance is not known.
 */
export interface FuelFacts
  extends Partial<
    Pick<
      PlannedFuel,
      | "canFinish"
      | "reachesFlag"
      | "dryBeforeNextPit"
      | "mayReachPits"
      | "nextStop"
      | "lastLapShortOfReserve"
    >
  > {
  lapsUntilEmpty: number;
  /** From the fuel use that is known, not from a plan. */
  rough: boolean;
  /** Rests on the cars ahead, whose stops or pace can add a lap. */
  followsLeader: boolean;
}

export interface CalloutFacts {
  /**
   * False once no snapshot has come for a while, or the view has ended. Where
   * the car is, the lap and the flags come with it, and without them no other
   * call can be trusted either.
   */
  live: boolean;
  /** The same for the strategy: the fuel, the stop and the gaps. */
  hasStrategy: boolean;
  lap: number | null;
  /** 0 to 1 around the lap. */
  lapDistPct: number;
  onPitRoad: boolean;
  /** First overall. */
  leading: boolean;
  flags: readonly SessionFlag[];
  fuel: FuelFacts | null;
  /** The next car in class on either side, where the server knows the gap. */
  ahead: Gap | null;
  behind: Gap | null;
}

export type Callout =
  | { kind: "lost_data" }
  | { kind: "lost_plan" }
  | { kind: "flag"; flag: SessionFlag }
  | { kind: "runs_dry" }
  | { kind: "last_lap_short" }
  | { kind: "stop_off" }
  | {
      kind: "stop";
      inLap: number;
      lapsFromNow: number;
      addLiters: number;
      /** The tank may be dry before the pits. */
      tight: boolean;
      rough: boolean;
    }
  | { kind: "closing_behind" | "closing_ahead"; gap: Gap }
  | {
      kind: "report";
      lap: number;
      fuel: CalloutFacts["fuel"];
      ahead: Gap | null;
      behind: Gap | null;
    };

/** Laps between reports. Null for warnings only. */
export type ReportEvery = 1 | 3 | null;

type OkRivals = Extract<
  NonNullable<StrategyPayload["rivals"]>,
  { status: "ok" }
>;

export function calloutFacts(state: LiveState, now: number): CalloutFacts {
  const { snapshot } = state;
  const hasStrategy = isFresh(state, state.strategySentAt, now);
  // Each is worth only as much as its own age: a running snapshot says nothing
  // about a plan that stopped coming.
  const strategy = hasStrategy ? state.strategy : null;
  // Details that can't be read may be about the next session already, and then
  // nobody knows that this is a race.
  const type = state.sessionInfoUnreadable
    ? null
    : (state.sessionInfo?.session.type ?? "unknown");
  // Outside a race the order is by best lap, so the next car in it is not one
  // to chase or to hold off.
  const rivals =
    type === "race" || type === "unknown" ? strategy?.rivals : undefined;
  return {
    live: isFresh(state, state.snapshotSentAt, now),
    hasStrategy,
    lap: snapshot?.lap ?? null,
    lapDistPct: snapshot?.lapDistPct ?? 0,
    onPitRoad: snapshot?.onPitRoad ?? false,
    leading: snapshot?.player.position === 1,
    flags: spokenFlags(snapshot?.flags ?? []),
    fuel: fuelFacts(strategy?.fuel),
    ahead: rivals?.status === "ok" ? gapTo(rivals, -1) : null,
    behind: rivals?.status === "ok" ? gapTo(rivals, 1) : null,
  };
}

function fuelFacts(fuel: StrategyPayload["fuel"] | undefined) {
  if (fuel?.status === "estimated") {
    return {
      ...fuel,
      rough: false,
      followsLeader:
        fuel.assumptions?.includes("player_laps_follow_leader_finish") === true,
    };
  }
  return fuel?.known == null
    ? null
    : { ...fuel.known, rough: true, followsLeader: false };
}

/** A full course caution comes with yellow flags. One call is enough. */
function spokenFlags(flags: readonly SessionFlag[]): readonly SessionFlag[] {
  return flags.includes("caution")
    ? flags.filter((flag) => flag !== "yellow")
    : flags;
}

/** The stop the car still has to make, or null. */
function neededStop({ fuel, onPitRoad }: CalloutFacts) {
  return fuel === null ||
    onPitRoad ||
    // Only short of its reserve.
    fuel.reachesFlag === true ||
    (fuel.dryBeforeNextPit === true && fuel.mayReachPits !== true)
    ? null
    : (fuel.nextStop ?? null);
}

/** The same, but not when it is too late in the lap to turn in. */
function stopToCall(facts: CalloutFacts) {
  const stop = neededStop(facts);
  // If one more lap is possible, it is called on that.
  return stop?.lapsFromNow === 0 && facts.lapDistPct > LAST_CALL_PCT
    ? null
    : stop;
}

function gapTo(
  { player, rivals }: OkRivals,
  side: -1 | 1,
): CalloutFacts["ahead"] {
  if (player === null) {
    return null;
  }
  const rival = rivals.find(
    (car) =>
      car.carClass === player.carClass &&
      car.classPosition === player.classPosition + side,
  );
  // Positive is ahead of the player. Another sign means the order and the
  // timing disagree, as they do while the two swap places.
  const gapS = rival?.gapToPlayerS ?? null;
  if (rival === undefined || gapS === null || gapS * side >= 0) {
    return null;
  }
  return {
    car: { position: rival.classPosition, carNumber: rival.carNumber.trim() },
    carIdx: rival.carIdx,
    seconds: Math.abs(gapS),
    closing: rival.gapTrend.trend === "closing",
  };
}

/** The tank may not last to the pits, and there is some fuel left to save. */
function mayRunDry({ fuel, onPitRoad }: CalloutFacts): boolean {
  return (
    fuel?.dryBeforeNextPit === true &&
    fuel.lapsUntilEmpty > EMPTY_LAPS &&
    !onPitRoad
  );
}

/** A gap this small, and shrinking, is worth a call. */
export const CLOSE_GAP_S = 1.5;
/** The same car is called again only after it has been this far away. */
const FAR_GAP_S = 3;
/** Laps before the stop at which it is called. */
const STOP_CALLS = [3, 1, 0] as const;
/** Nothing left to save. */
const EMPTY_LAPS = 0.05;
/**
 * A stop or a dry tank must be in the plan this long before it is called. Two
 * cars side by side, or a single frame at the line, can change it for a moment.
 */
const SURE_MS = 2_000;
/** The winner's lap and the flag need not come in the same message. */
const JUST_CROSSED_MS = 2_000;
/** The way into the pits can be this early in the lap. */
const LAST_CALL_PCT = 0.85;
/** A stop that was called must stay unneeded this long before that is said. */
const STOP_OFF_MS = 20_000;
/** A flag that comes back sooner is the same one flickering. */
const SAME_FLAG_MS = 15_000;
/** Blue flags come with every car that laps the player. */
const SAME_BLUE_MS = 60_000;
const DRY_AGAIN_MS = 60_000;
/** An ordinary call that could not be spoken by then is dropped. */
const TOO_LATE_MS = 8_000;
/** The report waits for what the new lap says about the stop and the fuel. */
const REPORT_HOLD_MS = SURE_MS + 500;

/** Flags that matter at once. The others wait for a call in progress. */
const URGENT_FLAGS: ReadonlySet<SessionFlag> = new Set<SessionFlag>([
  "red",
  "yellow",
  "caution",
  "black",
  "disqualified",
  "repair",
]);
/** Not news when the calls are turned on while one is out. */
const OLD_NEWS: ReadonlySet<SessionFlag> = new Set<SessionFlag>(["green"]);
/** Nobody races for a place under these. */
const NEUTRAL: readonly SessionFlag[] = ["yellow", "caution", "red"];

/** What is spoken first when several ordinary calls wait. */
const RANK = { flag: 0, stop: 1, gap: 2, report: 3 } as const;

interface Waiting {
  /** Already tried once. */
  isRetry?: boolean;
  /** One of a kind waits at a time. The newer one takes its place. */
  key: string;
  urgent: boolean;
  rank: (typeof RANK)[keyof typeof RANK];
  /** Not to be spoken sooner, or, but for a stop, much later. */
  atMs: number;
  /** The call with the values of the moment, or null when it no longer holds. */
  read: (facts: CalloutFacts) => Callout | null;
}

export class CalloutPicker {
  private waiting: Waiting[] = [];
  private started = false;
  private lostData = false;
  private hadStrategy = false;
  private flagsOut: readonly SessionFlag[] = [];
  private readonly flagSeenMs = new Map<SessionFlag, number>();
  private dryAtMs = Number.NEGATIVE_INFINITY;
  /** Since when the plan has had a dry tank, and a stop, without a break. */
  private drySinceMs: number | null = null;
  /** The same for a last lap without the reserve. */
  private shortSinceMs: number | null = null;
  /** The lap on which that was heard, or given up after a second try. */
  private shortLap: number | null = null;
  /**
   * The lap of the warning being spoken. The voice goes on when the data
   * stops, so this outlives `spoken`.
   */
  private shortSpeaking: number | null = null;
  private stopSinceMs: number | null = null;
  /** The call being spoken, or the last one. */
  private spoken: Waiting | null = null;
  /** The nearest call made for the stop that is coming up. */
  private stopCalled: number | null = null;
  /** The last lap that "this lap" was called for. */
  private boxLap: number | null = null;
  /** The last lap on which the driver was told so out loud. */
  private boxToldLap: number | null = null;
  /** Since when a stop that was called is not needed any more. */
  private stopGoneMs: number | null = null;
  /** The lap on which the checkered flag was first out, while it is. */
  private flaggedLap: number | null = null;
  private lastLap: number | null = null;
  private crossedMs = Number.NEGATIVE_INFINITY;
  private finished = false;
  private readonly close = new Set<string>();
  private reportedLap: number | null = null;

  constructor(private reportEvery: ReportEvery) {}

  setReportEvery(every: ReportEvery): void {
    this.reportEvery = every;
  }

  /** Looks at the newest facts. Call it for every change, spoken to or not. */
  see(facts: CalloutFacts, nowMs: number): void {
    if (!facts.live) {
      if (this.started && !this.lostData) {
        this.lostData = true;
        // Everything else is about a car nobody can see any more.
        this.waiting = [];
        // Nor may the call that the warning cuts off come back. A stop is
        // called afresh once the data is back and steady.
        this.spoken = null;
        this.forgetStop();
        this.forgetTimes();
        this.add({
          key: "lost_data",
          urgent: true,
          rank: RANK.flag,
          atMs: nowMs,
          read: (now) => (now.live ? null : { kind: "lost_data" }),
        });
      }
      return;
    }
    this.seeStrategy(facts, nowMs);
    this.seeFlags(facts, nowMs);
    this.seeFinish(facts, nowMs);
    if (!this.finished) {
      this.seeFuel(facts, nowMs);
      this.seeGap("closing_ahead", facts.ahead, facts, nowMs);
      this.seeGap("closing_behind", facts.behind, facts, nowMs);
    }
    this.seeLap(facts, nowMs);
    this.lostData = false;
    this.started = true;
  }

  /**
   * The next call to speak, or null. While something is being spoken, only an
   * urgent call is returned, to cut in.
   */
  next(
    facts: CalloutFacts,
    nowMs: number,
    speaking: "nothing" | "ordinary" | "urgent",
  ): { callout: Callout; urgent: boolean } | null {
    this.waiting = this.waiting.filter(
      ({ urgent, rank, atMs }) =>
        urgent || rank === RANK.stop || nowMs - atMs <= TOO_LATE_MS,
    );
    if (speaking === "urgent") {
      return null;
    }
    const inOrder = this.waiting
      .filter(
        ({ urgent, atMs }) =>
          urgent || (speaking === "nothing" && nowMs >= atMs),
      )
      .sort((a, b) => Number(b.urgent) - Number(a.urgent) || a.rank - b.rank);
    for (const call of inOrder) {
      this.waiting.splice(this.waiting.indexOf(call), 1);
      const callout = call.read(facts);
      if (callout !== null) {
        if (speaking === "ordinary" && this.spoken?.rank === RANK.stop) {
          // Cut off, and too important to lose. It is read afresh later.
          this.add(this.spoken);
        }
        this.spoken = call;
        return { callout, urgent: call.urgent };
      }
    }
    return null;
  }

  /** The browser says that the last call was spoken to its end. */
  heard(): void {
    this.shortLap = this.shortSpeaking ?? this.shortLap;
    this.shortSpeaking = null;
  }

  /**
   * Nothing says that the last call was heard. An urgent one waits once more,
   * and like any other it is read afresh, or dropped if it no longer holds.
   */
  unheard(): boolean {
    const call = this.spoken;
    this.spoken = null;
    if (call?.key === "stop") {
      // Perhaps nobody heard it, so it must not hold back the warning to save fuel.
      this.boxToldLap = null;
    }
    if (call?.key === "last_lap_short" && call.isRetry) {
      this.shortLap = this.shortSpeaking;
    }
    this.shortSpeaking = null;
    if (call === null || !call.urgent || call.isRetry) {
      return false;
    }
    if (!this.waiting.some(({ key }) => key === call.key)) {
      this.add({ ...call, isRetry: true });
    }
    return true;
  }

  /** Forgets the call being spoken, unless it is a flag, which still holds. */
  private forgetSpoken(): void {
    if (this.spoken?.rank !== RANK.flag) {
      this.spoken = null;
    }
  }

  private add(waiting: Waiting): void {
    this.waiting = this.waiting.filter(({ key }) => key !== waiting.key);
    this.waiting.push(waiting);
  }

  /** The stop, the fuel and the gaps drop out by themselves: they are null. */
  private seeStrategy({ hasStrategy }: CalloutFacts, nowMs: number): void {
    if (this.hadStrategy && !hasStrategy && !this.finished) {
      this.add({
        key: "lost_plan",
        urgent: false,
        rank: RANK.stop,
        atMs: nowMs,
        read: (now) => (now.hasStrategy ? null : { kind: "lost_plan" }),
      });
    }
    this.hadStrategy = hasStrategy;
  }

  private seeFlags({ flags }: CalloutFacts, nowMs: number): void {
    for (const flag of flags) {
      const seenMs = this.flagSeenMs.get(flag);
      this.flagSeenMs.set(flag, nowMs);
      const again = flag === "blue" ? SAME_BLUE_MS : SAME_FLAG_MS;
      if (
        this.flagsOut.includes(flag) ||
        (seenMs !== undefined && nowMs - seenMs < again) ||
        (!this.started && OLD_NEWS.has(flag))
      ) {
        continue;
      }
      this.add({
        key: `flag ${flag}`,
        urgent: URGENT_FLAGS.has(flag),
        rank: RANK.flag,
        atMs: nowMs,
        read: (now) =>
          now.flags.includes(flag) ? { kind: "flag", flag } : null,
      });
    }
    this.flagsOut = flags;
  }

  /**
   * The player finishes at the first line after the checkered flag comes out,
   * or, as the leader, at the one that brings it out. From there on the laps,
   * the gaps and the fuel mean nothing.
   */
  private seeFinish({ flags, lap, leading }: CalloutFacts, nowMs: number) {
    if (lap !== null) {
      if (this.lastLap !== null && lap > this.lastLap) {
        this.crossedMs = nowMs;
      }
      this.lastLap = lap;
    }
    if (!flags.includes("checkered")) {
      this.finished = false;
      this.flaggedLap = null;
      return;
    }
    const won =
      this.flaggedLap === null &&
      leading &&
      nowMs - this.crossedMs <= JUST_CROSSED_MS;
    this.flaggedLap ??= lap;
    if (
      !this.finished &&
      (won || (lap !== null && lap > (this.flaggedLap ?? lap)))
    ) {
      this.finished = true;
      this.forgetSpoken();
      this.waiting = this.waiting.filter(({ rank }) => rank === RANK.flag);
    }
  }

  private seeFuel(facts: CalloutFacts, nowMs: number): void {
    this.seeLastLap(facts, nowMs);
    this.drySinceMs = mayRunDry(facts) ? (this.drySinceMs ?? nowMs) : null;
    if (
      this.drySinceMs !== null &&
      nowMs - this.drySinceMs >= SURE_MS &&
      nowMs - this.dryAtMs >= DRY_AGAIN_MS &&
      this.saveFuel(facts)
    ) {
      this.dryAtMs = nowMs;
      this.add({
        key: "runs_dry",
        urgent: true,
        rank: RANK.stop,
        atMs: nowMs,
        read: (now) => (this.saveFuel(now) ? { kind: "runs_dry" } : null),
      });
    }
    if (facts.onPitRoad) {
      // This is the stop.
      this.forgetStop();
      this.stopSinceMs = null;
      return;
    }
    const needed = neededStop(facts);
    this.stopSinceMs = needed === null ? null : (this.stopSinceMs ?? nowMs);
    const stop = stopToCall(facts);
    if (stop === null) {
      this.seeStopGone(facts, nowMs);
      return;
    }
    this.stopGoneMs = null;
    if (this.stopSinceMs === null || nowMs - this.stopSinceMs < SURE_MS) {
      return;
    }
    if (stop.lapsFromNow > STOP_CALLS[0] + 2) {
      this.forgetStop();
      return;
    }
    // The nearest call this stop has come down to. The plan can move the stop
    // by a lap and back, or drop it for a moment, which must not repeat one.
    // But a car that did not come in is told again on the next lap.
    const due = STOP_CALLS.findLast((laps) => stop.lapsFromNow <= laps);
    const isNext = this.stopCalled === null || (due ?? 9) < this.stopCalled;
    const isAgain = due === 0 && stop.inLap > (this.boxLap ?? stop.inLap);
    if (due === undefined || !(isNext || isAgain)) {
      return;
    }
    this.stopCalled = due;
    if (due === 0) {
      this.boxLap = stop.inLap;
    }
    this.add({
      key: "stop",
      urgent: due === 0,
      rank: RANK.stop,
      atMs: nowMs,
      read: (now) => {
        const at = stopToCall(now);
        if (at === null) {
          return null;
        }
        if (at.lapsFromNow === 0) {
          this.boxToldLap = now.lap;
        }
        return {
          kind: "stop",
          ...at,
          tight: now.fuel?.dryBeforeNextPit === true,
          rough: now.fuel?.rough === true,
        };
      },
    });
  }

  /** Once, on the server's word that no stop is worth it but the reserve is gone. */
  private seeLastLap(facts: CalloutFacts, nowMs: number): void {
    const isShort = ({ fuel, onPitRoad }: CalloutFacts) =>
      fuel?.lastLapShortOfReserve === true && !onPitRoad;
    this.shortSinceMs = isShort(facts) ? (this.shortSinceMs ?? nowMs) : null;
    if (
      this.shortSinceMs === null ||
      nowMs - this.shortSinceMs < SURE_MS ||
      this.shortLap === facts.lap ||
      this.shortSpeaking !== null ||
      this.waiting.some(({ key }) => key === "last_lap_short")
    ) {
      return;
    }
    this.add({
      key: "last_lap_short",
      urgent: true,
      rank: RANK.stop,
      atMs: nowMs,
      read: (now) => {
        if (!isShort(now)) {
          return null;
        }
        this.shortSpeaking = now.lap;
        return { kind: "last_lap_short" };
      },
    });
  }

  /**
   * Whether saving fuel is all there is to say. Not while the stop can still be
   * called, nor to a driver who was told to come in on this lap.
   */
  private saveFuel(facts: CalloutFacts): boolean {
    return (
      mayRunDry(facts) &&
      stopToCall(facts) === null &&
      (this.boxToldLap === null || this.boxToldLap !== facts.lap)
    );
  }

  /** Takes a called stop back, once the plan has done without it for a while. */
  private seeStopGone({ fuel }: CalloutFacts, nowMs: number): void {
    // Not on `reachesFlag`, which has nothing to spare.
    if (this.stopCalled === null || fuel?.canFinish !== true) {
      this.stopGoneMs = null;
      return;
    }
    this.stopGoneMs ??= nowMs;
    if (nowMs - this.stopGoneMs < STOP_OFF_MS) {
      return;
    }
    this.forgetStop();
    this.add({
      key: "stop",
      urgent: false,
      rank: RANK.stop,
      atMs: nowMs,
      read: (now) =>
        now.fuel?.canFinish === true ? { kind: "stop_off" } : null,
    });
  }

  private forgetStop(): void {
    this.stopCalled = null;
    this.boxLap = null;
    this.boxToldLap = null;
    this.stopGoneMs = null;
  }

  /** After a hole in the data nothing has lasted "without a break". */
  private forgetTimes(): void {
    this.drySinceMs = null;
    this.shortSinceMs = null;
    this.stopSinceMs = null;
    this.stopGoneMs = null;
  }

  private seeGap(
    kind: "closing_ahead" | "closing_behind",
    gap: Gap | null,
    { flags }: CalloutFacts,
    nowMs: number,
  ): void {
    if (gap === null || !gap.closing || gap.seconds > CLOSE_GAP_S) {
      if (gap !== null && gap.seconds >= FAR_GAP_S) {
        this.close.delete(`${kind} ${gap.carIdx}`);
      }
      return;
    }
    const key = `${kind} ${gap.carIdx}`;
    if (this.close.has(key) || NEUTRAL.some((flag) => flags.includes(flag))) {
      return;
    }
    this.close.add(key);
    const side = kind === "closing_ahead" ? "ahead" : "behind";
    this.add({
      key: kind,
      urgent: false,
      rank: RANK.gap,
      atMs: nowMs,
      read: (now) => {
        const latest = now[side];
        return latest?.carIdx === gap.carIdx && latest.closing
          ? { kind, gap: latest }
          : null;
      },
    });
  }

  private seeLap({ lap }: CalloutFacts, nowMs: number): void {
    if (lap === null) {
      return;
    }
    if (this.reportedLap === null) {
      this.reportedLap = lap;
      return;
    }
    if (lap < this.reportedLap) {
      // Another session: other cars, and another stop.
      this.reportedLap = lap;
      this.shortLap = null;
      this.shortSpeaking = null;
      this.forgetStop();
      this.forgetSpoken();
      this.close.clear();
      return;
    }
    if (
      this.finished ||
      this.reportEvery === null ||
      lap - this.reportedLap < this.reportEvery
    ) {
      return;
    }
    this.reportedLap = lap;
    this.add({
      key: "report",
      urgent: false,
      rank: RANK.report,
      atMs: nowMs + REPORT_HOLD_MS,
      read: (now) =>
        (now.fuel === null || now.fuel.lastLapShortOfReserve === true) &&
        now.ahead === null &&
        now.behind === null
          ? null
          : {
              kind: "report",
              lap: now.lap ?? lap,
              // Not the same words twice on the last lap.
              fuel: now.fuel?.lastLapShortOfReserve === true ? null : now.fuel,
              ahead: now.ahead,
              behind: now.behind,
            },
    });
  }
}

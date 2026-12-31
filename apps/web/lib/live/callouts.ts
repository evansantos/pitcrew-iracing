import type { SessionFlag, StrategyPayload } from "@pitcrew/protocol";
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

export interface CalloutFacts {
  /** False once nothing new has come for a while, or the view has ended. */
  live: boolean;
  lap: number | null;
  /** 0 to 1 around the lap. */
  lapDistPct: number;
  onPitRoad: boolean;
  flags: readonly SessionFlag[];
  fuel: Extract<StrategyPayload["fuel"], { status: "estimated" }> | null;
  /** The next car in class on either side, where the server knows the gap. */
  ahead: Gap | null;
  behind: Gap | null;
}

export type Callout =
  | { kind: "lost_data" }
  | { kind: "flag"; flag: SessionFlag }
  | { kind: "runs_dry" }
  | { kind: "stop_off" }
  | { kind: "stop"; inLap: number; lapsFromNow: number; addLiters: number }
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

export function calloutFacts(state: LiveState, live: boolean): CalloutFacts {
  const fuel = state.strategy?.fuel;
  const type = state.sessionInfo?.session.type ?? "unknown";
  // Outside a race the order is by best lap, so the next car in it is not one
  // to chase or to hold off.
  const rivals =
    type === "race" || type === "unknown" ? state.strategy?.rivals : undefined;
  return {
    live,
    lap: state.snapshot?.lap ?? null,
    lapDistPct: state.snapshot?.lapDistPct ?? 0,
    onPitRoad: state.snapshot?.onPitRoad ?? false,
    flags: spokenFlags(state.snapshot?.flags ?? []),
    fuel: fuel?.status === "estimated" ? fuel : null,
    ahead: rivals?.status === "ok" ? gapTo(rivals, -1) : null,
    behind: rivals?.status === "ok" ? gapTo(rivals, 1) : null,
  };
}

/** A full course caution comes with yellow flags. One call is enough. */
function spokenFlags(flags: readonly SessionFlag[]): readonly SessionFlag[] {
  return flags.includes("caution")
    ? flags.filter((flag) => flag !== "yellow")
    : flags;
}

/**
 * The stop to call. None for a car that is only short of its reserve, that
 * can't get there, or that is on pit road already.
 */
function stopToCall({ fuel, onPitRoad, lapDistPct }: CalloutFacts) {
  if (
    fuel === null ||
    onPitRoad ||
    fuel.reachesFlag === true ||
    fuel.dryBeforeNextPit === true
  ) {
    return null;
  }
  const stop = fuel.nextStop ?? null;
  // Too late to turn in. If one more lap is possible, it is called on that.
  return stop?.lapsFromNow === 0 && lapDistPct > LAST_CALL_PCT ? null : stop;
}

function runsDry({ fuel, onPitRoad }: CalloutFacts): boolean {
  return fuel?.dryBeforeNextPit === true && !onPitRoad;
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

/** A gap this small, and shrinking, is worth a call. */
export const CLOSE_GAP_S = 1.5;
/** The same car is called again only after it has been this far away. */
const FAR_GAP_S = 3;
/** Laps before the stop at which it is called. */
const STOP_CALLS = [3, 1, 0] as const;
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
/** A new lap's strategy comes just after its snapshot. The report waits. */
const REPORT_HOLD_MS = 500;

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
  private flagsOut: readonly SessionFlag[] = [];
  private readonly flagSeenMs = new Map<SessionFlag, number>();
  private dryAtMs = Number.NEGATIVE_INFINITY;
  /** The nearest call made for the stop that is coming up. */
  private stopCalled: number | null = null;
  /** The last lap that "this lap" was called for. */
  private boxLap: number | null = null;
  /** Since when a stop that was called is not needed any more. */
  private stopGoneMs: number | null = null;
  /** The lap on which the checkered flag was first out, while it is. */
  private flaggedLap: number | null = null;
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
    this.seeFlags(facts, nowMs);
    this.seeFinish(facts);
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
        return { callout, urgent: call.urgent };
      }
    }
    return null;
  }

  private add(waiting: Waiting): void {
    this.waiting = this.waiting.filter(({ key }) => key !== waiting.key);
    this.waiting.push(waiting);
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
   * The player finishes at the first line after the checkered flag comes out.
   * From there on the laps and the gaps mean nothing.
   */
  private seeFinish({ flags, lap }: CalloutFacts): void {
    if (!flags.includes("checkered")) {
      this.finished = false;
    } else if (
      this.flaggedLap !== null &&
      lap !== null &&
      lap > this.flaggedLap
    ) {
      this.finished = true;
    }
    this.flaggedLap = flags.includes("checkered")
      ? (this.flaggedLap ?? lap)
      : null;
  }

  private seeFuel(facts: CalloutFacts, nowMs: number): void {
    if (runsDry(facts) && nowMs - this.dryAtMs >= DRY_AGAIN_MS) {
      this.dryAtMs = nowMs;
      this.add({
        key: "runs_dry",
        urgent: true,
        rank: RANK.stop,
        atMs: nowMs,
        read: (now) => (runsDry(now) ? { kind: "runs_dry" } : null),
      });
    }
    if (facts.onPitRoad || facts.fuel === null) {
      // This stop is being made. There is no plan for a lap or two after it.
      this.forgetStop();
      return;
    }
    const stop = stopToCall(facts);
    if (stop === null) {
      this.seeStopGone(facts, nowMs);
      return;
    }
    this.stopGoneMs = null;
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
        return at === null ? null : { kind: "stop", ...at };
      },
    });
  }

  /** Takes a called stop back, once the plan has done without it for a while. */
  private seeStopGone({ fuel }: CalloutFacts, nowMs: number): void {
    const unneeded = fuel?.canFinish === true || fuel?.reachesFlag === true;
    if (this.stopCalled === null || !unneeded) {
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
        now.fuel?.canFinish === true || now.fuel?.reachesFlag === true
          ? { kind: "stop_off" }
          : null,
    });
  }

  private forgetStop(): void {
    this.stopCalled = null;
    this.boxLap = null;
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
      this.forgetStop();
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
        now.fuel === null && now.ahead === null && now.behind === null
          ? null
          : {
              kind: "report",
              lap: now.lap ?? lap,
              fuel: now.fuel,
              ahead: now.ahead,
              behind: now.behind,
            },
    });
  }
}

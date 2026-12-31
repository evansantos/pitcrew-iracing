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
  const rivals = state.strategy?.rivals;
  return {
    live,
    lap: state.snapshot?.lap ?? null,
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

/** The stop to call. None for a car that is only short of its reserve. */
function stopToCall(fuel: CalloutFacts["fuel"]) {
  return fuel === null || fuel.reachesFlag === true
    ? null
    : (fuel.nextStop ?? null);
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
/** A flag that comes back sooner is the same one flickering. */
const SAME_FLAG_MS = 15_000;
/** Blue flags come with every car that laps the player. */
const SAME_BLUE_MS = 60_000;
const DRY_AGAIN_MS = 60_000;
/** An ordinary call that could not be spoken by then is dropped. */
const TOO_LATE_MS = 8_000;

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

interface Waiting {
  /** One of a kind waits at a time. The newer one takes its place. */
  key: string;
  urgent: boolean;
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
  /** The nearest stop call made for the stop that is coming up. */
  private stopCalled: number | null = null;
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
        this.add("lost_data", true, nowMs, (now) =>
          now.live ? null : { kind: "lost_data" },
        );
      }
      return;
    }
    this.seeFlags(facts, nowMs);
    this.seeFuel(facts, nowMs);
    this.seeGap("closing_ahead", facts.ahead, facts, nowMs);
    this.seeGap("closing_behind", facts.behind, facts, nowMs);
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
      ({ urgent, atMs }) => urgent || nowMs - atMs <= TOO_LATE_MS,
    );
    for (const urgent of speaking === "urgent"
      ? []
      : speaking === "ordinary"
        ? [true]
        : [true, false]) {
      for (const call of this.waiting.filter((one) => one.urgent === urgent)) {
        this.waiting.splice(this.waiting.indexOf(call), 1);
        const callout = call.read(facts);
        if (callout !== null) {
          return { callout, urgent };
        }
      }
    }
    return null;
  }

  private add(
    key: string,
    urgent: boolean,
    atMs: number,
    read: Waiting["read"],
  ): void {
    this.waiting = this.waiting.filter((one) => one.key !== key);
    this.waiting.push({ key, urgent, atMs, read });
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
      this.add(`flag ${flag}`, URGENT_FLAGS.has(flag), nowMs, (now) =>
        now.flags.includes(flag) ? { kind: "flag", flag } : null,
      );
    }
    this.flagsOut = flags;
  }

  private seeFuel({ fuel }: CalloutFacts, nowMs: number): void {
    if (
      fuel?.dryBeforeNextPit === true &&
      nowMs - this.dryAtMs >= DRY_AGAIN_MS
    ) {
      this.dryAtMs = nowMs;
      this.add("runs_dry", true, nowMs, (now) =>
        now.fuel?.dryBeforeNextPit === true ? { kind: "runs_dry" } : null,
      );
    }
    if (fuel === null) {
      // No plan for a lap or two after a stop. The next one starts afresh.
      this.stopCalled = null;
      return;
    }
    const stop = stopToCall(fuel);
    const [first] = STOP_CALLS;
    if (stop === null || stop.lapsFromNow > first + 1) {
      this.stopCalled = null;
      return;
    }
    // The nearest call this stop has come down to. The plan can move the stop
    // by a lap and back, which must not repeat one.
    const due = STOP_CALLS.findLast((laps) => stop.lapsFromNow <= laps);
    if (
      due === undefined ||
      (this.stopCalled !== null && due >= this.stopCalled)
    ) {
      return;
    }
    this.stopCalled = due;
    this.add("stop", due === 0, nowMs, (now) => {
      const at = stopToCall(now.fuel);
      return at === null ? null : { kind: "stop", ...at };
    });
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
    this.add(kind, false, nowMs, (now) => {
      const latest = now[side];
      return latest?.carIdx === gap.carIdx && latest.closing
        ? { kind, gap: latest }
        : null;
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
      this.stopCalled = null;
      this.close.clear();
      return;
    }
    if (
      this.reportEvery === null ||
      lap - this.reportedLap < this.reportEvery
    ) {
      return;
    }
    this.reportedLap = lap;
    this.add("report", false, nowMs, (now) =>
      now.fuel === null && now.ahead === null && now.behind === null
        ? null
        : {
            kind: "report",
            lap: now.lap ?? lap,
            fuel: now.fuel,
            ahead: now.ahead,
            behind: now.behind,
          },
    );
  }
}

import type { StrategyPayload } from "@pitcrew/protocol";
import { otherDriverLabel } from "./drivers";

type OkRivals = Extract<
  NonNullable<StrategyPayload["rivals"]>,
  { status: "ok" }
>;
type Rival = OkRivals["rivals"][number];
type Standing = NonNullable<OkRivals["player"]>;
type Pit = Standing["pit"];

export interface OpponentRow {
  carIdx: number;
  carClass: string;
  classPosition: number;
  overallPosition: number;
  carNumber: string;
  label: string;
  isPlayer: boolean;
  gapToPlayerS: number | null;
  intervalToCarAheadS: number | null;
  recentPaceS: number | null;
  lastLapS: number | null;
  bestLapS: number | null;
  pit: Pit;
}

export interface OpponentRowsInput {
  player: Standing | null;
  rivals: readonly RivalLike[];
  playerCarNumber: string;
  playerName: string | null;
  playerLastLapS: number | null;
  playerBestLapS: number | null;
  anonymous: (carIdx: number) => string;
}

/** A rival as the wire sends it, plus a missing consent treated as none. */
export type RivalLike = Omit<Rival, "consent" | "displayName"> & {
  consent?: boolean;
  displayName?: string | null;
};

const NONE = "—";

function signedSeconds(
  seconds: number,
  locale: string,
  signed: boolean,
): string {
  // Rounded first, so a gap that shows as 0.0 has no sign.
  const abs = Math.round(Math.abs(seconds) * 10) / 10;
  const sign = !signed || abs === 0 ? "" : seconds > 0 ? "+" : "-";
  if (abs < 60) {
    const body = new Intl.NumberFormat(locale, {
      minimumFractionDigits: 1,
      maximumFractionDigits: 1,
    }).format(abs);
    return `${sign}${body}s`;
  }
  const minutes = Math.floor(abs / 60);
  const rest = abs - minutes * 60;
  const restText = new Intl.NumberFormat(locale, {
    minimumIntegerDigits: 2,
    minimumFractionDigits: 1,
    maximumFractionDigits: 1,
  }).format(rest);
  return `${sign}${minutes}:${restText}`;
}

/** Gap to the player: positive when the other car is ahead. */
export function formatGapSeconds(
  seconds: number | null,
  locale: string,
): string {
  if (seconds === null || !Number.isFinite(seconds)) {
    return NONE;
  }
  return signedSeconds(seconds, locale, true);
}

/**
 * Interval to the car ahead in class. Null for the leader. A negative one, as
 * older recordings can hold, says the two cars' order is wrong: no number.
 */
export function formatIntervalSeconds(
  seconds: number | null,
  locale: string,
): string {
  if (seconds === null || !Number.isFinite(seconds) || seconds < 0) {
    return NONE;
  }
  return signedSeconds(seconds, locale, false);
}

export function pitLabel(pit: Pit, inPit: string): string {
  return pit.inPitLane ? inPit : String(pit.stops);
}

function rivalLabel(
  rival: RivalLike,
  anonymous: (carIdx: number) => string,
): string {
  return otherDriverLabel(
    {
      carIdx: rival.carIdx,
      carNumber: rival.carNumber,
      position: rival.classPosition,
      consent: rival.consent === true,
      displayName:
        rival.consent === true &&
        typeof rival.displayName === "string" &&
        rival.displayName.length > 0
          ? rival.displayName
          : null,
    },
    anonymous,
  );
}

/**
 * Standings for the table: the player plus every rival the server sent,
 * in class order (`inClassOrder`). Other drivers stay anonymized unless consent
 * is explicitly true.
 */
export function opponentRows(input: OpponentRowsInput): OpponentRow[] {
  const rows: OpponentRow[] = input.rivals.map((rival) => ({
    carIdx: rival.carIdx,
    carClass: rival.carClass,
    classPosition: rival.classPosition,
    overallPosition: rival.overallPosition,
    carNumber: rival.carNumber,
    label: rivalLabel(rival, input.anonymous),
    isPlayer: false,
    gapToPlayerS: rival.gapToPlayerS,
    intervalToCarAheadS: rival.intervalToCarAheadS,
    recentPaceS: rival.recentPaceS,
    lastLapS: null,
    bestLapS: null,
    pit: rival.pit,
  }));

  if (input.player !== null) {
    rows.push({
      carIdx: input.player.carIdx,
      carClass: input.player.carClass,
      classPosition: input.player.classPosition,
      overallPosition: input.player.overallPosition,
      carNumber: input.playerCarNumber,
      label: input.playerName ?? input.anonymous(input.player.carIdx),
      isPlayer: true,
      gapToPlayerS: 0,
      intervalToCarAheadS: input.player.intervalToCarAheadS,
      recentPaceS: input.player.recentPaceS,
      lastLapS: input.playerLastLapS,
      bestLapS: input.playerBestLapS,
      pit: input.player.pit,
    });
  }

  return inClassOrder(rows);
}

/**
 * Classes mix as the overall positions have them, but the cars of one class
 * always read 1, 2, 3. The two orders can differ: class position is live,
 * while iRacing may move the overall position only at the line.
 */
function inClassOrder(rows: readonly OpponentRow[]): OpponentRow[] {
  const byOverall = [...rows].sort(
    (a, b) => a.overallPosition - b.overallPosition,
  );
  const classes = new Map<string, OpponentRow[]>();
  for (const row of byOverall) {
    classes.set(row.carClass, [...(classes.get(row.carClass) ?? []), row]);
  }
  for (const list of classes.values()) {
    list.sort((a, b) => a.classPosition - b.classPosition);
  }
  return byOverall.map((row) => classes.get(row.carClass)?.shift() ?? row);
}

export function classFilterOptions(
  rows: readonly { carClass: string }[],
): string[] {
  const classes = [...new Set(rows.map((row) => row.carClass))].sort();
  return ["all", ...classes];
}

export function rowsInClass(
  rows: readonly OpponentRow[],
  carClass: string,
): OpponentRow[] {
  if (carClass === "all") {
    return [...rows];
  }
  return rows.filter((row) => row.carClass === carClass);
}

"use client";

import type { StrategyPayload } from "@pitcrew/protocol";
import { useLocale, useTranslations } from "next-intl";
import { memo, useMemo, useState } from "react";
import { formatLapTime } from "@/lib/format";
import {
  classFilterOptions,
  formatGapSeconds,
  formatIntervalSeconds,
  type OpponentRow,
  opponentRows,
  pitLabel,
  rowsInClass,
} from "@/lib/live/opponents";
import { inWholeUnits, useOldPlanAge } from "@/lib/live/plan-age";
import { useLive } from "@/lib/live/provider";
import {
  selectBestLapSeconds,
  selectLastLapSeconds,
  selectPlayerCarNumber,
  selectPlayerOwnName,
  selectRivals,
  selectStatus,
  selectStrategySentAt,
} from "@/lib/live/selectors";
import { cn } from "@/lib/utils";
import { Panel } from "./panel";

type Rivals = NonNullable<StrategyPayload["rivals"]>;
type OkRivals = Extract<Rivals, { status: "ok" }>;
type Maneuver = OkRivals["undercut"];

/**
 * Class-filterable standings from the server's rivals block. Each row is
 * memoized on that car's fields so a gap change on one car does not rebuild
 * the rest of a 60-car table. Last and best lap for the player come from
 * the snapshot. Last and best stay unavailable for rivals until the wire
 * carries those times. Pace is the median of recent green laps and has its
 * own column.
 */
export function OpponentsTable() {
  const t = useTranslations("opponents");
  const rivals = useLive(selectRivals);

  return (
    <Panel title={t("title")}>
      <OpponentsBody rivals={rivals} />
    </Panel>
  );
}

function OpponentsBody({ rivals }: { rivals: Rivals | null | undefined }) {
  const t = useTranslations("opponents");

  if (rivals == null) {
    return <p className="text-sm text-muted-foreground">{t("waiting")}</p>;
  }
  if (rivals.status === "insufficient_data") {
    if (rivals.reason === "player_class_unknown") {
      return (
        <p className="text-sm text-muted-foreground" role="status">
          {t("playerClassUnknown")}
        </p>
      );
    }
    return <p className="text-sm text-muted-foreground">{t("waiting")}</p>;
  }
  return <OpponentsReady rivals={rivals} />;
}

function OpponentsReady({ rivals }: { rivals: OkRivals }) {
  const t = useTranslations("opponents");
  const locale = useLocale();
  const playerName = useLive(selectPlayerOwnName);
  const playerCarNumber = useLive(selectPlayerCarNumber);
  const lastLapS = useLive(selectLastLapSeconds);
  const bestLapS = useLive(selectBestLapSeconds);
  const [carClass, setCarClass] = useState("all");
  const oldAge = useOldPlanAge(useLive(selectStrategySentAt));
  const ended = useLive(selectStatus) === "ended";
  const dimmed = oldAge !== null || ended;

  const rows = useMemo(
    () =>
      opponentRows({
        player: rivals.player,
        rivals: rivals.rivals,
        playerCarNumber: playerCarNumber ?? "",
        playerName,
        playerLastLapS: lastLapS,
        playerBestLapS: bestLapS,
        anonymous: (carIdx) => t("driver", { carIdx }),
      }),
    [
      rivals.player,
      rivals.rivals,
      playerCarNumber,
      playerName,
      lastLapS,
      bestLapS,
      t,
    ],
  );
  const classes = classFilterOptions(rows);
  const selectedClass = classes.includes(carClass) ? carClass : "all";
  const visible = rowsInClass(rows, selectedClass);
  const multiClass = classes.length > 2;

  return (
    <div className="flex flex-col gap-4">
      <OldPlanNotice age={oldAge} />
      {classes.length > 2 ? (
        <fieldset className="flex flex-wrap gap-2">
          <legend className="sr-only">{t("classFilter")}</legend>
          {classes.map((option) => (
            <button
              key={option}
              type="button"
              aria-pressed={selectedClass === option}
              className={cn(
                "rounded-lg border px-2.5 py-1 text-xs font-medium",
                selectedClass === option
                  ? "border-primary bg-primary text-primary-foreground"
                  : "border-border bg-background",
              )}
              onClick={() => setCarClass(option)}
            >
              {option === "all" ? t("allClasses") : option}
            </button>
          ))}
        </fieldset>
      ) : null}

      {visible.length === 0 ? (
        <p className="text-sm text-muted-foreground">{t("empty")}</p>
      ) : (
        <div className="overflow-x-auto">
          <table
            className={cn(
              "w-full min-w-[40rem] border-collapse text-sm",
              dimmed && "text-muted-foreground",
            )}
          >
            <thead>
              <tr className="border-b text-left text-xs text-muted-foreground">
                <th className="py-2 pr-2 font-semibold">
                  {multiClass ? t("classPos") : t("pos")}
                </th>
                <th className="py-2 pr-2 font-semibold">{t("number")}</th>
                <th className="py-2 pr-2 font-semibold">{t("driverCol")}</th>
                <th className="py-2 pr-2 text-right font-semibold">
                  {t("gap")}
                </th>
                <th className="py-2 pr-2 text-right font-semibold">
                  {t("interval")}
                </th>
                <th className="py-2 pr-2 text-right font-semibold">
                  {t("lastLap")}
                </th>
                <th className="py-2 pr-2 text-right font-semibold">
                  {t("bestLap")}
                </th>
                <th className="py-2 pr-2 text-right font-semibold">
                  {t("pace")}
                </th>
                <th className="py-2 text-right font-semibold">{t("pit")}</th>
              </tr>
            </thead>
            <tbody>
              {visible.map((row) => (
                <OpponentTableRow
                  key={row.carIdx}
                  row={row}
                  locale={locale}
                  you={t("you")}
                  inPit={t("inPit")}
                  none={t("none")}
                  noLap={t("noLap")}
                />
              ))}
            </tbody>
          </table>
        </div>
      )}

      <ManeuverNotes
        undercut={rivals.undercut}
        overcut={rivals.overcut}
        dimmed={dimmed}
      />
    </div>
  );
}

function sameRow(prev: OpponentRow, next: OpponentRow): boolean {
  return (
    prev.carIdx === next.carIdx &&
    prev.carClass === next.carClass &&
    prev.classPosition === next.classPosition &&
    prev.carNumber === next.carNumber &&
    prev.label === next.label &&
    prev.isPlayer === next.isPlayer &&
    prev.gapToPlayerS === next.gapToPlayerS &&
    prev.intervalToCarAheadS === next.intervalToCarAheadS &&
    prev.recentPaceS === next.recentPaceS &&
    prev.lastLapS === next.lastLapS &&
    prev.bestLapS === next.bestLapS &&
    prev.pit.stops === next.pit.stops &&
    prev.pit.inPitLane === next.pit.inPitLane
  );
}

const OpponentTableRow = memo(
  function OpponentTableRow({
    row,
    locale,
    you,
    inPit,
    none,
    noLap,
  }: {
    row: OpponentRow;
    locale: string;
    you: string;
    inPit: string;
    none: string;
    noLap: string;
  }) {
    const lap = (seconds: number | null) =>
      seconds === null ? noLap : formatLapTime(seconds, locale);
    const last = lap(row.lastLapS);
    const best = lap(row.bestLapS);
    const pace = lap(row.recentPaceS);

    return (
      <tr
        className={cn(
          "border-b border-border/60",
          row.isPlayer && "bg-primary/10",
        )}
      >
        <td className="py-1.5 pr-2 tabular-nums">{row.classPosition}</td>
        <td className="py-1.5 pr-2 font-mono text-xs">{row.carNumber}</td>
        <td className="py-1.5 pr-2">
          <span className={cn(row.isPlayer && "font-semibold")}>
            {row.label}
          </span>
          {row.isPlayer ? (
            <span className="ml-2 text-xs text-muted-foreground">{you}</span>
          ) : null}
        </td>
        <td className="py-1.5 pr-2 text-right font-mono text-xs">
          {row.isPlayer ? none : formatGapSeconds(row.gapToPlayerS, locale)}
        </td>
        <td className="py-1.5 pr-2 text-right font-mono text-xs">
          {formatIntervalSeconds(row.intervalToCarAheadS, locale)}
        </td>
        <td className="py-1.5 pr-2 text-right font-mono text-xs">{last}</td>
        <td className="py-1.5 pr-2 text-right font-mono text-xs">{best}</td>
        <td className="py-1.5 pr-2 text-right font-mono text-xs">{pace}</td>
        <td className="py-1.5 text-right text-xs">
          {pitLabel(row.pit, inPit)}
        </td>
      </tr>
    );
  },
  (prev, next) =>
    prev.locale === next.locale &&
    prev.you === next.you &&
    prev.inPit === next.inPit &&
    prev.none === next.none &&
    prev.noLap === next.noLap &&
    sameRow(prev.row, next.row),
);

function ManeuverNotes({
  undercut,
  overcut,
  dimmed,
}: {
  undercut: Maneuver;
  overcut: Maneuver;
  dimmed: boolean;
}) {
  const t = useTranslations("opponents");
  return (
    <div className="grid gap-3 border-t pt-3 sm:grid-cols-2">
      <h3 className="flex items-center gap-2 text-sm font-semibold sm:col-span-2">
        {t("pitCalls")}
        <span className="rounded border px-1.5 py-0.5 text-xs font-medium text-muted-foreground">
          {t("experimental")}
        </span>
      </h3>
      <ManeuverCard kind="undercut" maneuver={undercut} dimmed={dimmed} />
      <ManeuverCard kind="overcut" maneuver={overcut} dimmed={dimmed} />
      <PenaltyNote kind="undercut" maneuver={undercut} />
      <PenaltyNote kind="overcut" maneuver={overcut} />
    </div>
  );
}

/** What the gain says about the cold-tyre out lap. Nothing without a gain. */
function PenaltyNote({
  kind,
  maneuver,
}: {
  kind: "undercut" | "overcut";
  maneuver: Maneuver;
}) {
  const t = useTranslations("opponents");
  if (maneuver.status !== "ok") {
    return null;
  }
  return (
    <p className="text-xs text-muted-foreground sm:col-span-2">
      {t(maneuver.outLapPenaltyS > 0 ? `${kind}Penalty` : `${kind}NoPenalty`)}
    </p>
  );
}

function OldPlanNotice({ age }: { age: number | null }) {
  const t = useTranslations("opponents");
  const shown = age === null ? null : inWholeUnits(age);

  return (
    <p
      className={
        shown === null
          ? "sr-only"
          : "rounded-lg border px-4 py-2 text-sm font-medium"
      }
    >
      {shown === null
        ? null
        : `${t(`lastUpdate.${shown.unit}`, { count: shown.count })} `}
      <span aria-live="polite">{shown === null ? null : t("outOfDate")}</span>
    </p>
  );
}

function ManeuverCard({
  kind,
  maneuver,
  dimmed,
}: {
  kind: "undercut" | "overcut";
  maneuver: Maneuver;
  dimmed: boolean;
}) {
  const t = useTranslations("opponents");
  const locale = useLocale();
  if (maneuver.status !== "ok") {
    return (
      <div>
        <p className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
          {t(kind)}
        </p>
        <p className="text-sm text-muted-foreground">
          {t(`maneuverReason.${maneuver.reason}`)}
        </p>
      </div>
    );
  }
  return (
    <div>
      <p className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
        {t(kind)}
      </p>
      <p className={cn("text-sm", dimmed && "text-muted-foreground")}>
        {maneuver.viable ? t("viable") : t("notViable")}
        {" · "}
        {t("gain", { gain: formatGapSeconds(maneuver.gainS, locale) })}
      </p>
    </div>
  );
}

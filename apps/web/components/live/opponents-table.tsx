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
import { useLive } from "@/lib/live/provider";
import {
  selectBestLapSeconds,
  selectLastLapSeconds,
  selectPlayerCarNumber,
  selectPlayerOwnName,
  selectRivals,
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
 * the snapshot; rivals show pace from the server until those times exist
 * on the wire.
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
  const visible = rowsInClass(rows, carClass);
  const multiClass = classes.length > 2;

  return (
    <div className="flex flex-col gap-4">
      {classes.length > 2 ? (
        <fieldset className="flex flex-wrap gap-2">
          <legend className="sr-only">{t("classFilter")}</legend>
          {classes.map((option) => (
            <button
              key={option}
              type="button"
              aria-pressed={carClass === option}
              className={cn(
                "rounded-lg border px-2.5 py-1 text-xs font-medium",
                carClass === option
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
          <table className="w-full min-w-[40rem] border-collapse text-sm">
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
                <th className="py-2 text-right font-semibold">{t("pit")}</th>
              </tr>
            </thead>
            <tbody>
              {visible.map((row) => (
                <OpponentTableRow
                  key={row.carIdx}
                  row={row}
                  locale={locale}
                  multiClass={multiClass}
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

      <ManeuverNotes undercut={rivals.undercut} overcut={rivals.overcut} />
    </div>
  );
}

function sameRow(prev: OpponentRow, next: OpponentRow): boolean {
  return (
    prev.carIdx === next.carIdx &&
    prev.carClass === next.carClass &&
    prev.classPosition === next.classPosition &&
    prev.overallPosition === next.overallPosition &&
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
    multiClass,
    you,
    inPit,
    none,
    noLap,
  }: {
    row: OpponentRow;
    locale: string;
    multiClass: boolean;
    you: string;
    inPit: string;
    none: string;
    noLap: string;
  }) {
    const lap = (seconds: number | null) =>
      seconds === null ? noLap : formatLapTime(seconds, locale);
    const last =
      row.lastLapS !== null
        ? lap(row.lastLapS)
        : row.recentPaceS !== null
          ? lap(row.recentPaceS)
          : noLap;
    const best = row.bestLapS !== null ? lap(row.bestLapS) : noLap;

    return (
      <tr
        className={cn(
          "border-b border-border/60",
          row.isPlayer && "bg-primary/10",
        )}
      >
        <td className="py-1.5 pr-2 tabular-nums">
          {multiClass ? row.classPosition : row.overallPosition}
        </td>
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
        <td className="py-1.5 text-right text-xs">
          {pitLabel(row.pit, inPit)}
        </td>
      </tr>
    );
  },
  (prev, next) =>
    prev.locale === next.locale &&
    prev.multiClass === next.multiClass &&
    prev.you === next.you &&
    prev.inPit === next.inPit &&
    prev.none === next.none &&
    prev.noLap === next.noLap &&
    sameRow(prev.row, next.row),
);

function ManeuverNotes({
  undercut,
  overcut,
}: {
  undercut: Maneuver;
  overcut: Maneuver;
}) {
  const t = useTranslations("opponents");
  return (
    <div className="grid gap-3 border-t pt-3 sm:grid-cols-2">
      <ManeuverCard kind="undercut" maneuver={undercut} />
      <ManeuverCard kind="overcut" maneuver={overcut} />
      <p className="text-xs text-muted-foreground sm:col-span-2">
        {t("undercutPenalty")}
      </p>
      <p className="text-xs text-muted-foreground sm:col-span-2">
        {t("overcutPenalty")}
      </p>
    </div>
  );
}

function ManeuverCard({
  kind,
  maneuver,
}: {
  kind: "undercut" | "overcut";
  maneuver: Maneuver;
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
      <p className="text-sm">
        {maneuver.viable ? t("viable") : t("notViable")}
        {" · "}
        {t("gain", { gain: formatGapSeconds(maneuver.gainS, locale) })}
      </p>
    </div>
  );
}

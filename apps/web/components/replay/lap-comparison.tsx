"use client";

import { useFormatter, useLocale, useTranslations } from "next-intl";
import { formatLapTime, formatSectorTime } from "@/lib/format";
import type { LapComparison, LapUnavailableReason } from "@/lib/lap-compare";
import { cn } from "@/lib/utils";

export interface LapComparisonSummaryProps {
  comparison: LapComparison;
  lap: number;
  compareLap: number;
}

/**
 * The final delta and the sector table for the selected lap against the
 * comparison lap. Positive deltas are time lost by the selected lap.
 */
export function LapComparisonSummary({
  comparison,
  lap,
  compareLap,
}: LapComparisonSummaryProps) {
  const t = useTranslations("replay");
  const locale = useLocale();
  const format = useFormatter();
  const signed = (seconds: number) =>
    t("deltaValue", {
      delta: format.number(seconds, {
        signDisplay: "exceptZero",
        minimumFractionDigits: 3,
        maximumFractionDigits: 3,
      }),
    });

  return (
    <div className="grid gap-3">
      <p className="text-sm">
        <span className="text-muted-foreground">
          {t("finalDelta", { lap, compareLap })}
        </span>{" "}
        <span className="text-lg font-semibold tabular-nums">
          {signed(comparison.delta.finalDeltaS)}
        </span>
      </p>
      <table className="w-full max-w-md text-sm tabular-nums">
        <caption className="pb-1 text-left text-xs text-muted-foreground">
          {t("sectorTable", { lap, compareLap })}
        </caption>
        <thead>
          <tr className="text-left text-muted-foreground">
            <th scope="col" className="py-1 font-medium">
              {t("sector")}
            </th>
            <th scope="col" className="py-1 text-right font-medium">
              {t("lapColumn", { lap })}
            </th>
            <th scope="col" className="py-1 text-right font-medium">
              {t("lapColumn", { lap: compareLap })}
            </th>
            <th scope="col" className="py-1 text-right font-medium">
              {t("deltaColumn")}
            </th>
          </tr>
        </thead>
        <tbody>
          {comparison.sectors.map((row) => (
            <tr
              key={row.sector}
              className={cn(row.weakest && "font-semibold text-destructive")}
            >
              <th scope="row" className="py-1 text-left font-normal">
                {t("sectorName", { sector: row.sector + 1 })}
                {row.weakest && (
                  <span className="ml-2 text-xs">{t("weakestSector")}</span>
                )}
              </th>
              <td className="py-1 text-right">
                {formatSectorTime(row.timeS, locale)}
              </td>
              <td className="py-1 text-right">
                {formatSectorTime(row.compareTimeS, locale)}
              </td>
              <td className="py-1 text-right">{signed(row.deltaS)}</td>
            </tr>
          ))}
        </tbody>
        <tfoot>
          <tr className="border-t">
            <th scope="row" className="py-1 text-left font-medium">
              {t("lapTotal")}
            </th>
            <td className="py-1 text-right">
              {formatLapTime(comparison.lapTimeS, locale)}
            </td>
            <td className="py-1 text-right">
              {formatLapTime(comparison.compareLapTimeS, locale)}
            </td>
            <td className="py-1 text-right">
              {signed(comparison.delta.finalDeltaS)}
            </td>
          </tr>
        </tfoot>
      </table>
    </div>
  );
}

/** Why a lap can't be compared, in the user's language. */
export function LapUnavailable({
  lap,
  reason,
}: {
  lap: number;
  reason: LapUnavailableReason;
}) {
  const t = useTranslations("replay");
  return (
    <p className="text-sm">
      {t("lapNotAnalyzed", { lap, reason: t(`analysisReason.${reason}`) })}
    </p>
  );
}

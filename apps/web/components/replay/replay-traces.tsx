"use client";

import { useLocale, useTranslations } from "next-intl";
import { useId, useMemo } from "react";
import type uPlot from "uplot";
import { inputChartData, type LapTrace, speedChartData } from "@/lib/replay";
import { UplotChart } from "./uplot-chart";

const NO_VALUE = "—";

const COLORS = {
  speed: "#2563eb",
  compare: "#a855f7",
  throttle: "#16a34a",
  brake: "#dc2626",
} as const;

export interface ReplayTracesProps {
  primary: LapTrace;
  /** The comparison lap's trace, or null for none. */
  compare: LapTrace | null;
  primaryLap: number;
  compareLap: number | null;
  /** LapDistPct at the scrub position. */
  markerDistance: number | null;
  /** The display unit of the speed values, such as km/h. */
  speedUnit: string;
}

/**
 * Speed, throttle and brake against lap distance, with the scrub line. The
 * two charts share a hover cursor.
 */
export function ReplayTraces({
  primary,
  compare,
  primaryLap,
  compareLap,
  markerDistance,
  speedUnit,
}: ReplayTracesProps) {
  const t = useTranslations("replay");
  const locale = useLocale();
  const syncKey = useId();

  const speedData = useMemo(
    () => speedChartData(primary, compare) as uPlot.AlignedData,
    [primary, compare],
  );
  const inputData = useMemo(
    () => inputChartData(primary) as uPlot.AlignedData,
    [primary],
  );

  const speedLabel = t("speedSeries", { lap: primaryLap, unit: speedUnit });
  const compareLabel =
    compareLap === null
      ? null
      : t("speedSeries", { lap: compareLap, unit: speedUnit });
  const distanceLabel = t("distance");
  const speedOptions = useMemo(
    () =>
      chartOptions(locale, syncKey, distanceLabel, [
        { label: speedLabel, stroke: COLORS.speed, width: 1.5 },
        ...(compareLabel === null
          ? []
          : [
              {
                label: compareLabel,
                stroke: COLORS.compare,
                width: 1.5,
                dash: [6, 4],
              },
            ]),
      ]),
    [locale, syncKey, distanceLabel, speedLabel, compareLabel],
  );

  const throttleLabel = t("throttleSeries");
  const brakeLabel = t("brakeSeries");
  const inputOptions = useMemo(
    () =>
      chartOptions(
        locale,
        syncKey,
        distanceLabel,
        [
          { label: throttleLabel, stroke: COLORS.throttle, width: 1.5 },
          { label: brakeLabel, stroke: COLORS.brake, width: 1.5 },
        ],
        [0, 100],
      ),
    [locale, syncKey, distanceLabel, throttleLabel, brakeLabel],
  );

  return (
    <div className="grid gap-4">
      <UplotChart
        options={speedOptions}
        data={speedData}
        markerX={markerDistance}
        height={220}
        label={t("speedChart")}
      />
      {/*
       * EVA-20: the lap delta trace (time gained or lost against the
       * comparison lap) plugs in here as a third chart once packages/core
       * exports the delta math. Web code must not compute it itself.
       */}
      <UplotChart
        options={inputOptions}
        data={inputData}
        markerX={markerDistance}
        height={160}
        label={t("inputsChart")}
      />
    </div>
  );
}

function chartOptions(
  locale: string,
  syncKey: string,
  distanceLabel: string,
  series: uPlot.Series[],
  yRange?: [number, number],
): Omit<uPlot.Options, "width" | "height"> {
  const axisPercent = new Intl.NumberFormat(locale, { style: "percent" });
  const legendPercent = new Intl.NumberFormat(locale, {
    style: "percent",
    minimumFractionDigits: 1,
    maximumFractionDigits: 1,
  });
  const whole = new Intl.NumberFormat(locale, { maximumFractionDigits: 0 });
  return {
    scales: {
      x: { time: false, range: [0, 1] },
      y: yRange === undefined ? {} : { range: yRange },
    },
    axes: [
      {
        values: (_plot, splits) =>
          splits.map((value) => axisPercent.format(value)),
      },
      { size: 48 },
    ],
    series: [
      {
        label: distanceLabel,
        value: (_plot, value) =>
          value === null ? NO_VALUE : legendPercent.format(value),
      },
      ...series.map((line) => ({
        ...line,
        value: (_plot: uPlot, value: number | null) =>
          value === null ? NO_VALUE : whole.format(value),
      })),
    ],
    cursor: { sync: { key: syncKey }, drag: { x: false, y: false } },
    legend: { live: true },
  };
}

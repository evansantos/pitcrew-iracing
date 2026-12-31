"use client";

import type { LapDelta } from "@pitcrew/core";
import { useLocale, useTranslations } from "next-intl";
import { useId, useMemo } from "react";
import type uPlot from "uplot";
import { deltaChartData, deltaRange } from "@/lib/lap-compare";
import { inputChartData, type LapTrace, speedChartData } from "@/lib/replay";
import { UplotChart } from "./uplot-chart";

const NO_VALUE = "—";

const COLORS = {
  speed: "#2563eb",
  compare: "#a855f7",
  throttle: "#16a34a",
  brake: "#dc2626",
  delta: "#ea580c",
} as const;

const ZERO_LINE_COLOR = "rgba(128, 128, 128, 0.8)";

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
  /**
   * The selected lap against the comparison lap, from core's lap analysis.
   * Null draws no delta chart.
   */
  delta?: LapDelta | null;
}

/**
 * Speed, throttle and brake against lap distance, with the scrub line, and
 * the lap delta when a comparison lap can be analyzed. The charts share a
 * hover cursor.
 */
export function ReplayTraces({
  primary,
  compare,
  primaryLap,
  compareLap,
  markerDistance,
  speedUnit,
  delta = null,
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
      chartOptions(locale, syncKey, distanceLabel, {}, [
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
      chartOptions(locale, syncKey, distanceLabel, { range: [0, 100] }, [
        { label: throttleLabel, stroke: COLORS.throttle, width: 1.5 },
        { label: brakeLabel, stroke: COLORS.brake, width: 1.5 },
      ]),
    [locale, syncKey, distanceLabel, throttleLabel, brakeLabel],
  );

  const deltaData = useMemo(
    () =>
      delta === null ? null : (deltaChartData(delta) as uPlot.AlignedData),
    [delta],
  );
  const deltaLabel =
    delta === null ? null : t("deltaSeries", { lap: delta.referenceLap });
  const deltaOptions = useMemo(
    () =>
      deltaLabel === null
        ? null
        : chartOptions(
            locale,
            syncKey,
            distanceLabel,
            {
              range: (_plot, min, max) => deltaRange(min, max),
              format: signedSeconds(locale, 3),
              axisFormat: signedSeconds(locale, 2),
              plugins: [zeroLinePlugin()],
            },
            [{ label: deltaLabel, stroke: COLORS.delta, width: 1.5 }],
          ),
    [locale, syncKey, distanceLabel, deltaLabel],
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
      {delta !== null && deltaData !== null && deltaOptions !== null && (
        <div className="grid gap-1">
          <UplotChart
            options={deltaOptions}
            data={deltaData}
            markerX={markerDistance}
            height={160}
            label={t("deltaChart")}
          />
          <p className="text-xs text-muted-foreground">
            {t("deltaSign", {
              lap: primaryLap,
              compareLap: delta.referenceLap,
            })}
          </p>
        </div>
      )}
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

interface YAxis {
  range?: uPlot.Scale["range"];
  /** Legend value. Defaults to whole numbers. */
  format?: (value: number) => string;
  /** Axis tick labels. Defaults to uPlot's own. */
  axisFormat?: (value: number) => string;
  plugins?: uPlot.Plugin[];
}

function chartOptions(
  locale: string,
  syncKey: string,
  distanceLabel: string,
  y: YAxis,
  series: uPlot.Series[],
): Omit<uPlot.Options, "width" | "height"> {
  const axisPercent = new Intl.NumberFormat(locale, { style: "percent" });
  const legendPercent = new Intl.NumberFormat(locale, {
    style: "percent",
    minimumFractionDigits: 1,
    maximumFractionDigits: 1,
  });
  const whole = new Intl.NumberFormat(locale, { maximumFractionDigits: 0 });
  const format = y.format ?? ((value: number) => whole.format(value));
  const axisFormat = y.axisFormat;
  return {
    scales: {
      x: { time: false, range: [0, 1] },
      y: y.range === undefined ? {} : { range: y.range },
    },
    axes: [
      {
        values: (_plot, splits) =>
          splits.map((value) => axisPercent.format(value)),
      },
      axisFormat === undefined
        ? { size: 48 }
        : {
            size: 56,
            values: (_plot, splits) => splits.map((value) => axisFormat(value)),
          },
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
          value === null ? NO_VALUE : format(value),
      })),
    ],
    plugins: y.plugins ?? [],
    cursor: { sync: { key: syncKey }, drag: { x: false, y: false } },
    legend: { live: true },
  };
}

/** Seconds with a sign on gains and losses, such as +0.500. */
function signedSeconds(
  locale: string,
  digits: number,
): (value: number) => string {
  const format = new Intl.NumberFormat(locale, {
    signDisplay: "exceptZero",
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  });
  return (value) => format.format(value);
}

/** A horizontal line at y = 0, under the series. */
function zeroLinePlugin(): uPlot.Plugin {
  return {
    hooks: {
      drawAxes: [
        (plot) => {
          const top = plot.valToPos(0, "y", true);
          const { ctx, bbox } = plot;
          if (
            !Number.isFinite(top) ||
            top < bbox.top ||
            top > bbox.top + bbox.height
          ) {
            return;
          }
          ctx.save();
          ctx.strokeStyle = ZERO_LINE_COLOR;
          ctx.lineWidth = Math.max(1, Math.round(devicePixelRatio));
          ctx.beginPath();
          ctx.moveTo(bbox.left, top);
          ctx.lineTo(bbox.left + bbox.width, top);
          ctx.stroke();
          ctx.restore();
        },
      ],
    },
  };
}

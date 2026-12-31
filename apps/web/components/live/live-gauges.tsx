"use client";

import type { UnitSystem } from "@pitcrew/core";
import { useFormatter, useTranslations } from "next-intl";
import {
  gearLabel,
  litShiftLights,
  SHIFT_LIGHT_COLORS,
  SPEED_DIAL_MAX,
  shiftTone,
} from "@/lib/live/dashboard";
import { useLiveNow } from "@/lib/live/plan-age";
import {
  selectBrake,
  selectGear,
  selectRpm,
  selectSpeedMps,
  selectThrottle,
} from "@/lib/live/selectors";
import { displaySpeed } from "@/lib/units";
import { cn } from "@/lib/utils";
import { ArcGauge, type ArcZone } from "./arc-gauge";
import { Panel } from "./panel";

export interface LiveGaugesProps {
  units: UnitSystem;
  redlineRpm: number;
}

const RPM_ZONES: readonly ArcZone[] = [
  { from: 0.85, to: 0.95, tone: "warn" },
  { from: 0.95, to: 1, tone: "danger" },
];

/**
 * Speed, RPM, gear, shift lights and pedals. Each part subscribes to its own
 * rounded value, so a fuel or lap update never re-renders a gauge. They go
 * blank once the data is no longer live: an old speed says nothing.
 */
export function LiveGauges({ units, redlineRpm }: LiveGaugesProps) {
  const t = useTranslations("live");
  return (
    <Panel title={t("gauges")}>
      <ShiftLights redlineRpm={redlineRpm} />
      <div className="grid grid-cols-[1fr_auto_1fr] items-center gap-2">
        <SpeedGauge units={units} />
        <GearIndicator redlineRpm={redlineRpm} />
        <RpmGauge redlineRpm={redlineRpm} />
      </div>
      <div className="grid gap-2">
        <PedalBar kind="throttle" />
        <PedalBar kind="brake" />
      </div>
    </Panel>
  );
}

export function SpeedGauge({ units }: { units: UnitSystem }) {
  const t = useTranslations("live");
  const format = useFormatter();
  const speed = useLiveNow((state) => {
    const mps = selectSpeedMps(state);
    return mps === null ? null : Math.round(displaySpeed(mps, units).value);
  });
  return (
    <ArcGauge
      label={t("speed")}
      value={speed ?? 0}
      max={SPEED_DIAL_MAX[units]}
      valueText={speed === null ? t("noValue") : format.number(speed)}
      unit={displaySpeed(0, units).unit}
    />
  );
}

export function RpmGauge({ redlineRpm }: { redlineRpm: number }) {
  const t = useTranslations("live");
  const format = useFormatter();
  const rpm = useLiveNow((state) => {
    const value = selectRpm(state);
    return value === null ? null : Math.round(value / 10) * 10;
  });
  return (
    <ArcGauge
      label={t("rpm")}
      value={rpm ?? 0}
      max={redlineRpm}
      valueText={rpm === null ? t("noValue") : format.number(rpm)}
      unit={t("rpmUnit")}
      zones={RPM_ZONES}
    />
  );
}

const GEAR_TONE = {
  normal: "border-border",
  near: "border-yellow-500",
  shift: "border-destructive",
} as const;

export function GearIndicator({ redlineRpm }: { redlineRpm: number }) {
  const t = useTranslations("live");
  const gear = useLiveNow(selectGear);
  const tone =
    useLiveNow((state) => shiftTone(selectRpm(state) ?? 0, redlineRpm)) ??
    "normal";
  const label = gear === null ? t("noValue") : gearLabel(gear);
  return (
    <div className="flex flex-col items-center gap-1">
      <output
        aria-label={t("gearValue", { gear: label })}
        className={cn(
          "flex size-16 items-center justify-center rounded-lg border-4 text-4xl font-bold tabular-nums transition-colors sm:size-20 sm:text-5xl",
          GEAR_TONE[tone],
        )}
      >
        {label}
      </output>
      <span className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
        {t("gear")}
      </span>
    </div>
  );
}

const LIGHT_ON = {
  green: "bg-green-500",
  yellow: "bg-yellow-400",
  red: "bg-red-500",
  blue: "bg-blue-500",
} as const;

/** Decorative: the RPM meter carries the same information for assistive tech. */
export function ShiftLights({ redlineRpm }: { redlineRpm: number }) {
  const t = useTranslations("live");
  const lit =
    useLiveNow((state) => litShiftLights(selectRpm(state) ?? 0, redlineRpm)) ??
    0;
  const flashing = lit === SHIFT_LIGHT_COLORS.length;
  return (
    <div
      aria-hidden
      title={t("shiftLights")}
      data-lit={lit}
      className={cn(
        "flex justify-center gap-1",
        flashing && "motion-safe:animate-pulse",
      )}
    >
      {SHIFT_LIGHT_COLORS.map((color, index) => (
        <span
          // The strip is fixed, so the index is a stable key.
          // biome-ignore lint/suspicious/noArrayIndexKey: fixed-length strip
          key={index}
          className={cn(
            "h-2.5 flex-1 max-w-6 rounded-full",
            index < lit ? LIGHT_ON[color] : "bg-muted",
          )}
        />
      ))}
    </div>
  );
}

const PEDAL = {
  throttle: { select: selectThrottle, bar: "bg-green-500" },
  brake: { select: selectBrake, bar: "bg-red-500" },
} as const;

export function PedalBar({ kind }: { kind: "throttle" | "brake" }) {
  const t = useTranslations("live");
  const format = useFormatter();
  const { select, bar } = PEDAL[kind];
  const percent = useLiveNow((state) => {
    const value = select(state);
    return value === null ? null : Math.round(value * 100);
  });
  const label = t(kind);
  const text =
    percent === null
      ? t("noValue")
      : format.number(percent / 100, { style: "percent" });
  return (
    <div className="grid grid-cols-[5.5rem_1fr_3rem] items-center gap-2 text-sm">
      <meter
        className="sr-only"
        aria-label={label}
        aria-valuetext={text}
        min={0}
        max={100}
        value={percent ?? 0}
      />
      <span aria-hidden className="text-muted-foreground">
        {label}
      </span>
      <span aria-hidden className="h-2.5 overflow-hidden rounded-full bg-muted">
        <span
          className={cn("block h-full origin-left rounded-full", bar)}
          style={{ transform: `scaleX(${(percent ?? 0) / 100})` }}
        />
      </span>
      <span aria-hidden className="text-right tabular-nums">
        {text}
      </span>
    </div>
  );
}

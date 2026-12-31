"use client";

import { useFormatter, useLocale, useTranslations } from "next-intl";
import { formatLapTime } from "@/lib/format";
import { isPersonalBest, lapDelta } from "@/lib/live/dashboard";
import { useNotLive } from "@/lib/live/plan-age";
import { useLive } from "@/lib/live/provider";
import {
  selectBestLapSeconds,
  selectClassPosition,
  selectIncidentCount,
  selectLap,
  selectLastLapSeconds,
  selectPosition,
} from "@/lib/live/selectors";
import { cn } from "@/lib/utils";
import { Panel } from "./panel";

/** Lap, positions, incidents, last and best lap, and how far round the lap the car is. */
export function LapTimes() {
  const t = useTranslations("live");
  const format = useFormatter();
  const locale = useLocale();
  const lap = useLive(selectLap);
  const position = useLive(selectPosition);
  const classPosition = useLive(selectClassPosition);
  const incidents = useLive(selectIncidentCount);
  const last = useLive(selectLastLapSeconds);
  const best = useLive(selectBestLapSeconds);
  const dimmed = useNotLive();

  const none = t("noValue");
  const lapTime = (seconds: number | null) =>
    seconds === null ? t("noLapTime") : formatLapTime(seconds, locale);
  const delta = lapDelta(last, best);
  const personalBest = isPersonalBest(last, best);

  return (
    <Panel title={t("lapTimes")}>
      <dl
        className={cn(
          "grid grid-cols-2 gap-x-4 gap-y-3 sm:grid-cols-4",
          dimmed && "text-muted-foreground",
        )}
      >
        <Stat
          label={t("lap")}
          value={lap === null ? none : format.number(lap)}
        />
        <Stat
          label={t("position")}
          value={position === null ? none : `P${position}`}
        />
        <Stat
          label={t("classPosition")}
          value={classPosition === null ? none : `P${classPosition}`}
        />
        <Stat
          label={t("incidents")}
          value={
            incidents === null ? none : t("incidentCount", { count: incidents })
          }
        />
      </dl>
      <dl
        className={cn(
          "grid grid-cols-2 gap-4",
          dimmed && "text-muted-foreground",
        )}
      >
        <div className="flex flex-col gap-1">
          <dt className="text-xs text-muted-foreground">{t("lastLap")}</dt>
          <dd className="flex flex-wrap items-baseline gap-2">
            <span className="font-mono text-xl tabular-nums">
              {lapTime(last)}
            </span>
            {personalBest && (
              <abbr
                title={t("personalBestLabel")}
                className="rounded bg-purple-600 px-1.5 py-0.5 text-xs font-semibold text-white no-underline"
              >
                {t("personalBest")}
              </abbr>
            )}
          </dd>
          {delta !== null && !personalBest && (
            <dt className="sr-only">{t("deltaToBest")}</dt>
          )}
          {delta !== null && !personalBest && (
            <dd
              className={cn(
                "font-mono text-sm tabular-nums",
                !dimmed && (delta > 0 ? "text-destructive" : "text-green-600"),
              )}
            >
              {formatDelta(delta, locale)}
            </dd>
          )}
        </div>
        <div className="flex flex-col gap-1">
          <dt className="text-xs text-muted-foreground">{t("bestLap")}</dt>
          <dd className="font-mono text-xl tabular-nums">{lapTime(best)}</dd>
        </div>
      </dl>
      <LapProgress />
    </Panel>
  );
}

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex flex-col gap-0.5">
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className="text-xl font-semibold tabular-nums">{value}</dd>
    </div>
  );
}

function formatDelta(seconds: number, locale: string): string {
  return new Intl.NumberFormat(locale, {
    minimumFractionDigits: 3,
    maximumFractionDigits: 3,
    signDisplay: "always",
  }).format(seconds);
}

/** Its own component, so the whole card does not re-render as the car moves. */
export function LapProgress() {
  const t = useTranslations("live");
  const format = useFormatter();
  const percent = useLive((state) =>
    state.snapshot === null
      ? null
      : Math.round(state.snapshot.lapDistPct * 100),
  );
  const dimmed = useNotLive();
  const value = percent ?? 0;
  return (
    <div
      role="progressbar"
      aria-label={t("lapProgress")}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={value}
      aria-valuetext={
        percent === null
          ? t("noValue")
          : format.number(value / 100, { style: "percent" })
      }
      className="h-1.5 overflow-hidden rounded-full bg-muted"
    >
      <span
        className={cn(
          "block h-full origin-left",
          dimmed ? "bg-muted-foreground" : "bg-primary",
        )}
        style={{ transform: `scaleX(${value / 100})` }}
      />
    </div>
  );
}

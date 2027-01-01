"use client";

import type { UnitSystem } from "@pitcrew/core";
import { useTranslations } from "next-intl";
import { DEFAULT_REDLINE_RPM } from "@/lib/live/dashboard";
import { inWholeUnits, useNotLive, useOldPlanAge } from "@/lib/live/plan-age";
import { useLive } from "@/lib/live/provider";
import {
  selectDataSentAt,
  selectEndReason,
  selectFuelOnly,
  selectFull,
  selectHasData,
  selectSessionInfoUnreadable,
  selectStatus,
} from "@/lib/live/selectors";
import { DamageIndicator } from "./damage-indicator";
import { FuelCard } from "./fuel-card";
import { LapTimes } from "./lap-times";
import { LiveGauges } from "./live-gauges";
import { OpponentsTable } from "./opponents-table";
import { RaceCallouts } from "./race-callouts";
import { SessionInfo } from "./session-info";
import { TrackMap } from "./track-map";

export interface LiveDashboardProps {
  units: UnitSystem;
  /** The protocol has no redline yet; see `DEFAULT_REDLINE_RPM`. */
  redlineRpm?: number;
}

/**
 * The live dashboard's top rows: damage across the top when there is some,
 * then gauges, lap times and session info. Render it inside a live provider.
 */
export function LiveDashboard({
  units,
  redlineRpm = DEFAULT_REDLINE_RPM,
}: LiveDashboardProps) {
  return (
    <div className="flex flex-col gap-4">
      <LiveStatusBanner />
      <NotLiveNotice />
      <UnreadableInfoNotice />
      <FuelOnlyNote />
      <DamageIndicator />
      <RaceCallouts units={units} />
      <div className="grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-3">
        <LiveGauges units={units} redlineRpm={redlineRpm} />
        <LapTimes />
        <SessionInfo units={units} />
      </div>
      <FuelCard units={units} />
      <div className="grid grid-cols-1 gap-4 xl:grid-cols-[minmax(0,1fr)_minmax(16rem,24rem)]">
        <OpponentsTable />
        <TrackMap />
      </div>
    </div>
  );
}

/** Says why the dials are blank while fuel arrives and snapshots don't. */
function FuelOnlyNote() {
  const t = useTranslations("live");
  return useLive(selectFuelOnly) ? (
    <p className="text-sm text-muted-foreground">{t("fuelOnly")}</p>
  ) : null;
}

/**
 * Says that the page no longer shows the car as it is now, and since when.
 * The status line above it gives the reason when one is known.
 */
export function NotLiveNotice() {
  const t = useTranslations("live");
  const hasData = useLive(selectHasData);
  const notLive = useNotLive() && hasData;
  const age = useOldPlanAge(useLive(selectDataSentAt));
  const shown = notLive && age !== null ? inWholeUnits(age) : null;

  // As on the fuel card, a screen reader hears it once, without the age.
  return (
    <p
      className={
        notLive
          ? "rounded-lg border border-yellow-500 px-4 py-2 text-sm font-medium"
          : "sr-only"
      }
    >
      {shown === null
        ? null
        : `${t(`lastUpdate.${shown.unit}`, { count: shown.count })} `}
      <span aria-live="polite">{notLive ? t("notLive") : null}</span>
    </p>
  );
}

/** Says that the track, car and names may be wrong while the rest is live. */
export function UnreadableInfoNotice() {
  const t = useTranslations("live");
  return useLive(selectSessionInfoUnreadable) ? (
    <p
      role="status"
      className="rounded-lg border border-yellow-500 px-4 py-2 text-sm"
    >
      {t("infoUnreadable")}
    </p>
  ) : null;
}

/** Says why there is nothing to show yet, or why the view stopped. */
export function LiveStatusBanner() {
  const t = useTranslations("live");
  const status = useLive(selectStatus);
  const endReason = useLive(selectEndReason);
  const hasData = useLive(selectHasData);
  const full = useLive(selectFull);

  let message: string | null = null;
  let alert = false;
  if (status === "ended" && endReason !== null) {
    message = t(`ended.${endReason}`);
    alert = endReason !== "session_ended";
  } else if (full) {
    message = t("status.full");
  } else if (status === "reconnecting") {
    message = t("status.reconnecting");
  } else if (status === "connecting" || status === "idle") {
    message = hasData ? null : t("status.connecting");
  } else if (status === "open" && !hasData) {
    message = t("status.waiting");
  }

  // One live region that stays mounted, so changes are announced once.
  return (
    <p
      role={alert ? "alert" : "status"}
      className={
        message === null
          ? "sr-only"
          : alert
            ? "rounded-lg border border-destructive px-4 py-2 text-sm text-destructive"
            : "rounded-lg border px-4 py-2 text-sm text-muted-foreground"
      }
    >
      {message}
    </p>
  );
}

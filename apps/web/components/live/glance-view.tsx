"use client";

import type { UnitSystem } from "@pitcrew/core";
import { useTranslations } from "next-intl";
import type { ReactNode } from "react";
import { gearLabel } from "@/lib/live/dashboard";
import { otherDriverLabel } from "@/lib/live/drivers";
import { useNotLive } from "@/lib/live/plan-age";
import { useLive } from "@/lib/live/provider";
import { selectFuelOnly, selectSessionInfo } from "@/lib/live/selectors";
import { displaySpeed } from "@/lib/units";
import { cn } from "@/lib/utils";
import { FuelCard } from "./fuel-card";
import {
  LiveStatusBanner,
  NotLiveNotice,
  UnreadableInfoNotice,
} from "./live-dashboard";
import { RaceCallouts } from "./race-callouts";

/**
 * A large, phone-first read of one session. The store is created for that
 * session, and it drops messages for any other one, so this view cannot
 * follow whichever relay wrote last.
 */
export function GlanceView({
  units,
  readOnly = false,
  children,
}: {
  units: UnitSystem;
  readOnly?: boolean;
  /** Shown right under the status line. */
  children?: ReactNode;
}) {
  const t = useTranslations("glance");
  const live = useTranslations("live");
  const info = useLive(selectSessionInfo);
  const snapshot = useLive((state) => state.snapshot);
  const fuelOnly = useLive(selectFuelOnly);
  const sessionId = useLive((state) => state.sessionId);
  const dimmed = useNotLive();
  const none = live("noValue");
  const speed =
    snapshot === null || dimmed
      ? none
      : (() => {
          const shown = displaySpeed(snapshot.player.speedMps, units);
          return `${Math.round(shown.value)} ${shown.unit}`;
        })();

  return (
    <section
      aria-label={t("label")}
      className="flex flex-col gap-4"
      data-session={sessionId ?? ""}
    >
      {readOnly ? (
        <p className="text-sm text-muted-foreground">{t("readOnly")}</p>
      ) : null}
      <LiveStatusBanner />
      <NotLiveNotice />
      <UnreadableInfoNotice />
      {children}
      <header>
        <p className="text-sm text-muted-foreground">{t("you")}</p>
        <h2 className="text-3xl font-semibold tracking-tight">
          {info?.player.displayName ?? none}
        </h2>
        <p className="text-sm text-muted-foreground">
          {info === null
            ? none
            : `${info.track.name} · ${info.player.carScreenName}`}
        </p>
      </header>
      {fuelOnly ? (
        <p className="text-sm text-muted-foreground">{t("fuelOnly")}</p>
      ) : null}
      <dl
        className={cn(
          "grid grid-cols-2 gap-3",
          dimmed && "text-muted-foreground",
        )}
      >
        <Stat label={live("speed")} value={speed} />
        <Stat
          label={live("gear")}
          value={
            snapshot === null || dimmed ? none : gearLabel(snapshot.player.gear)
          }
        />
        <Stat
          label={live("lap")}
          value={snapshot === null ? none : String(snapshot.lap)}
        />
        <Stat
          label={live("position")}
          value={
            snapshot?.player.position == null
              ? none
              : `P${snapshot.player.position}`
          }
        />
      </dl>
      <FuelCard units={units} />
      {readOnly ? null : <RaceCallouts units={units} />}
      <div>
        <h3 className="mb-2 text-sm font-medium">{t("others")}</h3>
        {snapshot === null || snapshot.opponents.length === 0 ? (
          <p className="text-sm text-muted-foreground">
            {snapshot === null ? t("othersUnknown") : t("noOthers")}
          </p>
        ) : (
          <ul className={cn("grid gap-2", dimmed && "text-muted-foreground")}>
            {snapshot.opponents.map((driver) => (
              <li key={driver.carIdx} className="rounded-lg border px-3 py-2">
                {otherDriverLabel(driver, (carIdx) => t("driver", { carIdx }))}
              </li>
            ))}
          </ul>
        )}
      </div>
    </section>
  );
}

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded-lg border px-3 py-3">
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className="text-2xl font-semibold tabular-nums">{value}</dd>
    </div>
  );
}

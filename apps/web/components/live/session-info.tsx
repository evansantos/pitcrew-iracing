"use client";

import type { UnitSystem } from "@pitcrew/core";
import { useFormatter, useTranslations } from "next-intl";
import { formatClock, sessionRemaining } from "@/lib/live/dashboard";
import { useNotLive } from "@/lib/live/plan-age";
import { useLive, useLiveShallow } from "@/lib/live/provider";
import { selectSessionInfo } from "@/lib/live/selectors";
import { displayTemperature } from "@/lib/units";
import { cn } from "@/lib/utils";
import { Panel } from "./panel";

/** Track, car, session type, what is left of the session, and temperatures. */
export function SessionInfo({ units }: { units: UnitSystem }) {
  const t = useTranslations("live");
  const info = useLive(selectSessionInfo);
  const dimmed = useNotLive();
  const none = t("noValue");
  const track =
    info === null
      ? none
      : info.track.configName === info.track.name ||
          info.track.configName === ""
        ? info.track.name
        : `${info.track.name} · ${info.track.configName}`;

  return (
    <Panel title={t("session")}>
      <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-2 text-sm">
        <dt className="text-muted-foreground">{t("track")}</dt>
        <dd>{track}</dd>
        <dt className="text-muted-foreground">{t("car")}</dt>
        <dd>{info?.player.carScreenName ?? none}</dd>
        <dt className="text-muted-foreground">{t("sessionType")}</dt>
        <dd>
          {info === null
            ? none
            : `${t(`types.${info.session.type}`)} · ${info.session.name}`}
        </dd>
        <dt className="text-muted-foreground">{t("remaining")}</dt>
        <dd className={cn("tabular-nums", dimmed && "text-muted-foreground")}>
          <SessionRemaining />
        </dd>
        <Temperature label={t("trackTemp")} units={units} pick="tempCelsius" />
        <Temperature label={t("airTemp")} units={units} pick="airTempCelsius" />
      </dl>
    </Panel>
  );
}

/**
 * What the sim itself says is left. A dash when it doesn't: a
 * clock worked out from the session's length would count the time on the grid.
 */
function SessionRemaining() {
  const t = useTranslations("live");
  // Whole seconds only, so the clock re-renders once a second at most.
  const remaining = useLiveShallow((state) =>
    sessionRemaining(state.snapshot?.session),
  );
  if (remaining.kind === "laps") {
    return t("lapsRemaining", { count: remaining.laps });
  }
  if (remaining.kind === "time") {
    return formatClock(remaining.seconds);
  }
  return t("noValue");
}

function Temperature({
  label,
  units,
  pick,
}: {
  label: string;
  units: UnitSystem;
  pick: "tempCelsius" | "airTempCelsius";
}) {
  const t = useTranslations("live");
  const format = useFormatter();
  const value = useLive((state) => {
    const celsius = state.snapshot?.track[pick];
    return celsius === undefined
      ? null
      : Math.round(displayTemperature(celsius, units).value * 10) / 10;
  });
  const dimmed = useNotLive();
  return (
    <>
      <dt className="text-muted-foreground">{label}</dt>
      <dd className={cn("tabular-nums", dimmed && "text-muted-foreground")}>
        {value === null
          ? t("noValue")
          : `${format.number(value, { maximumFractionDigits: 1 })} ${displayTemperature(0, units).unit}`}
      </dd>
    </>
  );
}

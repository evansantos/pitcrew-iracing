"use client";

import type { UnitSystem } from "@pitcrew/core";
import type { StrategyPayload } from "@pitcrew/protocol";
import { useFormatter, useTranslations } from "next-intl";
import { inWholeUnits, useOldPlanAge } from "@/lib/live/plan-age";
import { useLive } from "@/lib/live/provider";
import {
  selectStatus,
  selectStrategy,
  selectStrategySentAt,
} from "@/lib/live/selectors";
import { roundedFuel, roundedLapsOfFuel } from "@/lib/units";
import { cn } from "@/lib/utils";
import { Panel } from "./panel";

/**
 * Read-only fuel card. Every number comes from the latest
 * `strategy.recommendation`. This file formats those fields for display and
 * does not recompute fuel to finish, laps of fuel, or a stop list.
 * `litersToAdd` is the fuel still required across the race, not the fill at
 * the next stop. A next-stop amount would have to arrive as its own field.
 *
 * Review check: web code must not import the core planner or derive a
 * strategy value from liters, laps, or tank size.
 * `no-strategy-math.test.ts` fails the build if that happens.
 */
export function FuelCard({ units }: { units: UnitSystem }) {
  const t = useTranslations("fuel");
  const strategy = useLive(selectStrategy);
  const oldAge = useOldPlanAge(useLive(selectStrategySentAt));
  const ended = useLive(selectStatus) === "ended";

  return (
    <Panel title={t("title")}>
      <OldPlanNotice age={oldAge} />
      <FuelBody
        fuel={strategy?.fuel ?? null}
        units={units}
        // Once the view has ended nothing newer comes, and the status line
        // above says why. Full strength would make the plan look current.
        dimmed={oldAge !== null || ended}
      />
    </Panel>
  );
}

/**
 * Says how old the plan is, once it is old. It gives no cause, because the
 * relay and this viewer's own connection look the same from here.
 */
function OldPlanNotice({ age }: { age: number | null }) {
  const t = useTranslations("fuel");
  const shown = age === null ? null : inWholeUnits(age);

  // The live region stays mounted and leaves the age out, so a screen reader
  // hears once that the plan is old and not again every second.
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

type Fuel = StrategyPayload["fuel"];
type FuelReason = NonNullable<
  Extract<Fuel, { status: "insufficient_data" }>["reasons"]
>[number];

/** The sentence for each reason. Reasons a driver can't tell apart share one. */
const REASON_TEXT = {
  clock_not_started: "reason.clock",
  unlimited_time: "reason.distance",
  no_race_distance: "reason.distance",
  leader_unknown: "reason.lapTime",
  unknown_lap_time: "reason.lapTime",
  no_fuel_per_lap: "insufficient",
  too_few_sample_laps: "insufficient",
  stale_fuel_per_lap: "reason.stale",
  tank_below_one_lap: "reason.tank",
  no_tank_size: "reason.tankSize",
  invalid_input: "reason.invalid",
} as const satisfies Record<FuelReason, string>;

function FuelBody({
  fuel,
  units,
  dimmed,
}: {
  fuel: Fuel | null;
  units: UnitSystem;
  /** Shows the numbers in the labels' gray, which stays readable. */
  dimmed: boolean;
}) {
  const t = useTranslations("fuel");
  const format = useFormatter();

  if (fuel === null) {
    return <p className="text-sm text-muted-foreground">{t("none")}</p>;
  }

  const onBoard = fuelAmount(fuel.litersRemaining, units, format);
  const tone = dimmed && "text-muted-foreground";

  if (fuel.status === "insufficient_data") {
    const known = fuel.known ?? null;
    // An older server sends no reasons. Then too few laps was the usual one.
    const texts =
      fuel.reasons === undefined || fuel.reasons.length === 0
        ? (["insufficient"] as const)
        : [...new Set(fuel.reasons.map((reason) => REASON_TEXT[reason]))];
    return (
      <>
        <dl className={cn("grid gap-3 sm:grid-cols-2 lg:grid-cols-3", tone)}>
          <FuelStat label={t("onBoard")} value={onBoard} />
          {known !== null && (
            <>
              <FuelStat
                label={t("perLap")}
                value={fuelAmount(known.litersPerLap, units, format)}
              />
              <FuelStat
                label={t("lapsUntilEmpty")}
                value={lapsOfFuel(known.lapsUntilEmpty, format)}
              />
            </>
          )}
        </dl>
        <div className="flex flex-col gap-1 text-sm text-muted-foreground">
          {known !== null && <p>{t(`known.${known.source}`)}</p>}
          {texts.map((text) => (
            <p key={text}>{t(text)}</p>
          ))}
        </div>
      </>
    );
  }

  const reserve = roundedFuel(fuel.reserveLiters ?? 0, units, "down");
  const toAdd = fuelToAdd(fuel.litersToAdd, fuel.canFinish, units, format);
  // An older server doesn't say whether the fuel reaches the flag at all.
  const shortOfReserve = !fuel.canFinish && fuel.reachesFlag === true;
  // The server's answer. No stop is worth it any more, but saving fuel is.
  const lastLapShort = fuel.lastLapShortOfReserve === true;
  const lapsCanGrow =
    fuel.assumptions?.includes("player_laps_follow_leader_finish") === true;
  return (
    <>
      {fuel.dryBeforeNextPit === true && (
        <p
          // An old warning may be about fuel the car has taken since.
          role={dimmed ? undefined : "alert"}
          className={cn(
            "rounded-lg border px-4 py-2 text-sm",
            dimmed
              ? "text-muted-foreground"
              : "border-destructive font-semibold text-destructive",
          )}
        >
          {t("dryBeforeNextPit")}
        </p>
      )}
      <dl className={cn("grid gap-3 sm:grid-cols-2 lg:grid-cols-3", tone)}>
        <FuelStat label={t("onBoard")} value={onBoard} />
        <FuelStat
          label={t("perLap")}
          value={fuelAmount(fuel.litersPerLap, units, format)}
        />
        <FuelStat label={t("toAdd")} value={toAdd} />
        <FuelStat
          label={t("lapsUntilEmpty")}
          value={lapsOfFuel(fuel.lapsUntilEmpty, format)}
        />
        <FuelStat
          label={t("canFinish")}
          value={t(
            finishAnswer(
              fuel.canFinish && !lastLapShort,
              shortOfReserve || lastLapShort,
              lapsCanGrow,
            ),
          )}
        />
      </dl>
      {(shortOfReserve || lastLapShort || reserve.value > 0 || lapsCanGrow) && (
        <div className="flex flex-col gap-1 text-sm text-muted-foreground">
          {shortOfReserve && (
            <p className={cn(!dimmed && "font-medium text-foreground")}>
              {t("shortOfReserve", { amount: toAdd })}
            </p>
          )}
          {lastLapShort && (
            <p className={cn(!dimmed && "font-medium text-foreground")}>
              {t("lastLapShort", {
                amount: quantity(
                  roundedFuel(fuel.reserveShortLiters ?? 0, units, "up"),
                  format,
                ),
              })}
            </p>
          )}
          {reserve.value > 0 && (
            <p>{t("reserveTarget", { amount: quantity(reserve, format) })}</p>
          )}
          {lapsCanGrow && <p>{t("lapsCanGrow")}</p>}
        </div>
      )}
    </>
  );
}

/** A yes that rests on the cars ahead says so itself, not only in the note. */
function finishAnswer(
  canFinish: boolean,
  shortOfReserve: boolean,
  lapsCanGrow: boolean,
) {
  if (canFinish) {
    return lapsCanGrow ? "yesEstimated" : "yes";
  }
  if (shortOfReserve) {
    return lapsCanGrow ? "yesShortEstimated" : "yesShort";
  }
  return "no";
}

type Format = ReturnType<typeof useFormatter>;

function fuelAmount(liters: number, units: UnitSystem, format: Format): string {
  return quantity(roundedFuel(liters, units, "nearest"), format);
}

/** A car short of its plan needs some fuel, so its amount never reads zero. */
function fuelToAdd(
  liters: number,
  canFinish: boolean,
  units: UnitSystem,
  format: Format,
): string {
  const { value, unit, step } = roundedFuel(liters, units, "up");
  return quantity(
    { value: canFinish ? value : Math.max(value, step), unit },
    format,
  );
}

function quantity(
  { value, unit }: { value: number; unit: string },
  format: Format,
): string {
  return `${format.number(value, { maximumFractionDigits: 2 })} ${unit}`;
}

function lapsOfFuel(laps: number, format: Format): string {
  return format.number(roundedLapsOfFuel(laps), { maximumFractionDigits: 1 });
}

function FuelStat({ label, value }: { label: string; value: string }) {
  return (
    <div>
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className="text-2xl font-semibold tabular-nums">{value}</dd>
    </div>
  );
}

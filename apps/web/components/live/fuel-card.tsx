"use client";

import type { UnitSystem } from "@pitcrew/core";
import type { StrategyPayload } from "@pitcrew/protocol";
import { useFormatter, useTranslations } from "next-intl";
import { useLive } from "@/lib/live/provider";
import { selectStrategy } from "@/lib/live/selectors";
import { displayFuel } from "@/lib/units";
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

  return (
    <Panel title={t("title")}>
      <FuelBody fuel={strategy?.fuel ?? null} units={units} />
    </Panel>
  );
}

function FuelBody({
  fuel,
  units,
}: {
  fuel: StrategyPayload["fuel"] | null;
  units: UnitSystem;
}) {
  const t = useTranslations("fuel");
  const format = useFormatter();

  if (fuel === null) {
    return <p className="text-sm text-muted-foreground">{t("none")}</p>;
  }

  const onBoard = fuelAmount(fuel.litersRemaining, units, format);

  if (fuel.status === "insufficient_data") {
    return (
      <dl className="grid gap-3 sm:grid-cols-2">
        <FuelStat label={t("onBoard")} value={onBoard} />
        <p className="text-sm text-muted-foreground sm:col-span-2">
          {t("insufficient")}
        </p>
      </dl>
    );
  }

  return (
    <dl className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
      <FuelStat label={t("onBoard")} value={onBoard} />
      <FuelStat
        label={t("perLap")}
        value={fuelAmount(fuel.litersPerLap, units, format)}
      />
      <FuelStat
        label={t("toAdd")}
        value={fuelAmount(fuel.litersToAdd, units, format)}
      />
      <FuelStat
        label={t("lapsUntilEmpty")}
        value={format.number(fuel.lapsUntilEmpty, {
          maximumFractionDigits: 1,
        })}
      />
      <FuelStat
        label={t("canFinish")}
        value={fuel.canFinish ? t("yes") : t("no")}
      />
    </dl>
  );
}

function fuelAmount(
  liters: number,
  units: UnitSystem,
  format: ReturnType<typeof useFormatter>,
): string {
  const shown = displayFuel(liters, units);
  return `${format.number(shown.value, { maximumFractionDigits: 1 })} ${shown.unit}`;
}

function FuelStat({ label, value }: { label: string; value: string }) {
  return (
    <div>
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className="text-2xl font-semibold tabular-nums">{value}</dd>
    </div>
  );
}

// @vitest-environment jsdom
import { type FuelPlan, type FuelStrategyInput, planFuel } from "@pitcrew/core";
import type { StrategyMessage } from "@pitcrew/protocol";
import { act, cleanup, render, screen, within } from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import { afterEach, describe, expect, it } from "vitest";
import { FuelCard } from "@/components/live/fuel-card";
import { LiveStoreProvider } from "@/lib/live/provider";
import { createLiveStore, type LiveStore } from "@/lib/live/store";
import { live, SESSION } from "@/lib/live/test-fixtures";
import { displayFuel } from "@/lib/units";
import en from "@/messages/en.json";

afterEach(() => {
  cleanup();
});

/** Same inputs as the lap-limited golden in `fuel-strategy.test.ts`. */
function lapRace(
  overrides: Partial<FuelStrategyInput> = {},
): FuelStrategyInput {
  return {
    currentLap: 10,
    player: { lapTimeS: 100, lapFraction: 0 },
    fuelLiters: 20,
    tankLiters: 100,
    fuelPerLap: { liters: 3, laps: 5, lastSampleLap: 9 },
    distance: { kind: "laps", lapsRemaining: 31 },
    ...overrides,
  };
}

function planOf(input: FuelStrategyInput): FuelPlan {
  const result = planFuel(input);
  if (result.status !== "ok") {
    throw new Error(`expected a plan, got ${result.reasons.join(", ")}`);
  }
  return result;
}

/**
 * The protocol message can carry only these fields today. The numbers are
 * the golden plan's outputs, not a second calculation in the card.
 */
function recommendation(
  seq: number,
  input: FuelStrategyInput,
): StrategyMessage {
  const base = live("strategy.recommendation", seq);
  const result = planFuel(input);
  if (result.status !== "ok") {
    return {
      ...base,
      payload: {
        ...base.payload,
        fuel: {
          status: "insufficient_data",
          litersRemaining: input.fuelLiters,
          litersPerLap: null,
        },
      },
    };
  }
  return {
    ...base,
    payload: {
      ...base.payload,
      fuel: {
        status: "estimated",
        litersRemaining: input.fuelLiters,
        litersPerLap: result.fuelPerLapLiters,
        litersToAdd: result.fuelToAddLiters,
        lapsUntilEmpty: result.lapsOfFuel,
        canFinish: result.stops.length === 0,
      },
    },
  };
}

function setup(units: "metric" | "imperial" = "metric") {
  const store = createLiveStore(SESSION);
  render(
    <NextIntlClientProvider locale="en" messages={en} timeZone="UTC">
      <LiveStoreProvider store={store}>
        <FuelCard units={units} />
      </LiveStoreProvider>
    </NextIntlClientProvider>,
  );
  return store;
}

function feed(store: LiveStore, message: StrategyMessage) {
  act(() => {
    store.dispatch({ type: "message", message });
  });
}

function card() {
  return within(screen.getByRole("region", { name: "Fuel" }));
}

describe("FuelCard", () => {
  it("shows the golden stop plan's protocol fields and does not invent the rest", () => {
    // Lap 10 of 40, 20 L, 3 L/lap: fuel to finish 93 L, dry on lap 16,
    // one stop at the end of lap 15 adding 73 L, 6.667 laps of fuel.
    const input = lapRace();
    const plan = planOf(input);
    expect(plan.fuelToFinishLiters).toBeCloseTo(93, 9);
    expect(plan.fuelToAddLiters).toBeCloseTo(73, 9);
    expect(plan.lapsOfFuel).toBeCloseTo(6.667, 3);
    expect(plan.dryOnLap).toBe(16);
    expect(plan.stops).toHaveLength(1);
    expect(plan.stops[0]?.inLap).toBe(15);
    expect(plan.stops[0]?.addLiters).toBeCloseTo(73, 9);

    const store = setup();
    feed(store, recommendation(1, input));

    const fuel = card();
    expect(fuel.getByText("20 L")).toBeTruthy();
    expect(fuel.getByText("3 L")).toBeTruthy();
    expect(fuel.getByText("Total fuel to add")).toBeTruthy();
    expect(fuel.getByText("73 L")).toBeTruthy();
    expect(fuel.getByText("6.7")).toBeTruthy();
    expect(fuel.getByText("Needs a stop")).toBeTruthy();
    // fuelToFinishLiters and the stop list are not on the wire.
    expect(fuel.queryByText("93 L")).toBeNull();
    expect(fuel.queryByText(/lap 15/i)).toBeNull();
    expect(fuel.queryByText(/dry/i)).toBeNull();
  });

  it("labels litersToAdd as the race total when that total exceeds one tank", () => {
    // Same race with a 30 L tank. The first stop can take only 28 L, but the
    // race still needs 73 L in total. The card must show that total, not 28.
    const input = lapRace({ tankLiters: 30 });
    const plan = planOf(input);
    expect(plan.fuelToAddLiters).toBeCloseTo(73, 9);
    expect(plan.stops[0]?.addLiters).toBeCloseTo(28, 9);
    expect(plan.fuelToAddLiters).toBeGreaterThan(input.tankLiters);

    const store = setup();
    feed(store, recommendation(1, input));

    const fuel = card();
    expect(fuel.getByText("Total fuel to add")).toBeTruthy();
    expect(fuel.getByText("73 L")).toBeTruthy();
    expect(fuel.queryByText("28 L")).toBeNull();
    expect(fuel.queryByText("To add")).toBeNull();
  });

  it("shows a golden plan that reaches the flag with no fuel to add", () => {
    // Lap 38 of 40 at the line: 3 laps, 9 L to finish, 20 L on board.
    const input = lapRace({
      currentLap: 38,
      fuelPerLap: { liters: 3, laps: 5, lastSampleLap: 37 },
      distance: { kind: "laps", lapsRemaining: 3 },
    });
    const plan = planOf(input);
    expect(plan.fuelToFinishLiters).toBeCloseTo(9, 9);
    expect(plan.fuelToAddLiters).toBe(0);
    expect(plan.stops).toEqual([]);
    expect(plan.dryOnLap).toBeNull();

    const store = setup();
    feed(store, recommendation(1, input));

    const fuel = card();
    expect(fuel.getByText("0 L")).toBeTruthy();
    expect(fuel.getByText("Yes")).toBeTruthy();
    expect(fuel.queryByText("9 L")).toBeNull();
  });

  it("shows the insufficient-data golden without inventing a plan", () => {
    const input = lapRace({ fuelPerLap: null });
    expect(planFuel(input)).toEqual({
      status: "insufficient_data",
      reasons: ["no_fuel_per_lap"],
    });

    const store = setup();
    feed(store, recommendation(1, input));

    const fuel = card();
    expect(fuel.getByText("20 L")).toBeTruthy();
    expect(fuel.getByText("Not enough laps yet for a fuel plan.")).toBeTruthy();
    expect(fuel.queryByText("Total fuel to add")).toBeNull();
    expect(fuel.queryByText("Needs a stop")).toBeNull();
  });

  it("converts the golden liters for an imperial display", () => {
    const input = lapRace();
    const plan = planOf(input);
    const store = setup("imperial");
    feed(store, recommendation(1, input));

    const added = displayFuel(plan.fuelToAddLiters, "imperial");
    const shown = `${added.value.toLocaleString("en", {
      maximumFractionDigits: 1,
    })} ${added.unit}`;
    expect(card().getByText(shown)).toBeTruthy();
    expect(card().queryByText("73 L")).toBeNull();
  });

  it("says there is no plan before a strategy message arrives", () => {
    setup();
    expect(card().getByText("No fuel plan on this stream yet.")).toBeTruthy();
  });
});

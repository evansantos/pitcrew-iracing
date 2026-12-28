// @vitest-environment jsdom
import { type FuelPlan, type FuelStrategyInput, planFuel } from "@pitcrew/core";
import type { StrategyMessage } from "@pitcrew/protocol";
import { act, cleanup, render, screen, within } from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import { Profiler } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FuelCard } from "@/components/live/fuel-card";
import { LiveStoreProvider, useLive } from "@/lib/live/provider";
import { createLiveStore, type LiveStore } from "@/lib/live/store";
import { live, SESSION } from "@/lib/live/test-fixtures";
import { displayFuel } from "@/lib/units";
import en from "@/messages/en.json";
import ptBR from "@/messages/pt-BR.json";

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

function setup(
  units: "metric" | "imperial" = "metric",
  locale: "en" | "pt-BR" = "en",
) {
  const store = createLiveStore(SESSION);
  render(
    <NextIntlClientProvider
      locale={locale}
      messages={locale === "en" ? en : ptBR}
      timeZone="UTC"
    >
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

/** The card on a page that draws again on any change to the live state. */
function Page({ onPage, onCard }: { onPage: () => void; onCard: () => void }) {
  useLive((state) => state);
  onPage();
  return (
    <Profiler id="card" onRender={onCard}>
      <FuelCard units="metric" />
    </Profiler>
  );
}

describe("FuelCard when fuel messages stop", () => {
  const NOW = Date.parse("2026-12-28T12:00:00.000Z");
  const SECOND = 1000;
  const MINUTE = 60 * SECOND;
  const HOUR = 60 * MINUTE;
  const OUT_OF_DATE = "The fuel numbers may be out of date.";

  beforeEach(() => {
    vi.useFakeTimers({ now: NOW });
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  /** A plan that left the server `agoMs` ago. */
  function sent(seq: number, agoMs = 0, input = lapRace()): StrategyMessage {
    return {
      ...recommendation(seq, input),
      sentAt: new Date(Date.now() - agoMs).toISOString(),
    };
  }

  function pass(ms: number) {
    act(() => {
      vi.advanceTimersByTime(ms);
    });
  }

  function text() {
    return screen.getByRole("region", { name: "Fuel" }).textContent;
  }

  /** Whether the numbers have the gray of their labels. */
  function isDimmed() {
    return card()
      .getByText("20 L")
      .closest("dl")
      ?.classList.contains("text-muted-foreground");
  }

  it("says so after 10 seconds, with the age, and keeps the numbers", () => {
    const store = setup();
    feed(store, sent(0));
    pass(9 * SECOND);
    expect(text()).not.toContain(OUT_OF_DATE);
    expect(isDimmed()).toBe(false);

    pass(SECOND);
    expect(text()).toContain(`Last update 10 seconds ago. ${OUT_OF_DATE}`);
    expect(isDimmed()).toBe(true);
    expect(card().getByText("73 L")).toBeTruthy();
    expect(card().getByText("Needs a stop")).toBeTruthy();

    pass(15 * SECOND);
    expect(text()).toContain(`Last update 25 seconds ago. ${OUT_OF_DATE}`);
  });

  it("goes back to normal on the next fuel message", () => {
    const store = setup();
    feed(store, sent(0));
    pass(30 * SECOND);
    expect(isDimmed()).toBe(true);

    feed(store, sent(1));
    expect(text()).not.toContain("Last update");
    expect(text()).not.toContain(OUT_OF_DATE);
    expect(isDimmed()).toBe(false);
  });

  it("marks an old plan at once when the page opens on one", () => {
    const store = setup();
    feed(store, sent(0, 4 * MINUTE));
    expect(text()).toContain(`Last update 4 minutes ago. ${OUT_OF_DATE}`);
    expect(isDimmed()).toBe(true);
  });

  it.each([-5, 5])(
    "tells old from flowing with a phone clock %i minutes off",
    (minutes) => {
      const serverNow = NOW - minutes * MINUTE;
      const fromServer = (seq: number, agoMs: number) => ({
        ...recommendation(seq, lapRace()),
        sentAt: new Date(serverNow - agoMs).toISOString(),
      });

      const flowing = setup();
      act(() => flowing.dispatch({ type: "server_time", serverNow }));
      feed(flowing, fromServer(0, 0));
      expect(text()).not.toContain(OUT_OF_DATE);
      feed(flowing, fromServer(1, 0));
      expect(text()).not.toContain(OUT_OF_DATE);
      cleanup();

      const dead = setup();
      act(() => dead.dispatch({ type: "server_time", serverNow }));
      feed(dead, fromServer(0, 40 * SECOND));
      expect(text()).toContain(`Last update 40 seconds ago. ${OUT_OF_DATE}`);
    },
  );

  it.each([
    [59 * SECOND, "59 seconds", "59 segundos"],
    [MINUTE, "1 minute", "1 minuto"],
    [2 * MINUTE - 1, "1 minute", "1 minuto"],
    [2 * MINUTE, "2 minutes", "2 minutos"],
    [HOUR - 1, "59 minutes", "59 minutos"],
    [HOUR, "1 hour", "1 hora"],
    [30 * HOUR, "30 hours", "30 horas"],
  ])("words an age of %i ms in both languages", (age, english, portuguese) => {
    feed(setup(), sent(0, age));
    expect(text()).toContain(`Last update ${english} ago. ${OUT_OF_DATE}`);
    cleanup();

    const store = setup("metric", "pt-BR");
    feed(store, sent(0, age));
    expect(
      screen.getByRole("region", { name: "Combustível" }).textContent,
    ).toContain(
      `Última atualização há ${portuguese}. Os números de combustível podem estar desatualizados.`,
    );
  });

  it("tells a screen reader once, without the age", async () => {
    const store = setup();
    const region = document.querySelector("[aria-live=polite]");
    if (region === null) {
      throw new Error("the card has no live region before the plan is old");
    }
    const heard: (string | null)[] = [];
    const observer = new MutationObserver(() => {
      heard.push(region.textContent);
    });
    observer.observe(region, {
      childList: true,
      characterData: true,
      subtree: true,
    });
    feed(store, sent(0));
    for (let second = 0; second < 90; second += 1) {
      pass(SECOND);
      await Promise.resolve();
    }
    observer.disconnect();
    expect(text()).toContain("Last update 1 minute ago.");
    expect(heard).toEqual([OUT_OF_DATE]);
  });

  it("covers fuel on board before there are enough laps", () => {
    const store = setup();
    feed(store, sent(0, 0, lapRace({ fuelPerLap: null })));
    pass(12 * SECOND);
    expect(text()).toContain("Not enough laps yet for a fuel plan.");
    expect(text()).toContain(`Last update 12 seconds ago. ${OUT_OF_DATE}`);
    expect(isDimmed()).toBe(true);
  });

  it("says nothing about age when there is no plan to be old", () => {
    const store = setup();
    act(() => store.dispatch({ type: "opened" }));
    pass(MINUTE);
    expect(text()).toBe("FuelNo fuel plan on this stream yet.");
    expect(vi.getTimerCount()).toBe(0);

    // The wait before the first plan doesn't count towards its age.
    feed(store, sent(0));
    pass(9 * SECOND);
    expect(text()).not.toContain(OUT_OF_DATE);
    pass(SECOND);
    expect(text()).toContain("Last update 10 seconds ago.");
  });

  it.each(["session_ended", "share_revoked", "share_expired"] as const)(
    "leaves the card as it was after %s",
    (reason) => {
      const store = setup();
      feed(store, sent(0));
      pass(20 * SECOND);
      expect(isDimmed()).toBe(true);
      act(() => store.dispatch({ type: "ended", reason }));
      expect(text()).not.toContain(OUT_OF_DATE);
      expect(isDimmed()).toBe(false);
      expect(card().getByText("73 L")).toBeTruthy();
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it("re-renders alone, once a second, and stops with the card", () => {
    const onPage = vi.fn();
    const onCard = vi.fn();
    const store = createLiveStore(SESSION);
    const view = render(
      <NextIntlClientProvider locale="en" messages={en} timeZone="UTC">
        <LiveStoreProvider store={store}>
          <Page onPage={onPage} onCard={onCard} />
        </LiveStoreProvider>
      </NextIntlClientProvider>,
    );
    feed(store, sent(0));
    onPage.mockClear();
    onCard.mockClear();

    // Fresh: one timer, for the moment it goes old, and nothing to draw.
    expect(vi.getTimerCount()).toBe(1);
    const setTimer = vi.spyOn(globalThis, "setTimeout");
    pass(9 * SECOND);
    expect(setTimer).not.toHaveBeenCalled();
    setTimer.mockRestore();
    expect(onCard).not.toHaveBeenCalled();

    // From 10 to 15 seconds old, one draw each.
    for (let second = 0; second < 6; second += 1) {
      pass(SECOND);
    }
    expect(onCard).toHaveBeenCalledTimes(6);
    expect(onPage).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(1);

    view.unmount();
    expect(vi.getTimerCount()).toBe(0);
  });
});

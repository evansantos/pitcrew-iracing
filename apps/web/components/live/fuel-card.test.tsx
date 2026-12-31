// @vitest-environment jsdom
import { type FuelPlan, type FuelStrategyInput, planFuel } from "@pitcrew/core";
import type { StrategyMessage } from "@pitcrew/protocol";
import { act, cleanup, render, screen, within } from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import { Profiler } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FuelCard } from "@/components/live/fuel-card";
import { type LiveSocket, startLiveConnection } from "@/lib/live/connection";
import { LiveStoreProvider, useLive } from "@/lib/live/provider";
import { createLiveStore, type LiveStore } from "@/lib/live/store";
import { live, SESSION } from "@/lib/live/test-fixtures";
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
    // 20 / 3 is 6.667 laps, and the card must not promise the last 0.033.
    expect(fuel.getByText("6.6")).toBeTruthy();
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

    // 73 L / 3.785411784 is 19.2845 gal, and less than that is too little.
    expect(plan.fuelToAddLiters).toBeCloseTo(73, 9);
    expect(card().getByText("19.29 gal")).toBeTruthy();
    expect(card().queryByText("73 L")).toBeNull();
  });

  it("says there is no plan before a strategy message arrives", () => {
    setup();
    expect(card().getByText("No fuel plan on this stream yet.")).toBeTruthy();
  });
});

describe("FuelCard amounts", () => {
  type Estimated = Extract<
    StrategyMessage["payload"]["fuel"],
    { status: "estimated" }
  >;

  function estimated(fuel: Partial<Estimated>): StrategyMessage {
    const base = live("strategy.recommendation", 1);
    return {
      ...base,
      payload: {
        ...base.payload,
        fuel: {
          status: "estimated",
          litersRemaining: 40,
          litersPerLap: 2.5,
          litersToAdd: 10,
          lapsUntilEmpty: 16,
          canFinish: false,
          ...fuel,
        },
      },
    };
  }

  function shownFor(label: string) {
    return card().getByText(label).nextElementSibling?.textContent;
  }

  it.each([
    // 10.4 L is 2.7474 gal.
    [10.4, "imperial", "2.75 gal"],
    [10.4, "metric", "10.4 L"],
    [10.41, "metric", "10.5 L"],
    // Adding and taking away floats leaves dust that is not fuel.
    [73.00000000000001, "metric", "73 L"],
    [0.04, "metric", "0.1 L"],
    [0.04, "imperial", "0.02 gal"],
    [1e-9, "metric", "0.1 L"],
  ] as const)("asks for %f L in %s as %s", (liters, units, shown) => {
    feed(setup(units), estimated({ litersToAdd: liters }));
    expect(shownFor("Total fuel to add")).toBe(shown);
    expect(shownFor("Can finish")).toBe("Needs a stop");
  });

  it("asks for nothing when the car can finish", () => {
    feed(setup(), estimated({ litersToAdd: 1e-12, canFinish: true }));
    expect(shownFor("Total fuel to add")).toBe("0 L");
  });

  it.each([
    [12.49, "12.4"],
    [0.99, "0.9"],
    [12.399999999999999, "12.4"],
  ])("shows %f laps of fuel as %s", (laps, shown) => {
    feed(setup(), estimated({ lapsUntilEmpty: laps }));
    expect(shownFor("Laps of fuel")).toBe(shown);
  });

  it("gives the reserve as a target, never rounded up", () => {
    // The part to add is smaller than the reserve, so it can't include it.
    feed(setup(), estimated({ litersToAdd: 0.6, reserveLiters: 1.25 }));
    expect(
      card().getByText("The plan aims to finish with 1.2 L in the tank."),
    ).toBeTruthy();
    expect(card().queryByText(/includes|keeps/)).toBeNull();
    cleanup();

    feed(
      setup("imperial", "pt-BR"),
      estimated({ litersToAdd: 0, canFinish: true, reserveLiters: 1.5 }),
    );
    // 1.5 L is 0.396 gal.
    expect(
      screen.getByText("O plano busca terminar com 0,39 gal no tanque."),
    ).toBeTruthy();
    cleanup();

    feed(setup(), estimated({ reserveLiters: 0.04 }));
    expect(card().queryByText(/aims to finish/)).toBeNull();
  });

  it("says when the lap count rests on the cars ahead", () => {
    const line = /assumes steady lap times/;
    feed(
      setup(),
      estimated({
        canFinish: true,
        assumptions: ["player_laps_follow_leader_finish"],
      }),
    );
    expect(card().getByText(line)).toBeTruthy();
    // The answer itself says so too, for a driver who only glances.
    expect(shownFor("Can finish")).toBe("Estimated yes");
    cleanup();

    feed(
      setup("metric", "pt-BR"),
      estimated({
        canFinish: true,
        assumptions: ["player_laps_follow_leader_finish"],
      }),
    );
    expect(screen.getByText("Sim, estimado")).toBeTruthy();
    cleanup();

    feed(
      setup(),
      estimated({
        reachesFlag: true,
        assumptions: ["player_laps_follow_leader_finish"],
      }),
    );
    expect(shownFor("Can finish")).toBe("Estimated yes, short of the reserve");
    cleanup();

    feed(
      setup(),
      estimated({ assumptions: ["player_laps_follow_leader_finish"] }),
    );
    expect(shownFor("Can finish")).toBe("Needs a stop");
    cleanup();

    feed(setup(), estimated({ assumptions: ["reserve_kept"] }));
    expect(card().queryByText(line)).toBeNull();
    cleanup();

    // An older server sends no assumptions.
    feed(setup(), estimated({}));
    expect(card().queryByText(line)).toBeNull();
  });

  it("says how far short of the reserve a car is that reaches the flag", () => {
    const short = estimated({
      litersToAdd: 0.55,
      reserveLiters: 1.25,
      reachesFlag: true,
    });
    feed(setup(), short);
    expect(shownFor("Can finish")).toBe("Yes, short of the reserve");
    expect(shownFor("Total fuel to add")).toBe("0.6 L");
    expect(
      card().getByText(
        "The fuel reaches the flag but is 0.6 L short of the reserve.",
      ),
    ).toBeTruthy();
    cleanup();

    feed(setup("imperial", "pt-BR"), short);
    // 0.55 L is 0.1453 gal.
    expect(
      screen.getByText(
        "O combustível chega à bandeirada, mas faltam 0,15 gal para a reserva.",
      ),
    ).toBeTruthy();
  });

  it.each([
    [{ canFinish: true, reachesFlag: true }, "Yes"],
    [{ canFinish: false, reachesFlag: false }, "Needs a stop"],
    [{ canFinish: false }, "Needs a stop"],
  ])("doesn't call %j short of the reserve", (fuel, shown) => {
    feed(setup(), estimated({ reserveLiters: 1.25, ...fuel }));
    expect(shownFor("Can finish")).toBe(shown);
    expect(card().queryByText(/short of the reserve/)).toBeNull();
  });

  it("says to save fuel on a last lap without the reserve, and asks for no stop", () => {
    const last = estimated({
      litersToAdd: 0,
      canFinish: true,
      reachesFlag: true,
      reserveLiters: 0,
      reserveShortLiters: 0.92,
      lastLapShortOfReserve: true,
    });
    feed(setup(), last);
    expect(shownFor("Can finish")).toBe("Yes, short of the reserve");
    expect(shownFor("Total fuel to add")).toBe("0 L");
    expect(
      card().getByText(
        "Last lap: the fuel should reach the flag, but 1 L of the reserve is missing. Save fuel.",
      ),
    ).toBeTruthy();
    cleanup();

    feed(setup("imperial", "pt-BR"), last);
    // 0.92 L is 0.243 gal.
    expect(
      screen.getByText(
        "Última volta: o combustível deve chegar à bandeirada, mas faltam 0,25 gal da reserva. Economize combustível.",
      ),
    ).toBeTruthy();
    cleanup();

    feed(setup(), estimated({ canFinish: true, lastLapShortOfReserve: false }));
    expect(card().queryByText(/Last lap/)).toBeNull();
  });

  it("warns only when the tank may not last to the pits", () => {
    feed(setup(), estimated({ dryBeforeNextPit: true }));
    expect(card().getByRole("alert").textContent).toBe(
      "The tank may not last until the car can reach the pits. Save fuel.",
    );
    cleanup();

    feed(setup("metric", "pt-BR"), estimated({ dryBeforeNextPit: true }));
    expect(screen.getByRole("alert").textContent).toBe(
      "O tanque pode não durar até o carro chegar aos boxes. Economize combustível.",
    );
    cleanup();

    feed(setup(), estimated({ dryBeforeNextPit: false }));
    expect(card().queryByRole("alert")).toBeNull();
  });

  it("adds no reserve or warning for a server that sends neither", () => {
    feed(setup(), estimated({}));
    expect(card().queryByText(/reserve/)).toBeNull();
    expect(card().queryByRole("alert")).toBeNull();
    expect(shownFor("Total fuel to add")).toBe("10 L");
  });
});

describe("FuelCard without a plan", () => {
  type Missing = Extract<
    StrategyMessage["payload"]["fuel"],
    { status: "insufficient_data" }
  >;

  function missing(fuel: Partial<Missing>): StrategyMessage {
    const base = live("strategy.recommendation", 1);
    return {
      ...base,
      sentAt: new Date().toISOString(),
      payload: {
        ...base.payload,
        fuel: {
          status: "insufficient_data",
          litersRemaining: 30,
          litersPerLap: null,
          ...fuel,
        },
      },
    };
  }

  const FEW_LAPS = "Not enough laps yet for a fuel plan.";

  it.each([
    [["no_fuel_per_lap"], [FEW_LAPS]],
    [["too_few_sample_laps"], [FEW_LAPS]],
    [
      ["clock_not_started"],
      ["The session clock hasn't started yet, so there is no fuel plan."],
    ],
    [
      ["unlimited_time", "no_race_distance"],
      [
        "This session has no known race distance, so there is no fuel plan to the finish.",
      ],
    ],
    [
      ["leader_unknown", "unknown_lap_time", "no_fuel_per_lap"],
      ["Waiting for lap times to work out how many laps are left.", FEW_LAPS],
    ],
    [
      ["stale_fuel_per_lap"],
      ["No clean lap lately, so the fuel use is too old for a plan."],
    ],
    [
      ["tank_below_one_lap"],
      ["The tank holds less than one lap of fuel, so there is no fuel plan."],
    ],
    [
      ["no_tank_size"],
      ["The car's tank size isn't known yet, so there is no fuel plan."],
    ],
    [
      ["invalid_input"],
      ["The car sent fuel data that doesn't add up, so there is no fuel plan."],
    ],
    [[], [FEW_LAPS]],
  ] as [Missing["reasons"], string[]][])(
    "explains %j once",
    (reasons, sentences) => {
      feed(setup(), missing({ reasons }));
      const region = screen.getByRole("region", { name: "Fuel" });
      expect(region.textContent).toBe(`FuelOn board30 L${sentences.join("")}`);
    },
  );

  it.each([
    ["this_stint", "Fuel use is from this stint."],
    ["last_stint", "Fuel use is from the last stint."],
  ] as const)("shows fuel use known from %s", (source, sentence) => {
    feed(
      setup(),
      missing({
        reasons: ["too_few_sample_laps"],
        known: { litersPerLap: 2.5, lapsUntilEmpty: 11.96, source },
      }),
    );
    expect(card().getByText("2.5 L")).toBeTruthy();
    expect(card().getByText("11.9")).toBeTruthy();
    expect(card().getByText(sentence)).toBeTruthy();
    expect(card().getByText(FEW_LAPS)).toBeTruthy();
    expect(card().queryByText("Total fuel to add")).toBeNull();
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
      const time = {
        type: "server_time",
        serverTime: serverNow,
        askedAt: NOW,
      } as const;
      act(() => flowing.dispatch(time));
      feed(flowing, fromServer(0, 0));
      expect(text()).not.toContain(OUT_OF_DATE);
      feed(flowing, fromServer(1, 0));
      expect(text()).not.toContain(OUT_OF_DATE);
      cleanup();

      const dead = setup();
      act(() => dead.dispatch(time));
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
    "keeps the numbers dimmed, without an age, after %s",
    (reason) => {
      const store = setup();
      feed(store, sent(0));
      pass(20 * SECOND);
      expect(isDimmed()).toBe(true);
      act(() => store.dispatch({ type: "ended", reason }));
      expect(text()).not.toContain(OUT_OF_DATE);
      expect(isDimmed()).toBe(true);
      expect(card().getByText("73 L")).toBeTruthy();
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it.each(["old", "ended"])(
    "doesn't raise an alarm from a plan that is %s",
    (how) => {
      const store = setup();
      const plan = sent(0);
      feed(store, {
        ...plan,
        payload: {
          ...plan.payload,
          fuel: { ...plan.payload.fuel, dryBeforeNextPit: true },
        },
      } as StrategyMessage);
      const warning = card().getByRole("alert");
      expect(warning.className).toContain("text-destructive");
      if (how === "old") {
        pass(10 * SECOND);
      } else {
        act(() => store.dispatch({ type: "ended", reason: "session_ended" }));
      }
      expect(card().queryByRole("alert")).toBeNull();
      expect(warning.textContent).toMatch(/may not last/);
      expect(warning.className).toContain("text-muted-foreground");
      expect(warning.className).not.toContain("destructive");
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

  it("looks again when the page is seen again, until the card is gone", () => {
    const store = setup();
    feed(store, sent(0));
    // The device sleeps: the clock moves on and the timers don't.
    vi.setSystemTime(NOW + 25 * SECOND);
    expect(text()).not.toContain(OUT_OF_DATE);
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(text()).toContain(`Last update 25 seconds ago. ${OUT_OF_DATE}`);
    expect(vi.getTimerCount()).toBe(1);

    cleanup();
    document.dispatchEvent(new Event("visibilitychange"));
    expect(vi.getTimerCount()).toBe(0);
  });

  /**
   * The card on a real connection. The server's clock is `serverAhead` ahead
   * of the viewer's, which is the fake one. A ticket takes `up` to reach the
   * server and `down` to come back.
   */
  async function watch(serverAhead: number, up: number, down: number) {
    const ticket = { up, down };
    let socket: LiveSocket | null = null;
    let seq = 0;
    const store = setup();
    const pause = async (ms: number) => {
      if (ms > 0) {
        await new Promise<void>((resolve) => setTimeout(resolve, ms));
      }
    };
    startLiveConnection({
      wsUrl: "wss://api.pit.example",
      dispatch: store.dispatch,
      random: () => 1,
      getTicket: async () => {
        await pause(ticket.up);
        const made = Date.now() + serverAhead;
        await pause(ticket.down);
        return {
          ticket: "plt_ticket",
          expiresAt: new Date(made + 30 * SECOND).toISOString(),
        };
      },
      createSocket: () => {
        seq = 0;
        socket = {
          onopen: null,
          onmessage: null,
          onclose: null,
          onerror: null,
          close: () => {},
        };
        return socket;
      },
    });
    const wait = (ms: number) =>
      act(async () => {
        await vi.advanceTimersByTimeAsync(ms);
      });
    await wait(up + down);
    return {
      ticket,
      wait,
      open: () => act(() => socket?.onopen?.()),
      drop: () => act(() => socket?.onclose?.({ code: 1006, reason: "" })),
      /** Delivers now the plan that left the server when the viewer's clock said `at`. */
      plan: (at = Date.now()) =>
        act(() => {
          const sentAt = new Date(at + serverAhead).toISOString();
          const message = { ...recommendation(seq, lapRace()), sentAt };
          seq += 1;
          socket?.onmessage?.({ data: JSON.stringify(message) });
        }),
    };
  }

  /** The age on the card in seconds, or null while the plan isn't marked. */
  function shownAge() {
    const age = /Last update (\d+) (second|minute)s? ago/.exec(text() ?? "");
    return age === null
      ? null
      : Number(age[1]) * (age[2] === "minute" ? 60 : 1);
  }

  const CLOCKS = [
    ["right", 0],
    ["5 minutes fast", -5 * MINUTE],
    ["5 minutes slow", 5 * MINUTE],
    ["3 hours fast", -3 * HOUR],
    ["3 hours slow", 3 * HOUR],
  ] as const;

  it.each([
    [0, 8],
    [4, 4],
    [7, 1],
  ])(
    "marks a dead plan at once after a ticket of %i + %i seconds",
    async (up, down) => {
      const viewer = await watch(HOUR, up * SECOND, down * SECOND);
      viewer.open();
      viewer.plan(Date.now() - 15 * SECOND);
      expect(text()).toContain(OUT_OF_DATE);
      expect(shownAge()).toBeGreaterThanOrEqual(15);
      expect(shownAge()).toBeLessThanOrEqual(15 + up + down);
    },
  );

  it("never makes a dead plan newer when the viewer reconnects", async () => {
    // The first ticket is slow on its way out, so the age starts 9 too high.
    const viewer = await watch(HOUR, 9 * SECOND, 0);
    const at = Date.now() - 3 * SECOND;
    viewer.open();
    viewer.plan(at);
    let last = shownAge() ?? 0;
    expect(last).toBe(12);
    const check = () => {
      const age = shownAge();
      expect(age).toBeGreaterThanOrEqual(last);
      expect(age).toBeGreaterThanOrEqual(
        Math.floor((Date.now() - at) / SECOND),
      );
      last = age ?? 0;
    };
    for (const [up, down] of [
      [0, 0],
      [0, 20],
      [5, 15],
    ] as const) {
      viewer.ticket.up = up * SECOND;
      viewer.ticket.down = down * SECOND;
      viewer.drop();
      for (let second = 0; second <= up + down; second += 1) {
        await viewer.wait(SECOND);
        check();
      }
      viewer.open();
      viewer.plan(at);
      check();
    }
    expect(last).toBeLessThan(60);
  });

  it.each(CLOCKS)(
    "clears the notice while plans flow, with a clock that is %s",
    async (_, serverAhead) => {
      const viewer = await watch(serverAhead, 0, 12 * SECOND);
      viewer.open();
      viewer.plan(Date.now() - 15 * SECOND);
      expect(shownAge()).toBe(15);

      const flow = async () => {
        for (let second = 0; second < 30; second += 1) {
          viewer.plan();
          expect(text()).not.toContain(OUT_OF_DATE);
          await viewer.wait(SECOND);
          expect(text()).not.toContain(OUT_OF_DATE);
        }
      };
      await flow();

      // A ticket this slow on its way out makes even a new plan look old, but
      // only the first.
      viewer.drop();
      viewer.ticket.up = 12 * SECOND;
      await viewer.wait(25 * SECOND);
      viewer.open();
      viewer.plan();
      await flow();
    },
  );

  it.each(CLOCKS)(
    "dates plans that waited in a frozen page, with a clock that is %s",
    async (_, serverAhead) => {
      const viewer = await watch(serverAhead, 0, 8 * SECOND);
      viewer.open();
      viewer.plan();
      viewer.plan();

      // The page freezes for a minute, and the relay dies 27 seconds before
      // the end. Everything it sent till then arrives at once.
      const frozenAt = Date.now();
      vi.setSystemTime(frozenAt + MINUTE);
      for (let second = 1; second <= 33; second += 1) {
        viewer.plan(frozenAt + second * SECOND);
      }
      expect(shownAge()).toBe(27);
      viewer.plan();
      expect(shownAge()).toBeNull();

      // This time the relay streams on.
      const againAt = Date.now();
      vi.setSystemTime(againAt + MINUTE);
      for (let second = 1; second <= 60; second += 1) {
        viewer.plan(againAt + second * SECOND);
      }
      expect(shownAge()).toBeNull();
    },
  );
});

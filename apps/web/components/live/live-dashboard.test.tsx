// @vitest-environment jsdom
import type { UnitSystem } from "@pitcrew/core";
import { act, cleanup, render, screen, within } from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import { Profiler } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LiveStoreProvider } from "@/lib/live/provider";
import {
  createLiveStore,
  type LiveAction,
  type LiveStore,
} from "@/lib/live/store";
import { live, SESSION, snapshotWith } from "@/lib/live/test-fixtures";
import en from "@/messages/en.json";
import { DamageIndicator } from "./damage-indicator";
import { LapTimes } from "./lap-times";
import { LiveDashboard, LiveStatusBanner } from "./live-dashboard";
import { LiveGauges } from "./live-gauges";

beforeEach(() => {
  // jsdom has no canvas. The gauge draws nothing and the DOM still renders.
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function setup(ui: React.ReactNode) {
  const store = createLiveStore(SESSION);
  const view = render(
    <NextIntlClientProvider locale="en" messages={en} timeZone="UTC">
      <LiveStoreProvider store={store}>{ui}</LiveStoreProvider>
    </NextIntlClientProvider>,
  );
  return { store, view };
}

function feed(
  store: LiveStore,
  ...messages: Parameters<LiveStore["dispatch"]>[0][]
) {
  act(() => {
    for (const action of messages) {
      store.dispatch(action);
    }
  });
}

function connect(store: LiveStore) {
  feed(
    store,
    { type: "connecting", reconnect: false },
    { type: "opened" },
    { type: "message", message: live("session.info", 0) },
    { type: "message", message: live("domain.snapshot", 1) },
  );
}

function dashboard(units: UnitSystem = "metric") {
  return <LiveDashboard units={units} />;
}

describe("LiveDashboard", () => {
  it("says it is connecting, then waits for the relay", () => {
    const { store } = setup(dashboard());
    feed(store, { type: "connecting", reconnect: false });
    expect(
      screen.getByText(/Connecting to your session/).getAttribute("role"),
    ).toBe("status");
    feed(store, { type: "opened" });
    expect(screen.getByText(/Waiting for data/).getAttribute("role")).toBe(
      "status",
    );
  });

  it("renders the canonical snapshot in metric", () => {
    const { store } = setup(dashboard());
    connect(store);

    expect(
      screen
        .getByRole("meter", { name: "Speed" })
        .getAttribute("aria-valuetext"),
    ).toBe("225 km/h");
    expect(
      screen.getByRole("meter", { name: "RPM" }).getAttribute("aria-valuetext"),
    ).toBe("6,400 rpm");
    expect(
      screen.getByRole("status", { name: "Gear 4" }).textContent,
    ).toContain("4");
    expect(
      screen.getByRole("meter", { name: "Throttle" }).getAttribute("value"),
    ).toBe("80");

    const laps = within(screen.getByRole("region", { name: "Lap times" }));
    expect(laps.getByText("P4")).toBeTruthy();
    expect(laps.getByText("P2")).toBeTruthy();
    expect(laps.getByText("1:32.400")).toBeTruthy();
    expect(laps.getByText("--:--.---")).toBeTruthy();
    expect(
      laps
        .getByRole("progressbar", { name: "Lap progress" })
        .getAttribute("aria-valuenow"),
    ).toBe("42");

    const session = within(screen.getByRole("region", { name: "Session" }));
    expect(session.getByText("Summit Circuit · Grand Prix")).toBeTruthy();
    expect(session.getByText("Test GT3")).toBeTruthy();
    expect(session.getByText("Race · Race")).toBeTruthy();
    expect(session.getByText("17 laps")).toBeTruthy();
    expect(session.getByText("32.5 °C")).toBeTruthy();

    // No damage reported, so no damage panel and nothing in the status line.
    expect(screen.queryByRole("region", { name: "Damage" })).toBeNull();
    expect(screen.queryByText(/Connecting|Waiting/)).toBeNull();
  });

  it("says why the dials are blank until a snapshot arrives", () => {
    const { store } = setup(dashboard());
    const note = /stay blank until that data arrives/;
    feed(
      store,
      { type: "opened" },
      { type: "message", message: live("session.info", 0) },
    );
    expect(screen.queryByText(note)).toBeNull();
    feed(store, {
      type: "message",
      message: live("strategy.recommendation", 1),
    });
    expect(screen.getByText(note)).toBeTruthy();
    feed(store, { type: "message", message: live("domain.snapshot", 2) });
    expect(screen.queryByText(note)).toBeNull();
    expect(
      screen
        .getByRole("meter", { name: "Speed" })
        .getAttribute("aria-valuetext"),
    ).toBe("225 km/h");
  });

  it("converts to imperial units", () => {
    const { store } = setup(dashboard("imperial"));
    connect(store);
    expect(
      screen
        .getByRole("meter", { name: "Speed" })
        .getAttribute("aria-valuetext"),
    ).toBe("140 mph");
    expect(screen.getByText("90.5 °F")).toBeTruthy();
  });

  it("tells a viewer why the stream stopped", () => {
    const { store } = setup(dashboard());
    connect(store);
    feed(store, { type: "ended", reason: "share_revoked" });
    expect(screen.getByRole("alert").textContent).toContain(
      "The owner stopped sharing this session.",
    );
  });
});

describe("LiveStatusBanner", () => {
  const plan = live("strategy.recommendation", 1);
  const notEnoughLaps: typeof plan = {
    ...plan,
    payload: {
      ...plan.payload,
      fuel: {
        status: "insufficient_data",
        litersRemaining: 39.5,
        litersPerLap: null,
      },
    },
  };

  /** A connected relay that has sent session info and nothing about the car. */
  function relayConnected() {
    const { store } = setup(<LiveStatusBanner />);
    feed(
      store,
      { type: "connecting", reconnect: false },
      { type: "opened" },
      { type: "message", message: live("session.info", 0) },
    );
    return store;
  }

  it("still waits when only session info has arrived", () => {
    relayConnected();
    expect(screen.getByRole("status").textContent).toBe(
      "Connected. Waiting for data from the relay…",
    );
  });

  it.each([
    ["a fuel plan", plan],
    ["a fuel plan without enough data yet", notEnoughLaps],
    ["a snapshot", live("domain.snapshot", 1)],
  ])("goes quiet once %s arrives", (_, message) => {
    const store = relayConnected();
    feed(store, { type: "message", message });
    expect(screen.getByRole("status").textContent).toBe("");
  });

  it("still says when a view with only a fuel plan drops or ends", () => {
    const store = relayConnected();
    const steps: [LiveAction, string][] = [
      [{ type: "message", message: plan }, ""],
      [
        { type: "connecting", reconnect: true },
        "Connection lost. Reconnecting…",
      ],
      [{ type: "opened" }, ""],
    ];
    for (const [action, text] of steps) {
      feed(store, action);
      expect(screen.getByRole("status").textContent).toBe(text);
    }
    feed(store, { type: "ended", reason: "share_revoked" });
    expect(screen.getByRole("alert").textContent).toBe(
      "The owner stopped sharing this session.",
    );
  });
});

describe("LiveStatusBanner on a full session", () => {
  const FULL =
    "Too many people are watching right now. This page joins when there is room…";

  it("says so on every retry, until the viewer gets in", () => {
    const { store } = setup(<LiveStatusBanner />);
    const banner = () => screen.getByRole("status").textContent;
    feed(store, { type: "opened" }, { type: "full" });
    expect(banner()).toBe(FULL);
    feed(store, { type: "connecting", reconnect: true });
    expect(banner()).toBe(FULL);
    feed(store, { type: "opened" });
    expect(banner()).toBe("Connected. Waiting for data from the relay…");
  });

  it("gives way to the reason the view ended", () => {
    const { store } = setup(<LiveStatusBanner />);
    feed(store, { type: "full" }, { type: "ended", reason: "share_revoked" });
    expect(screen.getByRole("alert").textContent).toBe(
      "The owner stopped sharing this session.",
    );
  });
});

describe("LiveGauges", () => {
  it("does not re-render when only the fuel changes", () => {
    const renders = vi.fn();
    const { store } = setup(
      <Profiler id="gauges" onRender={renders}>
        <LiveGauges units="metric" redlineRpm={9000} />
      </Profiler>,
    );
    connect(store);
    renders.mockClear();

    feed(store, {
      type: "message",
      message: snapshotWith(2, { fuelLiters: 40.9, fuelPct: 0.54 }),
    });
    expect(store.getState().snapshot?.player.fuelLiters).toBe(40.9);
    expect(renders).not.toHaveBeenCalled();

    feed(store, { type: "message", message: snapshotWith(3, { rpm: 8700 }) });
    expect(renders).toHaveBeenCalled();
    expect(screen.getByRole("status", { name: "Gear 4" }).className).toContain(
      "border-destructive",
    );
  });

  it("does not re-render for RPM noise under 10 rpm", () => {
    const renders = vi.fn();
    const { store } = setup(
      <Profiler id="gauges" onRender={renders}>
        <LiveGauges units="metric" redlineRpm={9000} />
      </Profiler>,
    );
    connect(store);
    renders.mockClear();
    feed(store, { type: "message", message: snapshotWith(2, { rpm: 6402 }) });
    expect(renders).not.toHaveBeenCalled();
  });

  it("shows neutral and reverse", () => {
    const { store } = setup(<LiveGauges units="metric" redlineRpm={9000} />);
    connect(store);
    feed(store, { type: "message", message: snapshotWith(2, { gear: 0 }) });
    expect(screen.getByRole("status", { name: "Gear N" })).toBeTruthy();
    feed(store, { type: "message", message: snapshotWith(3, { gear: -1 }) });
    expect(screen.getByRole("status", { name: "Gear R" })).toBeTruthy();
  });
});

describe("LapTimes", () => {
  it("marks a personal best and shows the delta otherwise", () => {
    const { store } = setup(<LapTimes />);
    connect(store);
    feed(store, {
      type: "message",
      message: snapshotWith(2, { lastLapSeconds: 92.4, bestLapSeconds: 92.4 }),
    });
    expect(screen.getByTitle("Personal best").textContent).toContain("PB");

    feed(store, {
      type: "message",
      message: snapshotWith(3, { lastLapSeconds: 92.9, bestLapSeconds: 92.4 }),
    });
    expect(screen.queryByTitle("Personal best")).toBeNull();
    expect(screen.getByText("+0.500")).toBeTruthy();
    expect(screen.getByText("Delta to best").className).toContain("sr-only");
  });
});

describe("DamageIndicator", () => {
  function withDamage(
    seq: number,
    damage: { lf: number; rf: number; lr: number; rr: number },
  ) {
    const message = live("domain.snapshot", seq);
    return { ...message, payload: { ...message.payload, damage } };
  }

  it("stays hidden below 10% and appears with each corner's level", () => {
    const { store } = setup(<DamageIndicator />);
    connect(store);
    feed(store, {
      type: "message",
      message: withDamage(2, { lf: 0.05, rf: 0, lr: 0, rr: 0.09 }),
    });
    expect(screen.queryByRole("region", { name: "Damage" })).toBeNull();

    feed(store, {
      type: "message",
      message: withDamage(3, { lf: 0.3, rf: 0, lr: 0, rr: 0.12 }),
    });
    const panel = within(screen.getByRole("region", { name: "Damage" }));
    expect(panel.getByRole("status").textContent).toContain("Damage reported");
    expect(panel.getByText("Left front")).toBeTruthy();
    expect(panel.getByText(/Moderate · 30%/)).toBeTruthy();
    expect(panel.getByText(/Minor · 12%/)).toBeTruthy();

    feed(store, {
      type: "message",
      message: withDamage(4, { lf: 0.8, rf: 0, lr: 0, rr: 0 }),
    });
    expect(panel.getByRole("status").textContent).toContain("Heavy damage");
  });
});

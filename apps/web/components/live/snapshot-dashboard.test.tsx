// @vitest-environment jsdom
import {
  domainSnapshot,
  nextSnapshotTires,
  snapshotRoster,
} from "@pitcrew/core";
import { parseWireMessage } from "@pitcrew/protocol";
import { cleanup, render, screen, within } from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { LiveStoreProvider } from "@/lib/live/provider";
import { createLiveStore } from "@/lib/live/store";
import { live, SESSION } from "@/lib/live/test-fixtures";
import en from "@/messages/en.json";
import { LiveDashboard } from "./live-dashboard";

beforeEach(() => {
  // jsdom has no canvas.
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

it("fills the dashboard and the map from one raw frame and session info (EVA-16)", () => {
  const info = live("session.info", 0);
  const frame = live("relay.raw_frame", 0).payload;
  const sent = parseWireMessage({
    ...live("domain.snapshot", 1),
    payload: {
      ...domainSnapshot(
        frame,
        snapshotRoster(info.payload),
        nextSnapshotTires(null, frame),
      ),
      session: { timeRemainSeconds: null, lapsRemaining: 17 },
    },
  });
  if (!sent.ok) {
    throw new Error("the snapshot does not match the wire contract");
  }
  const store = createLiveStore(SESSION);
  store.dispatch({ type: "opened" });
  store.dispatch({ type: "message", message: info });
  store.dispatch({ type: "message", message: sent.message });
  render(
    <NextIntlClientProvider locale="en" messages={en} timeZone="UTC">
      <LiveStoreProvider store={store}>
        <LiveDashboard units="metric" />
      </LiveStoreProvider>
    </NextIntlClientProvider>,
  );

  const meter = (name: string) =>
    screen.getByRole("meter", { name }).getAttribute("aria-valuetext");
  // 62.4 m/s * 3.6 = 224.6 km/h.
  expect(meter("Speed")).toBe("225 km/h");
  expect(meter("RPM")).toBe("6,400 rpm");
  expect(screen.getByRole("status", { name: "Gear 4" })).toBeTruthy();

  const laps = within(screen.getByRole("region", { name: "Lap times" }));
  expect(laps.getByText("P4")).toBeTruthy();
  expect(laps.getByText("1:32.400")).toBeTruthy();
  expect(laps.getByText("1:31.100")).toBeTruthy();

  const session = within(screen.getByRole("region", { name: "Session" }));
  expect(session.getByText("17 laps")).toBeTruthy();
  expect(session.getByText("32.5 °C")).toBeTruthy();
  expect(session.getByText("22.1 °C")).toBeTruthy();

  expect(screen.queryByText(en.trackMap.waiting)).toBeNull();
  // Car 1 has no consent, so its place and number stand in for a name.
  expect(screen.getByText(/P5 #12/)).toBeTruthy();
});

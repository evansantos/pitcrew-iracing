// @vitest-environment jsdom
import { act, cleanup, render, screen } from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LiveStoreProvider } from "@/lib/live/provider";
import { createLiveStore, type LiveStore } from "@/lib/live/store";
import { live, SESSION } from "@/lib/live/test-fixtures";
import en from "@/messages/en.json";
import { TrackMap } from "./track-map";

beforeEach(() => {
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function setup() {
  const store = createLiveStore(SESSION);
  render(
    <NextIntlClientProvider locale="en" messages={en} timeZone="UTC">
      <LiveStoreProvider store={store}>
        <TrackMap />
      </LiveStoreProvider>
    </NextIntlClientProvider>,
  );
  return store;
}

function feed(store: LiveStore, message: ReturnType<typeof live>) {
  act(() => {
    store.dispatch({ type: "message", message });
  });
}

describe("TrackMap", () => {
  it("waits until a snapshot carries lap distance", () => {
    setup();
    expect(
      screen.getByText("No track positions on this stream yet.").textContent,
    ).toBeTruthy();
  });

  it("draws from lap-distance percentage once a snapshot arrives", () => {
    const store = setup();
    feed(store, live("session.info", 0));
    feed(store, live("domain.snapshot", 1));
    const map = screen.getByRole("region", { name: "Track map" });
    expect(map.querySelector("canvas")).toBeTruthy();
    expect(
      screen.queryByText("No track positions on this stream yet."),
    ).toBeNull();
    expect(map.textContent).toContain("2 cars");
  });

  it("labels other cars without their names unless they consented", () => {
    const store = setup();
    const snapshot = live("domain.snapshot", 1);
    snapshot.payload = {
      ...snapshot.payload,
      opponents: [
        {
          carIdx: 7,
          carNumber: "11",
          position: 3,
          lapDistPct: 0.2,
          consent: false,
          displayName: null,
        },
        {
          carIdx: 8,
          carNumber: "22",
          position: 2,
          lapDistPct: 0.4,
          consent: true,
          displayName: "Bea",
        },
      ],
    };
    feed(store, live("session.info", 0));
    feed(store, snapshot);
    const map = screen.getByRole("region", { name: "Track map" });
    expect(map.textContent).toContain("P3 #11");
    expect(map.textContent).toContain("Bea");
    expect(map.textContent).not.toContain("Secret");
  });
});

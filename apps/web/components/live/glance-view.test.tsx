// @vitest-environment jsdom
import { act, cleanup, render, screen } from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import { afterEach, describe, expect, it } from "vitest";
import { GlanceView } from "@/components/live/glance-view";
import { LiveStoreProvider } from "@/lib/live/provider";
import { createLiveStore, type LiveStore } from "@/lib/live/store";
import { live } from "@/lib/live/test-fixtures";
import en from "@/messages/en.json";

afterEach(() => {
  cleanup();
});

const BOUND = "session-a";

function setup(sessionId: string | null = BOUND) {
  const store = createLiveStore(sessionId);
  render(
    <NextIntlClientProvider locale="en" messages={en} timeZone="UTC">
      <LiveStoreProvider store={store}>
        <GlanceView units="metric" readOnly />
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

describe("GlanceView", () => {
  it("stays on the selected session when another racer's message arrives", () => {
    const store = setup();
    feed(store, live("session.info", 0, { sessionId: "someone-else" }));
    expect(screen.queryByRole("heading", { name: "PitCrew Dev" })).toBeNull();
    expect(
      screen
        .getByRole("region", { name: "Glance" })
        .getAttribute("data-session"),
    ).toBe(BOUND);

    feed(store, live("session.info", 1, { sessionId: BOUND }));
    expect(screen.getByRole("heading", { name: "PitCrew Dev" })).toBeTruthy();
    expect(
      screen
        .getByRole("region", { name: "Glance" })
        .getAttribute("data-session"),
    ).toBe(BOUND);
  });

  it("anonymizes other drivers unless they consented", () => {
    const store = setup();
    const snapshot = live("domain.snapshot", 1, { sessionId: BOUND });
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
    feed(store, live("session.info", 0, { sessionId: BOUND }));
    feed(store, snapshot);
    expect(screen.getByText("P3 #11")).toBeTruthy();
    expect(screen.getByText("Bea")).toBeTruthy();
    expect(screen.queryByText("Secret Name")).toBeNull();
    expect(screen.queryByText("7")).toBeNull();
    expect(screen.queryByText("8")).toBeNull();
  });

  it("shows a clear error when a share link is refused", () => {
    const store = setup(null);
    act(() => {
      store.dispatch({ type: "ended", reason: "not_found" });
    });
    expect(screen.getByRole("alert").textContent).toMatch(/wasn't found/);
  });
});

// @vitest-environment jsdom
import { act, cleanup, render, screen } from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LiveStoreProvider } from "@/lib/live/provider";
import { createLiveStore, type LiveStore } from "@/lib/live/store";
import { live, SESSION, snapshotWith } from "@/lib/live/test-fixtures";
import en from "@/messages/en.json";
import ptBR from "@/messages/pt-BR.json";
import { TrackMap } from "./track-map";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function setup(locale: "en" | "pt-BR" = "en") {
  const store = createLiveStore(SESSION);
  render(
    <NextIntlClientProvider
      locale={locale}
      messages={locale === "en" ? en : ptBR}
      timeZone="UTC"
    >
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

function spyCanvas() {
  const carArcs: Array<{ x: number; y: number; r: number }> = [];
  const ctx = {
    clearRect: vi.fn(),
    beginPath: vi.fn(),
    arc: vi.fn((x: number, y: number, r: number) => {
      if (r === 6 || r === 8) {
        carArcs.push({ x, y, r });
      }
    }),
    stroke: vi.fn(),
    fill: vi.fn(),
    setLineDash: vi.fn(),
    moveTo: vi.fn(),
    lineTo: vi.fn(),
    fillText: vi.fn(),
    strokeStyle: "",
    fillStyle: "",
    lineWidth: 0,
    font: "",
    textAlign: "start",
    textBaseline: "alphabetic",
  };
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(
    ctx as unknown as CanvasRenderingContext2D,
  );
  return carArcs;
}

describe("TrackMap", () => {
  it("waits until a snapshot carries lap distance", () => {
    setup();
    expect(
      screen.getByText("No track positions on this stream yet.").textContent,
    ).toBeTruthy();
  });

  it("draws from lap-distance percentage once a snapshot arrives", () => {
    spyCanvas();
    const store = setup();
    feed(store, live("session.info", 0));
    feed(store, live("domain.snapshot", 1));
    const map = screen.getByRole("region", { name: "Track map" });
    expect(map.querySelector("canvas")).toBeTruthy();
    expect(
      screen.queryByText("No track positions on this stream yet."),
    ).toBeNull();
    expect(map.textContent).toContain("2 cars");
    expect(map.textContent).toMatch(/schematic/i);
    expect(map.textContent).toMatch(/not the real circuit/i);
  });

  it("counts the cars in the reader's language", () => {
    spyCanvas();
    const store = setup("pt-BR");
    feed(store, live("domain.snapshot", 1));
    expect(
      screen.getByRole("region", { name: "Mapa da pista" }).textContent,
    ).toContain("2 carros");
  });

  it("moves cars when a later snapshot changes lap distance", () => {
    const carArcs = spyCanvas();
    const store = setup();
    feed(store, live("session.info", 0));
    feed(store, live("domain.snapshot", 1));
    const first = carArcs.map(
      (arc) => `${arc.x.toFixed(2)},${arc.y.toFixed(2)}`,
    );
    expect(first.length).toBeGreaterThan(0);

    carArcs.length = 0;
    const moved = snapshotWith(2, {});
    moved.payload = {
      ...moved.payload,
      lapDistPct: 0.1,
      opponents: moved.payload.opponents.map((car) => ({
        ...car,
        lapDistPct: 0.8,
      })),
    };
    feed(store, moved);
    const second = carArcs.map(
      (arc) => `${arc.x.toFixed(2)},${arc.y.toFixed(2)}`,
    );
    expect(second.length).toBe(first.length);
    expect(second).not.toEqual(first);
  });

  it("labels other cars without their names unless they consented", () => {
    spyCanvas();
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

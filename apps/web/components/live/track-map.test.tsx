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
  const words: Array<{ text: string; color: string; x: number; y: number }> =
    [];
  const ctx = {
    clearRect: vi.fn(),
    beginPath: vi.fn(),
    closePath: vi.fn(),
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
    fillText: vi.fn((text: string, x: number, y: number) => {
      words.push({ text, color: ctx.fillStyle, x, y });
    }),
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
  return { carArcs, words };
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

  it("draws the real track once its outline arrives, with the cars on it", () => {
    const { carArcs } = spyCanvas();
    const store = setup();
    feed(store, live("session.info", 0));
    feed(store, live("domain.snapshot", 1));
    carArcs.length = 0;
    const outline = live("track.outline", 2);
    feed(store, outline);
    const map = screen.getByRole("region", { name: "Track map" });
    expect(map.textContent).toContain("Drawn from a lap this driver drove.");
    expect(map.textContent).not.toMatch(/schematic/i);

    // The player is drawn last, at 42% of the lap: 1512 m of 3600 m along the
    // fixture's sides of 900, 500, 500 and so on. That is 112 m along the
    // third, at 788 m east and 500 m north. The square of 900 m is 280 px.
    const player = carArcs.at(-1);
    expect(live("domain.snapshot", 1).payload.lapDistPct).toBe(0.42);
    expect(player?.x).toBeCloseTo(60 + (788 * 280) / 900, 0);
    expect(player?.y).toBeCloseTo(340 - (500 * 280) / 900, 0);
  });

  it("leaves out another car's label where it would cover the track", () => {
    const { words } = spyCanvas();
    const store = setup();
    feed(store, live("session.info", 0));
    // Two long straights 40 m apart: no room for a word between them, and the
    // short ends are too tight. Outside there is.
    const outline = live("track.outline", 1);
    const points = Array.from({ length: 200 }, (_, i): [number, number] =>
      i < 100 ? [i * 10, 0] : [(199 - i) * 10, 40],
    );
    outline.payload = { ...outline.payload, points };
    feed(store, outline);
    const snapshot = field(2, 0.3);
    feed(store, { ...snapshot, seq: 2 });
    const texts = words.map((word) => word.text);
    expect(texts).toEqual(expect.arrayContaining(["P1 #100", "P2 #101"]));

    // Now a third straight on each side, so there is no clear side at all.
    words.length = 0;
    const packed = Array.from({ length: 400 }, (_, i): [number, number] => {
      const row = Math.floor(i / 50);
      const along = (i % 50) * 20;
      return [row % 2 === 0 ? along : 980 - along, row * 40];
    });
    feed(store, {
      ...outline,
      seq: 3,
      payload: { ...outline.payload, points: packed },
    });
    const left = words.map((word) => word.text);
    expect(left).not.toContain("P1 #100");
    // The legend's and the car's, which stays even on the start line.
    expect(left.filter((text) => text === "You")).toHaveLength(2);
    words.length = 0;
    feed(store, {
      ...snapshot,
      seq: 4,
      payload: { ...snapshot.payload, lapDistPct: 0 },
    });
    expect(words.filter(({ text }) => text === "You")).toHaveLength(2);
  });

  it("keeps the circle while the outline is another track's", () => {
    spyCanvas();
    const store = setup();
    feed(store, live("session.info", 0));
    feed(store, live("domain.snapshot", 1));
    const outline = live("track.outline", 2);
    outline.payload = { ...outline.payload, trackId: 999 };
    feed(store, outline);
    const map = screen.getByRole("region", { name: "Track map" });
    expect(map.textContent).toMatch(/not the real circuit/i);
  });

  it("keeps the longest label on the canvas and off the legend", () => {
    const { words } = spyCanvas();
    const store = setup();
    feed(store, live("session.info", 0));
    const ring = live("track.outline", 1);
    // A square from its south-west corner, so it fills the map's corners.
    const points = Array.from({ length: 400 }, (_, i): [number, number] => {
      const along = (i % 100) * 10;
      const side = Math.floor(i / 100);
      return (
        [
          [along, 0],
          [1000, along],
          [1000 - along, 1000],
          [0, 1000 - along],
        ] as [number, number][]
      )[side] as [number, number];
    });
    ring.payload = { ...ring.payload, points };
    feed(store, ring);
    let seen = 0;
    for (let i = 0; i < 50; i += 1) {
      words.length = 0;
      const snapshot = live("domain.snapshot", 2 + i);
      snapshot.payload = {
        ...snapshot.payload,
        lapDistPct: 0.5,
        opponents: [
          {
            carIdx: 1,
            carNumber: "1",
            position: 1,
            lapDistPct: i / 50,
            consent: true,
            displayName: "Alexander Smith",
          },
        ],
      };
      feed(store, snapshot);
      const label = words.find(({ text }) => text === "Alexander");
      if (label !== undefined) {
        seen += 1;
        const half = (9 * 9 * 0.6) / 2;
        expect(label.x - half).toBeGreaterThanOrEqual(0);
        expect(label.x + half).toBeLessThanOrEqual(400);
        // The legend's words are at 365 and 382, from 10 to about 85 across.
        const onLegend = label.x - half < 85 && Math.abs(label.y - 374) < 18;
        expect(onLegend, `at ${i / 50}`).toBe(false);
      }
    }
    expect(seen).toBeGreaterThan(40);
  });

  it("goes back to the circle when the server takes the outline back", () => {
    spyCanvas();
    const store = setup();
    feed(store, live("session.info", 0));
    feed(store, live("domain.snapshot", 1));
    const outline = live("track.outline", 2);
    feed(store, outline);
    const map = screen.getByRole("region", { name: "Track map" });
    expect(map.textContent).toContain("Drawn from a lap this driver drove.");
    feed(store, {
      ...outline,
      seq: 3,
      payload: { ...outline.payload, points: null },
    });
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
    const { carArcs } = spyCanvas();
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

  /** `count` opponents, `step` of a lap apart behind the player. */
  function field(count: number, step: number) {
    const snapshot = live("domain.snapshot", 1);
    snapshot.payload = {
      ...snapshot.payload,
      lapDistPct: 0.9,
      opponents: Array.from({ length: count }, (_, i) => ({
        carIdx: i + 1,
        carNumber: String(100 + i),
        position: i + 1,
        lapDistPct: 0.9 - (i + 1) * step,
        consent: false,
        displayName: null,
      })),
    };
    return snapshot;
  }

  it.each(["rgb(10, 10, 10)", "rgb(250, 250, 250)"])(
    "writes in the page's own text color, %s",
    (color) => {
      const { words } = spyCanvas();
      vi.spyOn(window, "getComputedStyle").mockReturnValue({
        color,
      } as CSSStyleDeclaration);
      feed(setup(), field(2, 0.3));
      expect(words.map((word) => word.text).sort()).toEqual([
        "Opponents",
        "P1 #100",
        "P2 #101",
        "S/F",
        "You",
        "You",
      ]);
      expect(new Set(words.map((word) => word.color))).toEqual(
        new Set([color]),
      );
    },
  );

  it("labels only the player in a 60-car field, and draws every car", () => {
    const { words, carArcs } = spyCanvas();
    feed(setup(), field(59, 0.012));
    expect(carArcs).toHaveLength(60);
    expect(words.map((word) => word.text)).toEqual([
      "S/F",
      "You",
      "You",
      "Opponents",
    ]);
  });

  it("leaves out a label that would cover another", () => {
    const { words } = spyCanvas();
    // P1 and P2 are nose to tail, P3 is a third of a lap away.
    const snapshot = field(3, 0.3);
    const [first, second] = snapshot.payload.opponents;
    if (first === undefined || second === undefined) {
      throw new Error("no opponents");
    }
    second.lapDistPct = first.lapDistPct - 0.002;
    feed(setup(), snapshot);
    const texts = words.map((word) => word.text);
    expect(texts).toContain("P1 #100");
    expect(texts).not.toContain("P2 #101");
    expect(texts).toContain("P3 #102");
  });
});

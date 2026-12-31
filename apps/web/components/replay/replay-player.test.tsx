// @vitest-environment jsdom
import type { UnitSystem } from "@pitcrew/core";
import type { RawSdkFrame } from "@pitcrew/protocol";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { live } from "@/lib/live/test-fixtures";
import type { LoadedLap, ReplayLap } from "@/lib/replay";
import { lapLoad } from "@/lib/replay-test-fixtures";
import en from "@/messages/en.json";
import ptBR from "@/messages/pt-BR.json";
import { ReplayPlayer } from "./replay-player";

/** jsdom has no canvas, so uPlot is replaced by a recorder. */
const charts = vi.hoisted(() => {
  interface FakeChart {
    options: { series: { label?: string }[] };
    data: unknown[][];
    redraws: number;
    destroyed: boolean;
  }
  return { created: [] as FakeChart[] };
});

vi.mock("uplot", () => ({
  default: class {
    readonly record: (typeof charts.created)[number];
    width = 600;
    constructor(options: { series: { label?: string }[] }, data: unknown[][]) {
      this.record = { options, data, redraws: 0, destroyed: false };
      charts.created.push(this.record);
    }
    setData(data: unknown[][]) {
      this.record.data = data;
    }
    setSize() {}
    redraw() {
      this.record.redraws += 1;
    }
    destroy() {
      this.record.destroyed = true;
    }
  },
}));

const LAPS: ReplayLap[] = [
  { lap: 3, lapTimeSeconds: 92.5, isValid: true },
  { lap: 4, lapTimeSeconds: 93.25, isValid: false },
];

function lapFrames(lap: number): RawSdkFrame[] {
  const base = live("relay.raw_frame", 0).payload;
  return [0, 1, 2, 3, 4].map((step) => ({
    ...base,
    Lap: lap,
    SessionTime: 100 + step * 0.1,
    LapDistPct: 0.1 + step * 0.1,
    LapCurrentLapTime: 1 + step * 0.1,
    Speed: 10 * (step + 1),
    Gear: 2 + Math.min(step, 2),
    Throttle: step / 4,
    Brake: step === 0 ? 0.5 : 0,
  }));
}

let frameCallbacks: FrameRequestCallback[] = [];

beforeEach(() => {
  charts.created.length = 0;
  frameCallbacks = [];
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
    frameCallbacks.push(callback);
    return frameCallbacks.length;
  });
  vi.stubGlobal("cancelAnimationFrame", () => {});
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function runFrame(now: number) {
  const pending = frameCallbacks;
  frameCallbacks = [];
  act(() => {
    for (const callback of pending) {
      callback(now);
    }
  });
}

function playerTree(options: {
  laps?: ReplayLap[];
  units?: UnitSystem;
  loadLap: (lap: number) => Promise<LoadedLap>;
  locale?: "en" | "pt-BR";
  recordingId?: string;
}) {
  return (
    <NextIntlClientProvider
      locale={options.locale ?? "en"}
      messages={options.locale === "pt-BR" ? ptBR : en}
      timeZone="UTC"
    >
      <ReplayPlayer
        laps={options.laps ?? LAPS}
        units={options.units ?? "metric"}
        loadLap={options.loadLap}
        recordingId={options.recordingId ?? "recording"}
      />
    </NextIntlClientProvider>
  );
}

function renderPlayer(
  options: {
    laps?: ReplayLap[];
    units?: UnitSystem;
    loadLap?: (lap: number) => Promise<LoadedLap>;
    locale?: "en" | "pt-BR";
    recordingId?: string;
  } = {},
) {
  const loadLap =
    options.loadLap ??
    vi.fn(async (lap: number) => ({
      frames: lapFrames(lap),
      before: [],
      after: [],
      truncated: false,
    }));
  const view = render(playerTree({ ...options, loadLap }));
  return { ...view, loadLap };
}

function withBridgedGap(load: LoadedLap): LoadedLap {
  return {
    ...load,
    frames: load.frames.map((frame, index) =>
      index === 40 ? { ...frame, Speed: Number.NaN } : frame,
    ),
  };
}

function optionLabels(name: string): (string | null)[] {
  return within(screen.getByRole("combobox", { name }))
    .getAllByRole("option")
    .map((option) => option.textContent);
}

function readout(label: string): string {
  const term = screen.getByText(label, { selector: "dt" });
  return term.nextElementSibling?.textContent ?? "";
}

describe("ReplayPlayer", () => {
  it("says so when the recording has no completed laps", () => {
    renderPlayer({ laps: [] });
    expect(screen.getByText(en.replay.noLaps)).toBeTruthy();
    expect(charts.created).toHaveLength(0);
  });

  it("loads the first lap and shows its first frame", async () => {
    const { loadLap } = renderPlayer();
    expect(screen.getByText(en.replay.loadingLap)).toBeTruthy();
    expect(await screen.findByRole("slider")).toBeTruthy();
    expect(loadLap).toHaveBeenCalledWith(3);
    expect(readout("Speed")).toBe("36 km/h");
    expect(readout("Gear")).toBe("2");
    expect(readout("Throttle")).toBe("0%");
    expect(readout("Brake")).toBe("50%");
    expect(readout("Lap time")).toBe("0:01.000");

    const lapSelect = screen.getByRole("combobox", { name: "Lap" });
    expect(
      within(lapSelect)
        .getAllByRole("option")
        .map((option) => option.textContent),
    ).toEqual(["Lap 3 · 1:32.500", "Lap 4 · 1:33.250 · invalid"]);
  });

  it("uses the user's speed unit", async () => {
    renderPlayer({ units: "imperial" });
    await screen.findByRole("slider");
    expect(readout("Speed")).toBe("22 mph");
  });

  it("scrubs to a frame and moves the chart marker", async () => {
    renderPlayer();
    const slider = await screen.findByRole("slider");
    // The charts are created in an effect that can run after the slider shows.
    await waitFor(() => expect(charts.created).toHaveLength(2));
    const [speedChart] = charts.created;
    expect(speedChart?.data[0]).toEqual([
      0.1, 0.2, 0.30000000000000004, 0.4, 0.5,
    ]);
    const redraws = speedChart?.redraws ?? 0;

    fireEvent.change(slider, { target: { value: "3" } });
    expect(readout("Speed")).toBe("144 km/h");
    expect(readout("Gear")).toBe("4");
    expect(readout("Lap distance")).toBe("40%");
    expect(slider.getAttribute("aria-valuetext")).toBe("0:01.300");
    expect(speedChart?.redraws).toBeGreaterThan(redraws);
  });

  it("plays by session time at the chosen rate and stops at the end", async () => {
    renderPlayer();
    const slider = await screen.findByRole("slider");
    fireEvent.click(screen.getByRole("button", { name: "2×" }));
    expect(
      screen.getByRole("button", { name: "2×" }).getAttribute("aria-pressed"),
    ).toBe("true");
    fireEvent.click(screen.getByRole("button", { name: "Play" }));
    expect(screen.getByRole("button", { name: "Pause" })).toBeTruthy();

    runFrame(1000);
    runFrame(1100);
    // 0.1 s of real time at 2x is 0.2 s of session time: two frames on.
    expect((slider as HTMLInputElement).value).toBe("2");
    runFrame(1200);
    expect((slider as HTMLInputElement).value).toBe("4");
    expect(screen.getByRole("button", { name: "Play" })).toBeTruthy();
    expect(frameCallbacks).toHaveLength(0);

    // Play again from the end starts over.
    fireEvent.click(screen.getByRole("button", { name: "Play" }));
    expect((slider as HTMLInputElement).value).toBe("0");
  });

  it("writes playback speeds the way the user's language does", async () => {
    renderPlayer({ locale: "pt-BR" });
    await screen.findByRole("slider");
    const speeds = within(screen.getByRole("group", { name: ptBR.replay.rate }))
      .getAllByRole("button")
      .map((button) => button.textContent);
    expect(speeds).toEqual(["0,5×", "1×", "2×", "4×"]);
  });

  it("says when the comparison lap was cut short", async () => {
    const loadLap = vi.fn(async (lap: number) => ({
      frames: lapFrames(lap),
      before: [],
      after: [],
      truncated: lap === 4,
    }));
    renderPlayer({ loadLap });
    await screen.findByRole("slider");
    expect(screen.queryByText(/Lap 4 is very long/)).toBeNull();
    fireEvent.change(screen.getByRole("combobox", { name: "Compare with" }), {
      target: { value: "4" },
    });
    expect(
      await screen.findByText(
        "Lap 4 is very long, so only its first part is shown for comparison.",
      ),
    ).toBeTruthy();
    // The selected lap was read whole, so its own notice stays away.
    expect(screen.queryByText(en.replay.truncated)).toBeNull();
  });

  it("gives truncation as the reason a cut-short comparison lap can't be compared", async () => {
    // EVA-81: a truncated read ends partway through lap 4, so core finds no
    // end line. Only the truncation is given, not "the recording ends".
    const four = lapLoad(4, [30, 29.5, 30], 300);
    const loads: Record<number, LoadedLap> = {
      3: lapLoad(3, [30, 30, 30]),
      4: {
        ...four,
        frames: four.frames.slice(0, 200),
        after: [],
        truncated: true,
      },
    };
    renderPlayer({
      loadLap: async (lap) => {
        const load = loads[lap];
        if (load === undefined) {
          throw new Error(`no lap ${lap}`);
        }
        return load;
      },
    });
    await screen.findByRole("slider");
    fireEvent.change(screen.getByRole("combobox", { name: "Compare with" }), {
      target: { value: "4" },
    });
    expect(
      await screen.findByText(
        "Lap 4 is very long, so only its first part is shown for comparison.",
      ),
    ).toBeTruthy();
    // EVA-87: one notice, not the truncation line plus the matching reason.
    expect(
      screen.queryByText(
        "Lap 4 can't be compared: it's too long to load in full.",
      ),
    ).toBeNull();
    expect(
      screen.queryByText(new RegExp(en.replay.analysisReason.no_end_crossing)),
    ).toBeNull();
    expect(screen.queryByRole("table")).toBeNull();
  });

  it("shows one truncation notice when the selected lap was cut short", async () => {
    const three = lapLoad(3, [30, 30, 30]);
    const loads: Record<number, LoadedLap> = {
      3: {
        ...three,
        frames: three.frames.slice(0, 200),
        after: [],
        truncated: true,
      },
      4: lapLoad(4, [30, 29.5, 30], 300),
    };
    let finishCompare: (load: LoadedLap) => void = () => {};
    const compareLoad = new Promise<LoadedLap>((resolve) => {
      finishCompare = resolve;
    });
    renderPlayer({
      loadLap: async (lap) => {
        if (lap === 4) {
          return compareLoad;
        }
        const load = loads[lap];
        if (load === undefined) {
          throw new Error(`no lap ${lap}`);
        }
        return load;
      },
    });
    await screen.findByRole("slider");
    expect(screen.getByText(en.replay.truncated)).toBeTruthy();
    fireEvent.change(screen.getByRole("combobox", { name: "Compare with" }), {
      target: { value: "4" },
    });
    expect(await screen.findByText(en.replay.loadingCompare)).toBeTruthy();
    const compare = loads[4];
    if (compare === undefined) {
      throw new Error("no lap 4");
    }
    finishCompare(compare);
    // Wait until the comparison lap has finished loading before asserting
    // the duplicate reason is absent (EVA-92).
    await waitFor(() => {
      expect(screen.queryByText(en.replay.loadingCompare)).toBeNull();
    });
    expect(screen.getByText(en.replay.truncated)).toBeTruthy();
    expect(
      screen.queryByText(
        "Lap 3 can't be compared: it's too long to load in full.",
      ),
    ).toBeNull();
    expect(screen.queryByRole("table")).toBeNull();
  });

  it("overlays a comparison lap's speed on the speed chart", async () => {
    const { loadLap } = renderPlayer();
    await screen.findByRole("slider");
    fireEvent.change(screen.getByRole("combobox", { name: "Compare with" }), {
      target: { value: "4" },
    });
    expect(loadLap).toHaveBeenCalledWith(4);
    await vi.waitFor(() => {
      const speedCharts = charts.created.filter(
        (chart) =>
          !chart.destroyed &&
          chart.options.series.some((series) =>
            series.label?.includes("speed"),
          ),
      );
      expect(speedCharts).toHaveLength(1);
      expect(
        speedCharts[0]?.options.series.map((series) => series.label),
      ).toEqual(["Lap distance", "Lap 3 speed (km/h)", "Lap 4 speed (km/h)"]);
      expect(speedCharts[0]?.data).toHaveLength(3);
    });
  });

  it("draws the delta trace and sector table against the comparison lap", async () => {
    // Lap 3 is 30 + 30 + 30 = 90 s, lap 4 is 30 + 29.5 + 30 = 89.5 s.
    const loads: Record<number, LoadedLap> = {
      3: lapLoad(3, [30, 30, 30]),
      4: lapLoad(4, [30, 29.5, 30], 300),
    };
    renderPlayer({
      loadLap: async (lap) => {
        const load = loads[lap];
        if (load === undefined) {
          throw new Error(`no lap ${lap}`);
        }
        return load;
      },
    });
    await screen.findByRole("slider");
    expect(screen.queryByRole("table")).toBeNull();

    fireEvent.change(screen.getByRole("combobox", { name: "Compare with" }), {
      target: { value: "4" },
    });
    const table = await screen.findByRole("table");

    const findDeltaCharts = () =>
      charts.created.filter(
        (chart) =>
          !chart.destroyed &&
          chart.options.series.some((series) =>
            series.label?.includes("Delta"),
          ),
      );
    // The chart is created in an effect that can run after the table shows.
    await waitFor(() => expect(findDeltaCharts()).toHaveLength(1));
    const deltaCharts = findDeltaCharts();
    expect(
      deltaCharts[0]?.options.series.map((series) => series.label),
    ).toEqual(["Lap distance", "Delta to lap 4 (s)"]);
    const [distance, delta] = (deltaCharts[0]?.data ?? []) as number[][];
    expect(distance).toHaveLength(501);
    expect(delta?.[250]).toBeCloseTo(0.25, 9);
    expect(delta?.[500]).toBeCloseTo(0.5, 9);
    expect(
      screen.getByRole("img", { name: en.replay.deltaChart }),
    ).toBeTruthy();

    expect(screen.getByText("Lap 3 against lap 4:")).toBeTruthy();
    const rows = within(table)
      .getAllByRole("row")
      .map((row) =>
        [...row.querySelectorAll("th, td")].map((cell) => cell.textContent),
      );
    expect(rows).toEqual([
      ["Sector", "Lap 3", "Lap 4", "Delta"],
      ["S1", "30.000", "30.000", "0.000 s"],
      ["S2Most time lost", "30.000", "29.500", "+0.500 s"],
      ["S3", "30.000", "30.000", "0.000 s"],
      ["Lap", "1:30.000", "1:29.500", "+0.500 s"],
    ]);
  });

  it.each([
    [
      "en",
      "Above zero, lap 3 is slower than lap 4. Below zero, it's faster.",
      "Sector times, lap 3 against lap 4. Positive deltas are time lost.",
    ],
    [
      "pt-BR",
      "Acima de zero, a volta 3 é mais lenta que a volta 4. Abaixo de zero, é mais rápida.",
      "Tempos por setor, volta 3 contra a volta 4. Diferenças positivas são tempo perdido.",
    ],
  ] as const)(
    "shows what the sign of a delta means (%s)",
    async (locale, chartNote, tableNote) => {
      renderPlayer({
        locale,
        loadLap: async (lap) =>
          lapLoad(lap, [30, 30, 30], lap === 3 ? 100 : 300),
      });
      await screen.findByRole("slider");
      const { compare } = (locale === "en" ? en : ptBR).replay;
      fireEvent.change(screen.getByRole("combobox", { name: compare }), {
        target: { value: "4" },
      });
      for (const note of [chartNote, tableNote]) {
        const shown = await screen.findByText(note);
        expect(shown.closest(".sr-only")).toBeNull();
      }
    },
  );

  it("lists a bridged lap and says its gap was filled in", async () => {
    const three = lapLoad(3, [30, 30, 30]);
    const loads: Record<number, LoadedLap> = {
      3: {
        ...three,
        frames: three.frames.map((frame, index) =>
          index === 40 ? { ...frame, Speed: Number.NaN } : frame,
        ),
      },
      4: lapLoad(4, [30, 29.5, 30], 300),
    };
    renderPlayer({
      loadLap: async (lap) => {
        const load = loads[lap];
        if (load === undefined) {
          throw new Error(`no lap ${lap}`);
        }
        return load;
      },
    });
    await screen.findByRole("slider");
    expect(screen.getByText(en.replay.bridged)).toBeTruthy();
    // The page never picks a best lap, so its notice must not say it does.
    expect(document.body.textContent).not.toMatch(/best lap/i);
    expect(ptBR.replay.bridged).not.toMatch(/melhor volta/i);
    const lapSelect = screen.getByRole("combobox", { name: "Lap" });
    await waitFor(() => {
      expect(
        within(lapSelect)
          .getAllByRole("option")
          .map((option) => option.textContent),
      ).toEqual(["Lap 3 · 1:32.500 · bridged", "Lap 4 · 1:33.250 · invalid"]);
    });
    fireEvent.change(lapSelect, { target: { value: "4" } });
    const compareSelect = screen.getByRole("combobox", {
      name: "Compare with",
    });
    await waitFor(() => {
      expect(
        within(compareSelect)
          .getAllByRole("option")
          .map((option) => option.textContent),
      ).toEqual(["No comparison", "Lap 3 · 1:32.500 · bridged"]);
    });
  });

  it("loads only the selected lap, then only the compare lap, and keeps learned bridged marks", async () => {
    const many: ReplayLap[] = [
      { lap: 3, lapTimeSeconds: 90, isValid: true },
      { lap: 4, lapTimeSeconds: 89.5, isValid: true },
      { lap: 5, lapTimeSeconds: 91, isValid: true },
      { lap: 6, lapTimeSeconds: 92, isValid: true },
    ];
    const three = lapLoad(3, [30, 30, 30]);
    const loads: Record<number, LoadedLap> = {
      3: {
        ...three,
        frames: three.frames.map((frame, index) =>
          index === 40 ? { ...frame, Speed: Number.NaN } : frame,
        ),
      },
      4: lapLoad(4, [30, 29.5, 30], 300),
      5: lapLoad(5, [30, 30, 30], 500),
      6: lapLoad(6, [30, 30, 30], 700),
    };
    const loadLap = vi.fn(async (lap: number) => {
      const load = loads[lap];
      if (load === undefined) {
        throw new Error(`no lap ${lap}`);
      }
      return load;
    });
    renderPlayer({ laps: many, loadLap });
    await screen.findByRole("slider");
    expect(loadLap.mock.calls.map(([lap]) => lap)).toEqual([3]);
    const lapSelect = screen.getByRole("combobox", { name: "Lap" });
    await waitFor(() => {
      expect(
        within(lapSelect)
          .getAllByRole("option")
          .map((option) => option.textContent),
      ).toEqual([
        "Lap 3 · 1:30.000 · bridged",
        "Lap 4 · 1:29.500",
        "Lap 5 · 1:31.000",
        "Lap 6 · 1:32.000",
      ]);
    });

    fireEvent.change(screen.getByRole("combobox", { name: "Compare with" }), {
      target: { value: "5" },
    });
    await waitFor(() => {
      expect(loadLap.mock.calls.map(([lap]) => lap)).toEqual([3, 5]);
    });

    fireEvent.change(lapSelect, { target: { value: "4" } });
    await screen.findByRole("slider");
    await waitFor(() => {
      expect(loadLap.mock.calls.map(([lap]) => lap)).toEqual([3, 5, 4]);
    });
    expect(
      within(lapSelect)
        .getAllByRole("option")
        .map((option) => option.textContent),
    ).toEqual([
      "Lap 3 · 1:30.000 · bridged",
      "Lap 4 · 1:29.500",
      "Lap 5 · 1:31.000",
      "Lap 6 · 1:32.000",
    ]);
    expect(
      within(screen.getByRole("combobox", { name: "Compare with" }))
        .getAllByRole("option")
        .map((option) => option.textContent),
    ).toEqual([
      "No comparison",
      "Lap 3 · 1:30.000 · bridged",
      "Lap 5 · 1:31.000",
      "Lap 6 · 1:32.000",
    ]);
  });

  it("marks a bridged lap learned only as the comparison lap", async () => {
    // EVA-94: a bridged lap opened only as the comparison lap still has to
    // mark both dropdowns, including "invalid · bridged", and keep the marks
    // after the selected lap changes. Loads stay lazy: [3, 5, 4, 6].
    const many: ReplayLap[] = [
      { lap: 3, lapTimeSeconds: 90, isValid: true },
      { lap: 4, lapTimeSeconds: 89.5, isValid: false },
      { lap: 5, lapTimeSeconds: 91, isValid: true },
      { lap: 6, lapTimeSeconds: 92, isValid: true },
    ];
    const loads: Record<number, LoadedLap> = {
      3: lapLoad(3, [30, 30, 30]),
      4: withBridgedGap(lapLoad(4, [30, 29.5, 30], 300)),
      5: withBridgedGap(lapLoad(5, [30, 30, 30], 500)),
      6: lapLoad(6, [30, 30, 30], 700),
    };
    const loadLap = vi.fn(async (lap: number) => {
      const load = loads[lap];
      if (load === undefined) {
        throw new Error(`no lap ${lap}`);
      }
      return load;
    });
    renderPlayer({ laps: many, loadLap });
    await screen.findByRole("slider");
    expect(loadLap.mock.calls.map(([lap]) => lap)).toEqual([3]);
    expect(optionLabels("Lap")).toEqual([
      "Lap 3 · 1:30.000",
      "Lap 4 · 1:29.500 · invalid",
      "Lap 5 · 1:31.000",
      "Lap 6 · 1:32.000",
    ]);

    fireEvent.change(screen.getByRole("combobox", { name: "Compare with" }), {
      target: { value: "5" },
    });
    await waitFor(() => {
      expect(loadLap.mock.calls.map(([lap]) => lap)).toEqual([3, 5]);
    });
    await waitFor(() => {
      expect(optionLabels("Lap")).toEqual([
        "Lap 3 · 1:30.000",
        "Lap 4 · 1:29.500 · invalid",
        "Lap 5 · 1:31.000 · bridged",
        "Lap 6 · 1:32.000",
      ]);
    });
    expect(optionLabels("Compare with")).toEqual([
      "No comparison",
      "Lap 4 · 1:29.500 · invalid",
      "Lap 5 · 1:31.000 · bridged",
      "Lap 6 · 1:32.000",
    ]);

    fireEvent.change(screen.getByRole("combobox", { name: "Compare with" }), {
      target: { value: "4" },
    });
    await waitFor(() => {
      expect(loadLap.mock.calls.map(([lap]) => lap)).toEqual([3, 5, 4]);
    });
    await waitFor(() => {
      expect(optionLabels("Lap")).toEqual([
        "Lap 3 · 1:30.000",
        "Lap 4 · 1:29.500 · invalid · bridged",
        "Lap 5 · 1:31.000 · bridged",
        "Lap 6 · 1:32.000",
      ]);
    });
    expect(optionLabels("Compare with")).toEqual([
      "No comparison",
      "Lap 4 · 1:29.500 · invalid · bridged",
      "Lap 5 · 1:31.000 · bridged",
      "Lap 6 · 1:32.000",
    ]);

    fireEvent.change(screen.getByRole("combobox", { name: "Lap" }), {
      target: { value: "6" },
    });
    await screen.findByRole("slider");
    await waitFor(() => {
      expect(loadLap.mock.calls.map(([lap]) => lap)).toEqual([3, 5, 4, 6]);
    });
    expect(optionLabels("Lap")).toEqual([
      "Lap 3 · 1:30.000",
      "Lap 4 · 1:29.500 · invalid · bridged",
      "Lap 5 · 1:31.000 · bridged",
      "Lap 6 · 1:32.000",
    ]);
    expect(optionLabels("Compare with")).toEqual([
      "No comparison",
      "Lap 3 · 1:30.000",
      "Lap 4 · 1:29.500 · invalid · bridged",
      "Lap 5 · 1:31.000 · bridged",
    ]);
  });

  it("clears remembered bridged marks when the recording changes", async () => {
    const firstLoads: Record<number, LoadedLap> = {
      3: withBridgedGap(lapLoad(3, [30, 30, 30])),
      4: lapLoad(4, [30, 29.5, 30], 300),
    };
    const secondLaps: ReplayLap[] = [
      { lap: 3, lapTimeSeconds: 88, isValid: true },
      { lap: 4, lapTimeSeconds: 88.5, isValid: true },
    ];
    const secondLoads: Record<number, LoadedLap> = {
      3: lapLoad(3, [29, 29, 30]),
      4: lapLoad(4, [29, 29.5, 30], 300),
    };
    const loadFirst = vi.fn(async (lap: number) => {
      const load = firstLoads[lap];
      if (load === undefined) {
        throw new Error(`no lap ${lap}`);
      }
      return load;
    });
    const loadSecond = vi.fn(async (lap: number) => {
      const load = secondLoads[lap];
      if (load === undefined) {
        throw new Error(`no lap ${lap}`);
      }
      return load;
    });
    const view = renderPlayer({
      recordingId: "session-a",
      loadLap: loadFirst,
    });
    await screen.findByRole("slider");
    await waitFor(() => {
      expect(optionLabels("Lap")).toEqual([
        "Lap 3 · 1:32.500 · bridged",
        "Lap 4 · 1:33.250 · invalid",
      ]);
    });

    view.rerender(
      playerTree({
        recordingId: "session-b",
        laps: secondLaps,
        loadLap: loadSecond,
      }),
    );
    await screen.findByRole("slider");
    await waitFor(() => {
      expect(loadSecond).toHaveBeenCalledWith(3);
    });
    expect(optionLabels("Lap")).toEqual([
      "Lap 3 · 1:28.000",
      "Lap 4 · 1:28.500",
    ]);
    expect(optionLabels("Compare with")).toEqual([
      "No comparison",
      "Lap 4 · 1:28.500",
    ]);
  });

  it("says when the comparison lap has a bridged gap", async () => {
    const four = lapLoad(4, [30, 29.5, 30], 300);
    const loads: Record<number, LoadedLap> = {
      3: lapLoad(3, [30, 30, 30]),
      4: {
        ...four,
        frames: four.frames.map((frame, index) =>
          index === 40 ? { ...frame, Speed: Number.NaN } : frame,
        ),
      },
    };
    renderPlayer({
      loadLap: async (lap) => {
        const load = loads[lap];
        if (load === undefined) {
          throw new Error(`no lap ${lap}`);
        }
        return load;
      },
    });
    await screen.findByRole("slider");
    fireEvent.change(screen.getByRole("combobox", { name: "Compare with" }), {
      target: { value: "4" },
    });
    expect(
      await screen.findByText(en.replay.compareBridged.replace("{lap}", "4")),
    ).toBeTruthy();
  });

  it("says why a lap can't be compared instead of drawing a delta", async () => {
    // Lap 3 is loaded without the end of the lap before it, as at the start
    // of a recording, so core can't find its start line.
    const loads: Record<number, LoadedLap> = {
      3: { ...lapLoad(3, [30, 30, 30]), before: [] },
      4: lapLoad(4, [30, 29.5, 30], 300),
    };
    renderPlayer({
      loadLap: async (lap) => {
        const load = loads[lap];
        if (load === undefined) {
          throw new Error(`no lap ${lap}`);
        }
        return load;
      },
    });
    await screen.findByRole("slider");
    fireEvent.change(screen.getByRole("combobox", { name: "Compare with" }), {
      target: { value: "4" },
    });
    expect(
      await screen.findByText(
        "Lap 3 can't be compared: the recording starts partway through it.",
      ),
    ).toBeTruthy();
    expect(screen.queryByText(/Lap 4 can't be compared/)).toBeNull();
    expect(screen.queryByRole("table")).toBeNull();
    expect(
      charts.created.some((chart) =>
        chart.options.series.some((series) => series.label?.includes("Delta")),
      ),
    ).toBe(false);
  });

  it("opens the next lap when the first lap has no frames", async () => {
    // A recording from before EVA-64 lists the lap before its first frame.
    const loadLap = vi.fn(async (lap: number) => ({
      frames: lap === 3 ? [] : lapFrames(lap),
      before: [],
      after: [],
      truncated: false,
    }));
    renderPlayer({ loadLap });
    expect(await screen.findByRole("slider")).toBeTruthy();
    expect(loadLap.mock.calls.map(([lap]) => lap)).toEqual([3, 4]);
    expect(
      (screen.getByRole("combobox", { name: "Lap" }) as HTMLSelectElement)
        .value,
    ).toBe("4");
    expect(screen.queryByText(en.replay.lapEmpty)).toBeNull();
  });

  it("stays on an empty lap the user picked and says it has no frames", async () => {
    const loadLap = vi.fn(async (lap: number) => ({
      frames: lap === 3 ? [] : lapFrames(lap),
      before: [],
      after: [],
      truncated: false,
    }));
    renderPlayer({ loadLap });
    await screen.findByRole("slider");
    fireEvent.change(screen.getByRole("combobox", { name: "Lap" }), {
      target: { value: "3" },
    });
    expect(await screen.findByText(en.replay.lapEmpty)).toBeTruthy();
    expect(
      (screen.getByRole("combobox", { name: "Lap" }) as HTMLSelectElement)
        .value,
    ).toBe("3");
  });

  it("shows an error when a lap can't be loaded", async () => {
    renderPlayer({
      loadLap: async () => {
        throw new Error("network");
      },
    });
    expect((await screen.findByRole("alert")).textContent).toBe(
      en.replay.lapFailed,
    );
  });

  it("destroys its charts on unmount", async () => {
    const { unmount } = renderPlayer();
    await screen.findByRole("slider");
    unmount();
    expect(charts.created.every((chart) => chart.destroyed)).toBe(true);
  });
});

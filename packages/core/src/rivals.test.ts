import { describe, expect, it } from "vitest";
import {
  analyzeGapTrend,
  evaluateOvercut,
  evaluateUndercut,
  fitClassDegradation,
  forgetRivals,
  initialRivalState,
  type ManeuverInput,
  type RivalCarInfo,
  type RivalContext,
  type RivalFrame,
  type RivalReport,
  type RivalState,
  rivalGapS,
  rivalRacePosition,
  rivalReport,
  stepRivals,
} from "./rivals.js";
import { generateRivalRace, truthGapS } from "./rivals.race-gen.js";

type Slot = [dist: number, position: number, onPit?: boolean] | null;

function frame(
  t: number,
  slots: Slot[],
  extra: Partial<RivalFrame> = {},
): RivalFrame {
  return {
    SessionTime: t,
    SessionNum: 2,
    SessionState: 4,
    SessionFlags: 0,
    CarIdxLapDistPct: slots.map((slot) => (slot === null ? -1 : slot[0])),
    CarIdxPosition: slots.map((slot) => (slot === null ? 0 : slot[1])),
    CarIdxOnPitRoad: slots.map((slot) => slot?.[2] ?? false),
    ...extra,
  };
}

function run(
  frames: RivalFrame[],
  playerCarIdx = 0,
  paceCarIdx?: number,
): RivalState {
  let state = initialRivalState();
  for (const f of frames) {
    state = stepRivals(state, f, { playerCarIdx, paceCarIdx });
  }
  return state;
}

function ok(report: RivalReport) {
  if (report.status !== "ok") {
    throw new Error(`report is ${report.reason}`);
  }
  return report;
}

const base: ManeuverInput = {
  intervalS: 0,
  degSPerLap: 0,
  baseMeS: 0,
  baseAheadS: 0,
  stintLapsMe: 0,
  stintLapsAhead: 0,
  outLapPenaltyS: 0,
  marginS: 0.5,
  maxLaps: 5,
};

describe("analyzeGapTrend (ported from the legacy undercut analyzer)", () => {
  it("is stable at 0 below three samples", () => {
    expect(analyzeGapTrend([1, 1.5])).toEqual({
      trend: "stable",
      rateSPerLap: 0,
    });
  });

  it("is closing for a slope below -0.1 s/lap", () => {
    // x = 0..3, y = 3.0, 2.8, 2.6, 2.4: slope exactly -0.2.
    const trend = analyzeGapTrend([3, 2.8, 2.6, 2.4]);
    expect(trend.trend).toBe("closing");
    expect(trend.rateSPerLap).toBeCloseTo(-0.2, 12);
  });

  it("is opening above 0.1 and stable in between", () => {
    expect(analyzeGapTrend([1, 1.2, 1.4]).trend).toBe("opening");
    // slope 0.05: inside the +-0.1 band.
    const stable = analyzeGapTrend([1, 1.05, 1.1]);
    expect(stable.trend).toBe("stable");
    expect(stable.rateSPerLap).toBeCloseTo(0.05, 12);
  });
});

describe("fitClassDegradation", () => {
  // Group a: stint laps 1, 2, 3 at 90.1, 90.2, 90.3 (base 90.0, 0.1 s/lap).
  // Group b: stint laps 4, 5, 6 at 91.4, 91.5, 91.6 (base 91.0, 0.1 s/lap).
  // Pooled within-group: Sxx = 2 + 2 = 4, Sxy = 0.2 + 0.2 = 0.4, slope 0.1.
  // Intercepts: 90.2 - 0.1 * 2 = 90.0 and 91.5 - 0.1 * 5 = 91.0.
  // One regression over all six laps would give a slope of about 0.33.
  const laps = [
    { group: "a", stintLap: 1, timeS: 90.1 },
    { group: "a", stintLap: 2, timeS: 90.2 },
    { group: "a", stintLap: 3, timeS: 90.3 },
    { group: "b", stintLap: 4, timeS: 91.4 },
    { group: "b", stintLap: 5, timeS: 91.5 },
    { group: "b", stintLap: 6, timeS: 91.6 },
  ];

  it("fits one shared slope with an intercept per group", () => {
    const model = fitClassDegradation(laps);
    expect(model).not.toBeNull();
    expect(model?.sPerLap).toBeCloseTo(0.1, 9);
    expect(model?.intercepts.get("a")).toBeCloseTo(90.0, 9);
    expect(model?.intercepts.get("b")).toBeCloseTo(91.0, 9);
    expect(model?.laps).toBe(6);
  });

  it.each([5, 25])("leaves out a lap %i s off its stint's pace", (lossS) => {
    // Group a again, longer: stint laps 1 to 5 on 90.0 + 0.1 a lap, with the
    // loss on lap 5. The other seven laps are exact, so the slope and both
    // intercepts stay as above. Least squares over all eight would put 5 s at
    // the end of group a, Sxx = 10 + 2, Sxy = 1 + 0.2 + 2 * 5: slope 0.93.
    const spun = [
      ...laps,
      { group: "a", stintLap: 4, timeS: 90.4 },
      { group: "a", stintLap: 5, timeS: 90.5 + lossS },
    ];
    const model = fitClassDegradation(spun);
    expect(model?.sPerLap).toBeCloseTo(0.1, 9);
    expect(model?.intercepts.get("a")).toBeCloseTo(90.0, 9);
    expect(model?.intercepts.get("b")).toBeCloseTo(91.0, 9);
    expect(model?.laps).toBe(7);
  });

  it("needs six laps", () => {
    expect(fitClassDegradation(laps.slice(0, 5))).toBeNull();
  });

  it("needs a within-stint spread of stint laps", () => {
    // Six laps, but each group holds a single stint lap: Sxx = 0.
    const flat = laps.map((lap, i) => ({ ...lap, group: `g${i}` }));
    expect(fitClassDegradation(flat)).toBeNull();
  });
});

describe("undercut and overcut goldens (hand-derived)", () => {
  it("A: a viable one-lap undercut", () => {
    // gain(1) = (baseAhead + deg*(sAhead + 0)) - (baseMe + deg*0) - outLap
    //         = (90.0 + 0.1*20) - 89.8 - 0 = 92.0 - 89.8 = 2.2
    // needed  = interval + margin = 1.5 + 0.5 = 2.0 -> viable
    // deficit after = 1.5 - 2.2 = -0.7 (the player comes out ahead)
    const result = evaluateUndercut({
      ...base,
      intervalS: 1.5,
      degSPerLap: 0.1,
      baseAheadS: 90.0,
      baseMeS: 89.8,
      stintLapsAhead: 20,
      stintLapsMe: 18,
    });
    expect(result.gainS).toBeCloseTo(2.2, 9);
    expect(result.deficitAfterS).toBeCloseTo(-0.7, 9);
    expect(result.viable).toBe(true);
    expect(result.smallestViableLaps).toBe(1);
    expect(result.laps).toBe(1);
  });

  it("B: an undercut that never works within five laps", () => {
    // Each lap: (90.0 + 0.05*(10 + j)) - (90.0 + 0.05*j) = 0.5
    // gain(k) = 0.5k - 1.0 (out-lap penalty): -0.5, 0, 0.5, 1.0, 1.5
    // needed  = 4.0 + 0.5 = 4.5 -> never viable
    const result = evaluateUndercut({
      ...base,
      intervalS: 4.0,
      degSPerLap: 0.05,
      baseAheadS: 90.0,
      baseMeS: 90.0,
      stintLapsAhead: 10,
      outLapPenaltyS: 1.0,
    });
    expect(result.gainS).toBeCloseTo(-0.5, 9);
    expect(result.deficitAfterS).toBeCloseTo(4.5, 9);
    expect(result.viable).toBe(false);
    expect(result.smallestViableLaps).toBeNull();
  });

  it("D: an undercut that needs the car ahead to stay out four laps", () => {
    // Each lap: (90 + 0.1*(5 + j)) - (90 + 0.1*j) = 0.5
    // gain(k) = 0.5k - 0.4: 0.1, 0.6, 1.1, 1.6, 2.1
    // needed  = 1.0 + 0.5 = 1.5 -> first beaten at k = 4
    const result = evaluateUndercut({
      ...base,
      intervalS: 1.0,
      degSPerLap: 0.1,
      baseAheadS: 90,
      baseMeS: 90,
      stintLapsAhead: 5,
      outLapPenaltyS: 0.4,
    });
    expect(result.gainS).toBeCloseTo(0.1, 9);
    expect(result.viable).toBe(false);
    expect(result.smallestViableLaps).toBe(4);
  });

  it("C: a viable overcut, with the car ahead's out lap on cold tyres", () => {
    // j = 0: (90.0 + 0.1*0 + 1.5) - (89.0 + 0.1*(3 + 0)) = 91.5 - 89.3 = 2.2
    // needed = 1.2 + 0.5 = 1.7 -> viable; deficit after = 1.2 - 2.2 = -1.0
    // j = 1: (90.0 + 0.1) - (89.0 + 0.4) = 0.7, so gain(2) = 2.9
    const input = {
      ...base,
      intervalS: 1.2,
      degSPerLap: 0.1,
      baseAheadS: 90.0,
      baseMeS: 89.0,
      stintLapsMe: 3,
      stintLapsAhead: 30,
      outLapPenaltyS: 1.5,
    };
    const result = evaluateOvercut(input);
    expect(result.gainS).toBeCloseTo(2.2, 9);
    expect(result.deficitAfterS).toBeCloseTo(-1.0, 9);
    expect(result.viable).toBe(true);
    expect(result.smallestViableLaps).toBe(1);
    // Same numbers with a 2.5 s interval: gain(1) = 2.2 < 3.0, gain(2) = 2.9 < 3.0,
    // j = 2: (90.2) - (89.5) = 0.7 -> gain(3) = 3.6 > 3.0.
    expect(
      evaluateOvercut({ ...input, intervalS: 2.5 }).smallestViableLaps,
    ).toBe(3);
  });

  it("an overcut on old tyres against a faster car is not viable", () => {
    // (90.0 + 0) - (90.0 + 0.2*10) = -2.0 per first lap, worse after.
    const result = evaluateOvercut({
      ...base,
      intervalS: 0.3,
      degSPerLap: 0.2,
      baseAheadS: 90.0,
      baseMeS: 90.0,
      stintLapsMe: 10,
    });
    expect(result.gainS).toBeCloseTo(-2.0, 9);
    expect(result.viable).toBe(false);
    expect(result.smallestViableLaps).toBeNull();
  });
});

describe("lap counting", () => {
  it("counts a line crossing from the lap distance drop", () => {
    const state = run([
      frame(0, [[0.8, 1]]),
      frame(1, [[0.9, 1]]),
      frame(2, [[0.05, 1]]),
    ]);
    expect(rivalRacePosition(state, 0)).toBeCloseTo(1.05, 12);
  });

  it("an empty slot is no sample, even when its position is still set", () => {
    const info = new Map([[1, { carNumber: "8", carClass: "GT3" }]]);
    const context = { playerCarIdx: 0, playerClass: "GT3", cars: info };
    const before = run([
      frame(0, [
        [0.5, 2],
        [0.95, 1],
      ]),
    ]);
    const gone = stepRivals(
      before,
      frame(1, [
        [0.51, 2],
        [-1, 1],
      ]),
      context,
    );
    expect(rivalRacePosition(gone, 1)).toBeNull();
    expect(ok(rivalReport(gone, context)).rivals).toEqual([]);
  });

  it("an empty-slot sample neither moves nor wraps the car", () => {
    // Car 1 sits behind car 0 so car 0 can be placed again on its return.
    const state = run([
      frame(0, [
        [0.9, 1],
        [0.5, 2],
      ]),
      frame(1, [null, [0.51, 2]]),
      frame(2, [
        [0.92, 1],
        [0.52, 2],
      ]),
    ]);
    expect(rivalRacePosition(state, 0)).toBeCloseTo(0.92, 12);
    expect(rivalRacePosition(state, 1)).toBeCloseTo(0.52, 12);
  });

  it("anchors laps from overall position: smallest deficit behind the car ahead", () => {
    // Keyed by CarIdx, not by position order: car 5 leads at 0.2, car 2 is
    // P2 at 0.8 (so a lap down: -0.2), car 9 is P3 at 0.5 (behind -0.2: -0.5).
    const slots: Slot[] = Array.from({ length: 10 }, () => null);
    slots[5] = [0.2, 1];
    slots[2] = [0.8, 2];
    slots[9] = [0.5, 3];
    const state = run([frame(0, slots)]);
    expect(rivalRacePosition(state, 5)).toBeCloseTo(0.2, 12);
    expect(rivalRacePosition(state, 2)).toBeCloseTo(-0.2, 12);
    expect(rivalRacePosition(state, 9)).toBeCloseTo(-0.5, 12);
  });

  it("reads two laps down as one when inferring, and exactly from CarIdxLapCompleted", () => {
    // Truth: car 0 at 10.3, car 1 at 7.6. Without the SDK count the only
    // rule is "behind the car ahead", which gives 7.6 -> -0.4 relative to 0.3.
    const slots: Slot[] = [
      [0.3, 1],
      [0.6, 2],
    ];
    const inferred = run([frame(0, slots)]);
    const lead = rivalRacePosition(inferred, 0) ?? Number.NaN;
    const back = rivalRacePosition(inferred, 1) ?? Number.NaN;
    expect(lead - back).toBeCloseTo(0.7, 12);
    const sdk = run([frame(0, slots, { CarIdxLapCompleted: [10, 7] })]);
    expect(rivalRacePosition(sdk, 0)).toBeCloseTo(10.3, 12);
    expect(rivalRacePosition(sdk, 1)).toBeCloseTo(7.6, 12);
    const context: RivalContext = {
      playerCarIdx: 0,
      playerClass: "GT3",
      cars: new Map([[1, { carNumber: "8", carClass: "GT3" }]]),
    };
    expect(ok(rivalReport(inferred, context)).rivals[0]?.lapCountSource).toBe(
      "inferred",
    );
    expect(ok(rivalReport(sdk, context)).rivals[0]?.lapCountSource).toBe("sdk");
    expect(ok(rivalReport(sdk, context)).rivals[0]?.lapsBehindPlayer).toBe(2);
  });

  it("re-anchors an inferred lap count once CarIdxPosition, fresh at the line, contradicts it", () => {
    // 100 s laps for both. Car 1 passed car 0 mid-lap before the first
    // frame: it is at 0.60, car 0 at 0.50, but CarIdxPosition only moves
    // at the line and still shows car 0 P1 (car 0 crossed at 50 s, car 1
    // at 55 s). Inference then puts car 1 a lap down: -0.40 vs 0.50.
    // Car 1 crosses the line at 140 s and goes P1. A second later that
    // fresh position is read: car 0 was behind car 1 at the crossing, so
    // car 0's count can be at most car 1's. The first-sight placement (car
    // 1 a lap down) cannot hold with that and is dropped; car 0 moves down
    // a lap (only the difference is fixed). Truth: car 1 leads by 0.1 lap,
    // 10 s.
    const race = generateRivalRace({
      hz: 4,
      durationS: 350,
      withLapCompleted: false,
      positionsAtLine: true,
      cars: [
        {
          carIdx: 0,
          carNumber: "1",
          carClass: "GT3",
          startPos: 0.5,
          baseLapS: 100,
        },
        {
          carIdx: 1,
          carNumber: "12",
          carClass: "GT3",
          startPos: 0.6,
          baseLapS: 100,
          priorCrossingS: 55,
        },
      ],
    });
    expect(race.frames[0]?.CarIdxPosition).toEqual([1, 2]);
    const context: RivalContext = {
      playerCarIdx: 0,
      playerClass: "GT3",
      cars: race.info,
    };
    let state = initialRivalState();
    const lead = (s: RivalState) =>
      (rivalRacePosition(s, 1) ?? Number.NaN) -
      (rivalRacePosition(s, 0) ?? Number.NaN);
    for (const f of race.frames) {
      state = stepRivals(state, f, context);
      if (f.SessionTime === 100) {
        expect(lead(state)).toBeCloseTo(-0.9, 9);
      }
      if (f.SessionTime === 140.5) {
        // Crossed, positions fresh, but not yet a second of contradiction.
        expect(f.CarIdxPosition).toEqual([2, 1]);
        expect(lead(state)).toBeCloseTo(-0.9, 9);
      }
      if (f.SessionTime === 141) {
        expect(lead(state)).toBeCloseTo(0.1, 9);
      }
    }
    expect(lead(state)).toBeCloseTo(0.1, 9);
    const end = race.times.at(-1) ?? 0;
    expect(rivalGapS(state, 0, 1)).toBeCloseTo(truthGapS(race, 0, 1, end), 6);
    expect(rivalGapS(state, 0, 1)).toBeCloseTo(10, 6);
    const report = ok(rivalReport(state, context));
    expect(report.rivals[0]).toMatchObject({
      carIdx: 1,
      classPosition: 1,
      lapCountSource: "inferred",
      gapToPlayerS: expect.closeTo(10, 6),
    });
    expect(report.player?.intervalToCarAheadS).toBeCloseTo(10, 6);
  });

  it("does not re-anchor on a pass the positions show only at the line", () => {
    // Car 1 is faster (95 s vs 100 s) and passes car 0 mid-lap. Positions
    // lag until car 1 crosses the line, but both counts were right all
    // along, so nothing moves.
    const race = generateRivalRace({
      hz: 4,
      durationS: 400,
      withLapCompleted: false,
      positionsAtLine: true,
      cars: [
        {
          carIdx: 0,
          carNumber: "1",
          carClass: "GT3",
          startPos: 0.5,
          baseLapS: 100,
        },
        {
          carIdx: 1,
          carNumber: "12",
          carClass: "GT3",
          startPos: 0.4,
          baseLapS: 95,
        },
      ],
    });
    let state = initialRivalState();
    let contradicted = 0;
    for (const f of race.frames) {
      state = stepRivals(state, f, { playerCarIdx: 0 });
      const t = f.SessionTime;
      const truth = race.posAt(1, t) - race.posAt(0, t);
      const p0 = f.CarIdxPosition[0] ?? 0;
      const p1 = f.CarIdxPosition[1] ?? 0;
      if (truth > 0 !== p1 < p0) {
        contradicted += 1;
      }
      expect(
        (rivalRacePosition(state, 1) ?? Number.NaN) -
          (rivalRacePosition(state, 0) ?? Number.NaN),
      ).toBeCloseTo(truth, 9);
    }
    // The positions did lag the pass for a while.
    expect(contradicted).toBeGreaterThan(8);
  });

  it("takes a counter that lags the distance wrap by a frame", () => {
    const state = run([
      frame(0, [[0.98, 1]], { CarIdxLapCompleted: [5] }),
      frame(1, [[0.01, 1]], { CarIdxLapCompleted: [5] }),
    ]);
    expect(rivalRacePosition(state, 0)).toBeCloseTo(6.01, 12);
  });

  it("follows CarIdxLapCompleted mid-lap when it disagrees with counted wraps", () => {
    // Say a wrap was missed while frames were lost: mid-lap the SDK count
    // wins, and the car's old markers (keyed by the old count) are dropped.
    const state = run([
      frame(
        0,
        [
          [0.5, 1],
          [0.4, 2],
        ],
        { CarIdxLapCompleted: [5, 5] },
      ),
      frame(
        1,
        [
          [0.52, 1],
          [0.42, 2],
        ],
        { CarIdxLapCompleted: [7, 5] },
      ),
    ]);
    expect(rivalRacePosition(state, 0)).toBeCloseTo(7.52, 12);
    expect(rivalGapS(state, 1, 0)).toBeNull();
  });

  it("drops a car's markers when CarIdxLapCompleted moves its count mid-lap", () => {
    // 100 s laps at 1 Hz. Car 0 leads car 1 by 0.1 lap, both from lap 5.
    // At 180 s car 0 is at 0.3 (local 2.3, SDK 7) and the counter jumps to
    // 8 mid-lap: the wraps counted here missed one. Markers keyed by the
    // old count would map to the wrong lap: with the new anchor, car 1's
    // latest marker (abs 7.20, crossed at 180 s) would meet the time car 0
    // crossed local 1.20 (70 s) and give 110 s. Dropped, there is no gap
    // until car 1 reaches a marker car 0 has crossed since: car 0 (now at
    // abs 8.3) crossed abs 8.31 at 181 s, which car 1 reaches at 291 s.
    const context: RivalContext = {
      playerCarIdx: 1,
      playerClass: "GT3",
      cars: new Map([[0, { carNumber: "4", carClass: "GT3" }]]),
    };
    let state = initialRivalState();
    const gaps = new Map<number, number | null>();
    for (let t = 0; t <= 400; t += 1) {
      const x0 = 0.5 + t / 100;
      const x1 = 0.4 + t / 100;
      const laps0 = Math.floor(x0 + 1e-9);
      const laps1 = Math.floor(x1 + 1e-9);
      state = stepRivals(
        state,
        frame(
          t,
          [
            [x0 - laps0, 1],
            [x1 - laps1, 2],
          ],
          { CarIdxLapCompleted: [5 + laps0 + (t >= 180 ? 1 : 0), 5 + laps1] },
        ),
        context,
      );
      if ([179, 180, 290, 291, 400].includes(t)) {
        gaps.set(t, rivalGapS(state, 1, 0));
      }
    }
    expect(gaps.get(179)).toBeCloseTo(10, 6);
    expect(gaps.get(180)).toBeNull();
    expect(gaps.get(290)).toBeNull();
    expect(gaps.get(291)).toBeCloseTo(110, 6);
    expect(gaps.get(400)).toBeCloseTo(110, 6);
    expect(rivalRacePosition(state, 0)).toBeCloseTo(10.5, 9);
  });

  it("starts over on a SessionNum change", () => {
    const before = run([
      frame(0, [
        [0.1, 1],
        [0.0, 2],
      ]),
      frame(10, [
        [0.2, 1, true],
        [0.1, 2],
      ]),
      frame(20, [
        [0.3, 1],
        [0.2, 2],
      ]),
    ]);
    const context: RivalContext = {
      playerCarIdx: 1,
      playerClass: "GT3",
      cars: new Map([[0, { carNumber: "4", carClass: "GT3" }]]),
    };
    expect(ok(rivalReport(before, context)).rivals[0]?.pit.stops).toBe(1);
    const after = stepRivals(
      before,
      frame(
        21,
        [
          [0.31, 1],
          [0.21, 2],
        ],
        { SessionNum: 3 },
      ),
      context,
    );
    expect(ok(rivalReport(after, context)).rivals[0]?.pit.stops).toBe(0);
  });
});

describe("recent pace", () => {
  it("is the median of the last three green laps, skipping caution laps", () => {
    // One car from 0.5 at race start; the lap ending at crossing n is stint
    // lap n - 1 and takes 60 + (n - 1) seconds.
    // Timed laps: 2 -> 61, 3 -> 62, 4 -> 63, 5 -> 64 (caution), 6 -> 65.
    // Green: 61, 62, 63, 65; last three 62, 63, 65 -> median 63.
    // Counting the caution lap would give 63, 64, 65 -> 64.
    const race = generateRivalRace({
      hz: 10,
      durationS: 400,
      withLapCompleted: true,
      cars: [
        {
          carIdx: 0,
          carNumber: "1",
          carClass: "GT3",
          startPos: 0.5,
          baseLapS: 60,
          degSPerLap: 1,
        },
      ],
    });
    const start5 = race.timeAt(0, 4);
    const end5 = race.timeAt(0, 5);
    const end6 = race.timeAt(0, 6);
    let state = initialRivalState();
    for (const f of race.frames) {
      if (f.SessionTime > end6 + 1) {
        break;
      }
      const caution = f.SessionTime > start5 + 10 && f.SessionTime < end5 - 10;
      state = stepRivals(state, caution ? { ...f, SessionFlags: 0x4000 } : f, {
        playerCarIdx: 0,
      });
    }
    const report = ok(
      rivalReport(state, {
        playerCarIdx: 0,
        playerClass: "GT3",
        cars: race.info,
      }),
    );
    expect(report.player?.recentPaceS).toBeCloseTo(63, 2);
  });
});

describe("report", () => {
  const info = new Map<number, RivalCarInfo>([
    [1, { carNumber: "12", carClass: "GT3" }],
    [2, { carNumber: "3", carClass: "GT3" }],
    [3, { carNumber: "99", carClass: "GT3" }],
  ]);

  it("says player_class_unknown without a player class", () => {
    expect(
      rivalReport(run([frame(0, [[0.1, 1]])]), {
        playerCarIdx: 0,
        playerClass: null,
        cars: info,
      }),
    ).toEqual({ status: "insufficient_data", reason: "player_class_unknown" });
  });

  it("leaves out unclassified cars, the pace car and cars session info lacks", () => {
    const state = run(
      [
        frame(0, [
          [0.5, 2],
          [0.6, 1],
          [0.4, 0],
          [0.3, 3],
          [0.2, 4],
        ]),
        frame(1, [
          [0.51, 2],
          [0.61, 1],
          [0.41, 0],
          [0.31, 3],
          [0.21, 4],
        ]),
      ],
      0,
      3,
    );
    const report = ok(
      rivalReport(state, {
        playerCarIdx: 0,
        playerClass: "GT3",
        cars: new Map([...info, [4, { carNumber: "5", carClass: "GT3" }]]),
        paceCarIdx: 3,
      }),
    );
    // Car 2 is unclassified, car 3 is the pace car; car 4 is in info.
    expect(report.rivals.map((r) => r.carIdx)).toEqual([1, 4]);
    expect(report.rivals[0]).toMatchObject({ carNumber: "12", label: "#12" });
    // The pace car does not take a class position either.
    expect(report.rivals[1]?.classPosition).toBe(3);
  });

  it("ranks a class by race position, ahead of a CarIdxPosition that lags", () => {
    // iRacing moves CarIdxPosition at the line. Car 1 passed car 2 mid-lap:
    // laps say car 1 is ahead (5.6 vs 5.5) while the positions still read
    // car 2 P1.
    const state = run([
      frame(
        0,
        [
          [0.3, 3],
          [0.6, 2],
          [0.5, 1],
        ],
        {
          CarIdxLapCompleted: [5, 5, 5],
        },
      ),
    ]);
    const report = ok(
      rivalReport(state, { playerCarIdx: 0, playerClass: "GT3", cars: info }),
    );
    const classPosition = (idx: number) =>
      report.rivals.find((r) => r.carIdx === idx)?.classPosition;
    expect(classPosition(1)).toBe(1);
    expect(classPosition(2)).toBe(2);
    expect(report.player?.classPosition).toBe(3);
  });

  it("counts lap 1 from the grid as stint lap 0, like the out lap after a stop", () => {
    // One car from the line at race start (lap counter 0), base 60 s,
    // 1 s per lap of tyre age, one stop. Stint lap 0 is the lap that ends
    // at the first crossing after the tyres went on:
    //   lap 1, stint lap 0: 60 s, crossing 1 at 160 s
    //   lap 2, stint lap 1: 61 s, crossing 2 at 221 s
    //   lap 3, stint lap 2: 62 s, crossing 3 at 283 s
    //   lap 4, stint lap 3: 63 s; pit entry at 3.5, 283 + 0.5 * 63 = 314.5 s
    //   20 s in the lane over 0.1 lap: out at 3.6, 334.5 s
    //   out lap, stint lap 0: 60 s pace, crossing 4 at 334.5 + 0.4 * 60 = 358.5 s
    //   lap 5, stint lap 1: 61 s, crossing 5 at 419.5 s
    const race = generateRivalRace({
      hz: 4,
      durationS: 340,
      withLapCompleted: true,
      cars: [
        {
          carIdx: 0,
          carNumber: "1",
          carClass: "GT3",
          startPos: 0,
          baseLapS: 60,
          degSPerLap: 1,
          pits: [{ entryAbs: 3.5, laneTimeS: 20, laneSpan: 0.1 }],
        },
      ],
    });
    expect(race.timeAt(0, 1)).toBeCloseTo(160, 9);
    expect(race.timeAt(0, 3)).toBeCloseTo(283, 9);
    expect(race.timeAt(0, 4)).toBeCloseTo(358.5, 9);
    expect(race.timeAt(0, 5)).toBeCloseTo(419.5, 9);
    const context: RivalContext = {
      playerCarIdx: 0,
      playerClass: "GT3",
      cars: race.info,
    };
    const seen = new Map<number, number | null | undefined>();
    let state = initialRivalState();
    for (const f of race.frames) {
      state = stepRivals(state, f, context);
      if ([130, 190, 250, 300, 340, 400, 430].includes(f.SessionTime)) {
        seen.set(
          f.SessionTime,
          ok(rivalReport(state, context)).player?.pit.stintLaps,
        );
      }
    }
    expect([...seen]).toEqual([
      [130, 0],
      [190, 1],
      [250, 2],
      [300, 3],
      [340, 0],
      [400, 1],
      [430, 2],
    ]);
  });

  it.each([
    [1, "one frame"],
    [3, "three frames (0.75 s)"],
  ])(
    "takes a pit-road drop of %i frame(s) mid-stop as one stop (%s)",
    (dropFrames) => {
      // Car 1 has one green lap (91 s, crossing 3 to 4) before a 30 s stop
      // over 0.1 lap.
      // Halfway down the lane CarIdxOnPitRoad drops for under
      // PIT_EXIT_DEBOUNCE_S. Still one stop, one pit-loss sample:
      // 30 - 0.1 * 91 = 20.9 s, and 30 s in the lane.
      const race = generateRivalRace({
        hz: 4,
        durationS: 300,
        withLapCompleted: true,
        cars: [
          {
            carIdx: 0,
            carNumber: "1",
            carClass: "GT3",
            startPos: 3.0,
            baseLapS: 90,
          },
          {
            carIdx: 1,
            carNumber: "12",
            carClass: "GT3",
            startPos: 2.95,
            baseLapS: 91,
            pits: [{ entryAbs: 4.92, laneTimeS: 30, laneSpan: 0.1 }],
          },
        ],
      });
      const pit = race.pitTimes(1)[0];
      if (pit === undefined) {
        throw new Error("no stop");
      }
      const dropFrom = pit.inS + 15;
      const frames = race.frames.map((f) =>
        f.SessionTime >= dropFrom && f.SessionTime < dropFrom + dropFrames / 4
          ? { ...f, CarIdxOnPitRoad: [false, false] }
          : f,
      );
      expect(frames.filter((f, i) => f !== race.frames[i])).toHaveLength(
        dropFrames,
      );
      const context: RivalContext = {
        playerCarIdx: 0,
        playerClass: "GT3",
        cars: race.info,
      };
      const report = ok(rivalReport(run(frames, 0), context));
      expect(report.rivals[0]?.pit).toMatchObject({
        stops: 1,
        inPitLane: false,
        lastPitLaneTimeS: expect.closeTo(30, 9),
      });
      expect(report.pitLoss).toEqual({
        valueS: expect.closeTo(20.9, 6),
        source: "observed",
        stops: 1,
      });
    },
  );

  it("says no_car_ahead for the class leader", () => {
    const state = run([
      frame(0, [
        [0.6, 1],
        [0.5, 2],
      ]),
    ]);
    const report = ok(
      rivalReport(state, { playerCarIdx: 0, playerClass: "GT3", cars: info }),
    );
    expect(report.undercut).toEqual({
      status: "insufficient_data",
      reason: "no_car_ahead",
      targetCarIdx: null,
    });
    expect(report.overcut.status).toBe("insufficient_data");
  });

  it("judges the undercut against the car directly ahead in class, not the leader", () => {
    // Race start (lap counter 0 on the first frame), so every stint is known
    // and lap n of the race is stint lap n - 1 (lap 1 from the grid is stint
    // lap 0, like an out lap). All cars lose 0.2 s per lap of tyre age; lap
    // n of car c takes base_c + 0.2 (n - 1).
    //   car 1 leads, base 89.0; car 2 is directly ahead of the player,
    //   base 90.0; the player (car 3) has base 89.6.
    // Player crossings: t(1) = 100 + 0.95 * 89.6 = 185.12,
    //   t(7) = 185.12 + sum_{n=2..7} (89.6 + 0.2 (n - 1))
    //        = 185.12 + 537.6 + 4.2 = 726.92.
    // Car 2: t(1) = 100 + 0.9 * 90.0 = 181.0,
    //   t(7) = 181.0 + 540.0 + 4.2 = 725.2.
    // At 740 s both have completed 7 laps, so the lap in progress (lap 8) is
    // stint lap 7 for each (sMe = sAhead = 7).
    // Undercut vs car 2, k = 1: (90.0 + 0.2 * 7) - (89.6 + 0.2 * 0) = 1.8.
    //   k = 2 adds (90.0 + 0.2 * 8) - (89.6 + 0.2 * 1) = 1.8 -> 3.6.
    // Interval: on lap 8 the player laps in 91.0 s and car 2 in 91.4 s, so
    // at a fraction f of it the gap is 1.72 - 0.4 f; at 740 s the player is
    // at f = 13.08 / 91.0 = 0.144, about 1.66 s. 1.8 < 1.66 + 0.5 = 2.16
    // fails and 3.6 > 2.16 works: smallest k is 2.
    // Overcut vs car 2, k = 1: (90.0 + 0) - (89.6 + 0.2 * 7) = -1.0.
    // Against the leader (base 89.0) the undercut gain would be 0.8 instead.
    const race = generateRivalRace({
      hz: 4,
      durationS: 640,
      withLapCompleted: true,
      cars: [
        {
          carIdx: 1,
          carNumber: "12",
          carClass: "GT3",
          startPos: 0.3,
          baseLapS: 89.0,
          degSPerLap: 0.2,
        },
        {
          carIdx: 2,
          carNumber: "3",
          carClass: "GT3",
          startPos: 0.1,
          baseLapS: 90.0,
          degSPerLap: 0.2,
        },
        {
          carIdx: 3,
          carNumber: "99",
          carClass: "GT3",
          startPos: 0.05,
          baseLapS: 89.6,
          degSPerLap: 0.2,
        },
      ],
    });
    const state = run(race.frames, 3);
    const end = race.times.at(-1) ?? 0;
    expect(Math.floor(race.posAt(2, end))).toBe(7);
    expect(Math.floor(race.posAt(3, end))).toBe(7);
    const report = ok(
      rivalReport(state, { playerCarIdx: 3, playerClass: "GT3", cars: info }),
    );
    expect(report.degradation?.sPerLap).toBeCloseTo(0.2, 2);
    const interval = truthGapS(race, 3, 2, end);
    expect(report.player?.intervalToCarAheadS).toBeCloseTo(interval, 6);
    // The player's latest marker is f = 0.14 into lap 8: 1.72 - 0.4 * 0.14.
    expect(interval).toBeCloseTo(1.664, 6);
    const undercut = report.undercut;
    if (undercut.status !== "ok") {
      throw new Error(undercut.reason);
    }
    expect(undercut.targetCarIdx).toBe(2);
    expect(undercut.gainS).toBeCloseTo(1.8, 1);
    expect(undercut.viable).toBe(false);
    expect(undercut.smallestViableLaps).toBe(2);
    expect(undercut.sameLap).toBe(true);
    expect(undercut.assumptions).toContain("out_lap_penalty_input");
    expect(undercut.assumptions).not.toContain("inferred_lap_count");
    const overcut = report.overcut;
    if (overcut.status !== "ok") {
      throw new Error(overcut.reason);
    }
    expect(overcut.targetCarIdx).toBe(2);
    expect(overcut.gainS).toBeCloseTo(-1.0, 1);
    expect(overcut.viable).toBe(false);
  });

  it("flags inferred lap counts on an undercut call", () => {
    // The race-start scenario above without CarIdxLapCompleted: the first
    // frame shows the grid (SessionState 3), so stints start at race start.
    const race = generateRivalRace({
      hz: 4,
      durationS: 640,
      withLapCompleted: false,
      cars: [
        {
          carIdx: 2,
          carNumber: "3",
          carClass: "GT3",
          startPos: 0.1,
          baseLapS: 90.0,
          degSPerLap: 0.2,
        },
        {
          carIdx: 3,
          carNumber: "99",
          carClass: "GT3",
          startPos: 0.05,
          baseLapS: 89.6,
          degSPerLap: 0.2,
        },
      ],
    });
    const frames = race.frames.map((f, i) =>
      i === 0 ? { ...f, SessionState: 3 } : f,
    );
    const report = ok(
      rivalReport(run(frames, 3), {
        playerCarIdx: 3,
        playerClass: "GT3",
        cars: info,
      }),
    );
    expect(report.undercut).toMatchObject({
      status: "ok",
      targetCarIdx: 2,
      sameLap: true,
      assumptions: expect.arrayContaining(["inferred_lap_count"]),
    });
  });

  it("says no_pace when the car ahead has no lap with a known stint", () => {
    // Car 2 is already on lap 1 when first seen, and never pits: its stint
    // start is unknown, so it has no intercept in the degradation model.
    // The player's own laps (laps 2 to 7, stint laps 1 to 6) are enough for
    // the fit.
    const race = generateRivalRace({
      hz: 4,
      durationS: 640,
      withLapCompleted: true,
      cars: [
        {
          carIdx: 2,
          carNumber: "3",
          carClass: "GT3",
          startPos: 1.1,
          baseLapS: 92.0,
          degSPerLap: 0.2,
        },
        {
          carIdx: 3,
          carNumber: "99",
          carClass: "GT3",
          startPos: 0.05,
          baseLapS: 89.6,
          degSPerLap: 0.2,
        },
      ],
    });
    const report = ok(
      rivalReport(run(race.frames, 3), {
        playerCarIdx: 3,
        playerClass: "GT3",
        cars: info,
      }),
    );
    expect(report.degradation).not.toBeNull();
    expect(report.undercut).toEqual({
      status: "insufficient_data",
      reason: "no_pace",
      targetCarIdx: 2,
    });
  });

  it("feeds the gap trend once per lap with the gap to the player", () => {
    // The rival laps 1 s quicker than the player and starts 0.1 lap ahead:
    // the gap to the player grows by about 1 s every lap.
    const race = generateRivalRace({
      hz: 4,
      durationS: 500,
      withLapCompleted: true,
      cars: [
        {
          carIdx: 0,
          carNumber: "1",
          carClass: "GT3",
          startPos: 3.0,
          baseLapS: 91,
        },
        {
          carIdx: 1,
          carNumber: "12",
          carClass: "GT3",
          startPos: 3.1,
          baseLapS: 90,
        },
      ],
    });
    const report = ok(
      rivalReport(run(race.frames, 0), {
        playerCarIdx: 0,
        playerClass: "GT3",
        cars: info,
      }),
    );
    const trend = report.rivals[0]?.gapTrend;
    expect(trend?.trend).toBe("opening");
    expect(trend?.rateSPerLap).toBeCloseTo(1, 1);
  });

  it("starts the gap trend over when the rival passes the player", () => {
    // Player laps in 91 s from 3.0; the rival in 90 s from 2.96111, so at
    // the rival's crossing of lap L the signed gap is L - 273 + 90 * 2.96111
    // = L - 6.5: -2.5, -1.5, -0.5 at laps 4 to 6. Once ahead, the gap is
    // read at the player's latest marker x (gap x - 6.5), which is 6.99,
    // 7.98, 8.97 at the rival's crossings of laps 7 to 9: 0.49, 1.48, 2.47.
    // Rival crossings: t(L) = 100 + (L - 2.96111) * 90.
    // After lap 8, on |gap| the five samples 2.5, 1.5, 0.5, 0.49, 1.48 would
    // read closing (-0.305 s/lap) while the rival pulls away; started over
    // at the pass there are two samples (stable). After lap 9: 0.49, 1.48,
    // 2.47, opening at 0.99 s/lap (mixed: +0.292).
    const race = generateRivalRace({
      hz: 4,
      durationS: 560,
      withLapCompleted: true,
      cars: [
        {
          carIdx: 0,
          carNumber: "1",
          carClass: "GT3",
          startPos: 3.0,
          baseLapS: 91,
        },
        {
          carIdx: 1,
          carNumber: "12",
          carClass: "GT3",
          startPos: 2.96111111111,
          baseLapS: 90,
        },
      ],
    });
    const context: RivalContext = {
      playerCarIdx: 0,
      playerClass: "GT3",
      cars: info,
    };
    const crossing = (lap: number) => 100 + (lap - 2.96111111111) * 90;
    let state = initialRivalState();
    const seen = new Map<number, RivalReport>();
    for (const f of race.frames) {
      state = stepRivals(state, f, context);
      for (const lap of [6, 8, 9]) {
        const t = crossing(lap) + 1;
        if (f.SessionTime > t - 0.25 && f.SessionTime <= t) {
          seen.set(lap, rivalReport(state, context));
        }
      }
    }
    const trendAfter = (lap: number) => {
      const report = seen.get(lap);
      return report === undefined ? undefined : ok(report).rivals[0];
    };
    // A second after crossing lap 6 the rival is at 6.01: gap 6.01 - 6.5.
    expect(trendAfter(6)?.gapToPlayerS).toBeCloseTo(-0.49, 6);
    expect(trendAfter(6)?.gapTrend).toEqual({
      trend: "closing",
      rateSPerLap: expect.closeTo(-1, 6),
    });
    expect(trendAfter(8)?.gapToPlayerS).toBeGreaterThan(0);
    expect(trendAfter(8)?.gapTrend).toEqual({
      trend: "stable",
      rateSPerLap: 0,
    });
    expect(trendAfter(9)?.gapTrend.trend).toBe("opening");
    expect(trendAfter(9)?.gapTrend.rateSPerLap).toBeCloseTo(0.99, 6);
  });

  it("does not change the state it is given", () => {
    const state = run([frame(0, [[0.1, 1]])]);
    const copy = structuredClone(state);
    stepRivals(state, frame(1, [[0.2, 1]]), { playerCarIdx: 0 });
    expect(state).toEqual(copy);
    expect(rivalGapS(state, 0, 0)).toBeNull();
  });
});

describe("holes: more than MAX_SAMPLE_GAP_S between frames", () => {
  const info = new Map<number, RivalCarInfo>([
    [0, { carNumber: "12", carClass: "GT3" }],
    [1, { carNumber: "3", carClass: "GT3" }],
  ]);
  const context: RivalContext = {
    playerCarIdx: 1,
    playerClass: "GT3",
    cars: info,
  };
  // Car 0 (A) ahead of car 1 (B, the player), both on SDK lap 3.
  const at = (t: number, a: number, b: number) =>
    frame(
      t,
      [
        [a, 1],
        [b, 2],
      ],
      { CarIdxLapCompleted: [3, 3] },
    );
  const noGap = {
    status: "insufficient_data",
    reason: "no_gap",
    targetCarIdx: 0,
  };

  it("reads no gap from crossings inside a hole (MCP's example)", () => {
    // At 0 s A is at .20 and B at .10; the next frame is 10 s later, A at
    // .40 and B at .30. Interpolated, B crossed .30 at 10 s and A at 5 s, a
    // 5 s gap, but A could have crossed .30 at almost any time in the hole.
    const state = run([at(0, 0.2, 0.1), at(10, 0.4, 0.3)], 1);
    expect(rivalGapS(state, 1, 0)).toBeNull();
    const report = ok(rivalReport(state, context));
    expect(report.player).toMatchObject({
      classPosition: 2,
      intervalToCarAheadS: null,
      gapToClassLeaderS: null,
    });
    expect(report.rivals[0]?.gapToPlayerS).toBeNull();
    expect(report.undercut).toEqual(noGap);
    expect(report.overcut).toEqual(noGap);
  });

  it("reads the gap again once both cars timed a marker after the hole", () => {
    // Both cars lap in 100 s (0.01 lap/s), 10 s apart, sampled every 0.5 s
    // up to 15 s (A at .25, B at .15). Then nothing for 10 s, in which A
    // loses 5 s: at 25 s A is at .30 and B at .25. From there both carry on
    // at 0.01 lap/s, 5 s apart.
    //   A crossed .26 to .30 in the hole, B .16 to .25.
    //   B crosses .26 at 26 s, but A's time there is unknown; walking back
    //   reaches B's own unknown crossing of .25, so there is still no gap,
    //   not the 10 s from before the hole.
    //   B crosses .31 at 31 s; A crossed it at 26 s: 5 s.
    const frames: RivalFrame[] = [];
    for (let t = 0; t <= 15; t += 0.5) {
      frames.push(at(t, 0.1 + 0.01 * t, 0.01 * t));
    }
    for (let t = 25; t <= 35; t += 0.5) {
      frames.push(at(t, 0.3 + 0.01 * (t - 25), 0.25 + 0.01 * (t - 25)));
    }
    const seen = new Map<number, RivalReport>();
    let state = initialRivalState();
    for (const f of frames) {
      state = stepRivals(state, f, context);
      seen.set(f.SessionTime, rivalReport(state, context));
    }
    const player = (t: number) => ok(seen.get(t) as RivalReport).player;
    // Before the hole: 10 s.
    expect(player(14.5)?.intervalToCarAheadS).toBeCloseTo(10, 9);
    for (const t of [25, 26.5, 30.5]) {
      expect(player(t)?.intervalToCarAheadS).toBeNull();
      expect(ok(seen.get(t) as RivalReport).undercut).toEqual(noGap);
    }
    for (const t of [31.5, 35]) {
      expect(player(t)?.intervalToCarAheadS).toBeCloseTo(5, 9);
      expect(player(t)?.gapToClassLeaderS).toBeCloseTo(5, 9);
      expect(
        ok(seen.get(t) as RivalReport).rivals[0]?.gapToPlayerS,
      ).toBeCloseTo(5, 9);
      // Past the gap check: what stops the call now is the missing model.
      expect(ok(seen.get(t) as RivalReport).undercut).toMatchObject({
        status: "insufficient_data",
        reason: "no_degradation_model",
      });
    }
  });

  it("reads no gap after a hole in which the car behind crossed no marker", () => {
    // MCP's follow-up. Both cars lap in 100 s, 10 s apart, sampled every
    // 0.5 s up to 20 s (A at .30, B at .20): a 10 s gap. Then nothing for
    // 10 s; at 30 s A is at .40 and B is still at .20 (stopped or spun), so
    // B crossed no marker in the hole and its latest marker, .20, was timed
    // before it. The old 10 s is not current: the gap stays null while B
    // sits there and until B times a marker after the hole. B moves off at
    // 0.01 lap/s from 40 s; it crosses .21 at 41 s, and A crossed .21 at
    // 11 s, so the gap is 30 s.
    const frames: RivalFrame[] = [];
    for (let t = 0; t <= 20; t += 0.5) {
      frames.push(at(t, 0.1 + 0.01 * t, 0.01 * t));
    }
    for (let t = 30; t <= 40; t += 0.5) {
      frames.push(at(t, 0.1 + 0.01 * t, 0.2));
    }
    for (let t = 40.5; t <= 42; t += 0.5) {
      frames.push(at(t, 0.1 + 0.01 * t, 0.2 + 0.01 * (t - 40)));
    }
    const seen = new Map<number, RivalReport>();
    let state = initialRivalState();
    for (const f of frames) {
      state = stepRivals(state, f, context);
      seen.set(f.SessionTime, rivalReport(state, context));
    }
    const player = (t: number) => ok(seen.get(t) as RivalReport).player;
    expect(player(20)?.intervalToCarAheadS).toBeCloseTo(10, 9);
    for (const t of [30, 35, 40.5]) {
      expect(player(t)?.intervalToCarAheadS).toBeNull();
      expect(ok(seen.get(t) as RivalReport).undercut).toEqual(noGap);
    }
    expect(player(41.5)?.intervalToCarAheadS).toBeCloseTo(30, 9);
  });

  // Car 1 (91 s laps, one green lap first) makes one 30 s stop over 0.1 lap;
  // the player, car 0, laps in 90 s. Crossing 4 of car 1 is at 195.55 s.
  // Each case hides part of the stop. The stop counts, but its pit-lane
  // time is unknown and it gives no pit-loss sample. Where the car may have
  // crossed the line unseen, the lap of the edge is unknown too.
  it.each<{
    name: string;
    entryAbs: number;
    holes?: (pit: {
      inS: number;
      outS: number;
    }) => { fromS: number; toS: number }[];
    edit?: (f: RivalFrame, pit: { inS: number; outS: number }) => RivalFrame;
    pit: Record<string, unknown>;
  }>([
    {
      // Entry at 4.92 (279.25 s); the hole runs from 4.903 to 4.925.
      name: "the pit entry is in a hole",
      entryAbs: 4.92,
      holes: (pit) => [{ fromS: pit.inS - 1.5, toS: pit.inS + 1.5 }],
      pit: { stops: 1, lastStopLap: 5, lastPitLaneTimeS: null, stintLaps: 1 },
    },
    {
      // Exit at 5.020 (309.25 s); the hole runs from 5.015 to 5.036.
      name: "the pit exit is in a hole",
      entryAbs: 4.92,
      holes: (pit) => [{ fromS: pit.outS - 1.5, toS: pit.outS + 1.5 }],
      pit: { stops: 1, lastStopLap: 5, lastPitLaneTimeS: null, stintLaps: 1 },
    },
    {
      // CarIdxOnPitRoad drops for one frame mid-lane (4.970), and the next
      // frame comes after the real exit (5.036): the exit could be anywhere
      // in between, on either side of the line.
      name: "a pit-road drop is followed by a hole over the exit",
      entryAbs: 4.92,
      holes: (pit) => [{ fromS: pit.inS + 15, toS: pit.outS + 1.5 }],
      edit: (f, pit) =>
        f.SessionTime === pit.inS + 15
          ? { ...f, CarIdxOnPitRoad: [false, false] }
          : f,
      pit: {
        stops: 1,
        lastStopLap: 5,
        lastPitLaneTimeS: null,
        stintLaps: null,
      },
    },
    {
      // The slot is empty for 2 s over the entry: back on pit road unseen.
      name: "the slot is empty over the pit entry",
      entryAbs: 4.92,
      edit: (f, pit) =>
        f.SessionTime > pit.inS - 1 && f.SessionTime < pit.inS + 1
          ? {
              ...f,
              CarIdxLapDistPct: [f.CarIdxLapDistPct[0] ?? 0, -1],
              CarIdxPosition: [1, 0],
              CarIdxLapCompleted: [f.CarIdxLapCompleted?.[0] ?? 0, -1],
            }
          : f,
      pit: {
        stops: 1,
        lastStopLap: null,
        lastPitLaneTimeS: null,
        stintLaps: 1,
      },
    },
    {
      // The same drop, then the slot is empty until after the real exit:
      // back from it off pit road, the exit was not seen confirmed.
      name: "the slot empties after a pit-road drop, over the exit",
      entryAbs: 4.92,
      edit: (f, pit) =>
        f.SessionTime === pit.inS + 15
          ? { ...f, CarIdxOnPitRoad: [false, false] }
          : f.SessionTime > pit.inS + 15 && f.SessionTime < pit.outS + 1.5
            ? {
                ...f,
                CarIdxLapDistPct: [f.CarIdxLapDistPct[0] ?? 0, -1],
                CarIdxPosition: [1, 0],
                CarIdxOnPitRoad: [false, false],
                CarIdxLapCompleted: [f.CarIdxLapCompleted?.[0] ?? 0, -1],
              }
            : f,
      pit: {
        stops: 1,
        lastStopLap: 5,
        lastPitLaneTimeS: null,
        stintLaps: null,
      },
    },
    {
      // Exit at 4.990 (306.5 s); the hole runs from 4.986 to 5.012, over
      // the line: the out lap could end at crossing 5 or 6.
      name: "the pit exit is in a hole over the line",
      entryAbs: 4.89,
      holes: (pit) => [{ fromS: pit.outS - 1, toS: pit.outS + 2 }],
      pit: {
        stops: 1,
        lastStopLap: 5,
        lastPitLaneTimeS: null,
        stintLaps: null,
      },
    },
    {
      // Entry at 4.994 (286 s); the hole runs from 4.972 to 5.001, over
      // the line: the entry could be on lap 5 or 6.
      name: "the pit entry is in a hole over the line",
      entryAbs: 4.995,
      holes: (pit) => [{ fromS: pit.inS - 2, toS: pit.inS + 2 }],
      pit: {
        stops: 1,
        lastStopLap: null,
        lastPitLaneTimeS: null,
        stintLaps: 1,
      },
    },
  ])("times no stop when $name", ({ entryAbs, holes, edit, pit }) => {
    const spec = {
      hz: 4,
      durationS: 300,
      withLapCompleted: true,
      cars: [
        {
          carIdx: 0,
          carNumber: "1",
          carClass: "GT3",
          startPos: 3.0,
          baseLapS: 90,
        },
        {
          carIdx: 1,
          carNumber: "12",
          carClass: "GT3",
          startPos: 2.95,
          baseLapS: 91,
          pits: [{ entryAbs, laneTimeS: 30, laneSpan: 0.1 }],
        },
      ],
    };
    const full = generateRivalRace(spec);
    const stop = full.pitTimes(1)[0];
    if (stop === undefined) {
      throw new Error("no stop");
    }
    const race = generateRivalRace({ ...spec, holes: holes?.(stop) ?? [] });
    const frames = race.frames.map((f) => edit?.(f, stop) ?? f);
    const context: RivalContext = {
      playerCarIdx: 0,
      playerClass: "GT3",
      cars: race.info,
    };
    // Seen whole, the stop is timed: 30 s, and 30 - 0.1 * 91 = 20.9 s lost.
    const whole = ok(rivalReport(run(full.frames, 0), context));
    expect(whole.rivals[0]?.pit.lastPitLaneTimeS).toBeCloseTo(30, 9);
    expect(whole.pitLoss?.valueS).toBeCloseTo(20.9, 6);
    const report = ok(rivalReport(run(frames, 0), context));
    expect(report.rivals[0]?.pit).toEqual({ inPitLane: false, ...pit });
    expect(report.pitLoss).toBeNull();
  });

  it("does not report an earlier stop's pit-lane time for an untimed one", () => {
    // Car 1 stops twice, 30 s each over 0.1 lap: at 4.92 (timed: 30 s, a
    // 20.9 s sample) and at 6.92 (482.25 s), whose entry is in a hole. The
    // last stop's pit-lane time is unknown, not the first stop's 30 s.
    const spec = {
      hz: 4,
      durationS: 450,
      withLapCompleted: true,
      cars: [
        {
          carIdx: 0,
          carNumber: "1",
          carClass: "GT3",
          startPos: 3.0,
          baseLapS: 90,
        },
        {
          carIdx: 1,
          carNumber: "12",
          carClass: "GT3",
          startPos: 2.95,
          baseLapS: 91,
          pits: [
            { entryAbs: 4.92, laneTimeS: 30, laneSpan: 0.1 },
            { entryAbs: 6.92, laneTimeS: 30, laneSpan: 0.1 },
          ],
        },
      ],
    };
    const second = generateRivalRace(spec).pitTimes(1)[1];
    if (second === undefined) {
      throw new Error("no second stop");
    }
    expect(second.inS).toBeCloseTo(482.25, 9);
    const race = generateRivalRace({
      ...spec,
      holes: [{ fromS: second.inS - 1.5, toS: second.inS + 1.5 }],
    });
    const report = ok(
      rivalReport(run(race.frames, 0), {
        playerCarIdx: 0,
        playerClass: "GT3",
        cars: race.info,
      }),
    );
    expect(report.rivals[0]?.pit).toMatchObject({
      stops: 2,
      lastStopLap: 7,
      lastPitLaneTimeS: null,
    });
    expect(report.pitLoss).toEqual({
      valueS: expect.closeTo(20.9, 6),
      source: "observed",
      stops: 1,
    });
  });
});

describe("when a pit call can be used", () => {
  /**
   * Player (car 0) 0.01 laps behind car 1 from the grid, both 60 s plus
   * 0.2 s per lap of tyre age. Lap n takes 60 + 0.2 (n - 1), so 12 laps take
   * 720 + 13.2 = 733.2 s and at 760 s both are on lap 13, stint lap 12.
   * Undercut gain: 0.2 * 12 = 2.4 s. The interval is 0.01 * 60 = 0.6 s from
   * the grid (lap 1), and equal cars keep it: 2.4 > 0.6 + 0.5, viable.
   */
  const race = generateRivalRace({
    hz: 2,
    durationS: 760,
    t0: 0,
    withLapCompleted: true,
    cars: [0, 1].map((carIdx) => ({
      carIdx,
      carNumber: String(carIdx),
      carClass: "GT3",
      startPos: 0.02 + 0.01 * carIdx,
      baseLapS: 60,
      degSPerLap: 0.2,
    })),
  });
  const context: RivalContext = {
    playerCarIdx: 0,
    playerClass: "GT3",
    cars: race.info,
  };
  const before = run(race.frames.slice(0, -1));
  const last = race.frames.at(-1) as RivalFrame;
  const undercut = (
    extra: Partial<RivalFrame> = {},
    options = {},
    isRace?: boolean | null,
  ) =>
    ok(
      rivalReport(
        stepRivals(before, { ...last, ...extra }, { playerCarIdx: 0 }),
        { ...context, isRace },
        options,
      ),
    ).undercut;
  const withheld = (reason: string) => ({
    status: "insufficient_data",
    reason,
    targetCarIdx: 1,
  });

  it("calls the undercut viable on a green lap mid-race", () => {
    expect(undercut()).toMatchObject({
      status: "ok",
      viable: true,
      gainS: expect.closeTo(2.4, 2),
      intervalS: expect.closeTo(0.62, 1),
    });
  });

  it.each([
    ["the player is on pit road", [true, false]],
    ["the car ahead is on pit road", [false, true]],
  ])("withholds it when %s", (_name, CarIdxOnPitRoad) => {
    expect(undercut({ CarIdxOnPitRoad })).toEqual(withheld("in_pits"));
  });

  it.each([
    ["caution", 0x4000],
    ["caution waving", 0x8000],
    ["red", 0x0010],
    ["one lap to green", 0x0200],
  ])("withholds it under a full-course flag: %s", (_name, SessionFlags) => {
    expect(undercut({ SessionFlags })).toEqual(withheld("caution"));
  });

  it("keeps it under a local yellow", () => {
    expect(undercut({ SessionFlags: 0x0008 })).toMatchObject({ viable: true });
  });

  it("withholds it when no race is running", () => {
    expect(undercut({ SessionFlags: 0x0001 })).toEqual(withheld("not_racing"));
    expect(undercut({ SessionState: 5 })).toEqual(withheld("not_racing"));
    expect(undercut({ SessionState: 3 })).toEqual(withheld("not_racing"));
    expect(undercut({}, {}, false)).toEqual(withheld("not_racing"));
  });

  it("stays withheld when the checkered bit drops again", () => {
    const flagged = stepRivals(
      before,
      { ...last, SessionFlags: 0x0001 },
      { playerCarIdx: 0 },
    );
    const after = stepRivals(flagged, last, { playerCarIdx: 0 });
    expect(ok(rivalReport(after, context)).undercut).toEqual(
      withheld("not_racing"),
    );
  });

  it("needs this lap, the lap the car ahead stays out and its out lap", () => {
    expect(undercut({}, { lapsRemaining: 3 })).toMatchObject({ viable: true });
    for (const lapsRemaining of [2, 1, 0]) {
      expect(undercut({}, { lapsRemaining })).toEqual(
        withheld("too_few_laps_left"),
      );
    }
    expect(undercut({ SessionFlags: 0x0002 })).toEqual(
      withheld("too_few_laps_left"),
    );
  });

  it("withholds it when it isn't known how much of the race is left", () => {
    expect(undercut({}, { lapsRemaining: null })).toEqual(
      withheld("distance_unknown"),
    );
    // The white flag tells enough.
    expect(undercut({ SessionFlags: 0x0002 }, { lapsRemaining: null })).toEqual(
      withheld("too_few_laps_left"),
    );
  });

  it("withholds it, and still ranks the cars, when the session's type is unknown", () => {
    expect(undercut({}, { lapsRemaining: 20 }, null)).toEqual(
      withheld("session_type_unknown"),
    );
    const report = (isRace: boolean | null) =>
      ok(rivalReport(before, { ...context, isRace }, { lapsRemaining: 20 }));
    expect(report(null).player).toEqual(report(true).player);
    expect(report(null).rivals).toEqual(report(true).rivals);
  });

  it("offers no longer window than the race has laps for", () => {
    // Margin 3 s: needed 0.6 + 3 = 3.6. gain(1) = 2.4, gain(2) = 4.8.
    expect(undercut({}, { marginS: 3, lapsRemaining: 4 })).toMatchObject({
      viable: false,
      smallestViableLaps: 2,
    });
    expect(undercut({}, { marginS: 3, lapsRemaining: 3 })).toMatchObject({
      viable: false,
      smallestViableLaps: null,
    });
  });
});

describe("pit calls on thin evidence", () => {
  type Extra = (crossing: number) => number;
  const twoCars = (player: Extra, ahead: Extra, durationS: number) => {
    const race = generateRivalRace({
      hz: 2,
      durationS,
      t0: 0,
      withLapCompleted: true,
      cars: [0, 1].map((carIdx) => ({
        carIdx,
        carNumber: String(carIdx),
        carClass: "GT3",
        startPos: 0.02 + 0.01 * carIdx,
        baseLapS: 60,
        degSPerLap: 0.2,
        extraS: carIdx === 0 ? player : ahead,
      })),
    });
    return ok(
      rivalReport(run(race.frames), {
        playerCarIdx: 0,
        playerClass: "GT3",
        cars: race.info,
      }),
    ).undercut;
  };

  it("withholds a gain smaller than its own uncertainty", () => {
    // Both cars' laps alternate 0.8 s fast (odd) and slow (even). They do it
    // together, so the interval stays 0.6 s and 1.1 s is needed; the gain is
    // about the usual 2.4 s, 1.3 s more. Its error: laps 2 to 12 are timed,
    // 11 per car, so the scatter is sqrt(22 * 0.8^2 / (22 - 3)) = 0.86 s a
    // lap; stint laps 1 to 11 spread 110 per car, and the gain carries the
    // slope over 12 laps:
    // 2 * (1 + 2 / 19) * 0.86 * sqrt(2 / 11 + 12^2 / 220) = 1.7 s.
    const both = (s: number) => (n: number) => (n % 2 === 0 ? s : -s);
    expect(twoCars(both(0.8), both(0.8), 760)).toEqual({
      status: "insufficient_data",
      reason: "no_degradation_model",
      targetCarIdx: 1,
    });
    // A tenth of that scatter leaves 0.17 s: the call stands.
    expect(twoCars(both(0.08), both(0.08), 760)).toMatchObject({
      status: "ok",
      viable: true,
    });
  });

  it("has no pace for a car without a steady one", () => {
    // The player's laps are exact and car 1's alternate 1.2 s fast and slow.
    // Leaving out its five fast ones would make it a slow car, 1.2 s a lap
    // easier to undercut than it is.
    const uneven = (n: number) => (n % 2 === 0 ? 1.2 : -1.2);
    expect(twoCars(() => 0, uneven, 760)).toEqual({
      status: "insufficient_data",
      reason: "no_pace",
      targetCarIdx: 1,
    });
  });

  it("needs three laps from each car in its current stint", () => {
    const zero = () => 0;
    // At 200 s both are on lap 4: laps 2 and 3 are timed, lap 1 started off
    // the line. At 260 s laps 2 to 4 are, six between the two cars.
    expect(twoCars(zero, zero, 200).status).toBe("insufficient_data");
    expect(twoCars(zero, zero, 260).status).toBe("ok");
  });
});

describe("class order outside a running race", () => {
  const cars = new Map<number, RivalCarInfo>([
    [1, { carNumber: "12", carClass: "GT3" }],
    [2, { carNumber: "3", carClass: "GT3" }],
  ]);
  // The SDK has car 1 first, then the player, then car 2. By distance driven
  // it is the other way round: 5.2, 6.5 and 7.4 laps.
  const slots: Slot[] = [
    [0.5, 2],
    [0.2, 1],
    [0.4, 3],
  ];
  const laps = { CarIdxLapCompleted: [6, 5, 7] };
  const order = (extra: Partial<RivalFrame>, isRace?: boolean) => {
    const report = ok(
      rivalReport(run([frame(0, slots, { ...laps, ...extra })]), {
        playerCarIdx: 0,
        playerClass: "GT3",
        cars,
        isRace,
      }),
    );
    return [
      report.player?.classPosition,
      ...[1, 2].map(
        (idx) => report.rivals.find((r) => r.carIdx === idx)?.classPosition,
      ),
    ];
  };

  it("is by distance while the race runs", () => {
    expect(order({})).toEqual([2, 3, 1]);
  });

  it.each([
    ["practice or qualifying", {}, false],
    ["the checkered flag", { SessionFlags: 0x0001 }, true],
    ["cool-down", { SessionState: 6 }, true],
    ["the grid", { SessionState: 3 }, true],
  ])("is the SDK's in or after %s", (_name, extra, isRace) => {
    expect(order(extra, isRace)).toEqual([2, 1, 3]);
  });

  it("gives no interval between best-lap positions", () => {
    // Car 1 first, and ahead on the road too: 1 s in a race.
    const frames = [0, 1, 2, 3].map((t) =>
      frame(
        t,
        [
          [0.5 + 0.01 * t, 2],
          [0.51 + 0.01 * t, 1],
        ],
        { CarIdxLapCompleted: [5, 5] },
      ),
    );
    const standing = (isRace: boolean) =>
      ok(
        rivalReport(run(frames), {
          playerCarIdx: 0,
          playerClass: "GT3",
          cars,
          isRace,
        }),
      ).player;
    expect(standing(true)?.intervalToCarAheadS).toBeCloseTo(1, 9);
    expect(standing(false)).toMatchObject({
      classPosition: 2,
      intervalToCarAheadS: null,
      gapToClassLeaderS: null,
      lapsToClassLeader: null,
    });
  });
});

describe("gap to a car that just passed, and while standing", () => {
  // The player crosses marker 0.50 at 0.5 s and stops at 0.506. Car 1 does
  // 0.022 laps a second from 0.490 at 1 s: at 0.50 after 1.4545 s, ahead of
  // the player at 2 s, and past 0.51, the marker the player has yet to
  // reach, at 1.909 s.
  const cars = new Map<number, RivalCarInfo>([
    [1, { carNumber: "12", carClass: "GT3" }],
  ]);
  const at = (untilS: number, extra: Partial<RivalFrame> = {}) => {
    const frames: RivalFrame[] = [];
    for (let t = 0; t <= untilS; t += 1) {
      const player = t === 0 ? 0.495 : t === 1 ? 0.505 : 0.506;
      const rival = 0.49 + 0.022 * (t - 1);
      const passed = rival > player;
      frames.push(
        frame(
          t,
          [
            [player, passed ? 2 : 1],
            [rival, passed ? 1 : 2],
          ],
          { CarIdxLapCompleted: [5, 5], ...(t === untilS ? extra : {}) },
        ),
      );
    }
    return ok(
      rivalReport(run(frames), {
        playerCarIdx: 0,
        playerClass: "GT3",
        cars,
      }),
    );
  };

  it("is null, not negative, when the car behind was first at the marker", () => {
    const report = at(2);
    expect(report.player?.classPosition).toBe(2);
    expect(report.player?.intervalToCarAheadS).toBeNull();
    expect(report.player?.gapToClassLeaderS).toBeNull();
    expect(report.rivals[0]?.gapToPlayerS).toBeNull();
    expect(report.undercut).toMatchObject({ reason: "no_gap" });
  });

  it("grows while the car behind stands still", () => {
    // Now minus 1.909 s.
    expect(at(12).player?.intervalToCarAheadS).toBeCloseTo(10.09, 2);
    expect(at(22).player?.intervalToCarAheadS).toBeCloseTo(20.09, 2);
    expect(at(22).rivals[0]?.gapToPlayerS).toBeCloseTo(20.09, 2);
  });

  it("does not grow once the race is over", () => {
    expect(
      at(22, { SessionFlags: 0x0001 }).player?.intervalToCarAheadS,
    ).toBeNull();
  });
});

describe("a car towed to a stall near the line", () => {
  it("goes by CarIdxLapCompleted once the counter has had time to catch up", () => {
    // Car 1 is towed from 5.70 back to 0.02 on the same lap: 5 laps
    // completed throughout, so 5.02.
    const towed = (untilS: number) => {
      const frames: RivalFrame[] = [];
      for (let t = 0; t <= untilS; t += 1) {
        frames.push(
          frame(
            t,
            [
              [0.5, 2],
              [t < 2 ? 0.7 : 0.02, 1, t >= 2],
            ],
            { CarIdxLapCompleted: [5, 5] },
          ),
        );
      }
      return rivalRacePosition(run(frames), 1);
    };
    // For two seconds it may be a crossing the counter has yet to show.
    expect(towed(3)).toBeCloseTo(6.02, 9);
    expect(towed(5)).toBeCloseTo(5.02, 9);
    expect(towed(60)).toBeCloseTo(5.02, 9);
  });
});

describe("forgetRivals", () => {
  it("starts a slot's stops, pace and stint over and keeps the others", () => {
    const race = generateRivalRace({
      hz: 2,
      durationS: 300,
      withLapCompleted: true,
      cars: [0, 1, 2].map((carIdx) => ({
        carIdx,
        carNumber: String(carIdx),
        carClass: "GT3",
        startPos: 3 + 0.1 * carIdx,
        baseLapS: 60,
        pits: [{ entryAbs: 6.3, laneTimeS: 10, laneSpan: 0.1 }],
      })),
    });
    const context: RivalContext = {
      playerCarIdx: 0,
      playerClass: "GT3",
      cars: race.info,
    };
    const state = run(race.frames);
    const copy = structuredClone(state);
    const forgotten = forgetRivals(state, [1, 40]);
    expect(state).toEqual(copy);
    const next = stepRivals(
      forgotten,
      { ...(race.frames.at(-1) as RivalFrame), SessionTime: 400.5 },
      context,
    );
    const rivals = ok(rivalReport(next, context)).rivals;
    expect(rivals.find((r) => r.carIdx === 1)).toMatchObject({
      recentPaceS: null,
      pit: {
        stops: 0,
        lastStopLap: null,
        lastPitLaneTimeS: null,
        stintLaps: null,
      },
    });
    expect(rivals.find((r) => r.carIdx === 2)).toMatchObject({
      recentPaceS: expect.closeTo(60, 6),
      pit: { stops: 1, lastPitLaneTimeS: expect.closeTo(10, 6) },
    });
    expect(forgetRivals(state, [40])).toBe(state);
  });
});

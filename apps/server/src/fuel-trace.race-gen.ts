/**
 * Synthetic races for the fuel audit, and a lap count worked out without the
 * engine's code. Test only. `fuel-trace.test.ts` explains what is compared.
 *
 * Nothing here comes from a real recording. The flag, the clock and
 * `SessionLapsRemainEx` follow the working assumptions in AGENTS.md (EVA-63).
 *
 * The order of the random draws is part of each seed. Changing it changes
 * every race.
 */
import { readFileSync } from "node:fs";
import { type LapsLeft, lapsLeft } from "@pitcrew/core";
import {
  type RawSdkFrame,
  rawSdkSchema,
  relayRawFrameMessageSchema,
  type StrategyMessage,
  sessionInfoMessageSchema,
} from "@pitcrew/protocol";
import { StrategyEngine } from "./strategy.js";

const canonical = JSON.parse(
  readFileSync(
    new URL(
      "../../../packages/protocol/fixtures/canonical.json",
      import.meta.url,
    ),
    "utf8",
  ),
);
const RAW = relayRawFrameMessageSchema.parse(canonical.relayRawFrame);
const INFO = sessionInfoMessageSchema.parse(canonical.sessionInfo);

const SESSION = "fuel-trace";
/** Car 1 is the player. */
const PLAYER = 1;
const HZ = 5;
/** Seconds on the grid before the start. */
const GREEN_AT = 5;
const CAUTION = 0x4000;
const FILL_LITERS_PER_S = 2.7;

interface Pit {
  lap: number;
  /** Seconds stopped. */
  loss: number;
  /** Liters taken, or "card" for what the card asked on the way in. */
  add?: number | "card";
}

interface Car {
  /** Mean lap time, s. */
  lapS: number;
  /** Lap-time spread, as a share of `lapS`. */
  sigma: number;
  grid: number;
  pits: Pit[];
  retireAt?: number;
}

export interface Race {
  seed: number;
  cars: Car[];
  /** The race is limited by one of these. */
  laps?: number;
  time?: number;
  tank: number;
  perLap: number;
  /** Spread of the burn per lap, as a share of `perLap`. */
  fuelSigma: number;
  startFuel: number;
  caution: { from: number; to: number }[];
  /** True when the frame at this time is lost. */
  drop: (t: number) => boolean;
  /** How far distance runs ahead of time within a lap. */
  speedSkew: number;
  /** The leader's distance reads -1 now and then. */
  leaderSlotGaps: boolean;
}

function rng(seed: number) {
  let a = seed >>> 0;
  const u = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const normal = () =>
    Math.sqrt(-2 * Math.log(1 - u())) * Math.cos(2 * Math.PI * u());
  return { u, normal };
}

function at<T>(items: readonly T[], index: number): T {
  const item = items[index];
  if (item === undefined) {
    throw new Error(`nothing at ${index}`);
  }
  return item;
}

export function raceFor(seed: number): Race {
  const { u } = rng(seed * 7919 + 3);
  const pick = <T>(items: readonly T[]) =>
    at(items, Math.floor(u() * items.length));

  const carCount = 2 + Math.floor(u() * 3);
  const lapS = pick([30, 45, 60]);
  const timed = u() < 0.4;
  const laps = timed ? undefined : 6 + Math.floor(u() * 16);
  const time = timed ? lapS * (6 + u() * 14) : undefined;
  const length = laps ?? (time ?? 0) / lapS;
  const pitsFor = (mine: boolean): Pit[] =>
    u() < 0.5
      ? [
          {
            lap: 2 + Math.floor(u() * (length - 2)),
            loss: lapS * (0.1 + u() * 0.6),
            ...(mine ? { add: pick<number | "card">(["card", 0, 5, 20]) } : {}),
          },
        ]
      : [];
  const slots = [...Array(carCount).keys()].sort(() => u() - 0.5);
  const cars = slots.map(
    (slot, car): Car => ({
      lapS: lapS * (1 + (u() - 0.35) * pick([0, 0.02, 0.2, 0.5])),
      sigma: pick([0, 0.005, 0.02]),
      grid: 0.01 + 0.008 * slot,
      pits: pitsFor(car === PLAYER),
      ...(car !== PLAYER && u() < 0.15
        ? { retireAt: lapS * u() * length }
        : {}),
    }),
  );
  const perLap = 1.5 + u() * 2;
  const tank = pick([perLap * 1.3, perLap * 5, perLap * 12, 100]);
  const fuelSigma = pick([0, 0, 0.01, 0.03]);
  const dropAt = u() * length * lapS;
  const dropLen = pick([0, 0, 0.8, 1.5, 5, lapS * 0.6, lapS * 1.3]);
  const dropShare = pick([0, 0, 0, 0.05]);
  const leaderSlotGaps = u() < 0.1;
  const drops = rng(seed + 99);
  u();
  const startFuel = Math.min(tank, perLap * length * (0.4 + u() * 0.8));
  const caution: Race["caution"] = [];
  if (u() < 0.3) {
    const from = u() * length * lapS;
    caution.push({ from, to: from + lapS * u() * 2 });
  }
  return {
    seed,
    cars,
    ...(laps === undefined ? {} : { laps }),
    ...(time === undefined ? {} : { time }),
    tank,
    perLap,
    fuelSigma,
    startFuel,
    caution,
    drop: (t) =>
      (t > dropAt && t < dropAt + dropLen) ||
      (dropShare > 0 && drops.u() < dropShare),
    speedSkew: pick([0, 0.3]),
    leaderSlotGaps,
  };
}

export type Edit = (race: Race) => Race;

export const NO_RIVAL_STOPS: Edit = (race) => ({
  ...race,
  cars: race.cars.map((car, index) =>
    index === PLAYER ? car : { ...car, pits: [] },
  ),
});
export const STEADY_LAPS: Edit = (race) => ({
  ...race,
  cars: race.cars.map((car) => ({ ...car, sigma: 0 })),
});
export const EVEN_SPEED_AND_BURN: Edit = (race) => ({
  ...race,
  speedSkew: 0,
  fuelSigma: 0,
});

interface Row {
  /** Seconds since the start. */
  t: number;
  frame: RawSdkFrame;
  fuel: StrategyMessage["payload"]["fuel"];
  laps: LapsLeft;
  /** Liters really on board, and really burned since the start. */
  onBoard: number;
  burned: number;
  leader: number;
}

interface Run {
  rows: Row[];
  leaderFinishS: number;
  /** Liters burned when the player finished. */
  burnedAtFinish: number;
}

/** Drives the race and feeds each frame to a fresh `StrategyEngine`. */
function drive(race: Race): Run {
  const engine = new StrategyEngine();
  engine.accept({
    ...INFO,
    sessionId: SESSION,
    payload: {
      ...INFO.payload,
      player: { ...INFO.payload.player, carIdx: PLAYER },
    },
  });
  const { normal } = rng(race.seed);
  const dt = 1 / HZ;
  const cars = race.cars.map((car) => ({
    car,
    lapT: car.lapS,
    // Laps done. -1 is on the grid, before the first crossing.
    done: -1,
    frac: 1 - car.grid,
    pitted: new Set<number>(),
    stopLeft: 0,
    onPit: false,
    finished: false,
    out: false,
  }));
  const player = at(cars, PLAYER);
  const distOf = (frac: number) =>
    Math.min(
      Math.max(
        frac + (race.speedSkew * Math.sin(2 * Math.PI * frac)) / (2 * Math.PI),
        0,
      ),
      0.999999,
    );

  let fuel = race.startFuel;
  let burned = 0;
  let lapFuel = race.perLap;
  let toFill = 0;
  let flag = false;
  let leaderFinishS = Number.NaN;
  let burnedAtFinish = Number.NaN;
  let endAt = Number.POSITIVE_INFINITY;
  let order = cars.map((_, index) => index);
  let card: StrategyMessage | null = null;
  let seq = 0;
  const rows: Row[] = [];

  for (let i = 0; i * dt <= Math.min(endAt, 5 * 3600); i += 1) {
    const t = i * dt - GREEN_AT;
    const green = t >= 0;
    const caution = race.caution.some(({ from, to }) => t >= from && t < to);
    const leaderNow = at(order, 0);
    for (const [index, state] of green ? cars.entries() : []) {
      const mine = index === PLAYER;
      if (state.out) {
        continue;
      }
      if (state.car.retireAt !== undefined && t >= state.car.retireAt) {
        state.out = true;
        continue;
      }
      if (state.stopLeft > 0) {
        state.stopLeft -= dt;
        if (mine && toFill > 0) {
          const taken = Math.min(toFill, FILL_LITERS_PER_S * dt);
          fuel += taken;
          toFill -= taken;
          if (toFill > 0 && state.stopLeft <= 0) {
            state.stopLeft = dt;
          }
        }
        continue;
      }
      const pit = state.car.pits.find(
        ({ lap }) => lap === state.done + 1 && !state.pitted.has(lap),
      );
      if (pit !== undefined && state.frac >= 0.95) {
        state.onPit = true;
      }
      if (pit !== undefined && state.frac >= 0.98) {
        state.pitted.add(pit.lap);
        state.stopLeft = pit.loss;
        if (mine) {
          const plan = card?.payload.fuel;
          const asked = plan?.status === "estimated" ? plan.litersToAdd : 0;
          toFill = Math.min(
            pit.add === "card" ? asked : (pit.add ?? 0),
            race.tank - fuel,
          );
        }
        continue;
      }
      if (
        state.onPit &&
        state.pitted.size > 0 &&
        state.frac >= 0.05 &&
        state.frac < 0.5
      ) {
        state.onPit = false;
      }
      const step = (dt / state.lapT) * (caution ? 0.55 : 1);
      state.frac += step;
      if (mine && !state.finished) {
        const used = lapFuel * step * (caution ? 0.6 : 1);
        fuel -= used;
        burned += used;
      }
      if (state.frac < 1) {
        continue;
      }
      state.frac -= 1;
      state.done += 1;
      state.lapT = state.car.lapS * (1 + state.car.sigma * normal());
      if (mine) {
        lapFuel = race.perLap * (1 + race.fuelSigma * normal());
      }
      if (flag) {
        state.finished = true;
      } else if (
        index === leaderNow &&
        ((race.laps !== undefined && state.done >= race.laps) ||
          (race.time !== undefined && t >= race.time))
      ) {
        flag = true;
        leaderFinishS = t;
        state.finished = true;
      }
      if (mine && state.finished && Number.isNaN(burnedAtFinish)) {
        burnedAtFinish = burned;
        endAt = i * dt + 3;
      }
    }
    if (!flag) {
      const progress = (index: number) =>
        at(cars, index).done + at(cars, index).frac;
      order = cars
        .map((_, index) => index)
        .sort(
          (a, b) =>
            Number(at(cars, a).out) - Number(at(cars, b).out) ||
            progress(b) - progress(a),
        );
    }
    const leader = at(order, 0);
    const shownFuel = Math.fround(Math.max(0, fuel));
    const distances = cars.map((state) =>
      state.out ? -1 : distOf(state.frac),
    );
    const sessionTime = 100 + i * dt;
    if (
      race.leaderSlotGaps &&
      leader !== PLAYER &&
      Math.floor(sessionTime / 7) % 3 === 0
    ) {
      distances[leader] = -1;
    }
    const frame: RawSdkFrame = {
      ...RAW.payload,
      SessionTime: sessionTime,
      SessionTick: i,
      SessionNum: 2,
      SessionState: flag ? 5 : green ? 4 : 3,
      SessionFlags: (flag ? 1 : 0) | (caution ? CAUTION : 0),
      SessionTimeRemain:
        race.time === undefined
          ? 604800 - i * dt
          : Math.max(0, green ? race.time - t : race.time),
      SessionLapsRemainEx:
        race.laps === undefined
          ? 32767
          : Math.max(0, race.laps - Math.max(0, at(cars, leader).done)),
      Lap: player.done + 1,
      LapDistPct: distOf(player.frac),
      FuelLevel: shownFuel,
      FuelLevelPct: Math.min(1, Math.fround(shownFuel / race.tank)),
      PlayerCarInPitStall: player.stopLeft > 0,
      OnPitRoad: player.onPit,
      PlayerTrackSurface: player.stopLeft > 0 ? 1 : 3,
      CarIdxLapDistPct: distances,
      CarIdxPosition: cars.map((_, index) => order.indexOf(index) + 1),
      CarIdxOnPitRoad: cars.map((state) => state.onPit),
      CarIdxLastLapTime: cars.map((state) =>
        state.done >= 1 ? state.lapT : -1,
      ),
      CarIdxLapCompleted: cars.map((state) => state.done),
    };
    if (i % 997 === 0) {
      rawSdkSchema.parse(frame);
    }
    if (race.drop(t)) {
      continue;
    }
    card = engine.accept({
      ...RAW,
      sessionId: SESSION,
      seq: seq++,
      payload: frame,
    });
    const tracker = engine.trackerFor(SESSION);
    if (card === null || tracker === null) {
      throw new Error("the engine sent no plan");
    }
    rows.push({
      t,
      frame,
      fuel: card.payload.fuel,
      laps: lapsLeft(tracker, frame, { isRace: true }),
      onBoard: fuel,
      burned,
      leader,
    });
  }
  return { rows, leaderFinishS, burnedAtFinish };
}

/**
 * The laps the player still drives if every car keeps its pace from here and
 * nobody stops again. It uses the race's own lap times and length, not the
 * engine's. Null when the leader's place on track is not in the frame.
 */
function lapsAtThisPace(
  race: Race,
  { frame, leader, t }: Row,
  pace: { leader: number; player: number },
): number | null {
  const distances = frame.CarIdxLapDistPct ?? [];
  const progress = (car: number) =>
    at(frame.CarIdxLapCompleted ?? [], car) + at(distances, car);
  if (at(distances, leader) < 0) {
    return null;
  }
  let first = leader;
  let endS = Number.POSITIVE_INFINITY;
  if (race.laps !== undefined) {
    // The first car to do the laps ends it, which need not be today's leader.
    for (const [car, { lapS }] of race.cars.entries()) {
      if (at(distances, car) < 0) {
        continue;
      }
      const lap =
        car === PLAYER ? pace.player : car === leader ? pace.leader : lapS;
      const carEndS = (race.laps - progress(car)) * lap;
      if (carEndS < endS) {
        endS = carEndS;
        first = car;
      }
    }
  } else {
    const leftS = (race.time ?? 0) - t;
    endS = (1 - (progress(leader) % 1)) * pace.leader;
    while (endS < leftS - 1e-9) {
      endS += pace.leader;
    }
  }
  const laps = endS / pace.player + frame.LapDistPct;
  return first === PLAYER
    ? Math.round(laps)
    : Math.max(1, Math.ceil(laps - 1e-9));
}

export interface Trace {
  /** Frames with a plan, before the tank ran dry or the leader finished. */
  planned: number;
  /** "Can finish" with more than 0.02 lap of fuel missing. */
  falseFinish: number;
  /** More than half a lap of fuel missing after adding what was asked. */
  short: number;
  /** The most fuel missing on any of those frames, in laps. */
  worstLaps: number;
  /** False-finish frames whose plan does not say it rests on the leader. */
  unqualified: number;
  /** Frames whose lap count could be checked against `lapsAtThisPace`. */
  compared: number;
  /** Not compared: under caution. */
  skippedCaution: number;
  /** Not compared: the leader's place on track is missing. */
  skippedNoLeader: number;
  /** The count was low, but right for the lap times measured so far. */
  lowByPace: number;
  /** The count was low even for those lap times: a counting defect. */
  lowByCount: number;
}

export function traceRace(seed: number, edits: readonly Edit[] = []): Trace {
  const race = edits.reduce((edited, edit) => edit(edited), raceFor(seed));
  const run = drive(race);
  const trace: Trace = {
    planned: 0,
    falseFinish: 0,
    short: 0,
    worstLaps: 0,
    unqualified: 0,
    compared: 0,
    skippedCaution: 0,
    skippedNoLeader: 0,
    lowByPace: 0,
    lowByCount: 0,
  };
  for (const row of run.rows) {
    if (row.onBoard <= 0) {
      // The simulated car would drive on without fuel. Nothing after counts.
      break;
    }
    const { fuel, laps } = row;
    if (
      row.t < 0 ||
      !(row.t <= run.leaderFinishS) ||
      fuel.status !== "estimated" ||
      laps.status !== "ok" ||
      laps.kind === "checkered"
    ) {
      continue;
    }
    trace.planned += 1;

    const need = run.burnedAtFinish - row.burned;
    const have = row.onBoard + (fuel.canFinish ? 0 : fuel.litersToAdd);
    const missing = (need - have) / race.perLap;
    const falseFinish = fuel.canFinish && missing > 0.02;
    if (falseFinish) {
      trace.falseFinish += 1;
      if (!fuel.assumptions?.includes("player_laps_follow_leader_finish")) {
        trace.unqualified += 1;
      }
    }
    if (missing > 0.5) {
      trace.short += 1;
    }
    if (falseFinish || missing > 0.5) {
      trace.worstLaps = Math.max(trace.worstLaps, missing);
    }

    if (((row.frame.SessionFlags ?? 0) & CAUTION) !== 0) {
      trace.skippedCaution += 1;
      continue;
    }
    const real = {
      leader: at(race.cars, row.leader).lapS,
      player: at(race.cars, PLAYER).lapS,
    };
    const expected = lapsAtThisPace(race, row, real);
    if (expected === null) {
      trace.skippedNoLeader += 1;
      continue;
    }
    trace.compared += 1;
    if (laps.lapsRemaining >= expected) {
      continue;
    }
    const measured =
      laps.kind === "timed"
        ? lapsAtThisPace(race, row, {
            leader: laps.leaderLapTimeS,
            player: laps.playerLapTimeS,
          })
        : expected;
    if (measured !== null && laps.lapsRemaining >= measured) {
      trace.lowByPace += 1;
    } else {
      trace.lowByCount += 1;
    }
  }
  return trace;
}

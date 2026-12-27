import type { RawSdkFrame } from "@pitcrew/protocol";
import { live } from "./live/test-fixtures";
import { framesOfLap, type LoadedLap } from "./replay";

/**
 * Test helpers for the replay page's lap comparison. Not imported by app
 * code. The shape follows core's three-lap golden: a 4500 m track, three
 * equal sectors, constant speed within each sector, a sample every 0.25 s,
 * so a sample sits on every line and sector boundary and interpolation is
 * exact.
 */

const TRACK_M = 4500;
const SAMPLE_S = 0.25;
/** Seconds the neighbouring laps take for the tenth of a lap either side. */
const NEIGHBOUR_S = 9;

interface Leg {
  from: number;
  to: number;
  durationS: number;
}

/**
 * One lap as the replay loads it, with the last tenth of the lap before and
 * the first tenth of the lap after. `sectorTimes` gives the lap's sectors.
 */
export function lapLoad(
  lap: number,
  sectorTimes: readonly number[],
  startSessionTime = 100,
): LoadedLap {
  const count = sectorTimes.length;
  const legs: Leg[] = [
    { from: 0.9, to: 1, durationS: NEIGHBOUR_S },
    ...sectorTimes.map((durationS, i) => ({
      from: 1 + i / count,
      to: 1 + (i + 1) / count,
      durationS,
    })),
    { from: 2, to: 2.1, durationS: NEIGHBOUR_S },
  ];
  const total = legs.reduce((sum, leg) => sum + leg.durationS, 0);
  const base = live("relay.raw_frame", 0).payload;
  const frames: RawSdkFrame[] = [];
  for (let i = 0; i * SAMPLE_S <= total + 1e-9; i += 1) {
    const t = i * SAMPLE_S;
    let start = 0;
    let leg = legs[legs.length - 1] as Leg;
    let legStart = total - leg.durationS;
    for (const candidate of legs) {
      if (t < start + candidate.durationS) {
        leg = candidate;
        legStart = start;
        break;
      }
      start += candidate.durationS;
    }
    const progress =
      leg.from + ((t - legStart) / leg.durationS) * (leg.to - leg.from);
    const whole = Math.floor(progress);
    frames.push({
      ...base,
      SessionTime: startSessionTime + t,
      Lap: lap - 1 + whole,
      LapDistPct: progress - whole,
      Speed: (TRACK_M * (leg.to - leg.from)) / leg.durationS,
      Throttle: 1,
      Brake: 0,
    });
  }
  return {
    frames: framesOfLap(frames, lap),
    before: framesOfLap(frames, lap - 1),
    after: framesOfLap(frames, lap + 1),
    truncated: false,
  };
}

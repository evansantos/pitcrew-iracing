/**
 * One car driving made-up circuits, for the outline tests. Synthetic: it uses
 * the same axes as `track-outline.ts` assumes, so it cannot confirm them.
 */
import type { OutlineFrame, OutlinePoint } from "./track-outline.js";

/** Control points in meters, east and north. The first is start/finish. */
export const CIRCUITS = {
  road: [
    [0, 0],
    [420, -10],
    [760, 20],
    [930, 150],
    [860, 320],
    [640, 330],
    [560, 440],
    [700, 600],
    [980, 640],
    [1080, 800],
    [900, 960],
    [560, 930],
    [380, 760],
    [180, 720],
    [60, 900],
    [-200, 960],
    [-420, 820],
    [-380, 560],
    [-180, 470],
    [-220, 300],
    [-460, 220],
    [-480, 40],
    [-260, -20],
  ],
  /** Crosses over itself. */
  eight: [
    [0, 0],
    [500, -40],
    [900, 120],
    [860, 420],
    [500, 480],
    [120, 300],
    [-300, 120],
    [-700, 60],
    [-900, 300],
    [-700, 560],
    [-300, 520],
    [60, 260],
    [200, -60],
    [80, -260],
    [-200, -220],
  ],
  oval: [
    [0, 0],
    [500, 0],
    [800, 60],
    [930, 250],
    [800, 440],
    [500, 500],
    [0, 500],
    [-300, 440],
    [-430, 250],
    [-300, 60],
  ],
} as const satisfies Record<string, readonly OutlinePoint[]>;

export type CircuitName = keyof typeof CIRCUITS;

export interface Circuit {
  lengthM: number;
  at(pct: number): OutlinePoint;
}

const PER_SEGMENT = 200;

function item<T>(items: readonly T[], index: number): T {
  const found = items[((index % items.length) + items.length) % items.length];
  if (found === undefined) {
    throw new Error("no items");
  }
  return found;
}

/** A smooth closed curve through the control points, by distance. */
export function circuit(name: CircuitName): Circuit {
  const control: readonly OutlinePoint[] = CIRCUITS[name];
  const curve: OutlinePoint[] = [];
  for (let i = 0; i < control.length; i += 1) {
    const [a, b, c, d] = [-1, 0, 1, 2].map((k) => item(control, i + k)) as [
      OutlinePoint,
      OutlinePoint,
      OutlinePoint,
      OutlinePoint,
    ];
    for (let k = 0; k < PER_SEGMENT; k += 1) {
      const u = k / PER_SEGMENT;
      const axis = (n: 0 | 1) =>
        0.5 *
        (2 * b[n] +
          (c[n] - a[n]) * u +
          (2 * a[n] - 5 * b[n] + 4 * c[n] - d[n]) * u * u +
          (3 * b[n] - a[n] - 3 * c[n] + d[n]) * u * u * u);
      curve.push([axis(0), axis(1)]);
    }
  }
  const along = [0];
  for (let i = 1; i <= curve.length; i += 1) {
    const a = item(curve, i - 1);
    const b = item(curve, i);
    along.push(item(along, i - 1) + Math.hypot(b[0] - a[0], b[1] - a[1]));
  }
  const lengthM = item(along, -1);
  return {
    lengthM,
    at(pct) {
      const target = (((pct % 1) + 1) % 1) * lengthM;
      let low = 0;
      let high = curve.length;
      while (high - low > 1) {
        const middle = (low + high) >> 1;
        if (item(along, middle) <= target) {
          low = middle;
        } else {
          high = middle;
        }
      }
      const from = item(along, low);
      const share = (target - from) / (item(along, low + 1) - from);
      const a = item(curve, low);
      const b = item(curve, low + 1);
      return [a[0] + (b[0] - a[0]) * share, a[1] + (b[1] - a[1]) * share];
    },
  };
}

export interface DriveOptions {
  laps?: number;
  hz?: number;
  /** How far the driver wanders either side of the center line, m. */
  wanderM?: number;
  /** Angle between where the car points and where it goes, rad. */
  slip?: number;
  speedMps?: number;
}

/** Starts at 93% of a lap, so the first line is crossed right away. */
export function driveLaps(
  track: Circuit,
  {
    laps = 1,
    hz = 20,
    wanderM = 3,
    slip = 0.05,
    speedMps = 55,
  }: DriveOptions = {},
): OutlineFrame[] {
  const place = (pct: number): OutlinePoint => {
    const [x, y] = track.at(pct);
    const [aheadX, aheadY] = track.at(pct + 2 / track.lengthM);
    const step = Math.hypot(aheadX - x, aheadY - y);
    const aside = wanderM * Math.sin(2 * Math.PI * 5 * pct);
    return [
      x - ((aheadY - y) / step) * aside,
      y + ((aheadX - x) / step) * aside,
    ];
  };
  const frames: OutlineFrame[] = [];
  const start = 0.93;
  const seconds = ((laps + 1.02 - start) * track.lengthM) / speedMps;
  for (let i = 0; i <= seconds * hz; i += 1) {
    const t = i / hz;
    // Slower and faster around the lap, so distance is not time.
    const even = (t * speedMps) / track.lengthM + start;
    const pct = even + 0.01 * Math.sin(2 * Math.PI * 3 * even);
    const moment = 1e-3;
    const later = even + (moment * speedMps) / track.lengthM;
    const [x, y] = place(pct);
    const [x2, y2] = place(later + 0.01 * Math.sin(2 * Math.PI * 3 * later));
    const east = (x2 - x) / moment;
    const north = (y2 - y) / moment;
    // Heading 0 faces north and grows to the left.
    const course = Math.atan2(-east, north);
    const yaw = course + slip * Math.sin(2 * Math.PI * 4 * even);
    const speed = Math.hypot(east, north);
    frames.push({
      SessionTime: 100 + t,
      LapDistPct: ((pct % 1) + 1) % 1,
      YawNorth: Math.atan2(Math.sin(yaw), Math.cos(yaw)),
      VelocityX: speed * Math.cos(course - yaw),
      VelocityY: speed * Math.sin(course - yaw),
      OnPitRoad: false,
      PlayerTrackSurface: 3,
    });
  }
  return frames;
}

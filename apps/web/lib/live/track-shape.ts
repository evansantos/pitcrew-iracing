import {
  isSameTrackLength,
  type OutlinePoint,
  pointOnOutline,
} from "@pitcrew/core";
import type {
  SessionInfoPayload,
  TrackOutlinePayload,
} from "@pitcrew/protocol";

/** A closed line on the map, in canvas pixels, evenly spaced by lap distance. */
export type TrackShape = readonly OutlinePoint[];

const CIRCLE_POINTS = 120;

/** The stand-in while the real outline is unknown. Clockwise from the top. */
export function circleShape(size: number, radius: number): TrackShape {
  return Array.from({ length: CIRCLE_POINTS }, (_, i): OutlinePoint => {
    const angle = (i / CIRCLE_POINTS) * 2 * Math.PI - Math.PI / 2;
    return [
      size / 2 + Math.cos(angle) * radius,
      size / 2 + Math.sin(angle) * radius,
    ];
  });
}

/** Fits an outline in meters into a square, centered, with north up. */
export function outlineShape(
  outline: NonNullable<TrackOutlinePayload["points"]>,
  size: number,
  margin: number,
): TrackShape {
  const xs = outline.map(([x]) => x);
  const ys = outline.map(([, y]) => y);
  const [left, right] = [Math.min(...xs), Math.max(...xs)];
  const [south, north] = [Math.min(...ys), Math.max(...ys)];
  const scale = (size - 2 * margin) / Math.max(right - left, north - south, 1);
  return outline.map(
    ([x, y]): OutlinePoint => [
      size / 2 + (x - (left + right) / 2) * scale,
      // The canvas counts down the page.
      size / 2 - (y - (south + north) / 2) * scale,
    ],
  );
}

/**
 * Whether an outline is of the track on screen. The server keeps the last
 * one, so it can be another track's. A layout whose name is known must match
 * by name. While session info leaves the name blank, the server decides: it
 * takes the outline back when the car may be on another layout.
 */
export function isOutlineOf(
  outline: Omit<TrackOutlinePayload, "points">,
  track: SessionInfoPayload["track"],
): boolean {
  const name = track.configName.trim();
  return (
    outline.trackId === track.id &&
    isSameTrackLength(outline.lengthMeters, track.lengthMeters) &&
    (name === "" || outline.configName === name)
  );
}

export interface Spot {
  /** The middle of the word. */
  x: number;
  y: number;
  /** From the word's box to the nearest part of the track's middle line. */
  room: number;
}

/**
 * The two spots for a word beside the track at `pct`, the better one first:
 * the one with more room from the rest of the track, or else the outer one.
 * `gap` is how far its box stays from the middle line there.
 */
export function besideTrack(
  shape: TrackShape,
  pct: number,
  word: { halfWidth: number; halfHeight: number },
  gap: number,
): [Spot, Spot] {
  const [x, y] = pointOnOutline(shape, pct);
  const step = 1 / shape.length;
  const [backX, backY] = pointOnOutline(shape, pct - step);
  const [aheadX, aheadY] = pointOnOutline(shape, pct + step);
  const length = Math.hypot(aheadX - backX, aheadY - backY) || 1;
  const acrossX = (aheadY - backY) / length;
  const acrossY = -(aheadX - backX) / length;
  const away =
    gap +
    Math.abs(acrossX) * word.halfWidth +
    Math.abs(acrossY) * word.halfHeight;
  const spot = (side: 1 | -1): Spot => {
    const at = { x: x + acrossX * away * side, y: y + acrossY * away * side };
    let room = Number.POSITIVE_INFINITY;
    for (const [trackX, trackY] of shape) {
      const besideX = Math.max(0, Math.abs(at.x - trackX) - word.halfWidth);
      const besideY = Math.max(0, Math.abs(at.y - trackY) - word.halfHeight);
      room = Math.min(room, Math.hypot(besideX, besideY));
    }
    return { ...at, room };
  };
  const one = spot(1);
  const other = spot(-1);
  const [middleX, middleY] = middleOf(shape);
  const outward = (at: Spot) => Math.hypot(at.x - middleX, at.y - middleY);
  const difference = one.room - other.room;
  const first =
    Math.abs(difference) > 1 ? difference > 0 : outward(one) >= outward(other);
  return first ? [one, other] : [other, one];
}

function middleOf(shape: TrackShape): OutlinePoint {
  let x = 0;
  let y = 0;
  for (const [pointX, pointY] of shape) {
    x += pointX / shape.length;
    y += pointY / shape.length;
  }
  return [x, y];
}

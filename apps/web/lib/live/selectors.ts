import type { LiveState } from "./store";
import { isOutlineOf } from "./track-shape";

/**
 * Per-field selectors. Each returns a primitive, or a reference the reducer
 * only replaces when that part of the state changes, so a component that
 * reads the RPM is not re-rendered when only the fuel moves.
 *
 * Snapshots are full replacements, so object-valued parts of a snapshot (such
 * as `tires`) are new on every frame. Read their fields one by one, or use
 * `useLiveShallow` with a selector that builds a flat object.
 */

export const selectStatus = (s: LiveState) => s.status;
export const selectEndReason = (s: LiveState) => s.endReason;
/**
 * Whether anything about the car has arrived. Session info doesn't count: it
 * comes when the relay connects, before the first frame.
 */
export const selectHasData = (s: LiveState) =>
  s.snapshot !== null || s.strategy !== null;

/**
 * Strategy messages come and snapshots don't, so the gauges, laps, positions
 * and map have nothing to show and the page must say why.
 */
export const selectFuelOnly = (s: LiveState) =>
  s.snapshot === null && s.strategy !== null;

export const selectSpeedMps = (s: LiveState) =>
  s.snapshot?.player.speedMps ?? null;
export const selectRpm = (s: LiveState) => s.snapshot?.player.rpm ?? null;
export const selectGear = (s: LiveState) => s.snapshot?.player.gear ?? null;
export const selectThrottle = (s: LiveState) =>
  s.snapshot?.player.throttle ?? null;
export const selectBrake = (s: LiveState) => s.snapshot?.player.brake ?? null;

export const selectFuelLiters = (s: LiveState) =>
  s.snapshot?.player.fuelLiters ?? null;
export const selectFuelPct = (s: LiveState) =>
  s.snapshot?.player.fuelPct ?? null;

export const selectLap = (s: LiveState) => s.snapshot?.lap ?? null;
export const selectPosition = (s: LiveState) =>
  s.snapshot?.player.position ?? null;
export const selectClassPosition = (s: LiveState) =>
  s.snapshot?.player.classPosition ?? null;
export const selectLastLapSeconds = (s: LiveState) =>
  s.snapshot?.player.lastLapSeconds ?? null;
export const selectBestLapSeconds = (s: LiveState) =>
  s.snapshot?.player.bestLapSeconds ?? null;
export const selectIncidentCount = (s: LiveState) =>
  s.snapshot?.player.incidentCount ?? null;
export const selectDriverName = (s: LiveState) =>
  s.snapshot?.player.displayName ?? null;

export const selectSessionInfo = (s: LiveState) => s.sessionInfo;
/** The outline of the track on screen, or null while it is not known. */
export const selectTrackOutline = (s: LiveState) =>
  s.trackOutline !== null &&
  s.sessionInfo !== null &&
  isOutlineOf(s.trackOutline, s.sessionInfo.track)
    ? s.trackOutline.points
    : null;
export const selectStrategy = (s: LiveState) => s.strategy;
/** The rivals block from the latest strategy message, or null before any. */
export const selectRivals = (s: LiveState) => s.strategy?.rivals ?? null;
export const selectLapDistPct = (s: LiveState) =>
  s.snapshot?.lapDistPct ?? null;
export const selectSnapshotOpponents = (s: LiveState) =>
  s.snapshot?.opponents ?? null;
export const selectPlayerCarNumber = (s: LiveState) =>
  s.sessionInfo?.player.carNumber ?? null;
export const selectPlayerOwnName = (s: LiveState) =>
  s.sessionInfo?.player.displayName ?? s.snapshot?.player.displayName ?? null;
/**
 * When the plan on screen was sent, on this viewer's clock. Null once the view
 * has ended: the status line says so, and no newer plan is due.
 */
export const selectStrategySentAt = (s: LiveState) =>
  s.status === "ended" ? null : s.strategySentAt;
/**
 * When the newest look at the car was sent, on this viewer's clock. Gauges,
 * laps, positions and the map come with the snapshot. Without one, the plan
 * is all there is.
 */
export const selectDataSentAt = (s: LiveState) =>
  s.snapshotSentAt ?? s.strategySentAt;
export const selectEvents = (s: LiveState) => s.events;
/** Whether the server refused this view because too many are watching. */
export const selectFull = (s: LiveState) => s.full;
export const selectSessionInfoUnreadable = (s: LiveState) =>
  s.sessionInfoUnreadable;
/** Spectators per share link, or null before the server has said. Owners only. */
export const selectLinkViewers = (s: LiveState) => s.viewers?.links ?? null;
export const selectSpectatorCount = (s: LiveState) =>
  s.viewers?.spectators ?? 0;

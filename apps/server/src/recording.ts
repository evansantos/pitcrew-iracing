import { randomBytes } from "node:crypto";
import { gunzipSync, gzipSync } from "node:zlib";
import type { SessionInfoPayload } from "@pitcrew/protocol";
import type { FastifyBaseLogger } from "fastify";
import type { AppDatabase } from "./db/client.js";
import {
  attachIracingSession,
  clearRecording,
  createSession,
  endOwnedSession,
  findOwnedSessionByIracingKey,
  getSessionForOwner,
  isUniqueViolation,
  lastLapNumberForOwner,
  listExpiredRecordings,
  markRecording,
  recordLapOnce,
} from "./db/records.js";
import type { IngestedMessage } from "./ingest.js";
import type { ObjectStore } from "./object-store.js";

/** Uncompressed bytes per object. The next chunk starts after this. */
export const RECORDING_CHUNK_BYTES = 64 * 1024;

/** Frames waiting for session.info. A relay that never sends one stops here. */
export const PENDING_MAX_BYTES = 1024 * 1024;

/**
 * Lines one recording keeps in memory while object storage fails. A 60-car
 * frame is about 4.5 KB, so at 20 Hz this holds about twelve minutes.
 */
export const RECORDING_BUFFER_MAX_BYTES = 64 * 1024 * 1024;

/**
 * Frames one relay socket keeps, as JSON, behind a message the database or
 * the store refused. A 60-car field sends about 5.4 MB a minute, so this is
 * about six minutes: longer than a database failover or restart. The parsed
 * frames take more memory than their JSON, so it is kept below the cap above.
 */
export const HELD_MAX_BYTES = 32 * 1024 * 1024;

/**
 * Messages one relay socket keeps, as JSON, before the recorder gets to them.
 * They pile up while storage or the database is slow but does not fail.
 */
export const QUEUE_MAX_BYTES = 32 * 1024 * 1024;

/**
 * Everything the recorder keeps, over all relays, counted as JSON. It is a
 * high-water mark and not a limit on the process: parsed messages take more
 * memory than their JSON, and `OVERFLOW_INFO_MAX` can go a little past it.
 */
export const TOTAL_MAX_BYTES = 256 * 1024 * 1024;

/**
 * session.info messages one socket may add to a full queue. Each starts
 * another event, so none can stand for another. A relay that sends more has
 * to send a session.info again once the queue has room.
 */
export const OVERFLOW_INFO_MAX = 16;

/**
 * How long the messages of a relay that left are kept while the database
 * refuses them. A relay that comes back in that time goes on behind them.
 */
export const HELD_AFTER_RELEASE_MS = 10 * 60 * 1000;

/** The second retry waits this long, and each later one twice as long. */
const RETRY_FIRST_MS = 500;
const RETRY_MAX_MS = 15_000;

/** Failures in a row of one kind of write, and when to try it again. */
interface Backoff {
  failures: number;
  retryAt: number;
}

/**
 * Counts a failure. The first retry comes with the next frame, so one lost
 * connection costs nothing. After that the wait grows, so a store or a
 * database that is down is not asked at 20 Hz.
 */
function backOff(backoff: Backoff, now: number): void {
  backoff.failures += 1;
  backoff.retryAt =
    backoff.failures === 1
      ? now
      : now +
        Math.min(RETRY_FIRST_MS * 2 ** (backoff.failures - 2), RETRY_MAX_MS);
}

/**
 * Whether the database will refuse the same query every time: SQLSTATE class
 * 22 (data exception) or 23 (constraint). A unique key is a race with another
 * writer, so that one is worth another try.
 */
function isRefusedForGood(error: unknown): boolean {
  let current: unknown = error;
  while (typeof current === "object" && current !== null) {
    if (
      "code" in current &&
      typeof current.code === "string" &&
      /^2[23][0-9A-Z]{3}$/.test(current.code)
    ) {
      return !isUniqueViolation(error);
    }
    current = "cause" in current ? current.cause : undefined;
  }
  return false;
}

/**
 * Fixed width so `z` sorts before `10` in base36. Twelve characters cover
 * every millisecond JavaScript can represent.
 */
export const BOOT_TIME_WIDTH = 12;

export interface RecordingBoot {
  startedAtMs: number;
  id: string;
}

/** One identity for this process. Two processes never share it. */
export const processBoot: RecordingBoot = {
  startedAtMs: Date.now(),
  id: randomBytes(8).toString("hex"),
};

/**
 * The wire session.info has track id, session number, and type.
 * SessionUniqueID and SubSessionID are not on the protocol yet (EVA-10).
 */
export function iracingSessionKey(info: SessionInfoPayload): string {
  return `${info.track.id}:${info.session.num}:${info.session.type}`;
}

export function recordingPrefix(
  ownerUserId: string,
  sessionId: string,
): string {
  return `${ownerUserId}/sessions/${sessionId}/`;
}

/** `000000.ndjson.gz` (older deploys) or `000000-{bootTime}-{bootId}.ndjson.gz`. */
export function chunkFileName(index: number, boot: RecordingBoot): string {
  const indexPart = String(index).padStart(6, "0");
  const bootPart = boot.startedAtMs.toString(36).padStart(BOOT_TIME_WIDTH, "0");
  return `${indexPart}-${bootPart}-${boot.id}.ndjson.gz`;
}

/**
 * Read order is the chunk index, then older boots before newer ones.
 * A legacy name with no boot sorts before a unique name at the same index,
 * because that object was written by a process that did not yet stamp a boot.
 * Raw string order does not do this: `-` sorts before `.`.
 */
export function compareChunkKeys(left: string, right: string): number {
  const a = chunkSortParts(left);
  const b = chunkSortParts(right);
  if (a.index !== b.index) {
    return a.index < b.index ? -1 : 1;
  }
  if (a.boot !== b.boot) {
    return a.boot < b.boot ? -1 : 1;
  }
  if (a.id !== b.id) {
    return a.id < b.id ? -1 : 1;
  }
  return 0;
}

export function sortChunkKeys(keys: readonly string[]): string[] {
  return [...keys].sort(compareChunkKeys);
}

/**
 * The index a reopened buffer writes next: one past the highest index any
 * boot wrote. A count of keys is wrong once a chunk is missing or two boots
 * wrote the same index, and a low index sorts before chunks already there.
 */
export function nextChunkIndex(keys: readonly string[]): number {
  let next = 0;
  for (const key of keys) {
    const { index } = chunkSortParts(key);
    if (/^\d+$/.test(index)) {
      next = Math.max(next, Number(index) + 1);
    }
  }
  return next;
}

function chunkSortParts(key: string): {
  index: string;
  boot: string;
  id: string;
} {
  const name = key.slice(key.lastIndexOf("/") + 1);
  const legacy = /^(\d{6})\.ndjson\.gz$/.exec(name);
  if (legacy?.[1] !== undefined) {
    return { index: legacy[1], boot: "", id: "" };
  }
  const stamped = /^(\d{6})-([0-9a-z]+)-([0-9a-z]+)\.ndjson\.gz$/.exec(name);
  if (
    stamped?.[1] !== undefined &&
    stamped[2] !== undefined &&
    stamped[3] !== undefined
  ) {
    return { index: stamped[1], boot: stamped[2], id: stamped[3] };
  }
  return { index: name, boot: "", id: "" };
}

/**
 * How many frames of each `Lap` a chunk holds (EVA-74). Lines without a
 * `Lap` are left out. Null when a line's `Lap` is not a whole number of zero
 * or more, so that chunk gets no index and readers always read it.
 *
 * It reads `payload.Lap` the same way `pageFrames` does, so a chunk the index
 * says holds no lap in a range has no line that range's reader would use.
 */
export function chunkLapCounts(
  lines: readonly string[],
): Map<number, number> | null {
  const counts = new Map<number, number>();
  for (const line of lines) {
    let lap: unknown;
    try {
      lap = (JSON.parse(line) as { payload?: { Lap?: unknown } }).payload?.Lap;
    } catch {
      return null;
    }
    if (lap === undefined) {
      continue;
    }
    if (typeof lap !== "number" || !Number.isSafeInteger(lap) || lap < 0) {
      return null;
    }
    counts.set(lap, (counts.get(lap) ?? 0) + 1);
  }
  return counts;
}

/** Lap counts longer than this get no index. S3 allows 1024 bytes a key. */
const LAP_INDEX_MAX_LENGTH = 200;

/**
 * The empty object that records a chunk's lap counts in its own key:
 * `chunk-laps/{chunk file name}/3x120_4x80`, or `.../none` for a chunk with
 * no lap frames. One list of the recording's prefix returns the whole index,
 * with no extra reads. Old code lists only `chunks/`, so it never sees these.
 * Null when the counts are too long for a key; that chunk is then always read.
 *
 * It doubles the PUTs per chunk and the keys a list pages through. At 20 Hz
 * that is about one cent per recorded hour on R2 past its free tier, and it
 * saves reading every earlier chunk on a lap read (EVA-76, see the README's
 * "Recording storage").
 */
export function chunkLapIndexKey(
  prefix: string,
  chunk: string,
  counts: ReadonlyMap<number, number>,
): string | null {
  const parts = [...counts.entries()]
    .sort(([a], [b]) => a - b)
    .map(([lap, count]) => `${lap}x${count}`);
  const encoded = parts.length === 0 ? "none" : parts.join("_");
  if (encoded.length > LAP_INDEX_MAX_LENGTH) {
    return null;
  }
  return `${prefix}chunk-laps/${chunk}/${encoded}`;
}

/**
 * Lap counts by chunk file name, read from a list of the recording's prefix.
 * A chunk with no index object, or with two that disagree, is missing from
 * the map, so readers fall back to reading it.
 */
function readChunkLapIndex(
  prefix: string,
  keys: readonly string[],
): Map<string, ReadonlyMap<number, number>> {
  const found = new Map<string, Map<number, number> | null>();
  const base = `${prefix}chunk-laps/`;
  for (const key of keys) {
    if (!key.startsWith(base)) {
      continue;
    }
    const rest = key.slice(base.length);
    const slash = rest.lastIndexOf("/");
    const chunk = rest.slice(0, slash);
    const counts = parseLapCounts(rest.slice(slash + 1));
    if (slash <= 0 || counts === null || found.has(chunk)) {
      found.set(chunk, null);
      continue;
    }
    found.set(chunk, counts);
  }
  const index = new Map<string, ReadonlyMap<number, number>>();
  for (const [chunk, counts] of found) {
    if (counts !== null) {
      index.set(chunk, counts);
    }
  }
  return index;
}

function parseLapCounts(encoded: string): Map<number, number> | null {
  const counts = new Map<number, number>();
  if (encoded === "none") {
    return counts;
  }
  for (const part of encoded.split("_")) {
    const match = /^(\d{1,9})x(\d{1,9})$/.exec(part);
    if (match?.[1] === undefined || match[2] === undefined) {
      return null;
    }
    counts.set(Number(match[1]), Number(match[2]));
  }
  return counts;
}

/**
 * The laps a recording's chunks hold frames of, read from the chunk lap index,
 * so a reopened buffer knows which completed laps it can write a row for
 * (EVA-64).
 *
 * A chunk with no index (written before EVA-74, or its index upload failed)
 * may hold laps the index does not show. `unindexedUpTo` bounds them (EVA-77):
 * `Lap` never goes down inside one iRacing session, apart from a frame or two
 * stamped late at the line, so a chunk holds no lap above the highest lap of
 * any chunk after it. The bound is the highest indexed lap after the last
 * chunk without an index. It is Infinity when nothing after that chunk shows
 * a lap, and null when every chunk has an index.
 *
 * The recording key is track, session number and type, so a later event can
 * land on the same open recording and `Lap` restarts. A drop of more than two
 * laps starts a clean recording (EVA-95) so those two events do not mix lap
 * rows. A reconnect that continues the lap count still reuses the open
 * recording. The heuristic does not see a restart of two laps or fewer, or a
 * later event whose first `Lap` is already past the earlier count. Stable
 * session identity is still required for those (EVA-10). The unindexed bound
 * still only treats a lap as recorded when a later indexed chunk reached it
 * (EVA-83).
 */
function recordedLaps(
  prefix: string,
  keys: readonly string[],
): { laps: Set<number>; unindexedUpTo: number | null } {
  const index = readChunkLapIndex(prefix, keys);
  const laps = new Set<number>();
  let unindexed = false;
  // The highest indexed lap since the last chunk without an index.
  let highestAfter: number | null = null;
  for (const key of sortChunkKeys(
    keys.filter((key) => key.startsWith(`${prefix}chunks/`)),
  )) {
    const counts = index.get(chunkName(key));
    if (counts === undefined) {
      unindexed = true;
      highestAfter = null;
      continue;
    }
    for (const lap of counts.keys()) {
      laps.add(lap);
      highestAfter = Math.max(highestAfter ?? lap, lap);
    }
  }
  return {
    laps,
    unindexedUpTo: unindexed
      ? (highestAfter ?? Number.POSITIVE_INFINITY)
      : null,
  };
}

export interface LapRow {
  lapNumber: number;
  lapTimeSeconds: number;
}

/** What a recording knows when it decides whether a frame completes a lap. */
export interface LapRowState {
  /** The highest `Lap` in the recording's frames. Null before the first. */
  highestLap: number | null;
  /** The highest lap row the recording has written. Null before the first. */
  lastRowLap: number | null;
  /** Every `Lap` the recording holds frames of. */
  recordedLaps: ReadonlySet<number>;
  /**
   * Null when every chunk has a lap index. Otherwise a chunk without one may
   * hold frames of any lap up to this one (Infinity when nothing bounds it),
   * and such a lap counts as recorded, which is the rule from before EVA-64.
   * A lap above it counts only when the recording has seen its frames.
   */
  unindexedLapsUpTo: number | null;
  /** The newest frame of the newest lap. Null when none was seen. */
  last?: LapClock | null;
  /** The completed lap whose time is not known yet. */
  waiting?: WaitingLap | null;
}

interface LapClock {
  lap: number;
  lapTime: number | null;
  sessionTime: number;
  /** `SessionTime` when this lap began. Null when its line was not seen. */
  startedAt: number | null;
}

interface WaitingLap {
  lapNumber: number;
  /** `LapLastLapTime` before the line. Null when no frame showed it. */
  before: number | null;
  since: number;
  /** The lap's length by `SessionTime`. Null when one end was not seen. */
  measured: number | null;
}

/**
 * How long after the line an unchanged `LapLastLapTime` may still belong to
 * the lap before (`SessionTime`, seconds). `Lap` rises when the car crosses,
 * and the time can follow a second or two later.
 */
const LAP_TIME_SETTLE_S = 5;

/**
 * Two frames further apart than this do not time the line between them. At
 * 20 Hz they are 0.05 s apart, so a few lost frames are allowed.
 */
const LAP_LINE_MAX_GAP_S = 0.2;

/**
 * How far an unchanged lap time may be from the measured lap. Each end of the
 * measured lap is late by up to one frame gap, so the two differ by less than
 * `LAP_LINE_MAX_GAP_S`.
 */
const LAP_TIME_TOLERANCE_S = 0.25;

export function emptyLapRowState(): LapRowState {
  return {
    highestLap: null,
    lastRowLap: null,
    recordedLaps: new Set(),
    unindexedLapsUpTo: null,
  };
}

/**
 * The lap row a frame completes, and what the recording knows after it.
 *
 * Row N carries `LapLastLapTime` from a frame whose `Lap` is N, so it belongs
 * to the lap whose frames carry N-1. Row N is written only when all of these
 * hold (EVA-64):
 * - the frame is on the newest lap, not a late frame of an earlier one;
 * - its lap time is in: above zero, and different from the value before
 *   `Lap` rose. `LapLastLapTime` can follow `Lap` by some frames, and until
 *   then it is the time of the lap before. The row waits meanwhile, also
 *   across a flush and a reopen. When the value has not changed by
 *   `LAP_TIME_SETTLE_S` or by the next line, it is the lap's own only if the
 *   lap measured by `SessionTime` took as long. Otherwise iRacing did not
 *   time the lap and it gets no row;
 * - N is past the last row written, so a reopen never writes a row twice;
 * - the recording holds frames of lap N-1. A recording that starts
 *   mid-session, or comes back after missing a whole lap, writes no row for
 *   a lap it has no frames of. A lap a chunk without an index may hold
 *   (at or below `unindexedLapsUpTo`) counts as recorded.
 */
export function nextLapRow(
  state: LapRowState,
  payload: RawLap,
): {
  state: LapRowState;
  row: LapRow | null;
} {
  const lap = payload.Lap;
  if (typeof lap !== "number" || !Number.isSafeInteger(lap) || lap < 0) {
    return { state, row: null };
  }
  const previousHighest = state.highestLap;
  const next: LapRowState = {
    ...state,
    highestLap: Math.max(previousHighest ?? lap, lap),
    recordedLaps: state.recordedLaps.has(lap)
      ? state.recordedLaps
      : new Set([...state.recordedLaps, lap]),
  };
  const last = state.last ?? null;
  if (
    (previousHighest !== null && lap < previousHighest) ||
    (last !== null && lap < last.lap)
  ) {
    return { state: next, row: null };
  }
  const lapTime = payload.LapLastLapTime ?? null;
  const time = payload.SessionTime ?? Number.NaN;
  let waiting = state.waiting ?? null;
  let startedAt = last?.startedAt ?? null;
  let row: LapRow | null = null;
  if (last === null || lap > last.lap) {
    // The lap before this line can still be waiting. Its time cannot come in
    // any more. A new row for this frame's own lap waits for the next frame.
    row = unchangedLapRow(waiting);
    const gap = last === null ? Number.NaN : time - last.sessionTime;
    const sawLine =
      lap - 1 === last?.lap && gap >= 0 && gap <= LAP_LINE_MAX_GAP_S;
    waiting =
      lap > 0 &&
      (state.lastRowLap === null || lap > state.lastRowLap) &&
      (state.recordedLaps.has(lap - 1) ||
        (state.unindexedLapsUpTo !== null &&
          lap - 1 <= state.unindexedLapsUpTo))
        ? {
            lapNumber: lap,
            before: last?.lapTime ?? null,
            since: time,
            measured: sawLine && startedAt !== null ? time - startedAt : null,
          }
        : null;
    startedAt = sawLine ? time : null;
  }
  if (row === null && waiting !== null && lapTime !== null) {
    if (lapTime <= 0) {
      waiting = { ...waiting, before: lapTime };
    } else if (lapTime !== waiting.before) {
      row = { lapNumber: waiting.lapNumber, lapTimeSeconds: lapTime };
      waiting = null;
    }
  }
  // A value above zero that settled is final. One at or below zero is not a
  // lap time, so the row keeps waiting for one.
  if (
    row === null &&
    waiting !== null &&
    (waiting.before ?? 0) > 0 &&
    time - waiting.since >= LAP_TIME_SETTLE_S
  ) {
    row = unchangedLapRow(waiting);
    waiting = null;
  }
  return {
    state: {
      ...next,
      lastRowLap: row?.lapNumber ?? state.lastRowLap,
      last: { lap, lapTime, sessionTime: time, startedAt },
      waiting,
    },
    row,
  };
}

/** The row of a lap whose time did not change `LapLastLapTime`. */
function unchangedLapRow(waiting: WaitingLap | null): LapRow | null {
  if (
    waiting === null ||
    waiting.before === null ||
    waiting.before <= 0 ||
    waiting.measured === null ||
    Math.abs(waiting.before - waiting.measured) > LAP_TIME_TOLERANCE_S
  ) {
    return null;
  }
  return { lapNumber: waiting.lapNumber, lapTimeSeconds: waiting.before };
}

/**
 * The chunks that show how the two newest laps began and ended: around each
 * line, and the newest one. Reading these is enough to know which value
 * `LapLastLapTime` had before the last line and when that line was crossed.
 */
function lapLineChunks(prefix: string, listed: readonly string[]): string[] {
  const keys = sortChunkKeys(
    listed.filter((key) => key.startsWith(`${prefix}chunks/`)),
  );
  const index = readChunkLapIndex(prefix, listed);
  const laps = keys.map((key) => index.get(chunkName(key)));
  let highest = -1;
  for (const counts of laps) {
    for (const lap of counts?.keys() ?? []) {
      highest = Math.max(highest, lap);
    }
  }
  const wanted = new Set([keys.length - 1]);
  for (const lap of [highest - 1, highest]) {
    const first = laps.findIndex((counts) => counts?.has(lap));
    if (first !== -1) {
      wanted.add(first - 1);
      wanted.add(first);
      wanted.add(laps.findLastIndex((counts) => counts?.has(lap)));
    }
  }
  return keys.filter((_, position) => wanted.has(position));
}

/**
 * `Lap` never goes down inside one iRacing session, apart from a frame or
 * two stamped late at the line. A larger drop is a later event that reused
 * the recording key (EVA-95). A negative or non-integer `Lap` is ignored,
 * the same way `nextLapRow` ignores it. A drop of two laps or fewer, and a
 * later event that joins already past the earlier count, are not detected.
 */
function isLapRestart(highestLap: number | null, lap: unknown): boolean {
  return (
    highestLap !== null &&
    typeof lap === "number" &&
    Number.isSafeInteger(lap) &&
    lap >= 0 &&
    lap + 2 < highestLap
  );
}

export function redactForViewer(message: unknown): unknown {
  return redactValue(structuredClone(message));
}

/** A relay's session now writes to this recording. */
export interface RecordingMapping {
  ownerUserId: string;
  /** The session id the relay connected with. Live messages carry it. */
  relaySessionId: string;
  recordingId: string;
  /** The event's identity, from `iracingSessionKey`. */
  key: string;
}

export class SessionRecorder {
  /**
   * Called when a relay session starts writing to a recording, and each time
   * that recording changes. A key change or a reused key records into another
   * session row, while the relay keeps streaming under its own session id, so
   * live viewing and share links need this to follow the recording.
   */
  onMapped: ((mapping: RecordingMapping) => void) | null = null;
  /**
   * Called with true as soon as a relay session may have gone on to another
   * event, before its messages reach anyone else, and with false once the
   * recording for what it sends now is known. In between, `onMapped` has run
   * if the recording changed. A slow database can make that take long, so
   * whoever was invited to one event must not be shown the stream meanwhile.
   */
  onUncertain: ((relaySessionId: string, uncertain: boolean) => void) | null =
    null;
  /** What each connected relay socket has sent, as it came in. */
  private readonly epochs = new Map<string, SocketEpoch>();
  private accepted = 0;
  private readonly tail = new Map<string, Promise<void>>();
  private readonly buffers = new Map<string, ChunkBuffer>();
  /**
   * Buffers being opened, by recording. Two relay sessions can map to one
   * recording and append to it from their own queues, so they share one open
   * instead of each listing the store and taking the same chunk index.
   */
  private readonly opening = new Map<string, Promise<ChunkBuffer>>();
  private readonly socketRecording = new Map<string, string>();
  /** Last session.info accepted on each relay socket, for a lap-restart split. */
  private readonly lastSessionInfo = new Map<string, IngestedMessage>();
  /**
   * Messages not handled yet, by socket, oldest first. The first one failed.
   * Everything after it waits, so a frame never goes to the recording the
   * socket had before a session.info that is still to be handled.
   */
  private readonly held = new Map<string, HeldMessages>();
  /** Accepted messages the recorder has not got to yet, by socket. */
  private readonly queued = new Map<string, MessageQueue>();
  /**
   * Recordings a socket left that its session.info has not ended and drained
   * yet. Kept across a failed try, because the next one finds the socket
   * already on the new recording.
   */
  private readonly leftBySocket = new Map<string, Set<string>>();
  /**
   * The key of a session.info the database refused for good, by socket. The
   * frames behind it wait for a session.info with that key.
   */
  private readonly refusedBySocket = new Map<string, string>();
  /**
   * session.info handlers still running. finish() waits for the current
   * phase of same-owner handlers, not the handler's whole lifetime. A
   * handler that later blocks on a split releases that wait, so a raw
   * split and a pending replay cannot wait on each other (EVA-95).
   */
  private readonly sessionInfoWork = new Map<Promise<void>, SessionInfoState>();
  private readonly sessionInfoBySocket = new Map<string, Promise<void>>();
  /** One lap-restart split per recording, so a second socket joins the winner. */
  private readonly splits = new Map<string, Promise<string>>();
  /**
   * Recordings a finish is ending. A session.info that would map onto one
   * waits until `endedAt` is set, instead of joining a recording the finish
   * then unmaps (EVA-118).
   */
  private readonly finishing = new Map<string, Promise<void>>();
  /**
   * Bumped when a recording ends and its sockets are unmapped. A
   * session.info that already resolved an open-row lookup can resume after
   * the finishing marker is gone; the epoch change makes that read stale
   * so the handler looks the row up again instead of mapping to it
   * (EVA-118). The entry is dropped once that recording is idle, so the
   * map does not keep one key per finished recording (EVA-122).
   */
  private readonly recordingEpoch = new Map<string, number>();
  /**
   * Lookups that snapshotted a recording epoch and have not rechecked it
   * yet. An ended recording keeps its epoch until these holds drop, so a
   * stale read still sees the bump after the finishing marker is gone.
   */
  private readonly recordingEpochHolds = new Map<string, number>();
  /**
   * Recording this socket was mapped to immediately before `mapOpenSocket`
   * switched it. A split can remap the socket after `onSessionInfo` captured
   * `previous`, so the departure check uses this id as well (EVA-118).
   */
  private readonly departedBySocket = new Map<string, string>();
  /**
   * Sockets a split has taken off the old recording. A frame that arrives
   * before the winner is mapped waits for that split instead of going into
   * the pending buffer.
   */
  private readonly splitBySocket = new Map<string, string>();

  constructor(
    private readonly db: AppDatabase,
    private readonly store: ObjectStore,
    private readonly log: FastifyBaseLogger,
    private readonly chunkBytes = RECORDING_CHUNK_BYTES,
    private readonly pendingMaxBytes = PENDING_MAX_BYTES,
    private readonly now: () => Date = () => new Date(),
    private readonly boot: RecordingBoot = processBoot,
    private readonly bufferMaxBytes = RECORDING_BUFFER_MAX_BYTES,
    private readonly heldMaxBytes = HELD_MAX_BYTES,
    private readonly queueMaxBytes = QUEUE_MAX_BYTES,
    private readonly totalMaxBytes = TOTAL_MAX_BYTES,
  ) {}

  /**
   * Never throws. A store failure is logged and the ingest socket keeps going.
   * The limit is checked here, because a message counts from now on, however
   * long the ones before it take.
   */
  accept(message: IngestedMessage): void {
    const { type } = message.message;
    if (type !== "session.info" && type !== "relay.raw_frame") {
      return;
    }
    const socket = socketKey(message);
    this.accepted += 1;
    const index = this.accepted;
    this.noteEpoch(socket, message, index);
    const queue = this.queued.get(socket) ?? emptyQueue();
    const entry = this.admit(queue, message, index, this.queueMaxBytes);
    if (entry === null) {
      return;
    }
    this.queued.set(socket, queue);
    const key = message.sessionId;
    const previous = this.tail.get(key) ?? Promise.resolve();
    const next = previous
      .catch(() => undefined)
      .then(() => {
        // From here on it can not be replaced by a newer one.
        entry.started = true;
        if (entry.lost) {
          restart(queue);
        }
        return this.handle(entry);
      })
      .finally(() => this.leaveQueue(socket, queue, entry));
    this.tail.set(
      key,
      next.catch((error: unknown) => {
        this.log.error(
          { err: error, sessionId: message.sessionId },
          "recording failed",
        );
      }),
    );
  }

  async settled(): Promise<void> {
    await Promise.all(
      [...this.tail.values()].map((job) => job.catch(() => undefined)),
    );
  }

  /**
   * Adds a message to a queue, or returns null when it is not to be added.
   *
   * A full queue drops frames. The stored ones then skip in `seq` and
   * `SessionTime`. iRacing's own time for that lap can still be right, so its
   * row is kept, but the trace has a hole. A session.info is what
   * tells one event's frames from the next one's, so it takes the place of
   * the one just before it only when both are about the same event and no
   * frame is between them. Others are added up to `OVERFLOW_INFO_MAX`. After
   * that nothing is, and the last entry says that the event is unknown.
   */
  private admit(
    queue: MessageQueue,
    message: IngestedMessage,
    index: number,
    maxBytes: number,
  ): QueuedMessage | null {
    const bytes = Buffer.byteLength(JSON.stringify(message.message));
    if (queue.stopped) {
      queue.dropped += 1;
      return null;
    }
    const entry = { message, index, bytes, started: false, lost: false };
    if (
      queue.bytes + bytes > maxBytes ||
      this.waitingBytes() + bytes > this.totalMaxBytes
    ) {
      if (!queue.full) {
        queue.full = true;
        this.log.warn(
          { sessionId: message.sessionId },
          "recording queue full, dropping frames",
        );
      }
      if (message.message.type === "relay.raw_frame") {
        queue.dropped += 1;
        return null;
      }
      const { last } = queue;
      if (
        last !== null &&
        !last.started &&
        !last.lost &&
        sessionInfoKey(last.message) === sessionInfoKey(message)
      ) {
        queue.bytes += bytes - last.bytes;
        last.message = message;
        last.index = index;
        last.bytes = bytes;
        return null;
      }
      queue.overflowInfos += 1;
      if (queue.overflowInfos > OVERFLOW_INFO_MAX) {
        queue.stopped = true;
        entry.lost = true;
        this.log.error(
          { sessionId: message.sessionId },
          "recording stopped until the next session.info, queue full",
        );
      }
    }
    queue.bytes += bytes;
    queue.last = entry;
    return entry;
  }

  private leaveQueue(
    socket: string,
    queue: MessageQueue,
    entry: QueuedMessage,
  ): void {
    queue.bytes -= entry.bytes;
    if (queue.last !== entry) {
      return;
    }
    // The queue is empty.
    if (this.queued.get(socket) === queue) {
      this.queued.delete(socket);
    }
    this.logDropped(socket, queue);
  }

  private logDropped(socket: string, queue: MessageQueue): void {
    queue.full = false;
    if (queue.dropped > 0) {
      this.log.warn(
        { sessionId: socketSessionId(socket), dropped: queue.dropped },
        "recording has a gap, messages were dropped",
      );
      queue.dropped = 0;
    }
  }

  private waitingBytes(): number {
    let bytes = 0;
    for (const { bytes: waiting } of [
      ...this.queued.values(),
      ...this.held.values(),
      ...this.buffers.values(),
    ]) {
      bytes += waiting;
    }
    return bytes;
  }

  private async handle(entry: QueuedMessage): Promise<void> {
    const socket = socketKey(entry.message);
    const held = this.held.get(socket);
    if (held !== undefined) {
      this.hold(held, entry);
      if (this.now().getTime() >= held.retryAt) {
        await this.replayHeld(socket, held);
      }
      return;
    }
    try {
      await this.processEntry(entry);
    } catch (error) {
      const waiting: HeldMessages = {
        ...emptyQueue(),
        messages: [],
        failures: 0,
        retryAt: 0,
      };
      this.held.set(socket, waiting);
      this.hold(waiting, entry);
      this.heldFailed(socket, waiting, error);
    }
  }

  private hold(held: HeldMessages, entry: QueuedMessage): void {
    if (entry.lost && !held.stopped) {
      const lost = { ...entry, started: false };
      held.messages.push(lost);
      held.bytes += lost.bytes;
      held.last = lost;
      return;
    }
    const waiting = this.admit(
      held,
      entry.message,
      entry.index,
      this.heldMaxBytes,
    );
    if (waiting !== null) {
      held.messages.push(waiting);
    }
  }

  private async processEntry(entry: QueuedMessage): Promise<void> {
    const { message, lost } = entry;
    if (!lost) {
      await this.process(message, entry.index);
      return;
    }
    // More events went by than could be kept. The frames that come now belong
    // to none that is known, so they must not go on into the old recording.
    // It ends, so that the same event driven again later opens its own.
    const socket = socketKey(message);
    this.lastSessionInfo.delete(socket);
    await this.leaveRecording(message, UNKNOWN_EVENT);
    for (const id of this.leftBySocket.get(socket) ?? []) {
      await this.finishIfDeparted(message, UNKNOWN_EVENT, id);
    }
  }

  /**
   * Handles the held messages in order and stops at the first that fails. A
   * message leaves the list only once it is handled, so none is stored twice.
   * A disconnect among them forgets the socket there, so a relay that came
   * back starts afresh behind it.
   */
  private async replayHeld(socket: string, held: HeldMessages): Promise<void> {
    for (;;) {
      const next = held.messages[0];
      if (next === undefined) {
        break;
      }
      try {
        if ("releasedAt" in next) {
          await this.forgetSocket(socket);
        } else {
          next.started = true;
          await this.processEntry(next);
          if (next.lost) {
            restart(held);
          }
        }
      } catch (error) {
        this.heldFailed(socket, held, error);
        return;
      }
      held.messages.shift();
      held.bytes -= next.bytes;
    }
    this.held.delete(socket);
    this.logDropped(socket, held);
    this.log.info(
      { sessionId: socketSessionId(socket), failures: held.failures },
      "recording resumed",
    );
  }

  private heldFailed(socket: string, held: HeldMessages, error: unknown): void {
    backOff(held, this.now().getTime());
    if (held.failures === 1) {
      this.log.error(
        { err: error, sessionId: socketSessionId(socket) },
        "recording failed",
      );
    }
  }

  /** Tries held messages now, twice, whatever the wait. False when some stay. */
  private async drainHeld(socket: string): Promise<boolean> {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const held = this.held.get(socket);
      if (held === undefined) {
        return true;
      }
      await this.replayHeld(socket, held);
    }
    return !this.held.has(socket);
  }

  /**
   * A relay socket was connected. It can carry on with an event from before,
   * or have another one, and its first messages show which.
   */
  attach(ownerUserId: string, sessionId: string): void {
    const socket = socketKeyOf(ownerUserId, sessionId);
    this.epochs.set(socket, {
      key: null,
      sessionNum: null,
      highestLap: null,
      uncertainSince: this.accepted + 1,
      lowestLap: null,
      lastIndex: this.accepted,
    });
    this.onUncertain?.(sessionId, true);
  }

  /**
   * Looks at a message as it comes in, by the same rule that later splits the
   * recording. It can only be too careful: a frame that turns out to belong
   * to the same recording ends the doubt.
   */
  private noteEpoch(
    socket: string,
    message: IngestedMessage,
    index: number,
  ): void {
    const epoch = this.epochs.get(socket);
    if (epoch === undefined) {
      return;
    }
    epoch.lastIndex = index;
    let changed: boolean;
    if (message.message.type === "session.info") {
      const key = iracingSessionKey(message.message.payload);
      changed = epoch.key !== null && epoch.key !== key;
      epoch.key = key;
      epoch.sessionNum = message.message.payload.session.num;
      if (changed) {
        epoch.highestLap = null;
        epoch.lowestLap = null;
      }
    } else if (message.message.type === "relay.raw_frame") {
      const { Lap, SessionNum } = message.message.payload;
      changed =
        (epoch.sessionNum !== null && epoch.sessionNum !== SessionNum) ||
        isLapRestart(this.highestLapFor(socket, epoch), Lap);
      epoch.highestLap = changed ? Lap : Math.max(epoch.highestLap ?? Lap, Lap);
      epoch.lowestLap = changed ? Lap : Math.min(epoch.lowestLap ?? Lap, Lap);
    } else {
      return;
    }
    if (changed) {
      epoch.uncertainSince = index;
      this.onUncertain?.(message.sessionId, true);
    }
  }

  /** Counts the frames that still wait, and those of relays on the same recording. */
  private highestLapFor(socket: string, own: SocketEpoch): number | null {
    let highest = own.highestLap;
    const recordingId = this.socketRecording.get(socket);
    if (recordingId === undefined) {
      return highest;
    }
    const laps = [this.buffers.get(recordingId)?.laps.highestLap];
    for (const [other, epoch] of this.epochs) {
      if (this.socketRecording.get(other) === recordingId) {
        laps.push(epoch.highestLap);
      }
    }
    for (const lap of laps) {
      if (lap !== null && lap !== undefined) {
        highest = Math.max(highest ?? lap, lap);
      }
    }
    return highest;
  }

  /** The recording for this message is known, and the socket is mapped to it. */
  private settleEpoch(message: IngestedMessage, index: number | null): void {
    const socket = socketKey(message);
    const epoch = this.epochs.get(socket);
    if (
      index === null ||
      epoch === undefined ||
      epoch.uncertainSince === null ||
      index < epoch.uncertainSince
    ) {
      return;
    }
    // The laps recorded before may only be known now. Frames that came in
    // behind this message can turn out to start the event over.
    const recordingId = this.socketRecording.get(socket);
    const recorded =
      recordingId === undefined
        ? undefined
        : this.buffers.get(recordingId)?.laps.highestLap;
    if (
      index < epoch.lastIndex &&
      isLapRestart(recorded ?? null, epoch.lowestLap)
    ) {
      return;
    }
    epoch.uncertainSince = null;
    epoch.lowestLap = null;
    this.onUncertain?.(message.sessionId, false);
  }

  private async process(
    message: IngestedMessage,
    index: number | null = null,
  ): Promise<void> {
    if (message.message.type === "session.info") {
      const key = socketKey(message);
      const unchanged = this.unchangedRecording(message);
      if (unchanged !== undefined) {
        this.lastSessionInfo.set(key, message);
        await this.append(
          message.ownerUserId,
          unchanged,
          JSON.stringify(message.message),
        );
        this.settleEpoch(message, index);
        return;
      }
      const work = this.onSessionInfo(message);
      this.sessionInfoWork.set(work, newSessionInfoState(message.ownerUserId));
      this.sessionInfoBySocket.set(key, work);
      try {
        await work;
        this.settleEpoch(message, index);
      } catch (error) {
        if (!isRefusedForGood(error)) {
          throw error;
        }
        await this.skipSessionInfo(message, message.message.payload, error);
      } finally {
        const state = this.sessionInfoWork.get(work);
        if (state !== undefined) {
          releaseSessionInfoPhase(state);
        }
        this.sessionInfoWork.delete(work);
        if (this.sessionInfoBySocket.get(key) === work) {
          this.sessionInfoBySocket.delete(key);
        }
      }
      return;
    }
    if (message.message.type !== "relay.raw_frame") {
      return;
    }
    let recordingId = this.socketRecording.get(socketKey(message));
    if (recordingId === undefined) {
      recordingId = await this.recordingAfterSplit(message);
    }
    if (recordingId === undefined) {
      recordingId = this.socketRecording.get(socketKey(message));
    }
    // A split that failed after it ended the old recording leaves all its
    // sockets with none. Each one's session.info goes again and opens one.
    const info = this.lastSessionInfo.get(socketKey(message));
    if (recordingId === undefined && info !== undefined) {
      await this.process(info);
      recordingId = this.socketRecording.get(socketKey(message));
    }
    // The frames of the next event can come before its session.info. They
    // wait for it, and never go into the recording of the last one.
    const { SessionNum } = message.message.payload;
    const isOfNext =
      sessionNumOf(this.lastSessionInfo.get(socketKey(message))) !== SessionNum;
    if (recordingId === undefined || isOfNext) {
      const pendingKey = `pending:${socketKey(message)}`;
      const buffer = this.buffers.get(pendingKey) ?? emptyBuffer();
      if (this.buffers.get(pendingKey) === undefined) {
        const existing = await this.store.list(
          `${recordingPrefix(message.ownerUserId, message.sessionId)}chunks/`,
        );
        buffer.index = nextChunkIndex(existing);
        buffer.ownerUserId = message.ownerUserId;
        this.buffers.set(pendingKey, buffer);
      }
      const line = JSON.stringify(message.message);
      const maxBytes =
        this.refusedBySocket.has(socketKey(message)) ||
        recordingId !== undefined
          ? this.heldMaxBytes
          : this.pendingMaxBytes;
      if (buffer.bytes + Buffer.byteLength(line) + 1 > maxBytes) {
        if (!buffer.capped) {
          buffer.capped = true;
          this.log.warn(
            { sessionId: message.sessionId },
            "recording pending buffer full",
          );
        }
        return;
      }
      pushLine(buffer, line);
      return;
    }
    const buffer = await this.bufferFor(message.ownerUserId, recordingId);
    if (isLapRestart(buffer.laps.highestLap, message.message.payload.Lap)) {
      const leftId = recordingId;
      recordingId = await this.beginCleanRecording(message, recordingId);
      // The split can return a winner that another socket then splits.
      // Follow this socket's mapping before the restart append, and do not
      // wait on the split this handler just finished (EVA-124).
      recordingId = await this.followRestartMapping(
        message,
        leftId,
        recordingId,
      );
    }
    this.settleEpoch(message, index);
    await this.appendFrame(
      message.ownerUserId,
      recordingId,
      JSON.stringify(message.message),
      message.message.payload,
    );
  }

  /**
   * The recording a repeated session.info belongs to, such as a roster
   * change: the one this socket writes to already. That line needs no
   * database, so an outage does not hold the frames behind it. Undefined when
   * the key changed, or a split, a finish or an earlier try is not done.
   */
  private unchangedRecording(message: IngestedMessage): string | undefined {
    const socket = socketKey(message);
    const recordingId = this.socketRecording.get(socket);
    const last = this.lastSessionInfo.get(socket);
    if (
      recordingId === undefined ||
      last === undefined ||
      last === message ||
      sessionInfoKey(last) !== sessionInfoKey(message) ||
      !this.buffers.has(recordingId) ||
      this.buffers.has(`pending:${socket}`) ||
      this.leftBySocket.has(socket) ||
      this.departedBySocket.has(socket) ||
      this.splitBySocket.has(socket) ||
      this.splits.has(recordingId) ||
      this.finishing.has(recordingId)
    ) {
      return undefined;
    }
    return recordingId;
  }

  /**
   * Goes on without a session.info the database will never take. Its frames
   * are not the old recording's, so the socket leaves that one, and they wait
   * for a corrected session.info.
   */
  private async skipSessionInfo(
    message: IngestedMessage,
    info: SessionInfoPayload,
    error: unknown,
  ): Promise<void> {
    const socket = socketKey(message);
    const key = iracingSessionKey(info);
    this.log.error(
      { err: error, sessionId: message.sessionId },
      "recording session.info refused, skipped",
    );
    const mapped = this.socketRecording.get(socket);
    const last = this.lastSessionInfo.get(socket);
    if (
      mapped !== undefined &&
      last !== undefined &&
      sessionInfoKey(last) === key
    ) {
      return;
    }
    this.lastSessionInfo.delete(socket);
    await this.leaveRecording(message, key);
  }

  /** Later frames wait for a session.info with this key. */
  private async leaveRecording(
    message: IngestedMessage,
    key: string,
  ): Promise<void> {
    const socket = socketKey(message);
    const mapped = this.socketRecording.get(socket);
    this.dropRefusedFrames(socket, key);
    this.refusedBySocket.set(socket, key);
    this.socketRecording.delete(socket);
    if (mapped !== undefined) {
      // The next session.info ends it if its key is another one.
      const left = this.leftBySocket.get(socket) ?? new Set<string>();
      this.leftBySocket.set(socket, left.add(mapped));
      await this.drain(message.ownerUserId, mapped, () =>
        this.hasSocket(mapped),
      );
    }
  }

  /**
   * The session.info a refused one was waiting for has come. Frames of a
   * session that never got one go, so they are not stored under another.
   */
  private dropRefusedFrames(socket: string, key: string): void {
    const refused = this.refusedBySocket.get(socket);
    this.refusedBySocket.delete(socket);
    const pending = this.buffers.get(`pending:${socket}`);
    if (refused === undefined || refused === key || pending === undefined) {
      return;
    }
    this.buffers.delete(`pending:${socket}`);
    this.log.error(
      { sessionId: socketSessionId(socket), frames: pending.lines.length },
      "recording frames lost, session.info refused",
    );
  }

  private async onSessionInfo(message: IngestedMessage): Promise<void> {
    if (message.message.type !== "session.info") {
      return;
    }
    const info = message.message.payload;
    const key = iracingSessionKey(info);
    const previous = this.socketRecording.get(socketKey(message));
    let recordingId = await this.recordingSession(message, info, key);
    recordingId = await this.recordingAfterPendingSplit(
      message,
      key,
      recordingId,
    );
    // The map happened inside the helper. A split can still start before this
    // continuation runs, so follow the socket instead of the returned id.
    recordingId = await this.recordingForSocket(message, recordingId);
    const socket = socketKey(message);
    const departed = this.departedBySocket.get(socket);
    this.departedBySocket.delete(socket);
    const left = this.leftBySocket.get(socket) ?? new Set<string>();
    for (const id of [previous, departed]) {
      if (id !== undefined) {
        left.add(id);
      }
    }
    this.leftBySocket.set(socket, left);
    // Finish after the switch, and only when no socket still maps to the
    // old recording. Two sockets that both leave on a key change each see
    // the other still mapped if this runs before the switch. `departed` is
    // the mapping `mapOpenSocket` replaced, which can differ from the
    // `previous` captured before a split remapped this socket (EVA-118).
    await this.finishDepartedOnKeyChange(message, key, left);
    for (const id of left) {
      if (id !== recordingId) {
        // This socket moved on. Its old recording's buffer goes with the last
        // socket that used it. A failed drain is logged and retried so this
        // session.info line is still stored (EVA-83).
        await this.drain(message.ownerUserId, id, () => this.hasSocket(id));
      }
    }
    this.leftBySocket.delete(socket);
    this.dropRefusedFrames(socket, key);
    const pending = this.buffers.get(`pending:${socketKey(message)}`);
    // A split this socket starts stores its session.info. A split it joins
    // stored the other socket's line, so this one still has to be written.
    let storedSessionInfo = false;
    if (pending !== undefined) {
      let unknown = 0;
      for (;;) {
        const line = pending.lines[0];
        if (line === undefined) {
          break;
        }
        const text = line.endsWith("\n") ? line.slice(0, -1) : line;
        const parsed = JSON.parse(text) as {
          type?: string;
          payload?: RawLap & { SessionNum?: number };
        };
        if (
          parsed.type === "relay.raw_frame" &&
          parsed.payload?.SessionNum !== info.session.num
        ) {
          // Of an event whose own session.info never came.
          pending.lines.shift();
          pending.bytes -= Buffer.byteLength(line);
          unknown += 1;
          continue;
        }
        recordingId = await this.recordingForSocket(message, recordingId);
        if (parsed.type === "relay.raw_frame" && parsed.payload !== undefined) {
          const buffer = await this.bufferFor(message.ownerUserId, recordingId);
          if (isLapRestart(buffer.laps.highestLap, parsed.payload.Lap)) {
            const joining = this.splits.has(recordingId);
            recordingId = await this.beginCleanRecording(message, recordingId);
            if (!joining) {
              storedSessionInfo = true;
            }
          }
        }
        recordingId = await this.recordingForSocket(message, recordingId);
        if (parsed.type === "relay.raw_frame" && parsed.payload !== undefined) {
          await this.appendFrame(
            message.ownerUserId,
            recordingId,
            text,
            parsed.payload,
          );
        } else {
          await this.append(message.ownerUserId, recordingId, text);
        }
        // One at a time: if a later line fails, the next try goes on from it.
        pending.lines.shift();
        pending.bytes -= Buffer.byteLength(line);
      }
      this.buffers.delete(`pending:${socketKey(message)}`);
      if (unknown > 0) {
        this.log.warn(
          { sessionId: message.sessionId, frames: unknown },
          "recording frames dropped, their session.info never came",
        );
      }
    }
    if (!storedSessionInfo) {
      recordingId = await this.recordingForSocket(message, recordingId);
      await this.append(
        message.ownerUserId,
        recordingId,
        JSON.stringify(message.message),
      );
    }
  }

  private async recordingSession(
    message: IngestedMessage,
    info: SessionInfoPayload,
    key: string,
  ): Promise<string> {
    // The first await lets handle() register this session.info work before
    // any finish() looks it up. Reading the map before that await deadlocks:
    // finish() would wait for this handler's own phase (EVA-95 / EVA-118).
    await Promise.resolve();
    const current = await getSessionForOwner(
      this.db,
      message.ownerUserId,
      message.sessionId,
    );

    const existing = await findOwnedSessionByIracingKey(
      this.db,
      message.ownerUserId,
      key,
    );
    if (existing !== null) {
      if (
        current !== null &&
        current.id !== existing.id &&
        current.endedAt === null &&
        current.iracingSessionKey === null
      ) {
        await this.finish(
          message.ownerUserId,
          current.id,
          this.sessionInfoBySocket.get(socketKey(message)),
        );
      }
      await markRecording(
        this.db,
        message.ownerUserId,
        existing.id,
        recordingPrefix(message.ownerUserId, existing.id),
      );
      return existing.id;
    }

    if (
      current !== null &&
      current.endedAt === null &&
      (current.iracingSessionKey === null || current.iracingSessionKey === key)
    ) {
      if (current.iracingSessionKey === null) {
        try {
          await attachIracingSession(
            this.db,
            message.ownerUserId,
            current.id,
            key,
          );
        } catch (error) {
          if (!isUniqueViolation(error)) {
            throw error;
          }
          const winner = await findOwnedSessionByIracingKey(
            this.db,
            message.ownerUserId,
            key,
          );
          if (winner === null) {
            throw error;
          }
          if (
            current.id !== winner.id &&
            current.endedAt === null &&
            current.iracingSessionKey === null
          ) {
            await this.finish(
              message.ownerUserId,
              current.id,
              this.sessionInfoBySocket.get(socketKey(message)),
            );
          }
          await markRecording(
            this.db,
            message.ownerUserId,
            winner.id,
            recordingPrefix(message.ownerUserId, winner.id),
          );
          return winner.id;
        }
      }
      await markRecording(
        this.db,
        message.ownerUserId,
        current.id,
        recordingPrefix(message.ownerUserId, current.id),
      );
      return current.id;
    }
    try {
      const created = await createSession(this.db, {
        ownerUserId: message.ownerUserId,
        relayDeviceId: message.deviceId,
        trackName: info.track.name,
        carName: info.player.carScreenName,
        sessionType: info.session.type,
        startedAt: this.now(),
        recordingObjectKey: null,
        iracingSessionKey: key,
      });
      await markRecording(
        this.db,
        message.ownerUserId,
        created.id,
        recordingPrefix(message.ownerUserId, created.id),
      );
      return created.id;
    } catch (error) {
      const winner = await findOwnedSessionByIracingKey(
        this.db,
        message.ownerUserId,
        key,
      );
      if (winner === null) {
        throw error;
      }
      await markRecording(
        this.db,
        message.ownerUserId,
        winner.id,
        recordingPrefix(message.ownerUserId, winner.id),
      );
      return winner.id;
    }
  }

  /**
   * After this socket has switched, a key change ends the recording it left
   * and any leftover open recording for the connection, when no socket still
   * maps to that row. The connection's original session is not always the
   * recording the socket was writing to: a second key change, a reconnect
   * that reused an open recording, and a Lap-restart split all leave the
   * socket on a later row (EVA-118). The check runs after the switch so two
   * sockets that both leave a shared recording end it once the last one
   * departs, and leave it open while either still maps to it. A disconnect
   * only drains; `release` does not end the recording. A split already
   * ending the row is waited out instead of finished again.
   */
  private async finishDepartedOnKeyChange(
    message: IngestedMessage,
    key: string,
    left: ReadonlySet<string>,
  ): Promise<void> {
    for (const id of new Set([...left, message.sessionId])) {
      await this.finishIfDeparted(message, key, id);
    }
  }

  private async finishIfDeparted(
    message: IngestedMessage,
    key: string,
    recordingId: string,
  ): Promise<void> {
    const socket = socketKey(message);
    for (;;) {
      const split = this.splits.get(recordingId);
      if (split !== undefined) {
        await this.waitForSplit(message, split);
        continue;
      }
      const ending = this.finishing.get(recordingId);
      if (ending !== undefined) {
        await this.waitForFinish(message, ending);
        continue;
      }
      const epoch = this.holdRecordingEpoch(recordingId);
      try {
        const row = await getSessionForOwner(
          this.db,
          message.ownerUserId,
          recordingId,
        );
        // The lookup can overlap a finish that ends this recording and then
        // releases the marker. A stale open read retries instead of finishing
        // the row again (EVA-118).
        if (
          this.splits.has(recordingId) ||
          this.finishing.has(recordingId) ||
          this.recordingEpochChanged(recordingId, epoch)
        ) {
          continue;
        }
        if (row === null || !this.isOpenKeyChange(row, key)) {
          return;
        }
        // No await between this check and finish(), which claims the recording
        // before it yields. A socket that maps in between would otherwise be
        // ended and unmapped under it.
        if (this.hasSocket(recordingId)) {
          return;
        }
        await this.finish(
          message.ownerUserId,
          recordingId,
          this.sessionInfoBySocket.get(socket),
        );
        return;
      } finally {
        this.releaseRecordingEpoch(recordingId);
      }
    }
  }

  private isOpenKeyChange(
    row: {
      endedAt: Date | null;
      iracingSessionKey: string | null;
    },
    key: string,
  ): boolean {
    return (
      row.endedAt === null &&
      row.iracingSessionKey !== null &&
      row.iracingSessionKey !== key
    );
  }

  /**
   * A session.info that looked up a recording while that recording is
   * splitting or finishing waits instead of mapping to the ended id.
   * Mapping first reopens the old buffer, and the split or finish can then
   * unmap this socket while it still holds the recording (EVA-95, EVA-118).
   */
  private async recordingAfterPendingSplit(
    message: IngestedMessage,
    key: string,
    recordingId: string,
  ): Promise<string> {
    let currentId = recordingId;
    for (;;) {
      await this.waitForSocketSplit(message);
      const ending = this.finishing.get(currentId);
      if (ending !== undefined) {
        await this.waitForFinish(message, ending);
        continue;
      }
      const inflight = this.splits.get(currentId);
      if (inflight !== undefined) {
        currentId = await this.waitForSplit(message, inflight);
        continue;
      }
      const watchedId = currentId;
      const epoch = this.holdRecordingEpoch(watchedId);
      try {
        const current = await getSessionForOwner(
          this.db,
          message.ownerUserId,
          watchedId,
        );
        // The lookup above can overlap a split or a finish that ends this
        // recording. The epoch still changes after the finishing marker is
        // released, so a lookup that resolved while the row was open cannot
        // map onto the ended id (EVA-118).
        if (this.recordingLookupMoved(watchedId, epoch)) {
          continue;
        }
        if (current !== null && current.endedAt === null) {
          // Map in this continuation. Returning first lets a split snapshot
          // the shared sockets before this socket is mapped (EVA-95).
          if (this.mapOpenSocket(message, watchedId)) {
            return watchedId;
          }
          continue;
        }
        const open = await findOwnedSessionByIracingKey(
          this.db,
          message.ownerUserId,
          key,
        );
        if (this.recordingLookupMoved(watchedId, epoch)) {
          continue;
        }
        if (open !== null) {
          currentId = open.id;
          continue;
        }
        if (this.recordingLookupMoved(watchedId, epoch)) {
          continue;
        }
        // Ended, and no open recording has the key. Do not map the ended id.
        currentId = await this.createRecordingForKey(message, key);
      } finally {
        this.releaseRecordingEpoch(watchedId);
      }
    }
  }

  /**
   * A split can unmap this socket and remap it onto the winner while
   * `recordingSession` is still running. Wait for that winner before
   * mapping, so `mapOpenSocket` replaces the split recording rather than
   * a mapping the split already left (EVA-118).
   */
  private async waitForSocketSplit(message: IngestedMessage): Promise<void> {
    const socket = socketKey(message);
    for (;;) {
      const mapped = this.socketRecording.get(socket);
      const splitFrom = this.splitBySocket.get(socket);
      const watch = mapped ?? splitFrom;
      if (watch === undefined) {
        return;
      }
      const inflight =
        this.splits.get(watch) ??
        (splitFrom === undefined ? undefined : this.splits.get(splitFrom));
      if (inflight === undefined) {
        return;
      }
      await this.waitForSplit(message, inflight);
    }
  }

  /**
   * Maps this socket only when no split or finish is ending the recording.
   * The check and the map share one continuation, with no await between them.
   */
  private mapOpenSocket(
    message: IngestedMessage,
    recordingId: string,
  ): boolean {
    if (this.splits.has(recordingId) || this.finishing.has(recordingId)) {
      return false;
    }
    const socket = socketKey(message);
    const departed = this.socketRecording.get(socket);
    if (departed !== undefined && departed !== recordingId) {
      this.departedBySocket.set(socket, departed);
    } else {
      this.departedBySocket.delete(socket);
    }
    this.lastSessionInfo.set(socket, message);
    this.pointSocket(socket, recordingId);
    return true;
  }

  /**
   * The recording this socket should write to now. A split that started
   * after the map unmaps the socket, so the caller waits and follows the
   * winner instead of the id resolved before that split.
   */
  private async recordingForSocket(
    message: IngestedMessage,
    fallback: string,
  ): Promise<string> {
    const socket = socketKey(message);
    for (;;) {
      const mapped = this.socketRecording.get(socket);
      const splitFrom = this.splitBySocket.get(socket);
      const watch = mapped ?? splitFrom ?? fallback;
      const inflight =
        this.splits.get(watch) ??
        (splitFrom === undefined ? undefined : this.splits.get(splitFrom));
      if (inflight !== undefined) {
        await this.waitForSplit(message, inflight);
        continue;
      }
      const current = this.socketRecording.get(socket);
      if (current !== undefined) {
        return current;
      }
      return fallback;
    }
  }

  /** Releases this handler's phase, then waits for the split winner. */
  private async waitForSplit(
    message: IngestedMessage,
    inflight: Promise<string>,
  ): Promise<string> {
    const work = this.sessionInfoBySocket.get(socketKey(message));
    const state =
      work === undefined ? undefined : this.sessionInfoWork.get(work);
    if (state !== undefined) {
      blockSessionInfo(state);
    }
    try {
      return await inflight;
    } finally {
      if (state !== undefined) {
        unblockSessionInfo(state);
      }
    }
  }

  /**
   * Releases this handler's phase, then waits for an in-flight finish.
   * finish() waits for other session.info handlers, so a waiter that stayed
   * in its phase would deadlock (EVA-118).
   */
  private async waitForFinish(
    message: IngestedMessage,
    inflight: Promise<void>,
  ): Promise<void> {
    const work = this.sessionInfoBySocket.get(socketKey(message));
    const state =
      work === undefined ? undefined : this.sessionInfoWork.get(work);
    if (state !== undefined) {
      blockSessionInfo(state);
    }
    try {
      await inflight;
    } finally {
      if (state !== undefined) {
        unblockSessionInfo(state);
      }
    }
  }

  private async createRecordingForKey(
    message: IngestedMessage,
    key: string,
  ): Promise<string> {
    if (message.message.type !== "session.info") {
      throw new Error("recording create needs session.info");
    }
    const info = message.message.payload;
    try {
      const created = await createSession(this.db, {
        ownerUserId: message.ownerUserId,
        relayDeviceId: message.deviceId,
        trackName: info.track.name,
        carName: info.player.carScreenName,
        sessionType: info.session.type,
        startedAt: this.now(),
        recordingObjectKey: null,
        iracingSessionKey: key,
      });
      await markRecording(
        this.db,
        message.ownerUserId,
        created.id,
        recordingPrefix(message.ownerUserId, created.id),
      );
      return created.id;
    } catch (error) {
      const winner = await findOwnedSessionByIracingKey(
        this.db,
        message.ownerUserId,
        key,
      );
      if (winner === null) {
        throw error;
      }
      return winner.id;
    }
  }

  /**
   * Adds a line, and uploads a chunk when one is due. A failed upload keeps
   * the line in the buffer and does not throw; a later line tries again.
   */
  private async append(
    ownerUserId: string,
    sessionId: string,
    line: string,
  ): Promise<void> {
    const buffer =
      this.buffers.get(sessionId) ??
      (await this.bufferFor(ownerUserId, sessionId));
    if (
      buffer.bytes >= this.bufferMaxBytes &&
      buffer.writing === undefined &&
      isSessionInfoLine(line) &&
      isSessionInfoLine(buffer.lines.at(-1) ?? "")
    ) {
      // Full, so no frame came between the two. The newer one says it all.
      buffer.bytes -= Buffer.byteLength(buffer.lines.pop() ?? "");
    }
    pushLine(buffer, line);
    if (this.uploadDue(buffer)) {
      await this.writeChunk(ownerUserId, sessionId, buffer, false).catch(
        () => undefined,
      );
    }
  }

  private uploadDue(buffer: ChunkBuffer): boolean {
    return (
      buffer.bytes >= this.chunkBytes &&
      this.now().getTime() >= buffer.upload.retryAt
    );
  }

  /**
   * Adds a frame and the lap row it completes. A buffer that storage has not
   * taken for a long time stops at its cap: the frame is dropped, and so is
   * its lap, because a row needs the lap's frames.
   */
  private async appendFrame(
    ownerUserId: string,
    recordingId: string,
    line: string,
    payload: RawLap,
  ): Promise<void> {
    const buffer = await this.bufferFor(ownerUserId, recordingId);
    if (buffer.bytes + Buffer.byteLength(line) + 1 > this.bufferMaxBytes) {
      if (!buffer.capped) {
        buffer.capped = true;
        this.log.warn(
          { sessionId: recordingId },
          "recording buffer full, dropping frames",
        );
      }
      if (this.uploadDue(buffer)) {
        await this.writeChunk(ownerUserId, recordingId, buffer, false).catch(
          () => undefined,
        );
      }
      return;
    }
    await this.append(ownerUserId, recordingId, line);
    await this.noteLap(ownerUserId, recordingId, payload);
  }

  /** The recording's buffer, opening it once however many callers wait. */
  private bufferFor(
    ownerUserId: string,
    sessionId: string,
  ): Promise<ChunkBuffer> {
    const open = this.buffers.get(sessionId);
    if (open !== undefined) {
      return Promise.resolve(open);
    }
    const pending = this.opening.get(sessionId);
    if (pending !== undefined) {
      return pending;
    }
    const opened = this.openBuffer(ownerUserId, sessionId).finally(() => {
      if (this.opening.get(sessionId) === opened) {
        this.opening.delete(sessionId);
      }
    });
    this.opening.set(sessionId, opened);
    return opened;
  }

  private async openBuffer(
    ownerUserId: string,
    sessionId: string,
  ): Promise<ChunkBuffer> {
    const prefix = recordingPrefix(ownerUserId, sessionId);
    const existing = await this.store.list(prefix);
    const buffer = emptyBuffer();
    buffer.index = nextChunkIndex(
      existing.filter((key) => key.startsWith(`${prefix}chunks/`)),
    );
    const recorded = recordedLaps(prefix, existing);
    let highestLap: number | null = null;
    for (const lap of recorded.laps) {
      highestLap = Math.max(highestLap ?? lap, lap);
    }
    buffer.laps = {
      highestLap,
      lastRowLap: await lastLapNumberForOwner(this.db, ownerUserId, sessionId),
      recordedLaps: recorded.laps,
      unindexedLapsUpTo: recorded.unindexedUpTo,
    };
    buffer.ownerUserId = ownerUserId;
    await this.restoreLapClock(prefix, sessionId, existing, buffer);
    this.buffers.set(sessionId, buffer);
    return buffer;
  }

  /**
   * Replays the stored frames around the last lines, so a reopened buffer
   * can tell a new lap time from the one before the line, and still measures
   * the lap in progress. A row those frames complete was not saved before the
   * buffer went, so it is saved now. When they cannot be read, the next
   * lap time above zero is taken as it comes.
   */
  private async restoreLapClock(
    prefix: string,
    sessionId: string,
    listed: readonly string[],
    buffer: ChunkBuffer,
  ): Promise<void> {
    let state = buffer.laps;
    let firstLap: number | null = null;
    const rows: LapRow[] = [];
    try {
      for (const key of lapLineChunks(prefix, listed)) {
        for (const line of await chunkLines(this.store, key, this.log)) {
          const message = storedMessage(line);
          const lap = message?.payload?.Lap;
          if (message?.payload === undefined || lap === undefined) {
            continue;
          }
          if (firstLap === null) {
            firstLap = lap;
            // The value before this lap is not in these frames.
            state = {
              ...state,
              highestLap: null,
              lastRowLap: Math.max(state.lastRowLap ?? lap, lap),
            };
          }
          const next = nextLapRow(state, message.payload);
          state = next.state;
          if (next.row !== null) {
            rows.push(next.row);
          }
        }
      }
    } catch (error) {
      this.log.warn({ err: error, sessionId }, "recording lap clock not read");
      return;
    }
    if (state.last == null || state.last.lap === firstLap) {
      return;
    }
    buffer.laps = {
      ...buffer.laps,
      lastRowLap: rows.at(-1)?.lapNumber ?? buffer.laps.lastRowLap,
      last: state.last,
      waiting: state.waiting,
    };
    buffer.rows = rows;
  }

  /**
   * Uploads the buffer's lines in chunks, each followed by its lap index.
   *
   * One write per buffer at a time (EVA-75). `finish()` (from
   * `recordingSession`; `closeOpen` has no production caller) and a second
   * relay socket on the same recording reach a buffer outside its session's
   * queue, so a flush can start while another upload is still in flight. It
   * waits for that upload and then writes only the lines that came in after
   * it.
   *
   * A threshold-triggered write (`force` false) checks `bytes` again after
   * that wait. In-flight lines still count toward `bytes`, so a second
   * socket would otherwise queue a write of the one line it added and split
   * the recording into tiny chunks (EVA-83). It uploads one chunk, so a
   * backlog left by a store outage goes out a chunk per frame.
   */
  private writeChunk(
    ownerUserId: string,
    sessionId: string,
    buffer: ChunkBuffer,
    force = true,
  ): Promise<void> {
    const previous = buffer.writing ?? Promise.resolve();
    const current = previous
      .catch(() => undefined)
      .then(() => this.writeChunkNow(ownerUserId, sessionId, buffer, force));
    buffer.writing = current;
    return current.finally(() => {
      if (buffer.writing === current) {
        buffer.writing = undefined;
      }
    });
  }

  private async writeChunkNow(
    ownerUserId: string,
    sessionId: string,
    buffer: ChunkBuffer,
    force: boolean,
  ): Promise<void> {
    if (!force) {
      // Checked again: another socket's upload may have written these lines,
      // or failed, while this one waited for it.
      if (this.uploadDue(buffer)) {
        await this.uploadSlice(ownerUserId, sessionId, buffer);
      }
      return;
    }
    let left = buffer.lines.length;
    while (left > 0) {
      left -= await this.uploadSlice(ownerUserId, sessionId, buffer);
    }
  }

  /**
   * Uploads the oldest lines, up to one chunk, and returns how many went. A
   * failed try compresses only that chunk, however long the buffer is.
   */
  private async uploadSlice(
    ownerUserId: string,
    sessionId: string,
    buffer: ChunkBuffer,
  ): Promise<number> {
    // Everything the chunk and its index describe is fixed before the first
    // await, so lines that arrive during the upload are in neither.
    const lines: string[] = [];
    let bytes = 0;
    for (const line of buffer.lines) {
      if (bytes >= this.chunkBytes) {
        break;
      }
      lines.push(line);
      bytes += Buffer.byteLength(line);
    }
    const counts = chunkLapCounts(lines);
    const body = gzipSync(Buffer.from(lines.join(""), "utf8"));
    const prefix = recordingPrefix(ownerUserId, sessionId);
    const name = chunkFileName(buffer.index, this.boot);
    const indexKey =
      counts === null ? null : chunkLapIndexKey(prefix, name, counts);
    try {
      await this.store.put(
        `${prefix}chunks/${name}`,
        new Uint8Array(body),
        "application/gzip",
      );
    } catch (error) {
      backOff(buffer.upload, this.now().getTime());
      if (buffer.upload.failures === 1) {
        this.log.error({ err: error, sessionId }, "recording upload failed");
      }
      throw error;
    }
    if (buffer.upload.failures > 0) {
      this.log.info(
        { sessionId, failures: buffer.upload.failures },
        "recording upload recovered",
      );
      buffer.upload = { failures: 0, retryAt: 0 };
    }
    // Written after the chunk, so an index never points at a missing chunk.
    // A chunk without one is still read, just never skipped.
    if (indexKey !== null) {
      try {
        await this.store.put(
          indexKey,
          new Uint8Array(),
          "application/octet-stream",
        );
      } catch (error) {
        this.log.warn({ err: error, sessionId }, "recording lap index failed");
      }
    }
    buffer.index += 1;
    // Lines only ever join at the end, so the uploaded ones are the first.
    buffer.lines = buffer.lines.slice(lines.length);
    buffer.bytes -= bytes;
    buffer.capped = false;
    return lines.length;
  }

  /**
   * Writes what a recording still holds: its lines and its lap rows. Both are
   * tried, so a store that is down does not cost the rows.
   */
  async flush(ownerUserId: string, sessionId: string): Promise<void> {
    const buffer = this.buffers.get(sessionId);
    if (buffer === undefined) {
      return;
    }
    await this.flushBuffer(ownerUserId, sessionId, buffer);
  }

  private async flushBuffer(
    ownerUserId: string,
    sessionId: string,
    buffer: ChunkBuffer,
  ): Promise<void> {
    const results = await Promise.allSettled([
      this.writeChunk(ownerUserId, sessionId, buffer),
      this.saveLapRows(ownerUserId, sessionId, buffer),
    ]);
    for (const result of results) {
      if (result.status === "rejected") {
        throw result.reason;
      }
    }
  }

  /**
   * Writes every open chunk, including frames still waiting for session.info,
   * and tries messages held after a failure once more. Each recording waits
   * only for its own relay sessions, so one that fails or hangs does not keep
   * the others from being saved. A failed write is retried once. Rejects at
   * the end when something was lost, except messages of a relay that left.
   */
  async flushAll(): Promise<void> {
    const failed = new Map<string, unknown>();
    const save = async (key: string): Promise<void> => {
      const buffer = this.buffers.get(key);
      const ownerUserId = buffer?.ownerUserId;
      if (buffer === undefined || ownerUserId === undefined) {
        return;
      }
      const sessionId = key.startsWith("pending:") ? socketSessionId(key) : key;
      const write = () => this.flushBuffer(ownerUserId, sessionId, buffer);
      try {
        await write().catch(write);
        failed.delete(key);
      } catch (error) {
        failed.set(key, error);
      }
    };
    const mapped = new Set(this.socketRecording.values());
    const unmapped = [...this.buffers.keys()].filter(
      (key) => !mapped.has(key) && !key.startsWith("pending:"),
    );
    await Promise.all([
      ...unmapped.map(save),
      ...[...this.tail.keys()].map(async (relaySessionId) => {
        await this.tail.get(relaySessionId)?.catch(() => undefined);
        for (const socket of this.socketsOf(relaySessionId)) {
          if (!(await this.drainHeld(socket))) {
            const frames = this.heldFrames(socket);
            const error = new Error("recording messages were never accepted");
            this.log.error(
              { err: error, sessionId: relaySessionId, frames },
              "recording not saved",
            );
            // A shutdown closes every relay first. What one that left still
            // held is logged, and does not fail the shutdown.
            const last = this.held.get(socket)?.messages.at(-1);
            if (last === undefined || !("releasedAt" in last)) {
              failed.set(`held:${socket}`, error);
            }
          }
          const pendingKey = `pending:${socket}`;
          if (
            (this.socketRecording.has(socket) ||
              this.refusedBySocket.get(socket) === UNKNOWN_EVENT ||
              (this.refusedBySocket.has(socket) &&
                this.leftBySocket.has(socket))) &&
            this.buffers.has(pendingKey)
          ) {
            // The relay's own row can hold the session before this one.
            failed.set(pendingKey, new Error("session.info was refused"));
          } else {
            await save(pendingKey);
          }
          const recordingId = this.socketRecording.get(socket);
          if (recordingId !== undefined) {
            await save(recordingId);
          }
        }
      }),
    ]);
    // A recording a queued split or key change left behind while this ran.
    await Promise.all(
      [...this.buffers.keys()].filter((key) => !failed.has(key)).map(save),
    );
    for (const [key, error] of failed) {
      const buffer = this.buffers.get(key);
      if (buffer !== undefined) {
        this.log.error(
          {
            err: error,
            sessionId: key,
            lines: buffer.lines.length,
            lapRows: buffer.rows.length,
          },
          "recording not saved",
        );
      }
    }
    if (failed.size > 0) {
      throw new AggregateError(
        [...failed.values()],
        `${failed.size} recordings were not saved completely`,
      );
    }
  }

  /** The sockets of one relay session that this process knows about. */
  private socketsOf(relaySessionId: string): string[] {
    const sockets = new Set<string>();
    for (const key of [
      ...this.socketRecording.keys(),
      ...this.held.keys(),
      ...this.buffers.keys(),
    ]) {
      if (key.endsWith(`:${relaySessionId}`)) {
        sockets.add(key.replace(/^pending:/, ""));
      }
    }
    return [...sockets];
  }

  /**
   * Ends a recording and writes its open chunk. Tests call this. Production
   * ends a recording from a key change or a split through `finish()`.
   */
  async closeOpen(ownerUserId: string, sessionId: string): Promise<void> {
    await this.finish(ownerUserId, sessionId);
  }

  /** How many chunk buffers this process is still holding. */
  bufferCount(): number {
    return this.buffers.size;
  }

  /**
   * Drops in-memory state for a relay socket, behind the messages it already
   * sent. When the database still refuses those, they are kept for `sweep()`
   * to try again, and the socket is forgotten once they are handled.
   */
  release(ownerUserId: string, sessionId: string): void {
    const socket = socketKeyOf(ownerUserId, sessionId);
    const epoch = this.epochs.get(socket);
    this.enqueue(sessionId, "recording release failed", async () => {
      // Not the one of a relay that is back already.
      if (this.epochs.get(socket) === epoch) {
        this.epochs.delete(socket);
      }
      if (await this.drainHeld(socket)) {
        await this.forgetSocket(socket);
        return;
      }
      this.held
        .get(socket)
        ?.messages.push({ releasedAt: this.now().getTime(), bytes: 0 });
      const kept = this.held.get(socket);
      if (kept !== undefined) {
        // What a relay that comes back sends is not joined to what is before.
        kept.last = null;
      }
      this.log.warn(
        { sessionId, frames: this.heldFrames(socket) },
        "recording messages kept after the relay left",
      );
      // The recording the socket was on needs only the store.
      const recordingId = this.socketRecording.get(socket);
      if (recordingId !== undefined) {
        await this.flush(ownerUserId, recordingId).catch(() => undefined);
      }
    });
  }

  /** Runs after everything queued for a relay session. Never throws. */
  private enqueue(
    sessionId: string,
    failure: string,
    job: () => Promise<void>,
  ): void {
    const previous = this.tail.get(sessionId) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(job);
    this.tail.set(
      sessionId,
      next.catch((error: unknown) => {
        this.log.error({ err: error, sessionId }, failure);
      }),
    );
  }

  /**
   * Frames still waiting for session.info are discarded. A recording that
   * already has an identity flushes its open chunk first. Its buffer stays
   * while another relay socket still maps to the recording, and goes with the
   * last one. One that cannot be written stays for `sweep()`.
   */
  private async forgetSocket(socket: string): Promise<void> {
    this.leftBySocket.delete(socket);
    this.refusedBySocket.delete(socket);
    const recordingId = this.socketRecording.get(socket);
    this.socketRecording.delete(socket);
    this.departedBySocket.delete(socket);
    this.lastSessionInfo.delete(socket);
    this.buffers.delete(`pending:${socket}`);
    if (recordingId !== undefined) {
      await this.drain(socketOwnerId(socket), recordingId, () =>
        this.hasSocket(recordingId),
      );
    }
  }

  private heldFrames(socket: string): number {
    const messages = this.held.get(socket)?.messages ?? [];
    return messages.filter(
      (entry) =>
        "message" in entry && entry.message.message.type === "relay.raw_frame",
    ).length;
  }

  /**
   * Tries again what no new frame will: messages held after a failure, and
   * recordings with no socket whose last lines or lap rows could not be
   * written. Call it from a timer. Never rejects.
   */
  async sweep(): Promise<void> {
    const jobs: Promise<unknown>[] = [];
    for (const socket of this.held.keys()) {
      const sessionId = socketSessionId(socket);
      this.enqueue(sessionId, "recording retry failed", () =>
        this.sweepHeld(socket),
      );
      jobs.push(this.tail.get(sessionId) ?? Promise.resolve());
    }
    for (const [id, buffer] of this.buffers) {
      if (
        buffer.ownerUserId !== undefined &&
        !id.startsWith("pending:") &&
        !this.isRecording(id) &&
        !this.finishing.has(id)
      ) {
        // The first failure of each kind of write is already logged.
        jobs.push(this.drop(buffer.ownerUserId, id, () => this.hasSocket(id)));
      }
    }
    await Promise.allSettled(jobs);
  }

  private async sweepHeld(socket: string): Promise<void> {
    const held = this.held.get(socket);
    if (held === undefined) {
      return;
    }
    const now = this.now().getTime();
    if (now >= held.retryAt) {
      await this.replayHeld(socket, held);
    }
    // Only with the disconnect last: a relay that came back still needs them.
    const last = held.messages.at(-1);
    if (
      last === undefined ||
      !("releasedAt" in last) ||
      now - last.releasedAt < HELD_AFTER_RELEASE_MS
    ) {
      return;
    }
    this.log.error(
      { sessionId: socketSessionId(socket), frames: this.heldFrames(socket) },
      "recording frames lost, never accepted",
    );
    this.held.delete(socket);
    await this.forgetSocket(socket);
  }

  /** The relay sessions writing to one of the owner's recordings now. */
  relaySessionsFor(ownerUserId: string, recordingId: string): string[] {
    const prefix = socketKeyOf(ownerUserId, "");
    const found = [...this.socketRecording]
      .filter(
        ([socket, mapped]) =>
          mapped === recordingId && socket.startsWith(prefix),
      )
      .map(([socket]) => socket.slice(prefix.length));
    // Not mapped yet: its frames still wait for a session.info.
    if (!this.socketRecording.has(socketKeyOf(ownerUserId, recordingId))) {
      found.push(recordingId);
    }
    return [...new Set(found)];
  }

  /**
   * Forgets a recording that is about to be deleted, without writing its open
   * chunk. Frames already queued go first and are dropped with it, and an
   * upload in flight is waited out, so its object exists before the caller
   * lists what to delete. Close the relay sockets first.
   */
  async discard(ownerUserId: string, recordingId: string): Promise<void> {
    await Promise.all(
      this.relaySessionsFor(ownerUserId, recordingId).map(
        async (relaySessionId) => {
          const socket = socketKeyOf(ownerUserId, relaySessionId);
          const previous = this.tail.get(relaySessionId) ?? Promise.resolve();
          const next = previous
            .catch(() => undefined)
            .then(() => {
              this.socketRecording.delete(socket);
              this.departedBySocket.delete(socket);
              this.lastSessionInfo.delete(socket);
              this.leftBySocket.delete(socket);
              this.held.delete(socket);
              this.buffers.delete(`pending:${socket}`);
            });
          this.tail.set(relaySessionId, next);
          await next;
        },
      ),
    );
    await this.waitForOpen(recordingId);
    await this.buffers.get(recordingId)?.writing?.catch(() => undefined);
    this.buffers.delete(recordingId);
  }

  /** Whether a relay is writing to this recording now. */
  isRecording(recordingId: string): boolean {
    return (
      this.hasSocket(recordingId) ||
      [...this.splitBySocket.values()].includes(recordingId)
    );
  }

  /** How many relay sockets still point at a recording. */
  socketCount(): number {
    return this.socketRecording.size;
  }

  /** How many sockets a finished split still lists as unmapped. */
  splitSocketCount(): number {
    return this.splitBySocket.size;
  }

  private async finish(
    ownerUserId: string,
    sessionId: string,
    exceptWork?: Promise<void>,
  ): Promise<void> {
    const existing = this.finishing.get(sessionId);
    if (existing !== undefined) {
      const waiting =
        exceptWork === undefined
          ? undefined
          : this.sessionInfoWork.get(exceptWork);
      if (waiting !== undefined) {
        blockSessionInfo(waiting);
      }
      try {
        await existing;
      } finally {
        if (waiting !== undefined) {
          unblockSessionInfo(waiting);
        }
      }
      return;
    }
    let release = () => {};
    const run = new Promise<void>((resolve) => {
      release = resolve;
    });
    // Claim before the first await so a concurrent session.info cannot map
    // onto this recording while the flush is still running (EVA-118).
    this.finishing.set(sessionId, run);
    const state =
      exceptWork === undefined
        ? undefined
        : this.sessionInfoWork.get(exceptWork);
    if (state !== undefined) {
      blockSessionInfo(state);
    }
    try {
      await this.finishNow(ownerUserId, sessionId, exceptWork, () => {
        // endedAt is set and the sockets are unmapped. A waiting session.info
        // can open a new recording while this finish still drains (EVA-118).
        if (this.finishing.get(sessionId) === run) {
          this.finishing.delete(sessionId);
        }
        release();
        this.pruneRecordingEpoch(sessionId);
      });
    } finally {
      if (state !== undefined) {
        unblockSessionInfo(state);
      }
      if (this.finishing.get(sessionId) === run) {
        this.finishing.delete(sessionId);
      }
      release();
      this.pruneRecordingEpoch(sessionId);
    }
  }

  private async finishNow(
    ownerUserId: string,
    sessionId: string,
    exceptWork?: Promise<void>,
    onEnded?: () => void,
  ): Promise<void> {
    // An append waiting on an open goes first, so its line is in the flush.
    await this.waitForOpen(sessionId);
    await this.flushOrLog(ownerUserId, sessionId);
    await endOwnedSession(this.db, ownerUserId, sessionId, this.now());
    // The recording's sockets are unmapped here, so their later frames wait
    // for session.info as before. Lines they added during the flush and the
    // end are still written before the buffer goes.
    for (const [key, recordingId] of this.socketRecording) {
      if (recordingId === sessionId) {
        this.socketRecording.delete(key);
      }
    }
    this.recordingEpoch.set(
      sessionId,
      (this.recordingEpoch.get(sessionId) ?? 0) + 1,
    );
    onEnded?.();
    await this.drain(ownerUserId, sessionId, () => this.hasSocket(sessionId));
    // A session.info that started during the drain can reopen the buffer
    // after it. Wait for that work and for the open, then drain again if
    // the buffer came back with no socket (EVA-95).
    for (;;) {
      await this.waitForSessionInfo(ownerUserId, exceptWork);
      await this.waitForOpen(sessionId);
      if (this.buffers.get(sessionId) !== undefined) {
        await this.drain(ownerUserId, sessionId, () =>
          this.hasSocket(sessionId),
        );
        if (
          this.hasSocket(sessionId) ||
          this.buffers.get(sessionId) !== undefined
        ) {
          // A mapped socket keeps the buffer. A failed drain leaves the
          // lines in memory for sweep() to write.
          return;
        }
        continue;
      }
      if (
        !this.opening.has(sessionId) &&
        !this.hasSessionInfoWork(ownerUserId, exceptWork)
      ) {
        return;
      }
    }
  }

  private hasSessionInfoWork(
    ownerUserId: string,
    exceptWork?: Promise<void>,
  ): boolean {
    for (const [work, state] of this.sessionInfoWork) {
      if (
        work !== exceptWork &&
        state.ownerUserId === ownerUserId &&
        !state.blockedOnFinish &&
        !state.phaseSettled
      ) {
        return true;
      }
    }
    return false;
  }

  private async waitForSessionInfo(
    ownerUserId: string,
    exceptWork?: Promise<void>,
  ): Promise<void> {
    for (;;) {
      const pending: Promise<void>[] = [];
      for (const [work, state] of this.sessionInfoWork) {
        if (
          work !== exceptWork &&
          state.ownerUserId === ownerUserId &&
          !state.blockedOnFinish &&
          !state.phaseSettled
        ) {
          pending.push(state.phase);
        }
      }
      if (pending.length === 0) {
        return;
      }
      await Promise.race(pending.map((phase) => phase.catch(() => undefined)));
    }
  }

  /**
   * A frame for a socket the split unmapped waits for the winner. A socket
   * that released during the split stays unmapped.
   */
  private async recordingAfterSplit(
    message: IngestedMessage,
  ): Promise<string | undefined> {
    const socket = socketKey(message);
    const previousId = this.splitBySocket.get(socket);
    if (previousId === undefined) {
      return undefined;
    }
    const inflight = this.splits.get(previousId);
    if (inflight !== undefined) {
      await inflight.catch(() => undefined);
    }
    if (!this.lastSessionInfo.has(socket)) {
      return undefined;
    }
    return this.socketRecording.get(socket);
  }

  /**
   * Ends the reused recording and opens a new one for the same key. A later
   * event is kept apart from the earlier one instead of mixing lap rows.
   * Reconnects that continue the lap count never take this path.
   */
  private async beginCleanRecording(
    message: IngestedMessage,
    previousId: string,
  ): Promise<string> {
    const inflight = this.splits.get(previousId);
    if (inflight !== undefined) {
      const socket = socketKey(message);
      const work = this.sessionInfoBySocket.get(socket);
      const state =
        work === undefined ? undefined : this.sessionInfoWork.get(work);
      if (state !== undefined) {
        blockSessionInfo(state);
      }
      try {
        let winner = await inflight;
        while (this.splits.has(winner)) {
          const next = this.splits.get(winner);
          if (next === undefined) {
            break;
          }
          winner = await next;
        }
        this.remapSplitSocket(message, previousId, winner);
        if (!this.hasSocket(previousId)) {
          await this.drain(message.ownerUserId, previousId, () =>
            this.hasSocket(previousId),
          );
        }
        return this.socketRecording.get(socket) ?? winner;
      } finally {
        if (state !== undefined) {
          unblockSessionInfo(state);
        }
      }
    }
    const run = this.splitRecording(message, previousId);
    this.splits.set(previousId, run);
    try {
      return await run;
    } finally {
      if (this.splits.get(previousId) === run) {
        this.splits.delete(previousId);
      }
      for (const [socket, recordingId] of this.splitBySocket) {
        if (recordingId === previousId) {
          this.splitBySocket.delete(socket);
        }
      }
      // finish() ran while this split marker was still set, so its prune
      // skipped the ended recording. Drop the epoch now that the split is
      // gone, unless a lookup still holds the snapshot (EVA-122).
      this.pruneRecordingEpoch(previousId);
    }
  }

  private async splitRecording(
    message: IngestedMessage,
    previousId: string,
  ): Promise<string> {
    const mapped = [...this.socketRecording.entries()]
      .filter(([, recordingId]) => recordingId === previousId)
      .map(([key]) => key);
    for (const socket of mapped) {
      this.splitBySocket.set(socket, previousId);
    }
    const infoMessage = this.lastSessionInfo.get(socketKey(message));
    if (
      infoMessage === undefined ||
      infoMessage.message.type !== "session.info"
    ) {
      throw new Error("recording has no session.info for a lap restart");
    }
    const info = infoMessage.message.payload;
    const key = iracingSessionKey(info);
    const previous = await getSessionForOwner(
      this.db,
      message.ownerUserId,
      previousId,
    );
    if (previous !== null && previous.endedAt !== null) {
      const open = await findOwnedSessionByIracingKey(
        this.db,
        message.ownerUserId,
        key,
      );
      if (open !== null) {
        return this.adoptSplitRecording(
          message,
          previousId,
          mapped,
          key,
          open.id,
          infoMessage,
          false,
        );
      }
    }
    await this.finish(
      message.ownerUserId,
      previousId,
      this.sessionInfoBySocket.get(socketKey(message)),
    );
    let recordingId: string;
    try {
      const created = await createSession(this.db, {
        ownerUserId: message.ownerUserId,
        relayDeviceId: message.deviceId,
        trackName: info.track.name,
        carName: info.player.carScreenName,
        sessionType: info.session.type,
        startedAt: this.now(),
        recordingObjectKey: null,
        iracingSessionKey: key,
      });
      recordingId = created.id;
    } catch (error) {
      if (!isUniqueViolation(error)) {
        throw error;
      }
      const winner = await findOwnedSessionByIracingKey(
        this.db,
        message.ownerUserId,
        key,
      );
      if (winner === null) {
        throw error;
      }
      recordingId = winner.id;
    }
    return this.adoptSplitRecording(
      message,
      previousId,
      mapped,
      key,
      recordingId,
      infoMessage,
      true,
    );
  }

  /**
   * Maps the split onto a recording only while that row is still open.
   * The winner can end or split after the unique-key lookup, so this waits
   * out a finish or split, holds the epoch, and remaps in the same
   * continuation as the live-row check (EVA-118, EVA-124).
   */
  private async adoptSplitRecording(
    message: IngestedMessage,
    previousId: string,
    mapped: string[],
    key: string,
    candidateId: string,
    infoMessage: IngestedMessage,
    storeSessionInfo: boolean,
  ): Promise<string> {
    let currentId = candidateId;
    let stored = storeSessionInfo;
    for (;;) {
      const ending = this.finishing.get(currentId);
      if (ending !== undefined) {
        await this.waitForFinish(message, ending);
        continue;
      }
      const inflight =
        currentId === previousId ? undefined : this.splits.get(currentId);
      if (inflight !== undefined) {
        currentId = await this.waitForSplit(message, inflight);
        stored = true;
        continue;
      }
      await markRecording(
        this.db,
        message.ownerUserId,
        currentId,
        recordingPrefix(message.ownerUserId, currentId),
      );
      const watchedId = currentId;
      const epoch = this.holdRecordingEpoch(watchedId);
      try {
        const current = await getSessionForOwner(
          this.db,
          message.ownerUserId,
          watchedId,
        );
        if (this.recordingLookupMoved(watchedId, epoch)) {
          continue;
        }
        if (current !== null && current.endedAt === null) {
          for (const socket of mapped) {
            if (!this.lastSessionInfo.has(socket)) {
              continue;
            }
            const mappedId = this.socketRecording.get(socket);
            if (mappedId !== undefined && mappedId !== previousId) {
              continue;
            }
            this.pointSocket(socket, watchedId);
          }
          this.remapSplitSocket(message, previousId, watchedId);
          if (stored) {
            await this.append(
              message.ownerUserId,
              watchedId,
              JSON.stringify(infoMessage.message),
            );
          }
          return watchedId;
        }
        const open = await findOwnedSessionByIracingKey(
          this.db,
          message.ownerUserId,
          key,
        );
        if (this.recordingLookupMoved(watchedId, epoch)) {
          continue;
        }
        if (open !== null) {
          currentId = open.id;
          stored = true;
          continue;
        }
        if (this.recordingLookupMoved(watchedId, epoch)) {
          continue;
        }
        currentId = await this.createRecordingForKey(infoMessage, key);
        stored = true;
      } finally {
        this.releaseRecordingEpoch(watchedId);
      }
    }
  }

  /**
   * The recording a finished lap-restart split should append to. Another
   * socket can split the returned winner before this handler resumes, so
   * the restart follows the current mapping. The split this handler just
   * finished is ignored, including while its marker is still set.
   */
  private async followRestartMapping(
    message: IngestedMessage,
    leftId: string,
    returnedId: string,
  ): Promise<string> {
    const socket = socketKey(message);
    for (;;) {
      const mapped = this.socketRecording.get(socket);
      const splitFrom = this.splitBySocket.get(socket);
      const pendingFrom =
        splitFrom !== undefined && splitFrom !== leftId ? splitFrom : undefined;
      const watch =
        mapped !== undefined && mapped !== leftId
          ? mapped
          : (pendingFrom ?? mapped);
      if (watch !== undefined && watch !== leftId) {
        const inflight = this.splits.get(watch);
        if (inflight !== undefined) {
          await inflight.catch(() => undefined);
          continue;
        }
      }
      if (pendingFrom !== undefined) {
        const inflight = this.splits.get(pendingFrom);
        if (inflight !== undefined) {
          await inflight.catch(() => undefined);
          continue;
        }
      }
      const current = this.socketRecording.get(socket);
      if (current !== undefined) {
        return current;
      }
      return returnedId;
    }
  }

  /** Maps this socket to the split recording unless it released or moved on. */
  private remapSplitSocket(
    message: IngestedMessage,
    previousId: string,
    nextId: string,
  ): void {
    const socket = socketKey(message);
    if (!this.lastSessionInfo.has(socket)) {
      return;
    }
    const current = this.socketRecording.get(socket);
    if (current !== undefined && current !== previousId && current !== nextId) {
      return;
    }
    this.pointSocket(socket, nextId);
  }

  /** Points a relay socket at a recording and says so when it changed. */
  private pointSocket(socket: string, recordingId: string): void {
    const changed = this.socketRecording.get(socket) !== recordingId;
    this.socketRecording.set(socket, recordingId);
    const info = this.lastSessionInfo.get(socket);
    if (!changed || info?.message.type !== "session.info") {
      return;
    }
    try {
      this.onMapped?.({
        ownerUserId: info.ownerUserId,
        relaySessionId: info.sessionId,
        recordingId,
        key: iracingSessionKey(info.message.payload),
      });
    } catch (error) {
      this.log.error(
        { err: error, recordingId },
        "recording mapped hook failed",
      );
    }
  }

  private async waitForOpen(sessionId: string): Promise<void> {
    await this.opening.get(sessionId)?.catch(() => undefined);
  }

  /**
   * Writes the open chunk. A store failure is logged and retried once so a
   * later `session.info` is still stored; leftover lines stay in the buffer.
   */
  private async flushOrLog(
    ownerUserId: string,
    sessionId: string,
  ): Promise<void> {
    try {
      await this.flush(ownerUserId, sessionId);
    } catch (error) {
      this.log.error({ err: error, sessionId }, "recording drain failed");
      try {
        await this.flush(ownerUserId, sessionId);
      } catch (retryError) {
        this.log.error(
          { err: retryError, sessionId },
          "recording drain failed",
        );
      }
    }
  }

  /**
   * Drains and frees the buffer. A store failure is logged and retried once
   * so the handler that called this can still store `session.info`. Lines
   * that did not upload stay in the buffer for a later write.
   */
  private async drain(
    ownerUserId: string,
    sessionId: string,
    keep: () => boolean,
  ): Promise<void> {
    try {
      await this.drop(ownerUserId, sessionId, keep);
    } catch (error) {
      this.log.error({ err: error, sessionId }, "recording drain failed");
      try {
        await this.drop(ownerUserId, sessionId, keep);
      } catch (retryError) {
        this.log.error(
          { err: retryError, sessionId },
          "recording drain failed",
        );
      }
    }
  }

  private hasSocket(recordingId: string): boolean {
    for (const mapped of this.socketRecording.values()) {
      if (mapped === recordingId) {
        return true;
      }
    }
    return false;
  }

  private holdRecordingEpoch(recordingId: string): number {
    this.recordingEpochHolds.set(
      recordingId,
      (this.recordingEpochHolds.get(recordingId) ?? 0) + 1,
    );
    return this.recordingEpoch.get(recordingId) ?? 0;
  }

  private recordingEpochChanged(recordingId: string, epoch: number): boolean {
    return (this.recordingEpoch.get(recordingId) ?? 0) !== epoch;
  }

  private recordingLookupMoved(recordingId: string, epoch: number): boolean {
    return (
      this.splits.has(recordingId) ||
      this.finishing.has(recordingId) ||
      this.recordingEpochChanged(recordingId, epoch)
    );
  }

  private releaseRecordingEpoch(recordingId: string): void {
    const held = (this.recordingEpochHolds.get(recordingId) ?? 1) - 1;
    if (held <= 0) {
      this.recordingEpochHolds.delete(recordingId);
    } else {
      this.recordingEpochHolds.set(recordingId, held);
    }
    this.pruneRecordingEpoch(recordingId);
  }

  /**
   * Drop an ended recording's epoch once no finish, split, or in-flight
   * lookup can still need the bump. A missing entry reads as 0, so pruning
   * while a stale lookup still holds the old epoch would hide the change
   * (EVA-118, EVA-122).
   */
  private pruneRecordingEpoch(recordingId: string): void {
    if (!this.recordingEpoch.has(recordingId)) {
      return;
    }
    if (
      this.finishing.has(recordingId) ||
      this.splits.has(recordingId) ||
      (this.recordingEpochHolds.get(recordingId) ?? 0) > 0
    ) {
      return;
    }
    this.recordingEpoch.delete(recordingId);
  }

  /**
   * Writes the buffer until it is empty and idle, then frees it, unless
   * `keep` says a relay socket still uses it. It is freed only with nothing
   * left to write and no upload in flight, so a later open lists every chunk
   * and never takes an index that is still being written.
   */
  private async drop(
    ownerUserId: string,
    sessionId: string,
    keep: () => boolean,
  ): Promise<void> {
    const buffer = this.buffers.get(sessionId);
    if (buffer === undefined) {
      return;
    }
    for (;;) {
      if (buffer.lines.length > 0 || buffer.rows.length > 0) {
        await this.flushBuffer(ownerUserId, sessionId, buffer);
      } else if (buffer.writing !== undefined) {
        await buffer.writing.catch(() => undefined);
      }
      if (keep() || this.buffers.get(sessionId) !== buffer) {
        return;
      }
      if (
        buffer.lines.length === 0 &&
        buffer.rows.length === 0 &&
        buffer.writing === undefined
      ) {
        this.buffers.delete(sessionId);
        return;
      }
    }
  }

  private async noteLap(
    ownerUserId: string,
    recordingId: string,
    payload: RawLap,
  ): Promise<void> {
    const buffer = this.buffers.get(recordingId);
    if (buffer === undefined) {
      return;
    }
    const next = nextLapRow(buffer.laps, payload);
    buffer.laps = next.state;
    if (next.row !== null) {
      buffer.rows.push(next.row);
    }
    if (
      buffer.rows.length > 0 &&
      this.now().getTime() >= buffer.rowSave.retryAt
    ) {
      await this.saveLapRows(ownerUserId, recordingId, buffer).catch(
        () => undefined,
      );
    }
  }

  /** Inserts the rows in order. One leaves the list once it is stored. */
  private async saveLapRows(
    ownerUserId: string,
    recordingId: string,
    buffer: ChunkBuffer,
  ): Promise<void> {
    for (;;) {
      const row = buffer.rows[0];
      if (row === undefined) {
        return;
      }
      try {
        await recordLapOnce(this.db, {
          ownerUserId,
          sessionId: recordingId,
          lapNumber: row.lapNumber,
          lapTimeSeconds: row.lapTimeSeconds,
          fuelUsedLiters: null,
        });
      } catch (error) {
        backOff(buffer.rowSave, this.now().getTime());
        if (buffer.rowSave.failures === 1) {
          this.log.error(
            { err: error, sessionId: recordingId },
            "recording lap row failed",
          );
        }
        throw error;
      }
      if (buffer.rowSave.failures > 0) {
        this.log.info(
          { sessionId: recordingId, failures: buffer.rowSave.failures },
          "recording lap rows recovered",
        );
        buffer.rowSave = { failures: 0, retryAt: 0 };
      }
      // Another socket on this recording can have saved the same row.
      if (buffer.rows[0] === row) {
        buffer.rows.shift();
      }
    }
  }
}

export async function readRecordingLines(
  store: ObjectStore,
  prefix: string,
  log?: WarnLog,
): Promise<string[]> {
  const keys = sortChunkKeys(await store.list(`${prefix}chunks/`));
  const lines: string[] = [];
  for (const key of keys) {
    lines.push(...(await chunkLines(store, key, log)));
  }
  return lines;
}

type WarnLog = Pick<FastifyBaseLogger, "warn">;

/**
 * A chunk's lines, without the empty one at the end. A chunk that is gone or
 * cannot be decompressed has none, so it costs its own frames and not the
 * whole read.
 */
async function chunkLines(
  store: ObjectStore,
  key: string,
  log?: WarnLog,
): Promise<string[]> {
  const bytes = await store.get(key);
  if (bytes === null) {
    return [];
  }
  let text: string;
  try {
    text = gunzipSync(bytes).toString("utf8");
  } catch (error) {
    log?.warn({ err: error, key }, "recording chunk unreadable, skipped");
    return [];
  }
  return text.split("\n").filter((line) => line.length > 0);
}

/** A stored line, or null when it is not a whole message. */
function storedMessage(
  line: string,
): { type?: string; payload?: RawLap } | null {
  try {
    const message: unknown = JSON.parse(line);
    return typeof message === "object" ? message : null;
  } catch {
    return null;
  }
}

export interface FramePageQuery {
  fromLap?: number;
  toLap?: number;
  /**
   * Also return the last N frames of lap `fromLap - 1` and the first N of lap
   * `toLap + 1`, and end the read after those N. Neighbour frames are not
   * downsampled by `every` and may take a page up to `limit + 2N` frames.
   * With `every` above 1, a late previous-lap frame can also go past `limit`,
   * so the next page keeps the sampling phase. Unset keeps the plain lap
   * filter.
   *
   * The read ends at the Nth next-lap frame, counted across pages through
   * the cursor. A requested-lap frame stamped late, after that point, is not
   * returned. iRacing stamps late frames within a frame or two of the line,
   * well inside N (40 at 20 Hz is two seconds), and reading on to find one
   * would mean reading the rest of the recording.
   */
  neighbourFrames?: number;
  every: number;
  limit: number;
  cursor: string | null;
}

/**
 * Where the next page starts: a chunk file name and a line inside it.
 * Keyed on the name, not its position in the list, so a chunk another boot
 * writes during a deploy cannot shift a reader by one chunk.
 */
interface FrameCursor {
  chunk: string;
  line: number;
  /** Next-lap neighbour frames already served on earlier pages (EVA-74). */
  nextLapSeen: number;
}

/**
 * The client sent a cursor this server never issued, or one it can no longer
 * place. The route answers 400 `invalid_cursor` (EVA-71).
 */
export class InvalidFrameCursorError extends Error {
  override name = "InvalidFrameCursorError";

  constructor() {
    super("invalid frames cursor");
  }
}

/**
 * Opaque to clients: base64url of `{chunk file name}:{line}`, with
 * `:{nextLapSeen}` added only when a page ends after some next-lap frames.
 * Those pages are rare, so nearly every cursor stays in the format older
 * servers read.
 *
 * Rollback (EVA-77): a server from before EVA-74 cannot read the longer form
 * and answers it with an empty last page (no frames, no cursor), not an error.
 * The replay then stops that lap's read early. Only the rest of the next lap's
 * neighbour frames, and any frame of the lap stamped late among them, are
 * missed; the lap's own frames came on earlier pages. The longer form needs a
 * page to fill inside the 40 next-lap frames, so at the replay's 5000-frame
 * pages it only happens on laps longer than one page (over about four minutes
 * at 20 Hz). A fresh read of the lap on the older server gets it whole, since
 * that server's own cursors never carry the count. Nothing is stored in this
 * form, so a rollback leaves no data to repair.
 */
function encodeFrameCursor(cursor: FrameCursor): string {
  const seen = cursor.nextLapSeen > 0 ? `:${cursor.nextLapSeen}` : "";
  return Buffer.from(`${cursor.chunk}:${cursor.line}${seen}`, "utf8").toString(
    "base64url",
  );
}

/**
 * Before EVA-60 the cursor was `{position in the sorted list}:{line}`.
 * A client paging across this deploy may still hold one, so it resolves
 * against the current list once and continues by name from there.
 */
function decodeFrameCursor(
  cursor: string,
  keys: readonly string[],
): FrameCursor | null {
  const legacy = /^(\d+):(\d+)$/.exec(cursor);
  if (legacy?.[1] !== undefined && legacy[2] !== undefined) {
    const key = keys[Number(legacy[1])];
    if (key === undefined) {
      return null;
    }
    return { chunk: chunkName(key), line: Number(legacy[2]), nextLapSeen: 0 };
  }
  if (!/^[A-Za-z0-9_-]+$/.test(cursor)) {
    return null;
  }
  const decoded = /^([0-9a-z.-]+\.ndjson\.gz):(\d{1,9})(?::(\d{1,9}))?$/.exec(
    Buffer.from(cursor, "base64url").toString("utf8"),
  );
  if (decoded?.[1] === undefined || decoded[2] === undefined) {
    return null;
  }
  return {
    chunk: decoded[1],
    line: Number(decoded[2]),
    nextLapSeen: Number(decoded[3] ?? 0),
  };
}

function chunkName(key: string): string {
  return key.slice(key.lastIndexOf("/") + 1);
}

export async function pageFrames(
  store: ObjectStore,
  prefix: string,
  query: FramePageQuery,
  log?: WarnLog,
): Promise<{ frames: unknown[]; nextCursor: string | null }> {
  // One list returns the chunks and their lap index (EVA-74).
  const listed = await store.list(prefix);
  const keys = sortChunkKeys(
    listed.filter((key) => key.startsWith(`${prefix}chunks/`)),
  );
  const lapIndex = readChunkLapIndex(prefix, listed);
  let startChunk = 0;
  let startLine = 0;
  let nextLapSeen = 0;
  if (query.cursor !== null) {
    const cursor = decodeFrameCursor(query.cursor, keys);
    if (cursor === null) {
      throw new InvalidFrameCursorError();
    }
    // A chunk that sorts before the cursor was read already, or landed
    // behind the reader after it passed (EVA-71). The second case happens
    // only during a deploy: the old boot drains its open buffer into an index
    // at or below the cursor's chunk, after the new boot already wrote past
    // it. Those frames are not served on this paging pass. A fresh read of
    // the lap returns them. Telling them apart from chunks already read would
    // need the cursor to carry the set of chunks it has seen, so this stays.
    startChunk = keys.findIndex(
      (key) => compareChunkKeys(key, cursor.chunk) >= 0,
    );
    if (startChunk === -1) {
      return { frames: [], nextCursor: null };
    }
    const startKey = keys[startChunk];
    if (startKey !== undefined && chunkName(startKey) === cursor.chunk) {
      startLine = cursor.line;
    }
    nextLapSeen = cursor.nextLapSeen;
  }
  const frames: unknown[] = [];
  let seen = 0;
  const neighbours = query.neighbourFrames;
  const previousLap =
    neighbours !== undefined && query.fromLap !== undefined && query.fromLap > 0
      ? query.fromLap - 1
      : undefined;
  const nextLap =
    neighbours !== undefined && query.toLap !== undefined
      ? query.toLap + 1
      : undefined;
  // The previous lap's last frames, held until the requested laps start.
  // Bounded by `neighbours`, so memory and the page stay small even though
  // the previous lap's chunks are still read and decompressed.
  const tail: unknown[] = [];
  // Every cursor points at or after the first requested frame, so a resumed
  // page holds no tail: a previous-lap frame there is a late one, served as is.
  let reachedRange = query.cursor !== null;
  const wanted = chunksToRead(
    keys.map((key) => lapIndex.get(chunkName(key))),
    query,
    reachedRange,
  );
  const flushTail = () => {
    if (reachedRange) {
      return;
    }
    reachedRange = true;
    for (const held of tail) {
      frames.push(redactForViewer(held));
    }
    tail.length = 0;
  };
  for (let index = startChunk; index < keys.length; index += 1) {
    const key = keys[index];
    if (key === undefined || wanted[index] !== true) {
      continue;
    }
    const lines = await chunkLines(store, key, log);
    let torn = 0;
    for (
      let line = index === startChunk ? startLine : 0;
      line < lines.length;
      line += 1
    ) {
      const raw = lines[line];
      if (raw === undefined) {
        continue;
      }
      const message = storedMessage(raw);
      if (message === null) {
        torn += 1;
        if (torn === 1) {
          log?.warn({ key, line }, "recording line unreadable, skipped");
        }
        continue;
      }
      const lap = message.payload?.Lap;
      if (neighbours !== undefined && lap !== undefined) {
        if (lap === previousLap) {
          if (!reachedRange) {
            tail.push(message);
            if (tail.length > neighbours) {
              tail.shift();
            }
            continue;
          }
          // A frame iRacing stamped with the previous lap after the requested
          // laps began. Rare, and kept so the caller sees every late frame.
          // The next page counts `seen` from 0, so a page only ends where
          // that count is on the `every` phase. Otherwise the late frame goes
          // past `limit`, like the neighbour frames do.
          if (frames.length >= query.limit && seen % query.every === 0) {
            return {
              frames,
              nextCursor: encodeFrameCursor({
                chunk: chunkName(key),
                line,
                nextLapSeen,
              }),
            };
          }
          frames.push(redactForViewer(message));
          continue;
        }
        if (lap === nextLap) {
          flushTail();
          if (nextLapSeen >= neighbours) {
            return { frames, nextCursor: null };
          }
          // Past `limit` on purpose, like the held tail. A page can still end
          // after some of them, on a late frame of the requested laps, so the
          // count carries over in the cursor.
          frames.push(redactForViewer(message));
          nextLapSeen += 1;
          if (nextLapSeen >= neighbours) {
            return { frames, nextCursor: null };
          }
          continue;
        }
      }
      if (
        query.fromLap !== undefined &&
        (lap === undefined || lap < query.fromLap)
      ) {
        continue;
      }
      if (
        query.toLap !== undefined &&
        (lap === undefined || lap > query.toLap)
      ) {
        continue;
      }
      if (neighbours !== undefined) {
        flushTail();
      }
      if (seen % query.every === 0) {
        if (frames.length >= query.limit) {
          return {
            frames,
            nextCursor: encodeFrameCursor({
              chunk: chunkName(key),
              line,
              nextLapSeen,
            }),
          };
        }
        frames.push(redactForViewer(message));
      }
      seen += 1;
    }
  }
  return { frames, nextCursor: null };
}

/**
 * Which chunks `pageFrames` has to read, from each chunk's lap counts
 * (undefined for a chunk with no index, which is always read). A chunk is
 * skipped only when none of its lines would change the page:
 *
 * - With no lap filter, every line counts, so every chunk is read.
 * - A line outside `low..high` (the requested laps, widened by one lap on
 *   each side when neighbour frames are asked for) is passed over, and so is
 *   a line with no `Lap`. A chunk with only such lines is skipped.
 * - Before the first chunk that can hold a requested or next-lap frame, the
 *   previous lap's frames only fill a tail of the last N. Walking back from
 *   that chunk, only the chunks that hold those last N are kept. A chunk
 *   after it that holds the previous lap is kept too: its frames are late
 *   ones, served as they come.
 */
function chunksToRead(
  laps: ReadonlyArray<ReadonlyMap<number, number> | undefined>,
  query: FramePageQuery,
  resumed: boolean,
): boolean[] {
  if (query.fromLap === undefined && query.toLap === undefined) {
    return laps.map(() => true);
  }
  const neighbours = query.neighbourFrames;
  const previousLap =
    neighbours !== undefined && query.fromLap !== undefined && query.fromLap > 0
      ? query.fromLap - 1
      : undefined;
  const low = previousLap ?? query.fromLap ?? Number.NEGATIVE_INFINITY;
  const high =
    query.toLap === undefined
      ? Number.POSITIVE_INFINITY
      : query.toLap + (neighbours === undefined ? 0 : 1);
  const holds = (
    counts: ReadonlyMap<number, number> | undefined,
    from: number,
    to: number,
  ) =>
    counts === undefined ||
    [...counts.keys()].some((lap) => lap >= from && lap <= to);
  const wanted = laps.map((counts) => holds(counts, low, high));
  if (neighbours === undefined || previousLap === undefined || resumed) {
    return wanted;
  }
  const first = laps.findIndex((counts) =>
    holds(counts, previousLap + 1, high),
  );
  if (first === -1) {
    // No requested or next-lap frame anywhere: the tail is never served.
    return laps.map(() => false);
  }
  // Every chunk before `first` has an index, or it would be `first`.
  let needed = neighbours;
  for (let index = first - 1; index >= 0; index -= 1) {
    const count = laps[index]?.get(previousLap) ?? 0;
    wanted[index] = needed > 0 && count > 0;
    if (wanted[index]) {
      needed -= count;
    }
  }
  return wanted;
}

/**
 * Ends and empties recordings older than the window. An open recording counts
 * from its start, and a relay can come back to one weeks later, so
 * `isRecording` names the ones being written now. Those are left alone.
 */
export async function applyRetention(
  db: AppDatabase,
  store: ObjectStore,
  retentionDays: number,
  now: Date,
  isRecording: (recordingId: string) => boolean = () => false,
): Promise<number> {
  const cutoff = new Date(now.getTime() - retentionDays * 24 * 60 * 60 * 1000);
  const expired = await listExpiredRecordings(db, cutoff);
  let removed = 0;
  for (const session of expired) {
    if (isRecording(session.id)) {
      continue;
    }
    removed += 1;
    if (session.endedAt === null) {
      await endOwnedSession(db, session.ownerUserId, session.id, now);
    }
    if (session.recordingObjectKey === null) {
      continue;
    }
    const keys = await store.list(session.recordingObjectKey);
    for (const key of keys) {
      if (!key.startsWith(`${session.ownerUserId}/`)) {
        continue;
      }
      await store.delete(key);
    }
    await clearRecording(db, session.ownerUserId, session.id);
  }
  return removed;
}

export interface RawLap {
  Lap?: number;
  LapLastLapTime?: number;
  SessionTime?: number;
}

interface SessionInfoState {
  ownerUserId: string;
  blockedOnFinish: boolean;
  phaseSettled: boolean;
  phase: Promise<void>;
  releasePhase: () => void;
}

function newSessionInfoState(ownerUserId: string): SessionInfoState {
  let releasePhase = () => {};
  const phase = new Promise<void>((resolve) => {
    releasePhase = resolve;
  });
  return {
    ownerUserId,
    blockedOnFinish: false,
    phaseSettled: false,
    phase,
    releasePhase,
  };
}

function releaseSessionInfoPhase(state: SessionInfoState): void {
  if (!state.phaseSettled) {
    state.phaseSettled = true;
    state.releasePhase();
  }
}

function blockSessionInfo(state: SessionInfoState): void {
  state.blockedOnFinish = true;
  releaseSessionInfoPhase(state);
}

function unblockSessionInfo(state: SessionInfoState): void {
  state.blockedOnFinish = false;
  let releasePhase = () => {};
  state.phase = new Promise<void>((resolve) => {
    releasePhase = resolve;
  });
  state.releasePhase = releasePhase;
  state.phaseSettled = false;
}

/** Matches no event's key, so only a new session.info can follow it. */
const UNKNOWN_EVENT = "";

interface SocketEpoch {
  /** Key of the last session.info that came in. */
  key: string | null;
  /** Its `session.num`. A frame with another `SessionNum` is of another event. */
  sessionNum: number | null;
  /** Highest `Lap` that came in for this event. */
  highestLap: number | null;
  /**
   * The first message that may belong to another event. Null once one from
   * there on has been given its recording.
   */
  uncertainSince: number | null;
  /** Lowest `Lap` that came in since the doubt began. */
  lowestLap: number | null;
  /** The last message that came in. */
  lastIndex: number;
}

interface QueuedMessage {
  message: IngestedMessage;
  /** Its place among all messages that came in. */
  index: number;
  bytes: number;
  /** Being handled, so it is what it is. */
  started: boolean;
  /** Stands for all that was dropped here, session.info among it. */
  lost: boolean;
}

interface MessageQueue {
  bytes: number;
  last: QueuedMessage | null;
  /** session.info messages added although the queue was full. */
  overflowInfos: number;
  /** Nothing more is added until the lost entry has been handled. */
  stopped: boolean;
  /** Said so in the log already. */
  full: boolean;
  dropped: number;
}

function emptyQueue(): MessageQueue {
  return {
    bytes: 0,
    last: null,
    overflowInfos: 0,
    stopped: false,
    full: false,
    dropped: 0,
  };
}

/** The lost entry has been handled, so there is a known place to go on from. */
function restart(queue: MessageQueue): void {
  queue.stopped = false;
  queue.overflowInfos = 0;
}

interface HeldMessages extends Backoff, MessageQueue {
  /** `releasedAt` marks where the relay disconnected. */
  messages: Array<QueuedMessage | { releasedAt: number; bytes: number }>;
}

interface ChunkBuffer {
  lines: string[];
  bytes: number;
  index: number;
  /** What decides the next lap row (EVA-64). */
  laps: LapRowState;
  /** Completed laps whose row is not in the database yet, oldest first. */
  rows: LapRow[];
  upload: Backoff;
  rowSave: Backoff;
  ownerUserId?: string;
  capped?: boolean;
  /** The upload in flight, so writes to one buffer never overlap (EVA-75). */
  writing?: Promise<void>;
}

function emptyBuffer(): ChunkBuffer {
  return {
    lines: [],
    bytes: 0,
    index: 0,
    rows: [],
    laps: emptyLapRowState(),
    upload: { failures: 0, retryAt: 0 },
    rowSave: { failures: 0, retryAt: 0 },
  };
}

function isSessionInfoLine(line: string): boolean {
  return (
    line.includes('"type":"session.info"') &&
    storedMessage(line)?.type === "session.info"
  );
}

function pushLine(buffer: ChunkBuffer, line: string): void {
  const text = `${line}\n`;
  buffer.lines.push(text);
  buffer.bytes += Buffer.byteLength(text);
}

function socketKey(message: IngestedMessage): string {
  return socketKeyOf(message.ownerUserId, message.sessionId);
}

function socketKeyOf(ownerUserId: string, sessionId: string): string {
  return `${ownerUserId}:${sessionId}`;
}

function socketOwnerId(socket: string): string {
  return socket.slice(0, socket.lastIndexOf(":"));
}

function sessionNumOf(message: IngestedMessage | undefined): number | null {
  return message?.message.type === "session.info"
    ? message.message.payload.session.num
    : null;
}

function sessionInfoKey(message: IngestedMessage): string | null {
  return message.message.type === "session.info"
    ? iracingSessionKey(message.message.payload)
    : null;
}

function socketSessionId(socket: string): string {
  return socket.slice(socket.lastIndexOf(":") + 1);
}

function redactValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => redactValue(item));
  }
  if (typeof value !== "object" || value === null) {
    return value;
  }
  const record = value as Record<string, unknown>;
  if (
    record.type === "session.info" &&
    record.payload &&
    typeof record.payload === "object"
  ) {
    const payload = record.payload as {
      drivers?: Array<Record<string, unknown>>;
    };
    if (Array.isArray(payload.drivers)) {
      payload.drivers = payload.drivers.map((driver) => {
        const consented = driver.consent === true;
        return {
          ...driver,
          displayName: consented ? driver.displayName : null,
        };
      });
    }
  }
  for (const key of Object.keys(record)) {
    if (/user.?name|member.?id|cust.?id|user.?id/i.test(key)) {
      delete record[key];
      continue;
    }
    record[key] = redactValue(record[key]);
  }
  return record;
}

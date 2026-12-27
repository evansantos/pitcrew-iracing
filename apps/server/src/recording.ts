import { randomBytes } from "node:crypto";
import { gunzipSync, gzipSync } from "node:zlib";
import type { SessionInfoPayload } from "@pitcrew/protocol";
import type { FastifyBaseLogger } from "fastify";
import type { AppDatabase } from "./db/client.js";
import {
  attachIracingSession,
  clearRecording,
  createLap,
  createSession,
  endOwnedSession,
  findOwnedSessionByIracingKey,
  getSessionForOwner,
  listExpiredRecordings,
  markRecording,
} from "./db/records.js";
import type { IngestedMessage } from "./ingest.js";
import type { ObjectStore } from "./object-store.js";

/** Uncompressed bytes per object. The next chunk starts after this. */
export const RECORDING_CHUNK_BYTES = 64 * 1024;

/** Frames waiting for session.info. A relay that never sends one stops here. */
export const PENDING_MAX_BYTES = 1024 * 1024;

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

export function redactForViewer(message: unknown): unknown {
  return redactValue(structuredClone(message));
}

export class SessionRecorder {
  private readonly tail = new Map<string, Promise<void>>();
  private readonly buffers = new Map<string, ChunkBuffer>();
  private readonly socketRecording = new Map<string, string>();

  constructor(
    private readonly db: AppDatabase,
    private readonly store: ObjectStore,
    private readonly log: FastifyBaseLogger,
    private readonly chunkBytes = RECORDING_CHUNK_BYTES,
    private readonly pendingMaxBytes = PENDING_MAX_BYTES,
    private readonly now: () => Date = () => new Date(),
    private readonly boot: RecordingBoot = processBoot,
  ) {}

  /** Never throws. A store failure is logged and the ingest socket keeps going. */
  accept(message: IngestedMessage): void {
    const key = message.sessionId;
    const previous = this.tail.get(key) ?? Promise.resolve();
    const next = previous
      .catch(() => undefined)
      .then(() => this.handle(message));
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

  private async handle(message: IngestedMessage): Promise<void> {
    if (message.message.type === "session.info") {
      await this.onSessionInfo(message);
      return;
    }
    if (message.message.type !== "relay.raw_frame") {
      return;
    }
    const recordingId = this.socketRecording.get(socketKey(message));
    if (recordingId === undefined) {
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
      if (buffer.bytes + Buffer.byteLength(line) + 1 > this.pendingMaxBytes) {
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
    const line = JSON.stringify(message.message);
    await this.append(message.ownerUserId, recordingId, line);
    await this.noteLap(
      message.ownerUserId,
      recordingId,
      message.message.payload,
    );
  }

  private async onSessionInfo(message: IngestedMessage): Promise<void> {
    if (message.message.type !== "session.info") {
      return;
    }
    const info = message.message.payload;
    const key = iracingSessionKey(info);
    const recordingId = await this.recordingSession(message, info, key);
    this.socketRecording.set(socketKey(message), recordingId);
    const pending = this.buffers.get(`pending:${socketKey(message)}`);
    if (pending !== undefined) {
      for (const line of pending.lines) {
        const text = line.endsWith("\n") ? line.slice(0, -1) : line;
        await this.append(message.ownerUserId, recordingId, text);
        const parsed = JSON.parse(text) as { type?: string; payload?: RawLap };
        if (parsed.type === "relay.raw_frame" && parsed.payload !== undefined) {
          await this.noteLap(message.ownerUserId, recordingId, parsed.payload);
        }
      }
      this.buffers.delete(`pending:${socketKey(message)}`);
    }
    await this.append(
      message.ownerUserId,
      recordingId,
      JSON.stringify(message.message),
    );
  }

  private async recordingSession(
    message: IngestedMessage,
    info: SessionInfoPayload,
    key: string,
  ): Promise<string> {
    const current = await getSessionForOwner(
      this.db,
      message.ownerUserId,
      message.sessionId,
    );
    if (
      current !== null &&
      current.iracingSessionKey !== null &&
      current.iracingSessionKey !== key
    ) {
      await this.finish(message.ownerUserId, current.id);
    }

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
        await this.finish(message.ownerUserId, current.id);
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
      (current.iracingSessionKey === null || current.iracingSessionKey === key)
    ) {
      if (current.iracingSessionKey === null) {
        await attachIracingSession(
          this.db,
          message.ownerUserId,
          current.id,
          key,
        );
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

  private async append(
    ownerUserId: string,
    sessionId: string,
    line: string,
  ): Promise<void> {
    const buffer =
      this.buffers.get(sessionId) ??
      (await this.openBuffer(ownerUserId, sessionId));
    pushLine(buffer, line);
    if (buffer.bytes >= this.chunkBytes) {
      await this.writeChunk(ownerUserId, sessionId, buffer);
    }
  }

  private async openBuffer(
    ownerUserId: string,
    sessionId: string,
  ): Promise<ChunkBuffer> {
    const prefix = recordingPrefix(ownerUserId, sessionId);
    const existing = await this.store.list(`${prefix}chunks/`);
    const buffer = emptyBuffer();
    buffer.index = nextChunkIndex(existing);
    buffer.ownerUserId = ownerUserId;
    this.buffers.set(sessionId, buffer);
    return buffer;
  }

  private async writeChunk(
    ownerUserId: string,
    sessionId: string,
    buffer: ChunkBuffer,
  ): Promise<void> {
    if (buffer.lines.length === 0) {
      return;
    }
    const body = gzipSync(Buffer.from(buffer.lines.join(""), "utf8"));
    const key = `${recordingPrefix(ownerUserId, sessionId)}chunks/${chunkFileName(buffer.index, this.boot)}`;
    await this.store.put(key, new Uint8Array(body), "application/gzip");
    buffer.index += 1;
    buffer.lines = [];
    buffer.bytes = 0;
  }

  async flush(ownerUserId: string, sessionId: string): Promise<void> {
    const buffer = this.buffers.get(sessionId);
    if (buffer === undefined) {
      return;
    }
    await this.writeChunk(ownerUserId, sessionId, buffer);
  }

  /** Writes every open chunk, including frames still waiting for session.info. */
  async flushAll(): Promise<void> {
    await this.settled();
    for (const [key, buffer] of this.buffers) {
      const ownerUserId = buffer.ownerUserId;
      if (ownerUserId === undefined || buffer.lines.length === 0) {
        continue;
      }
      const sessionId = key.startsWith("pending:")
        ? key.slice(key.lastIndexOf(":") + 1)
        : key;
      await this.writeChunk(ownerUserId, sessionId, buffer);
    }
  }

  async closeOpen(ownerUserId: string, sessionId: string): Promise<void> {
    await this.finish(ownerUserId, sessionId);
  }

  /** How many chunk buffers this process is still holding. */
  bufferCount(): number {
    return this.buffers.size;
  }

  /**
   * Drops in-memory state for a relay socket. Frames still waiting for
   * session.info are discarded. A recording that already has an identity
   * flushes its open chunk first.
   */
  release(ownerUserId: string, sessionId: string): void {
    const key = socketKeyOf(ownerUserId, sessionId);
    const previous = this.tail.get(sessionId) ?? Promise.resolve();
    const next = previous
      .catch(() => undefined)
      .then(async () => {
        const recordingId = this.socketRecording.get(key);
        this.socketRecording.delete(key);
        this.buffers.delete(`pending:${key}`);
        if (recordingId !== undefined) {
          await this.flush(ownerUserId, recordingId);
          this.buffers.delete(recordingId);
        }
      });
    this.tail.set(
      sessionId,
      next.catch((error: unknown) => {
        this.log.error({ err: error, sessionId }, "recording release failed");
      }),
    );
  }

  /** How many relay sockets still point at a recording. */
  socketCount(): number {
    return this.socketRecording.size;
  }

  private async finish(ownerUserId: string, sessionId: string): Promise<void> {
    await this.flush(ownerUserId, sessionId);
    await endOwnedSession(this.db, ownerUserId, sessionId, this.now());
    this.buffers.delete(sessionId);
    for (const [key, recordingId] of this.socketRecording) {
      if (recordingId === sessionId) {
        this.socketRecording.delete(key);
      }
    }
  }

  private async noteLap(
    ownerUserId: string,
    recordingId: string,
    payload: RawLap,
  ): Promise<void> {
    const lap = payload.Lap;
    const lapTime = payload.LapLastLapTime;
    if (
      lap === undefined ||
      lapTime === undefined ||
      lap <= 0 ||
      lapTime <= 0
    ) {
      return;
    }
    const buffer = this.buffers.get(recordingId);
    if (buffer === undefined || lap <= buffer.lastLap) {
      return;
    }
    buffer.lastLap = lap;
    await createLap(this.db, {
      ownerUserId,
      sessionId: recordingId,
      lapNumber: lap,
      lapTimeSeconds: lapTime,
      fuelUsedLiters: null,
    });
  }
}

export async function readRecordingLines(
  store: ObjectStore,
  prefix: string,
): Promise<string[]> {
  const keys = sortChunkKeys(await store.list(`${prefix}chunks/`));
  const lines: string[] = [];
  for (const key of keys) {
    const bytes = await store.get(key);
    if (bytes === null) {
      continue;
    }
    const text = gunzipSync(bytes).toString("utf8");
    for (const line of text.split("\n")) {
      if (line.length > 0) {
        lines.push(line);
      }
    }
  }
  return lines;
}

export interface FramePageQuery {
  fromLap?: number;
  toLap?: number;
  /**
   * Also return the last N frames of lap `fromLap - 1` and the first N of lap
   * `toLap + 1`, and end the read after those N. Neighbour frames are not
   * downsampled by `every` and may take a page up to `limit + 2N` frames.
   * Unset keeps the plain lap filter.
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
}

/** Opaque to clients: base64url of `{chunk file name}:{line}`. */
function encodeFrameCursor(cursor: FrameCursor): string {
  return Buffer.from(`${cursor.chunk}:${cursor.line}`, "utf8").toString(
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
    return { chunk: chunkName(key), line: Number(legacy[2]) };
  }
  if (!/^[A-Za-z0-9_-]+$/.test(cursor)) {
    return null;
  }
  const decoded = /^([0-9a-z.-]+\.ndjson\.gz):(\d+)$/.exec(
    Buffer.from(cursor, "base64url").toString("utf8"),
  );
  if (decoded?.[1] === undefined || decoded[2] === undefined) {
    return null;
  }
  return { chunk: decoded[1], line: Number(decoded[2]) };
}

function chunkName(key: string): string {
  return key.slice(key.lastIndexOf("/") + 1);
}

export async function pageFrames(
  store: ObjectStore,
  prefix: string,
  query: FramePageQuery,
): Promise<{ frames: unknown[]; nextCursor: string | null }> {
  const keys = sortChunkKeys(await store.list(`${prefix}chunks/`));
  let startChunk = 0;
  let startLine = 0;
  if (query.cursor !== null) {
    const cursor = decodeFrameCursor(query.cursor, keys);
    if (cursor === null) {
      return { frames: [], nextCursor: null };
    }
    // A chunk that sorts before the cursor was read already, or landed
    // behind the reader after it passed. Either way it is not served again.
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
  let nextLapSeen = 0;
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
    if (key === undefined) {
      continue;
    }
    const bytes = await store.get(key);
    if (bytes === null) {
      continue;
    }
    const lines = gunzipSync(bytes)
      .toString("utf8")
      .split("\n")
      .filter((line) => line.length > 0);
    for (
      let line = index === startChunk ? startLine : 0;
      line < lines.length;
      line += 1
    ) {
      const raw = lines[line];
      if (raw === undefined) {
        continue;
      }
      const message = JSON.parse(raw) as {
        type?: string;
        payload?: { Lap?: number };
      };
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
          if (frames.length >= query.limit) {
            return {
              frames,
              nextCursor: encodeFrameCursor({ chunk: chunkName(key), line }),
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
          // Past `limit` on purpose, like the held tail: the neighbour frames
          // never split across pages, so each page's count stays exact.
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
            nextCursor: encodeFrameCursor({ chunk: chunkName(key), line }),
          };
        }
        frames.push(redactForViewer(message));
      }
      seen += 1;
    }
  }
  return { frames, nextCursor: null };
}

export async function applyRetention(
  db: AppDatabase,
  store: ObjectStore,
  retentionDays: number,
  now: Date,
): Promise<number> {
  const cutoff = new Date(now.getTime() - retentionDays * 24 * 60 * 60 * 1000);
  const expired = await listExpiredRecordings(db, cutoff);
  for (const session of expired) {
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
  return expired.length;
}

interface RawLap {
  Lap?: number;
  LapLastLapTime?: number;
}

interface ChunkBuffer {
  lines: string[];
  bytes: number;
  index: number;
  lastLap: number;
  ownerUserId?: string;
  capped?: boolean;
}

function emptyBuffer(): ChunkBuffer {
  return { lines: [], bytes: 0, index: 0, lastLap: 0 };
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

import { readFileSync } from "node:fs";
import { gunzipSync, gzipSync } from "node:zlib";
import { CURRENT_PROTOCOL_VERSION, parseWireMessage } from "@pitcrew/protocol";
import type { FastifyBaseLogger } from "fastify";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildServer } from "./app.js";
import type { AuthVerifier } from "./auth.js";
import { InvalidTokenError } from "./auth.js";
import { loadConfig } from "./config.js";
import type { AppDatabase } from "./db/client.js";
import {
  createRelayDevice,
  createSession,
  createUser,
  endOwnedSession,
  listLapsForOwner,
  listSessionsForOwner,
} from "./db/records.js";
import { startTestDatabase, type TestDatabase } from "./db/test-database.js";
import type { IngestedMessage, RelayMessage } from "./ingest.js";
import { MemoryObjectStore, type ObjectStore } from "./object-store.js";
import {
  applyRetention,
  BOOT_TIME_WIDTH,
  chunkFileName,
  chunkLapCounts,
  chunkLapIndexKey,
  compareChunkKeys,
  emptyLapRowState,
  type FramePageQuery,
  InvalidFrameCursorError,
  iracingSessionKey,
  type LapRowState,
  nextChunkIndex,
  nextLapRow,
  pageFrames,
  readRecordingLines,
  recordingPrefix,
  redactForViewer,
  SessionRecorder,
  sortChunkKeys,
} from "./recording.js";

const silentLog = {
  error() {},
  info() {},
  warn() {},
} as unknown as FastifyBaseLogger;

const synthetic = (
  JSON.parse(
    readFileSync(
      new URL(
        "../../../packages/protocol/fixtures/synthetic/SYNTHETIC-race-lap-limited-64.json",
        import.meta.url,
      ),
      "utf8",
    ),
  ) as { message: { payload: Record<string, unknown> } }
).message;

const verifier: AuthVerifier = {
  async verify(token) {
    if (!token.startsWith("user.")) {
      throw new InvalidTokenError("not a test token");
    }
    return { subject: token.slice("user.".length) };
  },
};

function infoMessage(
  sessionId: string,
  seq: number,
  trackId: number,
  screenName = "Ferrari 296",
): RelayMessage {
  return {
    version: CURRENT_PROTOCOL_VERSION,
    type: "session.info" as const,
    streamId: "relay-stream",
    sessionId,
    seq,
    sentAt: "2026-06-01T12:00:00.000Z",
    payload: {
      track: {
        name: trackId === 1 ? "Spa" : "Monza",
        configName: "Grand Prix",
        id: trackId,
        lengthMeters: 7000,
      },
      session: {
        num: 0,
        type: "race" as const,
        name: "Race",
        laps: 20,
        timeSeconds: null,
      },
      player: {
        carIdx: 1,
        carNumber: "7",
        carScreenName: "GT3",
        displayName: "Ada",
      },
      drivers: [
        {
          carIdx: 2,
          carNumber: "11",
          carClass: "GT3",
          carScreenName: screenName,
          consent: false as const,
          displayName: null,
        },
      ],
    },
  } as RelayMessage;
}

function rawFrame(
  sessionId: string,
  seq: number,
  lap: number,
  lastLap: number,
): RelayMessage {
  return {
    ...synthetic,
    version: CURRENT_PROTOCOL_VERSION,
    type: "relay.raw_frame",
    streamId: "relay-stream",
    sessionId,
    seq,
    sentAt: "2026-06-01T12:00:01.000Z",
    payload: {
      ...synthetic.payload,
      SessionNum: 0,
      Lap: lap,
      LapLastLapTime: lastLap,
    },
  } as RelayMessage;
}

function sessionPayload(message: RelayMessage) {
  if (message.type !== "session.info") {
    throw new Error("expected session.info");
  }
  return message.payload;
}

function recordingEpochSize(recorder: SessionRecorder): number {
  return (recorder as unknown as { recordingEpoch: Map<string, number> })
    .recordingEpoch.size;
}

function recordingEpochHoldSize(recorder: SessionRecorder): number {
  return (recorder as unknown as { recordingEpochHolds: Map<string, number> })
    .recordingEpochHolds.size;
}

function ingested(
  ownerUserId: string,
  deviceId: string,
  message: RelayMessage,
): IngestedMessage {
  return {
    ownerUserId,
    deviceId,
    sessionId: message.sessionId,
    message,
    receivedAt: 0,
  };
}

describe("chunk key order", () => {
  it("orders an older boot before a newer one across a base36 digit boundary", () => {
    const older = chunkFileName(2, { startedAtMs: 35, id: "blueblueblueblue" });
    const newer = chunkFileName(2, { startedAtMs: 36, id: "greengreengreen" });
    expect(older.split("-")[1]).toHaveLength(BOOT_TIME_WIDTH);
    expect(newer.split("-")[1]).toHaveLength(BOOT_TIME_WIDTH);
    expect(older < newer).toBe(true);
    expect(compareChunkKeys(`chunks/${older}`, `chunks/${newer}`)).toBeLessThan(
      0,
    );
  });

  it("reads a legacy chunk name before a unique name at the same index", () => {
    const legacy = "owner/sessions/s/chunks/000000.ndjson.gz";
    const stamped = `owner/sessions/s/chunks/${chunkFileName(0, { startedAtMs: 1_000, id: "abcdabcdabcdabcd" })}`;
    const next = "owner/sessions/s/chunks/000001.ndjson.gz";
    expect(sortChunkKeys([stamped, next, legacy])).toEqual([
      legacy,
      stamped,
      next,
    ]);
    expect([stamped, legacy].sort()).toEqual([stamped, legacy]);
  });
});

interface TestFrame {
  type: string;
  payload: { Lap: number; SessionTime: number };
}

/**
 * Writes frames as gzip NDJSON chunks of `perChunk` lines and counts reads.
 * `indexed` also writes each chunk's lap index, as the recorder does; a
 * function picks which chunks get one.
 */
async function chunkedRecording(
  frames: readonly unknown[],
  perChunk: number,
  indexed: boolean | ((chunk: number) => boolean) = false,
) {
  const store = new MemoryObjectStore();
  const prefix = "owner/sessions/neighbours/";
  let chunks = 0;
  for (let start = 0; start < frames.length; start += perChunk) {
    const lines = frames
      .slice(start, start + perChunk)
      .map((frame) => `${JSON.stringify(frame)}\n`);
    const name = `${String(chunks).padStart(6, "0")}.ndjson.gz`;
    await store.put(
      `${prefix}chunks/${name}`,
      new Uint8Array(gzipSync(Buffer.from(lines.join("")))),
      "application/gzip",
    );
    const counts = chunkLapCounts(lines);
    const indexKey =
      counts === null ? null : chunkLapIndexKey(prefix, name, counts);
    const wanted = typeof indexed === "function" ? indexed(chunks) : indexed;
    if (wanted && indexKey !== null) {
      await store.put(indexKey, new Uint8Array(), "application/octet-stream");
    }
    chunks += 1;
  }
  const reads = { count: 0 };
  const original = store.get.bind(store);
  store.get = (key) => {
    reads.count += 1;
    return original(key);
  };
  return { store, prefix, chunks, reads };
}

function lapFrames(lap: number, count: number, startTime: number): TestFrame[] {
  return Array.from({ length: count }, (_, index) => ({
    type: "relay.raw_frame",
    payload: { Lap: lap, SessionTime: startTime + index },
  }));
}

function times(frames: readonly unknown[], lap: number): number[] {
  return (frames as TestFrame[])
    .filter((frame) => frame.payload.Lap === lap)
    .map((frame) => frame.payload.SessionTime)
    .sort((a, b) => a - b);
}

/** Every page of a query, followed by its cursors. */
async function allPages(
  store: MemoryObjectStore,
  prefix: string,
  query: Omit<FramePageQuery, "cursor">,
): Promise<unknown[]> {
  const frames: unknown[] = [];
  let cursor: string | null = null;
  for (let page = 0; page < 100; page += 1) {
    const result = await pageFrames(store, prefix, { ...query, cursor });
    frames.push(...result.frames);
    cursor = result.nextCursor;
    if (cursor === null) {
      return frames;
    }
  }
  throw new Error("too many pages");
}

describe("frame pages with neighbour frames", () => {
  const recording = [
    ...lapFrames(1, 100, 0),
    ...lapFrames(2, 60, 100),
    ...lapFrames(3, 100, 160),
    ...lapFrames(4, 100, 260),
    ...lapFrames(5, 100, 360),
  ];

  it("returns the lap with a bounded tail and head, and stops reading after the head", async () => {
    const { store, prefix, chunks, reads } = await chunkedRecording(
      recording,
      10,
    );
    const page = await pageFrames(store, prefix, {
      fromLap: 3,
      toLap: 3,
      neighbourFrames: 5,
      every: 1,
      limit: 5000,
      cursor: null,
    });
    expect(page.nextCursor).toBeNull();
    expect(page.frames).toHaveLength(5 + 100 + 5);
    expect(times(page.frames, 2)).toEqual([155, 156, 157, 158, 159]);
    expect(times(page.frames, 3)).toHaveLength(100);
    expect(times(page.frames, 4)).toEqual([260, 261, 262, 263, 264]);
    // Chunks up to the head of lap 4 are read; lap 4's rest and lap 5 are not.
    expect(reads.count).toBe(Math.ceil((100 + 60 + 100 + 5) / 10));
    expect(reads.count).toBeLessThan(chunks);
  });

  it("matches the old full read of the neighbouring laps after trimming", async () => {
    const { store, prefix } = await chunkedRecording(recording, 7);
    const old = await allPages(store, prefix, {
      fromLap: 2,
      toLap: 4,
      every: 1,
      limit: 50,
    });
    const bounded = await allPages(store, prefix, {
      fromLap: 3,
      toLap: 3,
      neighbourFrames: 40,
      every: 1,
      limit: 50,
    });
    expect(times(bounded, 2)).toEqual(times(old, 2).slice(-40));
    expect(times(bounded, 3)).toEqual(times(old, 3));
    expect(times(bounded, 4)).toEqual(times(old, 4).slice(0, 40));
    expect(bounded).toHaveLength(40 + 100 + 40);
  });

  it("keeps frames stamped with the previous lap after the lap began", async () => {
    const stray = {
      type: "relay.raw_frame",
      payload: { Lap: 1, SessionTime: 101.5 },
    };
    const { store, prefix } = await chunkedRecording(
      [
        ...lapFrames(1, 10, 0),
        ...lapFrames(2, 2, 100),
        stray,
        ...lapFrames(2, 3, 102),
        ...lapFrames(3, 10, 200),
      ],
      4,
    );
    const page = await pageFrames(store, prefix, {
      fromLap: 2,
      toLap: 2,
      neighbourFrames: 3,
      every: 1,
      limit: 5000,
      cursor: null,
    });
    expect(times(page.frames, 1)).toEqual([7, 8, 9, 101.5]);
    expect(times(page.frames, 2)).toEqual([100, 101, 102, 103, 104]);
    expect(times(page.frames, 3)).toEqual([200, 201, 202]);
  });

  it("asks for no tail at lap 0 and reads to the end when the next lap is short", async () => {
    const { store, prefix, chunks, reads } = await chunkedRecording(
      [...lapFrames(0, 20, 0), ...lapFrames(1, 3, 20)],
      5,
    );
    const page = await pageFrames(store, prefix, {
      fromLap: 0,
      toLap: 0,
      neighbourFrames: 10,
      every: 1,
      limit: 5000,
      cursor: null,
    });
    expect(page.nextCursor).toBeNull();
    expect(times(page.frames, 0)).toHaveLength(20);
    expect(times(page.frames, 1)).toEqual([20, 21, 22]);
    expect(reads.count).toBe(chunks);
  });

  it("stops at the first frame of the next lap with zero neighbours", async () => {
    const { store, prefix } = await chunkedRecording(recording, 10);
    const page = await pageFrames(store, prefix, {
      fromLap: 2,
      toLap: 2,
      neighbourFrames: 0,
      every: 1,
      limit: 5000,
      cursor: null,
    });
    expect(page.nextCursor).toBeNull();
    expect(times(page.frames, 1)).toEqual([]);
    expect(times(page.frames, 2)).toHaveLength(60);
    expect(times(page.frames, 3)).toEqual([]);
  });

  it("downsamples only the requested laps and keeps the old filter without the param", async () => {
    const { store, prefix } = await chunkedRecording(recording, 10);
    const sampled = await pageFrames(store, prefix, {
      fromLap: 2,
      toLap: 2,
      neighbourFrames: 4,
      every: 10,
      limit: 5000,
      cursor: null,
    });
    expect(times(sampled.frames, 1)).toHaveLength(4);
    expect(times(sampled.frames, 2)).toHaveLength(6);
    expect(times(sampled.frames, 3)).toHaveLength(4);
    const plain = await pageFrames(store, prefix, {
      fromLap: 2,
      toLap: 2,
      every: 1,
      limit: 5000,
      cursor: null,
    });
    expect(times(plain.frames, 1)).toEqual([]);
    expect(times(plain.frames, 2)).toHaveLength(60);
    expect(times(plain.frames, 3)).toEqual([]);
  });

  it("redacts the neighbour frames like the rest of the page", async () => {
    const { store, prefix } = await chunkedRecording(
      [
        ...lapFrames(1, 3, 0).map((frame) => ({
          ...frame,
          payload: { ...frame.payload, UserName: "Eve", MemberID: 99 },
        })),
        ...lapFrames(2, 3, 10),
        ...lapFrames(3, 3, 20).map((frame) => ({
          ...frame,
          payload: { ...frame.payload, UserName: "Eve", MemberID: 99 },
        })),
      ],
      2,
    );
    const page = await pageFrames(store, prefix, {
      fromLap: 2,
      toLap: 2,
      neighbourFrames: 2,
      every: 1,
      limit: 5000,
      cursor: null,
    });
    expect(page.frames).toHaveLength(7);
    expect(JSON.stringify(page.frames)).not.toContain("Eve");
    expect(JSON.stringify(page.frames)).not.toContain("MemberID");
  });

  it("pages across late previous-lap frames with named cursors and no gaps", async () => {
    const late = [1, 2, 3, 4, 5].map((step) => ({
      type: "relay.raw_frame",
      payload: { Lap: 1, SessionTime: 101 + step / 10 },
    }));
    const { store, prefix } = await chunkedRecording(
      [
        ...lapFrames(1, 10, 0),
        ...lapFrames(2, 2, 100),
        ...late,
        ...lapFrames(2, 3, 102),
        ...lapFrames(3, 10, 200),
      ],
      4,
    );
    const query = {
      fromLap: 2,
      toLap: 2,
      neighbourFrames: 3,
      every: 1,
    };
    const whole = await pageFrames(store, prefix, {
      ...query,
      limit: 5000,
      cursor: null,
    });
    const order = (frames: readonly unknown[]) =>
      (frames as TestFrame[]).map((frame) => frame.payload.SessionTime);
    expect(order(whole.frames)).toEqual([
      7, 8, 9, 100, 101, 101.1, 101.2, 101.3, 101.4, 101.5, 102, 103, 104, 200,
      201, 202,
    ]);

    const pages: unknown[][] = [];
    const cursors: string[] = [];
    let cursor: string | null = null;
    do {
      const page = await pageFrames(store, prefix, {
        ...query,
        limit: 6,
        cursor,
      });
      pages.push(page.frames);
      cursor = page.nextCursor;
      if (cursor !== null) {
        cursors.push(cursor);
      }
    } while (cursor !== null && pages.length < 20);

    // The first page fills on a late lap 1 frame, so its cursor comes from
    // the late previous-lap path; the second fills inside lap 2.
    expect(cursors).toHaveLength(2);
    expect(order(pages[0] ?? [])).toEqual([7, 8, 9, 100, 101, 101.1]);
    expect(order(pages[1] ?? [])[0]).toBe(101.2);
    for (const next of cursors) {
      expect(next).not.toMatch(/^\d+:\d+$/);
      expect(next).toMatch(/^[A-Za-z0-9_-]+$/);
      expect(Buffer.from(next, "base64url").toString("utf8")).toMatch(
        /^\d{6}\.ndjson\.gz:\d+$/,
      );
    }
    expect(order(pages.flat())).toEqual(order(whole.frames));
  });
});

describe("frame pages that split near the lap's edges", () => {
  async function pagesOf(
    store: MemoryObjectStore,
    prefix: string,
    query: Omit<FramePageQuery, "cursor" | "limit">,
    limit: number,
  ): Promise<number[]> {
    const seen: number[] = [];
    let cursor: string | null = null;
    for (let page = 0; page < 50; page += 1) {
      const result = await pageFrames(store, prefix, {
        ...query,
        limit,
        cursor,
      });
      seen.push(
        ...(result.frames as TestFrame[]).map(
          (frame) => frame.payload.SessionTime,
        ),
      );
      cursor = result.nextCursor;
      if (cursor === null) {
        return seen;
      }
    }
    throw new Error("paging did not end");
  }

  it("keeps the downsampling phase when a page fills on a late previous-lap frame", async () => {
    const late = {
      type: "relay.raw_frame",
      payload: { Lap: 1, SessionTime: 102.5 },
    };
    const { store, prefix } = await chunkedRecording(
      [
        ...lapFrames(1, 10, 0),
        ...lapFrames(2, 3, 100),
        late,
        ...lapFrames(2, 7, 103),
        ...lapFrames(3, 10, 200),
      ],
      4,
    );
    const query = { fromLap: 2, toLap: 2, neighbourFrames: 3, every: 2 };
    const whole = await pagesOf(store, prefix, query, 5000);
    expect(whole).toEqual([
      7, 8, 9, 100, 102, 102.5, 104, 106, 108, 200, 201, 202,
    ]);
    // Five frames fill the first page just before the late frame, while the
    // lap's sample count is odd.
    expect(await pagesOf(store, prefix, query, 5)).toEqual(whole);
  });

  it("counts the next lap's frames across pages", async () => {
    const late = {
      type: "relay.raw_frame",
      payload: { Lap: 2, SessionTime: 103.5 },
    };
    const { store, prefix } = await chunkedRecording(
      [
        ...lapFrames(1, 5, 0),
        ...lapFrames(2, 4, 100),
        ...lapFrames(3, 1, 200),
        late,
        ...lapFrames(3, 9, 201),
      ],
      3,
    );
    const query = { fromLap: 2, toLap: 2, neighbourFrames: 3, every: 1 };
    const whole = await pagesOf(store, prefix, query, 5000);
    expect(whole).toEqual([2, 3, 4, 100, 101, 102, 103, 200, 103.5, 201, 202]);
    // The first page fills on the late lap 2 frame, after one lap 3 frame.
    expect(await pagesOf(store, prefix, query, 8)).toEqual(whole);
  });
});

describe("frame pages with a damaged chunk", () => {
  const frames = [
    ...lapFrames(1, 10, 0),
    ...lapFrames(2, 30, 10),
    ...lapFrames(3, 10, 40),
  ];

  async function damaged(chunk: number, damage: (body: Uint8Array) => Buffer) {
    const { store, prefix } = await chunkedRecording(frames, 10, true);
    const key = `${prefix}chunks/${String(chunk).padStart(6, "0")}.ndjson.gz`;
    const body = await store.get(key);
    await store.put(key, damage(body ?? new Uint8Array()), "application/gzip");
    const warnings: unknown[] = [];
    const log = {
      warn: (fields: unknown) => warnings.push(fields),
    } as unknown as FastifyBaseLogger;
    const page = await pageFrames(
      store,
      prefix,
      { fromLap: 2, toLap: 2, every: 1, limit: 100, cursor: null },
      log,
    );
    return { page, warnings, key, store, prefix };
  }

  it("skips a chunk it cannot decompress and logs its key", async () => {
    // Lap 2 is chunks 1 to 3. Chunk 2 holds times 20 to 29.
    const { page, warnings, key, store, prefix } = await damaged(2, (body) =>
      Buffer.from(body.slice(0, body.length / 2)),
    );
    expect(times(page.frames, 2)).toEqual([
      10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 30, 31, 32, 33, 34, 35, 36, 37,
      38, 39,
    ]);
    expect(page.nextCursor).toBeNull();
    expect(warnings).toMatchObject([{ key }]);
    expect(await readRecordingLines(store, prefix)).toHaveLength(40);
  });

  it("skips a torn line and keeps the rest of its chunk", async () => {
    const { page, warnings, key } = await damaged(2, (body) =>
      gzipSync(gunzipSync(body).subarray(0, -20)),
    );
    expect(times(page.frames, 2)).toHaveLength(29);
    expect(times(page.frames, 2)).not.toContain(29);
    expect(warnings).toMatchObject([{ key }]);
  });
});

describe("chunk lap index", () => {
  const recording = [
    ...lapFrames(1, 100, 0),
    ...lapFrames(2, 60, 100),
    ...lapFrames(3, 100, 160),
    ...lapFrames(4, 100, 260),
    ...lapFrames(5, 100, 360),
  ];
  const lapQuery = (lap: number, neighbourFrames: number) => ({
    fromLap: lap,
    toLap: lap,
    neighbourFrames,
    every: 1,
    limit: 5000,
    cursor: null,
  });

  it("reads only the chunks that hold the lap and its neighbour frames", async () => {
    const plain = await chunkedRecording(recording, 10);
    const indexed = await chunkedRecording(recording, 10, true);
    const before = await pageFrames(plain.store, plain.prefix, lapQuery(4, 5));
    const after = await pageFrames(
      indexed.store,
      indexed.prefix,
      lapQuery(4, 5),
    );
    expect(after).toEqual(before);
    expect(times(after.frames, 3)).toEqual([255, 256, 257, 258, 259]);
    expect(times(after.frames, 4)).toHaveLength(100);
    expect(times(after.frames, 5)).toEqual([360, 361, 362, 363, 364]);
    // Without the index every chunk from the start is read: 0 to 36.
    expect(plain.reads.count).toBe(37);
    // Chunk 25 holds frames 250 to 259 (lap 3's last five), 26 to 35 hold
    // lap 4, and 36 holds lap 5's first five.
    expect(indexed.reads.count).toBe(12);
  });

  it("keeps every chunk the previous lap's tail spans", async () => {
    const indexed = await chunkedRecording(recording, 10, true);
    const page = await pageFrames(
      indexed.store,
      indexed.prefix,
      lapQuery(4, 15),
    );
    expect(times(page.frames, 3)).toEqual(
      Array.from({ length: 15 }, (_, index) => 245 + index),
    );
    expect(times(page.frames, 5)).toHaveLength(15);
    // Chunks 24 to 37: lap 3's last 15 start in chunk 24, lap 5's first 15
    // end in chunk 37.
    expect(indexed.reads.count).toBe(14);
  });

  it("skips no chunk the reader needs, with late frames and chunks without an index", async () => {
    const lateOne = {
      type: "relay.raw_frame",
      payload: { Lap: 1, SessionTime: 100.5 },
    };
    const lateTwo = {
      type: "relay.raw_frame",
      payload: { Lap: 2, SessionTime: 160.5 },
    };
    const info = { type: "session.info", payload: { track: { id: 1 } } };
    const frames = [
      info,
      ...lapFrames(1, 30, 0),
      ...lapFrames(2, 3, 100),
      lateOne,
      ...lapFrames(2, 27, 103),
      info,
      ...lapFrames(3, 2, 160),
      lateTwo,
      ...lapFrames(3, 40, 162),
      ...lapFrames(4, 30, 260),
    ];
    const plain = await chunkedRecording(frames, 4);
    const everyChunk = await chunkedRecording(frames, 4, true);
    const someChunks = await chunkedRecording(
      frames,
      4,
      (chunk) => chunk % 3 !== 1,
    );
    const queries: Array<Omit<FramePageQuery, "cursor" | "limit">> = [];
    for (const lap of [0, 1, 2, 3, 4, 5]) {
      for (const neighbourFrames of [undefined, 0, 1, 3, 10, 200]) {
        for (const every of [1, 3]) {
          queries.push({ fromLap: lap, toLap: lap, neighbourFrames, every });
        }
      }
      queries.push({ fromLap: lap, every: 1 });
      queries.push({ toLap: lap, every: 2 });
      queries.push({
        fromLap: lap,
        toLap: lap + 1,
        neighbourFrames: 2,
        every: 1,
      });
    }
    for (const query of queries) {
      for (const limit of [5000, 7, 2]) {
        const expected = await allPages(plain.store, plain.prefix, {
          ...query,
          limit,
        });
        for (const recordingWithIndex of [everyChunk, someChunks]) {
          const pages = await allPages(
            recordingWithIndex.store,
            recordingWithIndex.prefix,
            { ...query, limit },
          );
          expect(pages, JSON.stringify({ query, limit })).toEqual(expected);
        }
      }
    }
    expect(everyChunk.reads.count).toBeLessThan(plain.reads.count);
    // About 0.7 s alone, but over 5 s on a busy CI runner while the other
    // packages' suites run beside it. The work and every check stay the
    // same; a hang still fails.
  }, 30_000);

  it("counts frames per lap and refuses lines it cannot index", () => {
    const line = (payload: unknown) =>
      `${JSON.stringify({ type: "relay.raw_frame", payload })}\n`;
    expect(
      chunkLapCounts([
        line({ Lap: 3 }),
        line({ Lap: 4 }),
        line({ Lap: 3 }),
        `${JSON.stringify({ type: "session.info", payload: {} })}\n`,
      ]),
    ).toEqual(
      new Map([
        [3, 2],
        [4, 1],
      ]),
    );
    expect(chunkLapCounts([line({ SessionTime: 1 })])).toEqual(new Map());
    for (const bad of [-1, 1.5, "2", null]) {
      expect(chunkLapCounts([line({ Lap: 1 }), line({ Lap: bad })])).toBeNull();
    }
    expect(
      chunkLapIndexKey(
        "owner/sessions/s/",
        "000001.ndjson.gz",
        new Map([
          [4, 1],
          [3, 2],
        ]),
      ),
    ).toBe("owner/sessions/s/chunk-laps/000001.ndjson.gz/3x2_4x1");
    expect(chunkLapIndexKey("p/", "000001.ndjson.gz", new Map())).toBe(
      "p/chunk-laps/000001.ndjson.gz/none",
    );
  });

  it("writes each chunk's lap index beside the chunk", async () => {
    const store = new MemoryObjectStore();
    const prefix = recordingPrefix("owner", "indexed");
    // Frames before session.info never touch the database.
    const recorder = new SessionRecorder(
      undefined as unknown as AppDatabase,
      store,
      silentLog,
      1024 * 1024,
      1024 * 1024,
      () => new Date("2026-06-01T12:00:00.000Z"),
      greenBoot,
    );
    recorder.accept(ingested("owner", "rig", rawFrame("indexed", 1, 3, 90)));
    recorder.accept(ingested("owner", "rig", rawFrame("indexed", 2, 4, 90)));
    recorder.accept(ingested("owner", "rig", rawFrame("indexed", 3, 4, 90)));
    await recorder.flushAll();
    expect(await store.list(`${prefix}chunk-laps/`)).toEqual([
      `${prefix}chunk-laps/${chunkFileName(0, greenBoot)}/3x1_4x2`,
    ]);
    // Older readers list only chunks/, so the index never shows up there.
    expect(await store.list(`${prefix}chunks/`)).toEqual([
      `${prefix}chunks/${chunkFileName(0, greenBoot)}`,
    ]);
  });
});

/** Runs `[Lap, LapLastLapTime]` steps through nextLapRow and lists the rows. */
function lapRowsFor(
  steps: ReadonlyArray<readonly [number | undefined, number]>,
  start: LapRowState = emptyLapRowState(),
): { rows: Array<[number, number]>; state: LapRowState } {
  let state = start;
  const rows: Array<[number, number]> = [];
  for (const [lap, time] of steps) {
    const next = nextLapRow(state, { Lap: lap, LapLastLapTime: time });
    state = next.state;
    if (next.row !== null) {
      rows.push([next.row.lapNumber, next.row.lapTimeSeconds]);
    }
  }
  return { rows, state };
}

describe("lap rows", () => {
  it("writes row N only once Lap turns N inside the recording", () => {
    const { rows, state } = lapRowsFor([
      [5, 88.1],
      [5, 88.1],
      [undefined, 88.1],
      [6, -1],
      [6, 87.2],
      [5, 88.1],
      [6, 87.2],
      [7, 86.3],
    ]);
    expect(rows).toEqual([
      [6, 87.2],
      [7, 86.3],
    ]);
    expect(state.highestLap).toBe(7);
    expect(state.lastRowLap).toBe(7);
  });

  it("writes no row for a lap with no frames when Lap jumps", () => {
    // The relay misses laps 6 and 7. Lap 8's first frame carries lap 7's
    // time, but the recording holds no lap 7 frames.
    const { rows } = lapRowsFor([
      [5, 88.1],
      [8, 85.4],
      [8, 85.4],
      [9, 84.6],
    ]);
    expect(rows).toEqual([[9, 84.6]]);
  });

  it("writes no row after a jump even when the earlier turn had no time yet", () => {
    const { rows } = lapRowsFor([
      [5, 88.1],
      [6, 0],
      [8, 85.4],
      [9, 84.6],
    ]);
    expect(rows).toEqual([[9, 84.6]]);
  });

  it("keeps a row waiting for its time across a reopen", () => {
    // The reopened buffer knows the chunks hold laps 5 and 6, and no row yet.
    const reopened: LapRowState = {
      highestLap: 6,
      lastRowLap: null,
      recordedLaps: new Set([5, 6]),
      unindexedLapsUpTo: null,
    };
    expect(
      lapRowsFor(
        [
          [6, 0],
          [6, 88.2],
          [7, 87.5],
        ],
        reopened,
      ).rows,
    ).toEqual([
      [6, 88.2],
      [7, 87.5],
    ]);
  });

  it("does not write a row again after a reopen", () => {
    const reopened: LapRowState = {
      highestLap: 6,
      lastRowLap: 6,
      recordedLaps: new Set([5, 6]),
      unindexedLapsUpTo: null,
    };
    expect(
      lapRowsFor(
        [
          [6, 88.2],
          [7, 87.5],
        ],
        reopened,
      ).rows,
    ).toEqual([[7, 87.5]]);
  });

  it("keeps the old rule for laps a chunk without an index may hold", () => {
    const reopened: LapRowState = {
      highestLap: null,
      lastRowLap: 5,
      recordedLaps: new Set(),
      unindexedLapsUpTo: Number.POSITIVE_INFINITY,
    };
    expect(
      lapRowsFor(
        [
          [5, 89.4],
          [6, 88.2],
        ],
        reopened,
      ).rows,
    ).toEqual([[6, 88.2]]);
  });

  it("writes no row for a missed lap above what chunks without an index may hold", () => {
    // Old chunks have no index, and indexed chunks after them reach lap 7.
    // The old chunks hold no lap above 7, so lap 8 has no frames.
    const reopened: LapRowState = {
      highestLap: 7,
      lastRowLap: 7,
      recordedLaps: new Set([6, 7]),
      unindexedLapsUpTo: 7,
    };
    expect(
      lapRowsFor(
        [
          [9, 86.4],
          [9, 86.4],
          [10, 85.1],
        ],
        reopened,
      ).rows,
    ).toEqual([[10, 85.1]]);
    // A lap at or below the bound may sit in an old chunk: the old rule.
    expect(
      lapRowsFor([[6, 88.2]], {
        ...reopened,
        highestLap: null,
        lastRowLap: 4,
        recordedLaps: new Set(),
        unindexedLapsUpTo: 7,
      }).rows,
    ).toEqual([[6, 88.2]]);
  });

  it("writes no row for a late frame of an earlier lap", () => {
    const { rows } = lapRowsFor([
      [4, 90.1],
      [5, 0],
      [6, 0],
      [5, 89.4],
      [7, 87.5],
    ]);
    expect(rows).toEqual([[7, 87.5]]);
  });

  it("starts a session-start recording at lap 0 and writes lap 1's row", () => {
    const first = nextLapRow(emptyLapRowState(), {
      Lap: 0,
      LapLastLapTime: -1,
    });
    expect(first.row).toBeNull();
    expect(first.state.highestLap).toBe(0);
    expect(
      nextLapRow(first.state, { Lap: 1, LapLastLapTime: 95.2 }).row,
    ).toEqual({ lapNumber: 1, lapTimeSeconds: 95.2 });
  });
});

const blueBoot = { startedAtMs: 1_000, id: "blueblueblueblue" };
const greenBoot = { startedAtMs: 2_000, id: "greengreengreen" };

async function putChunk(
  store: MemoryObjectStore,
  prefix: string,
  name: string,
  seqs: readonly string[],
): Promise<void> {
  const text = seqs
    .map(
      (seq) =>
        `${JSON.stringify({ type: "relay.raw_frame", payload: { Lap: 1, seq } })}\n`,
    )
    .join("");
  await store.put(
    `${prefix}chunks/${name}`,
    new Uint8Array(gzipSync(Buffer.from(text))),
    "application/gzip",
  );
}

function seqsOf(frames: readonly unknown[]): string[] {
  return frames.map(
    (frame) => (frame as { payload: { seq: string } }).payload.seq,
  );
}

describe("next chunk index", () => {
  it("starts at zero and follows the highest index, not the count", () => {
    const prefix = "owner/sessions/s/chunks/";
    expect(nextChunkIndex([])).toBe(0);
    expect(
      nextChunkIndex([
        `${prefix}${chunkFileName(0, blueBoot)}`,
        `${prefix}${chunkFileName(3, blueBoot)}`,
      ]),
    ).toBe(4);
    expect(
      nextChunkIndex([
        `${prefix}000000.ndjson.gz`,
        `${prefix}${chunkFileName(1, blueBoot)}`,
        `${prefix}${chunkFileName(1, greenBoot)}`,
      ]),
    ).toBe(2);
    expect(nextChunkIndex([`${prefix}notes.txt`])).toBe(0);
  });

  it("writes after the highest chunk when earlier chunks are missing", async () => {
    const store = new MemoryObjectStore();
    const prefix = recordingPrefix("owner", "gap");
    await putChunk(store, prefix, chunkFileName(0, blueBoot), ["blue-0"]);
    await putChunk(store, prefix, chunkFileName(3, blueBoot), ["blue-3"]);
    // Frames before session.info never touch the database.
    const recorder = new SessionRecorder(
      undefined as unknown as AppDatabase,
      store,
      silentLog,
      1024 * 1024,
      1024 * 1024,
      () => new Date("2026-06-01T12:00:00.000Z"),
      greenBoot,
    );
    recorder.accept(ingested("owner", "rig", rawFrame("gap", 1, 1, 0)));
    await recorder.flushAll();

    const keys = await store.list(`${prefix}chunks/`);
    expect(keys).toContain(`${prefix}chunks/${chunkFileName(4, greenBoot)}`);
    const lines = await readRecordingLines(store, prefix);
    expect(lines.map((line) => JSON.parse(line).payload.seq)).toEqual([
      "blue-0",
      "blue-3",
      undefined,
    ]);
  });
});

describe("frames cursor across a deploy", () => {
  const prefix = "owner/sessions/deploy/";

  async function pageAll(
    store: MemoryObjectStore,
    limit: number,
    between: (page: number) => Promise<void> = async () => {},
  ): Promise<string[]> {
    const seen: string[] = [];
    let cursor: string | null = null;
    for (let page = 0; page < 50; page += 1) {
      const result = await pageFrames(store, prefix, {
        every: 1,
        limit,
        cursor,
      });
      seen.push(...seqsOf(result.frames));
      cursor = result.nextCursor;
      if (cursor === null) {
        return seen;
      }
      await between(page);
    }
    throw new Error("paging did not end");
  }

  it("neither skips nor repeats when a new boot writes chunks while paging", async () => {
    const store = new MemoryObjectStore();
    await putChunk(store, prefix, chunkFileName(0, blueBoot), [
      "b0",
      "b1",
      "b2",
    ]);
    await putChunk(store, prefix, chunkFileName(1, blueBoot), [
      "b3",
      "b4",
      "b5",
    ]);
    const seen = await pageAll(store, 2, async (page) => {
      if (page === 1) {
        await putChunk(store, prefix, chunkFileName(2, greenBoot), [
          "g6",
          "g7",
        ]);
      }
      if (page === 2) {
        await putChunk(store, prefix, chunkFileName(3, greenBoot), ["g8"]);
      }
    });
    expect(seen).toEqual([
      "b0",
      "b1",
      "b2",
      "b3",
      "b4",
      "b5",
      "g6",
      "g7",
      "g8",
    ]);
  });

  it("keeps its place when the old boot's last chunk lands behind it", async () => {
    const store = new MemoryObjectStore();
    await putChunk(store, prefix, chunkFileName(0, blueBoot), ["b0", "b1"]);
    await putChunk(store, prefix, chunkFileName(1, blueBoot), ["b2", "b3"]);
    await putChunk(store, prefix, chunkFileName(2, greenBoot), [
      "g0",
      "g1",
      "g2",
    ]);
    const first = await pageFrames(store, prefix, {
      every: 1,
      limit: 5,
      cursor: null,
    });
    expect(seqsOf(first.frames)).toEqual(["b0", "b1", "b2", "b3", "g0"]);
    // Blue drains its open buffer after green already wrote index 2.
    await putChunk(store, prefix, chunkFileName(2, blueBoot), ["late"]);
    const second = await pageFrames(store, prefix, {
      every: 1,
      limit: 5,
      cursor: first.nextCursor,
    });
    expect(seqsOf(second.frames)).toEqual(["g1", "g2"]);
    expect(second.nextCursor).toBeNull();
  });

  it("still reads a cursor from before this change", async () => {
    const store = new MemoryObjectStore();
    await putChunk(store, prefix, chunkFileName(0, blueBoot), ["b0", "b1"]);
    await putChunk(store, prefix, chunkFileName(1, blueBoot), ["b2", "b3"]);
    const page = await pageFrames(store, prefix, {
      every: 1,
      limit: 1,
      cursor: "1:1",
    });
    expect(seqsOf(page.frames)).toEqual(["b3"]);
    expect(page.nextCursor).toBeNull();
  });

  it("does not put the storage path in the cursor and ends on one it cannot read", async () => {
    const store = new MemoryObjectStore();
    await putChunk(store, prefix, chunkFileName(0, blueBoot), ["b0", "b1"]);
    const page = await pageFrames(store, prefix, {
      every: 1,
      limit: 1,
      cursor: null,
    });
    expect(page.nextCursor).not.toBeNull();
    expect(page.nextCursor).not.toContain("owner");
    expect(page.nextCursor).toMatch(/^[A-Za-z0-9_-]+$/);
    for (const cursor of [
      "not a cursor",
      Buffer.from("secrets.txt:3", "utf8").toString("base64url"),
      "9:0",
    ]) {
      await expect(
        pageFrames(store, prefix, { every: 1, limit: 1, cursor }),
      ).rejects.toBeInstanceOf(InvalidFrameCursorError);
    }
  });

  it("ends with an empty last page when the cursor's chunk sorts after every chunk", async () => {
    const store = new MemoryObjectStore();
    await putChunk(store, prefix, chunkFileName(0, blueBoot), ["b0"]);
    const page = await pageFrames(store, prefix, {
      every: 1,
      limit: 1,
      cursor: Buffer.from(`${chunkFileName(5, greenBoot)}:0`, "utf8").toString(
        "base64url",
      ),
    });
    expect(page).toEqual({ frames: [], nextCursor: null });
  });
});

describe("session recordings", () => {
  let database: TestDatabase;

  beforeAll(async () => {
    database = await startTestDatabase();
  }, 120_000);

  afterAll(async () => {
    await database?.close();
  });

  it("stores gzipped wire messages, real lap times, and replays them", async () => {
    const owner = await createUser(database.db, "clerk_record");
    const device = await createRelayDevice(database.db, owner.id, "rig");
    const session = await createSession(database.db, {
      ownerUserId: owner.id,
      relayDeviceId: device.id,
      trackName: "unknown",
      carName: "unknown",
      sessionType: "unknown",
      startedAt: new Date("2026-06-01T12:00:00.000Z"),
      recordingObjectKey: null,
    });
    const store = new MemoryObjectStore();
    const recorder = new SessionRecorder(database.db, store, silentLog, 80);
    const first = infoMessage(session.id, 0, 1);
    await recorder.accept(ingested(owner.id, device.id, first));
    await recorder.accept(
      ingested(owner.id, device.id, rawFrame(session.id, 1, 1, -1)),
    );
    await recorder.accept(
      ingested(owner.id, device.id, rawFrame(session.id, 2, 2, 118.4)),
    );
    await recorder.settled();
    await recorder.flush(owner.id, session.id);

    const prefix = recordingPrefix(owner.id, session.id);
    const keys = await store.list(`${prefix}chunks/`);
    expect(keys.every((key) => key.startsWith(`${owner.id}/`))).toBe(true);
    const bytes = await store.get(keys[0] ?? "");
    expect(bytes).not.toBeNull();
    const text = gunzipSync(bytes ?? new Uint8Array()).toString("utf8");
    expect(text).toContain(JSON.stringify(first));

    const lines = await readRecordingLines(store, prefix);
    for (const line of lines) {
      expect(parseWireMessage(JSON.parse(line)).ok).toBe(true);
    }
    const laps = await listLapsForOwner(database.db, owner.id, session.id);
    expect(laps.map((lap) => lap.lapTimeSeconds)).toEqual([118.4]);

    const page = await pageFrames(store, prefix, {
      every: 1,
      limit: 10,
      cursor: null,
    });
    const served = JSON.stringify(page.frames);
    expect(served).toContain("Ferrari 296");
    expect(served).toContain("Ada");
    const redacted = redactForViewer({
      type: "session.info",
      payload: {
        drivers: [
          {
            carIdx: 2,
            carScreenName: "Ferrari 296",
            consent: false,
            displayName: "Secret Name",
          },
        ],
      },
    });
    const redactedText = JSON.stringify(redacted);
    expect(redactedText).toContain("Ferrari 296");
    expect(redactedText).not.toContain("Secret Name");
  });

  it("ends a recording when the iRacing session identity changes and continues it on reconnect", async () => {
    const owner = await createUser(database.db, "clerk_identity");
    const device = await createRelayDevice(database.db, owner.id, "rig");
    const session = await createSession(database.db, {
      ownerUserId: owner.id,
      relayDeviceId: device.id,
      trackName: "unknown",
      carName: "unknown",
      sessionType: "unknown",
      startedAt: new Date("2026-06-01T12:00:00.000Z"),
      recordingObjectKey: null,
    });
    const store = new MemoryObjectStore();
    const recorder = new SessionRecorder(database.db, store, silentLog);
    const spa = infoMessage(session.id, 0, 1);
    await recorder.accept(ingested(owner.id, device.id, spa));
    await recorder.settled();
    const again = new SessionRecorder(database.db, store, silentLog);
    await again.accept(
      ingested(owner.id, device.id, { ...spa, seq: 1 } as RelayMessage),
    );
    await again.settled();
    const rows = await listSessionsForOwner(database.db, owner.id);
    const spaRows = rows.filter(
      (row) => row.iracingSessionKey === iracingSessionKey(sessionPayload(spa)),
    );
    expect(spaRows).toHaveLength(1);
    expect(spaRows[0]?.endedAt).toBeNull();

    const monza = infoMessage(session.id, 2, 2);
    await again.accept(ingested(owner.id, device.id, monza));
    await again.settled();
    const after = await listSessionsForOwner(database.db, owner.id);
    const closed = after.find(
      (row) => row.iracingSessionKey === iracingSessionKey(sessionPayload(spa)),
    );
    const opened = after.find(
      (row) =>
        row.iracingSessionKey === iracingSessionKey(sessionPayload(monza)),
    );
    expect(closed?.endedAt).not.toBeNull();
    expect(opened?.endedAt).toBeNull();
    expect(opened?.id).not.toBe(closed?.id);

    const reconnect = await createSession(database.db, {
      ownerUserId: owner.id,
      relayDeviceId: device.id,
      trackName: "unknown",
      carName: "unknown",
      sessionType: "unknown",
      startedAt: new Date("2026-06-01T13:00:00.000Z"),
      recordingObjectKey: null,
    });
    const resumed = new SessionRecorder(database.db, store, silentLog);
    await resumed.accept(
      ingested(owner.id, device.id, infoMessage(reconnect.id, 0, 2)),
    );
    await resumed.settled();
    const afterReconnect = await listSessionsForOwner(database.db, owner.id);
    const placeholder = afterReconnect.find((row) => row.id === reconnect.id);
    const stillOpen = afterReconnect.find((row) => row.id === opened?.id);
    expect(placeholder?.endedAt).not.toBeNull();
    expect(stillOpen?.endedAt).toBeNull();
    expect(stillOpen?.iracingSessionKey).toBe(
      iracingSessionKey(sessionPayload(monza)),
    );
  });

  it("finishes the active recording on a second session.info key change", async () => {
    const owner = await createUser(database.db, "clerk_second_key");
    const device = await createRelayDevice(database.db, owner.id, "rig");
    const session = await createSession(database.db, {
      ownerUserId: owner.id,
      relayDeviceId: device.id,
      trackName: "unknown",
      carName: "unknown",
      sessionType: "unknown",
      startedAt: new Date("2026-06-01T12:00:00.000Z"),
      recordingObjectKey: null,
    });
    const store = new MemoryObjectStore();
    const recorder = new SessionRecorder(database.db, store, silentLog);
    const spa = infoMessage(session.id, 0, 1);
    const monza = infoMessage(session.id, 2, 2);
    const third = infoMessage(session.id, 4, 3);
    await recorder.accept(ingested(owner.id, device.id, spa));
    await recorder.accept(
      ingested(owner.id, device.id, rawFrame(session.id, 1, 1, 91)),
    );
    await recorder.accept(ingested(owner.id, device.id, monza));
    await recorder.accept(
      ingested(owner.id, device.id, rawFrame(session.id, 3, 1, 92)),
    );
    await recorder.accept(ingested(owner.id, device.id, third));
    await recorder.accept(
      ingested(owner.id, device.id, rawFrame(session.id, 5, 1, 93)),
    );
    await recorder.settled();
    await recorder.flushAll();

    const rows = await listSessionsForOwner(database.db, owner.id);
    const open = rows.filter((row) => row.endedAt === null);
    expect(open).toHaveLength(1);
    expect(open[0]?.iracingSessionKey).toBe(
      iracingSessionKey(sessionPayload(third)),
    );
    const spaRow = rows.find(
      (row) => row.iracingSessionKey === iracingSessionKey(sessionPayload(spa)),
    );
    const monzaRow = rows.find(
      (row) =>
        row.iracingSessionKey === iracingSessionKey(sessionPayload(monza)),
    );
    expect(spaRow?.endedAt).not.toBeNull();
    expect(monzaRow?.endedAt).not.toBeNull();
    expect(spaRow?.id).not.toBe(monzaRow?.id);
    expect(open[0]?.id).not.toBe(spaRow?.id);
    expect(open[0]?.id).not.toBe(monzaRow?.id);

    const spaLines = await readRecordingLines(
      store,
      recordingPrefix(owner.id, spaRow?.id ?? ""),
    );
    const monzaLines = await readRecordingLines(
      store,
      recordingPrefix(owner.id, monzaRow?.id ?? ""),
    );
    const thirdLines = await readRecordingLines(
      store,
      recordingPrefix(owner.id, open[0]?.id ?? ""),
    );
    expect(spaLines.some((line) => line.includes('"LapLastLapTime":91'))).toBe(
      true,
    );
    expect(spaLines.some((line) => line.includes('"LapLastLapTime":92'))).toBe(
      false,
    );
    expect(
      monzaLines.some((line) => line.includes('"LapLastLapTime":92')),
    ).toBe(true);
    expect(
      monzaLines.some((line) => line.includes('"LapLastLapTime":93')),
    ).toBe(false);
    expect(
      thirdLines.some((line) => line.includes('"LapLastLapTime":93')),
    ).toBe(true);
    expect(
      thirdLines.some((line) => line.includes('"LapLastLapTime":92')),
    ).toBe(false);
  });

  it("finishes the reused recording when a reconnect then sees a new key", async () => {
    const owner = await createUser(database.db, "clerk_reconnect_key");
    const device = await createRelayDevice(database.db, owner.id, "rig");
    const first = await createSession(database.db, {
      ownerUserId: owner.id,
      relayDeviceId: device.id,
      trackName: "unknown",
      carName: "unknown",
      sessionType: "unknown",
      startedAt: new Date("2026-06-01T12:00:00.000Z"),
      recordingObjectKey: null,
    });
    const store = new MemoryObjectStore();
    const recorder = new SessionRecorder(database.db, store, silentLog);
    const spa = infoMessage(first.id, 0, 1);
    await recorder.accept(ingested(owner.id, device.id, spa));
    await recorder.accept(
      ingested(owner.id, device.id, rawFrame(first.id, 1, 1, 91)),
    );
    await recorder.settled();
    recorder.release(owner.id, first.id);
    await recorder.settled();

    const reconnect = await createSession(database.db, {
      ownerUserId: owner.id,
      relayDeviceId: device.id,
      trackName: "unknown",
      carName: "unknown",
      sessionType: "unknown",
      startedAt: new Date("2026-06-01T13:00:00.000Z"),
      recordingObjectKey: null,
    });
    const again = new SessionRecorder(database.db, store, silentLog);
    await again.accept(
      ingested(owner.id, device.id, infoMessage(reconnect.id, 0, 1)),
    );
    await again.accept(
      ingested(owner.id, device.id, rawFrame(reconnect.id, 1, 2, 92)),
    );
    const monza = infoMessage(reconnect.id, 2, 2);
    await again.accept(ingested(owner.id, device.id, monza));
    await again.accept(
      ingested(owner.id, device.id, rawFrame(reconnect.id, 3, 1, 93)),
    );
    await again.settled();
    await again.flushAll();

    const rows = await listSessionsForOwner(database.db, owner.id);
    const open = rows.filter((row) => row.endedAt === null);
    expect(open).toHaveLength(1);
    expect(open[0]?.iracingSessionKey).toBe(
      iracingSessionKey(sessionPayload(monza)),
    );
    expect(open[0]?.id).not.toBe(first.id);
    expect(rows.find((row) => row.id === first.id)?.endedAt).not.toBeNull();
    const placeholder = rows.find((row) => row.id === reconnect.id);
    expect(placeholder?.endedAt).not.toBeNull();
    expect(placeholder?.iracingSessionKey).toBeNull();
    expect(placeholder?.recordingObjectKey).toBeNull();

    const spaLines = await readRecordingLines(
      store,
      recordingPrefix(owner.id, first.id),
    );
    const monzaLines = await readRecordingLines(
      store,
      recordingPrefix(owner.id, open[0]?.id ?? ""),
    );
    expect(spaLines.some((line) => line.includes('"LapLastLapTime":91'))).toBe(
      true,
    );
    expect(spaLines.some((line) => line.includes('"LapLastLapTime":92'))).toBe(
      true,
    );
    expect(spaLines.some((line) => line.includes('"LapLastLapTime":93'))).toBe(
      false,
    );
    expect(
      monzaLines.some((line) => line.includes('"LapLastLapTime":93')),
    ).toBe(true);
    expect(
      monzaLines.some((line) => line.includes('"LapLastLapTime":92')),
    ).toBe(false);
  });

  it("finishes the split recording when a later session.info changes key", async () => {
    const owner = await createUser(database.db, "clerk_split_key");
    const device = await createRelayDevice(database.db, owner.id, "rig");
    const session = await createSession(database.db, {
      ownerUserId: owner.id,
      relayDeviceId: device.id,
      trackName: "unknown",
      carName: "unknown",
      sessionType: "unknown",
      startedAt: new Date("2026-06-01T12:00:00.000Z"),
      recordingObjectKey: null,
    });
    const store = new MemoryObjectStore();
    const recorder = new SessionRecorder(database.db, store, silentLog);
    const spa = infoMessage(session.id, 0, 1);
    await recorder.accept(ingested(owner.id, device.id, spa));
    for (const [seq, lap, time] of [
      [1, 1, -1],
      [2, 2, 92],
      [3, 3, 93],
      [4, 4, 94],
      [5, 5, 95],
    ] as const) {
      await recorder.accept(
        ingested(owner.id, device.id, rawFrame(session.id, seq, lap, time)),
      );
    }
    await recorder.accept(
      ingested(owner.id, device.id, rawFrame(session.id, 6, 1, -1)),
    );
    await recorder.settled();
    const afterSplit = await listSessionsForOwner(database.db, owner.id);
    const splitOpen = afterSplit.filter(
      (row) =>
        row.iracingSessionKey === iracingSessionKey(sessionPayload(spa)) &&
        row.endedAt === null,
    );
    expect(splitOpen).toHaveLength(1);
    expect(splitOpen[0]?.id).not.toBe(session.id);

    const monza = infoMessage(session.id, 7, 2);
    await recorder.accept(ingested(owner.id, device.id, monza));
    await recorder.accept(
      ingested(owner.id, device.id, rawFrame(session.id, 8, 1, 81)),
    );
    await recorder.settled();
    await recorder.flushAll();

    const rows = await listSessionsForOwner(database.db, owner.id);
    const open = rows.filter((row) => row.endedAt === null);
    expect(open).toHaveLength(1);
    expect(open[0]?.iracingSessionKey).toBe(
      iracingSessionKey(sessionPayload(monza)),
    );
    expect(rows.find((row) => row.id === session.id)?.endedAt).not.toBeNull();
    expect(
      rows.find((row) => row.id === splitOpen[0]?.id)?.endedAt,
    ).not.toBeNull();

    const firstLines = await readRecordingLines(
      store,
      recordingPrefix(owner.id, session.id),
    );
    const splitLines = await readRecordingLines(
      store,
      recordingPrefix(owner.id, splitOpen[0]?.id ?? ""),
    );
    const monzaLines = await readRecordingLines(
      store,
      recordingPrefix(owner.id, open[0]?.id ?? ""),
    );
    expect(
      firstLines.some((line) => line.includes('"LapLastLapTime":95')),
    ).toBe(true);
    expect(
      splitLines.some((line) => line.includes('"LapLastLapTime":81')),
    ).toBe(false);
    expect(
      monzaLines.some((line) => line.includes('"LapLastLapTime":81')),
    ).toBe(true);
    expect(
      monzaLines.some((line) => line.includes('"LapLastLapTime":95')),
    ).toBe(false);
  });

  it("opens a new recording when a key returns after an ended row", async () => {
    const owner = await createUser(database.db, "clerk_key_return");
    const device = await createRelayDevice(database.db, owner.id, "rig");
    const session = await createSession(database.db, {
      ownerUserId: owner.id,
      relayDeviceId: device.id,
      trackName: "unknown",
      carName: "unknown",
      sessionType: "unknown",
      startedAt: new Date("2026-06-01T12:00:00.000Z"),
      recordingObjectKey: null,
    });
    const store = new MemoryObjectStore();
    const recorder = new SessionRecorder(database.db, store, silentLog);
    const spa = infoMessage(session.id, 0, 1);
    const monza = infoMessage(session.id, 2, 2);
    const spaAgain = infoMessage(session.id, 4, 1);
    await recorder.accept(ingested(owner.id, device.id, spa));
    await recorder.accept(
      ingested(owner.id, device.id, rawFrame(session.id, 1, 1, 91)),
    );
    await recorder.accept(ingested(owner.id, device.id, monza));
    await recorder.accept(
      ingested(owner.id, device.id, rawFrame(session.id, 3, 1, 92)),
    );
    await recorder.accept(ingested(owner.id, device.id, spaAgain));
    await recorder.accept(
      ingested(owner.id, device.id, rawFrame(session.id, 5, 1, 93)),
    );
    await recorder.settled();
    await recorder.flushAll();

    const rows = await listSessionsForOwner(database.db, owner.id);
    const open = rows.filter((row) => row.endedAt === null);
    expect(open).toHaveLength(1);
    expect(open[0]?.iracingSessionKey).toBe(
      iracingSessionKey(sessionPayload(spaAgain)),
    );
    expect(open[0]?.id).not.toBe(session.id);
    const endedSpa = rows.find((row) => row.id === session.id);
    expect(endedSpa?.endedAt).not.toBeNull();
    expect(endedSpa?.iracingSessionKey).toBe(
      iracingSessionKey(sessionPayload(spa)),
    );
    const monzaRow = rows.find(
      (row) =>
        row.iracingSessionKey === iracingSessionKey(sessionPayload(monza)),
    );
    expect(monzaRow?.endedAt).not.toBeNull();

    const firstSpaLines = await readRecordingLines(
      store,
      recordingPrefix(owner.id, session.id),
    );
    const monzaLines = await readRecordingLines(
      store,
      recordingPrefix(owner.id, monzaRow?.id ?? ""),
    );
    const laterSpaLines = await readRecordingLines(
      store,
      recordingPrefix(owner.id, open[0]?.id ?? ""),
    );
    expect(
      firstSpaLines.some((line) => line.includes('"LapLastLapTime":91')),
    ).toBe(true);
    expect(
      firstSpaLines.some((line) => line.includes('"LapLastLapTime":93')),
    ).toBe(false);
    expect(
      monzaLines.some((line) => line.includes('"LapLastLapTime":92')),
    ).toBe(true);
    expect(
      laterSpaLines.some((line) => line.includes('"LapLastLapTime":93')),
    ).toBe(true);
    expect(
      laterSpaLines.some((line) => line.includes('"LapLastLapTime":91')),
    ).toBe(false);
  });

  it("does not map a reconnect onto a recording a key change is finishing", async () => {
    const owner = await createUser(database.db, "clerk_finish_reuse");
    const device = await createRelayDevice(database.db, owner.id, "rig");
    const first = await createSession(database.db, {
      ownerUserId: owner.id,
      relayDeviceId: device.id,
      trackName: "unknown",
      carName: "unknown",
      sessionType: "unknown",
      startedAt: new Date("2026-06-01T12:00:00.000Z"),
      recordingObjectKey: null,
    });
    const memory = new MemoryObjectStore();
    const prefix = recordingPrefix(owner.id, first.id);
    const flushStarted = latch();
    const flushGate = latch();
    let armed = false;
    const store: ObjectStore = {
      get: (key) => memory.get(key),
      delete: (key) => memory.delete(key),
      list: (keyPrefix) => memory.list(keyPrefix),
      async put(key, body, contentType) {
        if (armed && key.startsWith(`${prefix}chunks/`)) {
          flushStarted.open();
          await flushGate.wait;
        }
        await memory.put(key, body, contentType);
      },
    };
    const recorder = new SessionRecorder(
      database.db,
      store,
      silentLog,
      1024 * 1024,
    );
    const spa = infoMessage(first.id, 0, 1);
    await recorder.accept(ingested(owner.id, device.id, spa));
    await recorder.accept(
      ingested(owner.id, device.id, rawFrame(first.id, 1, 1, 91)),
    );
    await recorder.settled();

    const reconnect = await createSession(database.db, {
      ownerUserId: owner.id,
      relayDeviceId: device.id,
      trackName: "unknown",
      carName: "unknown",
      sessionType: "unknown",
      startedAt: new Date("2026-06-01T13:00:00.000Z"),
      recordingObjectKey: null,
    });
    const proto = SessionRecorder.prototype as unknown as {
      recordingAfterPendingSplit: (
        message: IngestedMessage,
        key: string,
        recordingId: string,
      ) => Promise<string>;
    };
    const original = proto.recordingAfterPendingSplit;
    const joining = latch();
    proto.recordingAfterPendingSplit = async function (
      message,
      key,
      recordingId,
    ) {
      if (message.sessionId === reconnect.id) {
        joining.open();
      }
      return original.call(this, message, key, recordingId);
    };
    try {
      armed = true;
      recorder.accept(
        ingested(owner.id, device.id, infoMessage(first.id, 2, 2)),
      );
      await flushStarted.wait;
      recorder.accept(
        ingested(owner.id, device.id, rawFrame(reconnect.id, 0, 1, 92)),
      );
      recorder.accept(
        ingested(owner.id, device.id, infoMessage(reconnect.id, 1, 1)),
      );
      await joining.wait;
      for (let step = 0; step < 20; step += 1) {
        await new Promise((resolve) => {
          setImmediate(resolve);
        });
      }
      const during = await listSessionsForOwner(database.db, owner.id);
      expect(during.find((row) => row.id === first.id)?.endedAt).toBeNull();
      expect(recorder.socketCount()).toBe(1);

      flushGate.open();
      await recorder.settled();
      recorder.accept(
        ingested(owner.id, device.id, rawFrame(reconnect.id, 2, 2, 93)),
      );
      await recorder.settled();
      await recorder.flushAll();

      const rows = await listSessionsForOwner(database.db, owner.id);
      const openSpa = rows.filter(
        (row) =>
          row.endedAt === null &&
          row.iracingSessionKey === iracingSessionKey(sessionPayload(spa)),
      );
      expect(openSpa).toHaveLength(1);
      expect(openSpa[0]?.id).not.toBe(first.id);
      expect(rows.find((row) => row.id === first.id)?.endedAt).not.toBeNull();

      const firstLines = await readRecordingLines(memory, prefix);
      const reusedLines = await readRecordingLines(
        memory,
        recordingPrefix(owner.id, openSpa[0]?.id ?? ""),
      );
      expect(
        firstLines.some((line) => line.includes('"LapLastLapTime":91')),
      ).toBe(true);
      expect(
        firstLines.some((line) => line.includes('"LapLastLapTime":92')),
      ).toBe(false);
      expect(
        firstLines.some((line) => line.includes('"LapLastLapTime":93')),
      ).toBe(false);
      expect(
        reusedLines.some((line) => line.includes('"LapLastLapTime":92')),
      ).toBe(true);
      expect(
        reusedLines.some((line) => line.includes('"LapLastLapTime":93')),
      ).toBe(true);
    } finally {
      flushGate.open();
      proto.recordingAfterPendingSplit = original;
    }
  }, 15_000);

  it("does not remap a reconnect from a stale open-row lookup after the finish marker is gone", async () => {
    const owner = await createUser(database.db, "clerk_stale_open_lookup");
    const device = await createRelayDevice(database.db, owner.id, "rig");
    const first = await createSession(database.db, {
      ownerUserId: owner.id,
      relayDeviceId: device.id,
      trackName: "unknown",
      carName: "unknown",
      sessionType: "unknown",
      startedAt: new Date("2026-06-01T12:00:00.000Z"),
      recordingObjectKey: null,
    });
    const heldLookup = holdSelect(database.db, 3);
    const store = new MemoryObjectStore();
    const recorder = new SessionRecorder(
      heldLookup.db,
      store,
      silentLog,
      1024 * 1024,
    );
    const spa = infoMessage(first.id, 0, 1);
    recorder.accept(ingested(owner.id, device.id, spa));
    recorder.accept(
      ingested(owner.id, device.id, rawFrame(first.id, 1, 1, 91)),
    );
    await recorder.settled();

    const reconnect = await createSession(database.db, {
      ownerUserId: owner.id,
      relayDeviceId: device.id,
      trackName: "unknown",
      carName: "unknown",
      sessionType: "unknown",
      startedAt: new Date("2026-06-01T13:00:00.000Z"),
      recordingObjectKey: null,
    });
    try {
      heldLookup.arm();
      recorder.accept(
        ingested(owner.id, device.id, rawFrame(reconnect.id, 0, 1, 92)),
      );
      recorder.accept(
        ingested(owner.id, device.id, infoMessage(reconnect.id, 1, 1)),
      );
      await heldLookup.held;
      recorder.accept(
        ingested(owner.id, device.id, infoMessage(first.id, 2, 2)),
      );
      for (let step = 0; step < 1000; step += 1) {
        const rows = await listSessionsForOwner(database.db, owner.id);
        if (rows.find((row) => row.id === first.id)?.endedAt !== null) {
          break;
        }
        await new Promise((resolve) => {
          setImmediate(resolve);
        });
        if (step === 999) {
          throw new Error("key change did not end the reused recording");
        }
      }
      for (let step = 0; step < 20; step += 1) {
        await new Promise((resolve) => {
          setImmediate(resolve);
        });
      }
      heldLookup.release();
      await recorder.settled();
      recorder.accept(
        ingested(owner.id, device.id, rawFrame(reconnect.id, 2, 2, 93)),
      );
      await recorder.settled();
      await recorder.flushAll();

      const rows = await listSessionsForOwner(database.db, owner.id);
      const openSpa = rows.filter(
        (row) =>
          row.endedAt === null &&
          row.iracingSessionKey === iracingSessionKey(sessionPayload(spa)),
      );
      expect(rows.find((row) => row.id === first.id)?.endedAt).not.toBeNull();
      expect(openSpa).toHaveLength(1);
      expect(openSpa[0]?.id).not.toBe(first.id);
      expect(recorder.socketCount()).toBe(2);

      const firstLines = await readRecordingLines(
        store,
        recordingPrefix(owner.id, first.id),
      );
      const reusedLines = await readRecordingLines(
        store,
        recordingPrefix(owner.id, openSpa[0]?.id ?? ""),
      );
      expect(
        firstLines.some((line) => line.includes('"LapLastLapTime":91')),
      ).toBe(true);
      expect(
        firstLines.some((line) => line.includes('"LapLastLapTime":92')),
      ).toBe(false);
      expect(
        firstLines.some((line) => line.includes('"LapLastLapTime":93')),
      ).toBe(false);
      expect(
        reusedLines.some((line) => line.includes('"LapLastLapTime":92')),
      ).toBe(true);
      expect(
        reusedLines.some((line) => line.includes('"LapLastLapTime":93')),
      ).toBe(true);
    } finally {
      heldLookup.release();
    }
  }, 15_000);

  it("ends a shared recording only after the last key-changing socket departs", async () => {
    const { owner, device, session, other } = await sharedRecording(
      "clerk_shared_key_depart",
    );
    const store = new MemoryObjectStore();
    const recorder = new SessionRecorder(
      database.db,
      store,
      silentLog,
      1024 * 1024,
    );
    recorder.accept(
      ingested(owner.id, device.id, infoMessage(session.id, 0, 4)),
    );
    await recorder.settled();
    recorder.accept(ingested(owner.id, device.id, infoMessage(other.id, 0, 4)));
    await recorder.settled();
    recorder.accept(
      ingested(owner.id, device.id, rawFrame(session.id, 1, 1, 91)),
    );
    recorder.accept(
      ingested(owner.id, device.id, rawFrame(other.id, 1, 1, 92)),
    );
    await recorder.settled();

    recorder.accept(
      ingested(owner.id, device.id, infoMessage(session.id, 2, 1)),
    );
    await recorder.settled();
    const mid = await listSessionsForOwner(database.db, owner.id);
    expect(mid.find((row) => row.id === session.id)?.endedAt).toBeNull();
    recorder.accept(
      ingested(owner.id, device.id, rawFrame(other.id, 2, 2, 94)),
    );
    recorder.accept(
      ingested(owner.id, device.id, rawFrame(session.id, 3, 1, 93)),
    );
    await recorder.settled();
    await recorder.flushAll();
    const stillShared = await readRecordingLines(
      store,
      recordingPrefix(owner.id, session.id),
    );
    expect(
      stillShared.some((line) => line.includes('"LapLastLapTime":94')),
    ).toBe(true);
    expect(
      stillShared.some((line) => line.includes('"LapLastLapTime":93')),
    ).toBe(false);

    recorder.accept(ingested(owner.id, device.id, infoMessage(other.id, 3, 1)));
    await recorder.settled();
    recorder.accept(
      ingested(owner.id, device.id, rawFrame(other.id, 4, 1, 95)),
    );
    await recorder.settled();
    await recorder.flushAll();

    const rows = await listSessionsForOwner(database.db, owner.id);
    expect(rows.find((row) => row.id === session.id)?.endedAt).not.toBeNull();
    const open = rows.filter((row) => row.endedAt === null);
    expect(open.length).toBeGreaterThan(0);
    expect(
      open.every(
        (row) =>
          row.iracingSessionKey ===
          iracingSessionKey(sessionPayload(infoMessage(session.id, 0, 1))),
      ),
    ).toBe(true);

    const sharedLines = await readRecordingLines(
      store,
      recordingPrefix(owner.id, session.id),
    );
    expect(
      sharedLines.some((line) => line.includes('"LapLastLapTime":91')),
    ).toBe(true);
    expect(
      sharedLines.some((line) => line.includes('"LapLastLapTime":92')),
    ).toBe(true);
    expect(
      sharedLines.some((line) => line.includes('"LapLastLapTime":94')),
    ).toBe(true);
    expect(
      sharedLines.some((line) => line.includes('"LapLastLapTime":93')),
    ).toBe(false);
    expect(
      sharedLines.some((line) => line.includes('"LapLastLapTime":95')),
    ).toBe(false);

    const moved = await Promise.all(
      open.map((row) =>
        readRecordingLines(store, recordingPrefix(owner.id, row.id)),
      ),
    );
    const movedText = moved.flat().join("\n");
    expect(movedText.includes('"LapLastLapTime":93')).toBe(true);
    expect(movedText.includes('"LapLastLapTime":95')).toBe(true);
  });

  it("finishes the split recording a key change leaves after the other socket disconnects", async () => {
    const { owner, device, session, other } = await sharedRecording(
      "clerk_split_then_key",
    );
    const store = new MemoryObjectStore();
    const recorder = new SessionRecorder(
      database.db,
      store,
      silentLog,
      1024 * 1024,
    );
    recorder.accept(
      ingested(owner.id, device.id, infoMessage(session.id, 0, 4)),
    );
    await recorder.settled();
    recorder.accept(ingested(owner.id, device.id, infoMessage(other.id, 0, 4)));
    for (const [seq, lap, time] of [
      [1, 1, -1],
      [2, 2, 92],
      [3, 3, 93],
      [4, 4, 94],
      [5, 5, 95],
    ] as const) {
      recorder.accept(
        ingested(owner.id, device.id, rawFrame(session.id, seq, lap, time)),
      );
    }
    await recorder.settled();

    const proto = SessionRecorder.prototype as unknown as {
      recordingAfterPendingSplit: (
        message: IngestedMessage,
        key: string,
        recordingId: string,
      ) => Promise<string>;
    };
    const original = proto.recordingAfterPendingSplit;
    const held = latch();
    const gate = latch();
    let armed = true;
    proto.recordingAfterPendingSplit = async function (
      message,
      key,
      recordingId,
    ) {
      if (armed && message.sessionId === session.id) {
        armed = false;
        held.open();
        await gate.wait;
      }
      return original.call(this, message, key, recordingId);
    };
    try {
      const moved = infoMessage(session.id, 6, 1);
      recorder.accept(ingested(owner.id, device.id, moved));
      await held.wait;
      recorder.accept(
        ingested(owner.id, device.id, rawFrame(other.id, 1, 1, -1)),
      );
      for (let step = 0; step < 1000; step += 1) {
        const rows = await listSessionsForOwner(database.db, owner.id);
        if (rows.find((row) => row.id === session.id)?.endedAt !== null) {
          break;
        }
        await new Promise((resolve) => {
          setImmediate(resolve);
        });
        if (step === 999) {
          throw new Error("shared recording did not end for the split");
        }
      }
      recorder.release(owner.id, other.id);
      for (let step = 0; step < 20; step += 1) {
        await new Promise((resolve) => {
          setImmediate(resolve);
        });
      }

      gate.open();
      await recorder.settled();
      recorder.accept(
        ingested(owner.id, device.id, rawFrame(session.id, 7, 1, 81)),
      );
      await recorder.settled();
      await recorder.flushAll();

      const rows = await listSessionsForOwner(database.db, owner.id);
      const split = rows.find(
        (row) =>
          row.id !== session.id &&
          row.iracingSessionKey ===
            iracingSessionKey(sessionPayload(infoMessage(session.id, 0, 4))),
      );
      expect(split?.endedAt).not.toBeNull();
      const open = rows.filter((row) => row.endedAt === null);
      expect(open).toHaveLength(1);
      expect(open[0]?.iracingSessionKey).toBe(
        iracingSessionKey(sessionPayload(moved)),
      );
      const movedLines = await readRecordingLines(
        store,
        recordingPrefix(owner.id, open[0]?.id ?? ""),
      );
      expect(
        movedLines.some((line) => line.includes('"LapLastLapTime":81')),
      ).toBe(true);
      recorder.release(owner.id, session.id);
      await recorder.settled();
      expect(recorder.bufferCount()).toBe(0);
    } finally {
      gate.open();
      proto.recordingAfterPendingSplit = original;
    }
  }, 15_000);

  it("ends a shared recording when both sockets change key together", async () => {
    const { owner, device, session, other } = await sharedRecording(
      "clerk_shared_key_together",
    );
    const store = new MemoryObjectStore();
    const recorder = new SessionRecorder(
      database.db,
      store,
      silentLog,
      1024 * 1024,
    );
    recorder.accept(
      ingested(owner.id, device.id, infoMessage(session.id, 0, 4)),
    );
    await recorder.settled();
    recorder.accept(ingested(owner.id, device.id, infoMessage(other.id, 0, 4)));
    await recorder.settled();
    recorder.accept(
      ingested(owner.id, device.id, rawFrame(session.id, 1, 1, 91)),
    );
    recorder.accept(
      ingested(owner.id, device.id, rawFrame(other.id, 1, 1, 92)),
    );
    await recorder.settled();

    const proto = SessionRecorder.prototype as unknown as {
      recordingAfterPendingSplit: (
        message: IngestedMessage,
        key: string,
        recordingId: string,
      ) => Promise<string>;
    };
    const original = proto.recordingAfterPendingSplit;
    const bothHeld = latch();
    const gate = latch();
    let waiting = 0;
    proto.recordingAfterPendingSplit = async function (
      message,
      key,
      recordingId,
    ) {
      if (message.sessionId === session.id || message.sessionId === other.id) {
        waiting += 1;
        if (waiting === 2) {
          bothHeld.open();
        }
        await gate.wait;
      }
      return original.call(this, message, key, recordingId);
    };
    try {
      recorder.accept(
        ingested(owner.id, device.id, infoMessage(session.id, 2, 1)),
      );
      recorder.accept(
        ingested(owner.id, device.id, infoMessage(other.id, 2, 1)),
      );
      await bothHeld.wait;
      const mid = await listSessionsForOwner(database.db, owner.id);
      expect(mid.find((row) => row.id === session.id)?.endedAt).toBeNull();
      gate.open();
      await recorder.settled();
      recorder.accept(
        ingested(owner.id, device.id, rawFrame(session.id, 3, 1, 93)),
      );
      recorder.accept(
        ingested(owner.id, device.id, rawFrame(other.id, 3, 1, 94)),
      );
      await recorder.settled();
      await recorder.flushAll();

      const rows = await listSessionsForOwner(database.db, owner.id);
      expect(rows.find((row) => row.id === session.id)?.endedAt).not.toBeNull();
      const open = rows.filter((row) => row.endedAt === null);
      expect(open.length).toBeGreaterThan(0);
      const sharedLines = await readRecordingLines(
        store,
        recordingPrefix(owner.id, session.id),
      );
      expect(
        sharedLines.some((line) => line.includes('"LapLastLapTime":91')),
      ).toBe(true);
      expect(
        sharedLines.some((line) => line.includes('"LapLastLapTime":92')),
      ).toBe(true);
      expect(
        sharedLines.some((line) => line.includes('"LapLastLapTime":93')),
      ).toBe(false);
      expect(
        sharedLines.some((line) => line.includes('"LapLastLapTime":94')),
      ).toBe(false);

      const moved = await Promise.all(
        open.map((row) =>
          readRecordingLines(store, recordingPrefix(owner.id, row.id)),
        ),
      );
      const movedText = moved.flat().join("\n");
      expect(movedText.includes('"LapLastLapTime":93')).toBe(true);
      expect(movedText.includes('"LapLastLapTime":94')).toBe(true);
    } finally {
      gate.open();
      proto.recordingAfterPendingSplit = original;
    }
  }, 15_000);

  it("keeps the first endedAt when a stale departure read resumes after the other socket finished", async () => {
    const { owner, device, session, other } = await sharedRecording(
      "clerk_stale_departure_read",
    );
    const heldLookup = holdSelect(database.db, 5);
    const store = new MemoryObjectStore();
    let tick = 0;
    const recorder = new SessionRecorder(
      heldLookup.db,
      store,
      silentLog,
      1024 * 1024,
      undefined,
      () => new Date(Date.UTC(2026, 5, 1, 12, 0, tick++)),
    );
    recorder.accept(
      ingested(owner.id, device.id, infoMessage(session.id, 0, 4)),
    );
    await recorder.settled();
    recorder.accept(ingested(owner.id, device.id, infoMessage(other.id, 0, 4)));
    await recorder.settled();
    recorder.accept(
      ingested(owner.id, device.id, rawFrame(session.id, 1, 1, 91)),
    );
    recorder.accept(
      ingested(owner.id, device.id, rawFrame(other.id, 1, 1, 92)),
    );
    await recorder.settled();

    const proto = SessionRecorder.prototype as unknown as {
      finish: (
        ownerUserId: string,
        sessionId: string,
        exceptWork?: Promise<void>,
      ) => Promise<void>;
    };
    const originalFinish = proto.finish;
    let sharedFinishes = 0;
    proto.finish = async function (
      this: SessionRecorder,
      ownerUserId: string,
      sessionId: string,
      exceptWork?: Promise<void>,
    ) {
      if (sessionId === session.id) {
        sharedFinishes += 1;
      }
      return originalFinish.call(this, ownerUserId, sessionId, exceptWork);
    };

    try {
      heldLookup.arm();
      recorder.accept(
        ingested(owner.id, device.id, infoMessage(session.id, 2, 1)),
      );
      await heldLookup.held;
      recorder.accept(
        ingested(owner.id, device.id, infoMessage(other.id, 2, 1)),
      );
      let firstEndedAt: Date | null = null;
      for (let step = 0; step < 1000; step += 1) {
        const rows = await listSessionsForOwner(database.db, owner.id);
        const endedAt = rows.find((row) => row.id === session.id)?.endedAt;
        if (endedAt !== null && endedAt !== undefined) {
          firstEndedAt = endedAt;
          break;
        }
        await new Promise((resolve) => {
          setImmediate(resolve);
        });
        if (step === 999) {
          throw new Error(
            "the other socket did not finish the shared recording",
          );
        }
      }
      // The held departure read still needs the bumped epoch after the
      // finish marker is gone. Pruning it now would make that read look
      // current again.
      expect(recordingEpochSize(recorder)).toBeGreaterThan(0);
      heldLookup.release();
      await recorder.settled();
      await recorder.flushAll();

      const rows = await listSessionsForOwner(database.db, owner.id);
      expect(
        rows.find((row) => row.id === session.id)?.endedAt?.getTime(),
      ).toBe(firstEndedAt?.getTime());
      // The DB `ended_at IS NULL` guard keeps the first timestamp even if the
      // stale read calls finish again. The epoch recheck must skip that call.
      expect(sharedFinishes).toBe(1);
      const open = rows.filter((row) => row.endedAt === null);
      expect(open.length).toBeGreaterThan(0);
    } finally {
      proto.finish = originalFinish;
      heldLookup.release();
    }
  }, 15_000);

  it("does not keep recordingEpoch entries after finished recordings are idle", async () => {
    const owner = await createUser(database.db, "clerk_epoch_prune");
    const device = await createRelayDevice(database.db, owner.id, "rig");
    const session = await createSession(database.db, {
      ownerUserId: owner.id,
      relayDeviceId: device.id,
      trackName: "unknown",
      carName: "unknown",
      sessionType: "unknown",
      startedAt: new Date("2026-06-01T12:00:00.000Z"),
      recordingObjectKey: null,
    });
    const store = new MemoryObjectStore();
    const recorder = new SessionRecorder(database.db, store, silentLog);
    const finished = 12;
    recorder.accept(
      ingested(owner.id, device.id, infoMessage(session.id, 0, 1)),
    );
    await recorder.settled();
    for (let trackId = 2; trackId <= finished + 1; trackId += 1) {
      recorder.accept(
        ingested(
          owner.id,
          device.id,
          infoMessage(session.id, trackId - 1, trackId),
        ),
      );
      await recorder.settled();
    }

    const rows = await listSessionsForOwner(database.db, owner.id);
    expect(rows.filter((row) => row.endedAt !== null)).toHaveLength(finished);
    expect(rows.filter((row) => row.endedAt === null)).toHaveLength(1);
    expect(recordingEpochSize(recorder)).toBe(0);
  });

  it("does not keep recordingEpoch entries after repeated lap-restart splits", async () => {
    const { owner, device, session } = await recordingFor(
      "clerk_epoch_prune_split",
    );
    const store = new MemoryObjectStore();
    const recorder = new SessionRecorder(database.db, store, silentLog);
    const restarts = 6;
    let seq = 0;
    const driveStint = async () => {
      for (const lap of [1, 2, 3, 4, 5]) {
        seq += 1;
        recorder.accept(
          ingested(
            owner.id,
            device.id,
            rawFrame(session.id, seq, lap, 90 + lap),
          ),
        );
      }
      await recorder.settled();
      seq += 1;
      recorder.accept(
        ingested(owner.id, device.id, infoMessage(session.id, seq, 1)),
      );
      await recorder.settled();
    };
    recorder.accept(
      ingested(owner.id, device.id, infoMessage(session.id, seq, 1)),
    );
    await recorder.settled();
    await driveStint();
    for (let restart = 0; restart < restarts; restart += 1) {
      await driveStint();
    }
    await recorder.flushAll();

    const rows = await listSessionsForOwner(database.db, owner.id);
    expect(rows.filter((row) => row.endedAt !== null)).toHaveLength(restarts);
    expect(rows.filter((row) => row.endedAt === null)).toHaveLength(1);
    expect(recordingEpochSize(recorder)).toBe(0);
    expect(recordingEpochHoldSize(recorder)).toBe(0);
  });

  it("keeps ingest going when object storage fails", async () => {
    const owner = await createUser(database.db, "clerk_fail");
    const device = await createRelayDevice(database.db, owner.id, "rig");
    const session = await createSession(database.db, {
      ownerUserId: owner.id,
      relayDeviceId: device.id,
      trackName: "unknown",
      carName: "unknown",
      sessionType: "unknown",
      startedAt: new Date("2026-06-01T12:00:00.000Z"),
      recordingObjectKey: null,
    });
    const store = new MemoryObjectStore();
    store.put = () => Promise.reject(new Error("disk full"));
    const errors: unknown[] = [];
    const recorder = new SessionRecorder(
      database.db,
      store,
      {
        error(payload: unknown) {
          errors.push(payload);
        },
      } as unknown as FastifyBaseLogger,
      1,
    );
    recorder.accept(
      ingested(owner.id, device.id, infoMessage(session.id, 0, 9)),
    );
    await expect(recorder.settled()).resolves.toBeUndefined();
    expect(errors.length).toBeGreaterThan(0);
  });

  it("drops finished recordings older than the configured retention", async () => {
    const owner = await createUser(database.db, "clerk_retain");
    const device = await createRelayDevice(database.db, owner.id, "rig");
    const session = await createSession(database.db, {
      ownerUserId: owner.id,
      relayDeviceId: device.id,
      trackName: "Spa",
      carName: "GT3",
      sessionType: "race",
      startedAt: new Date("2020-01-01T00:00:00.000Z"),
      recordingObjectKey: recordingPrefix(owner.id, "old"),
    });
    await endOwnedSession(
      database.db,
      owner.id,
      session.id,
      new Date("2020-01-02T00:00:00.000Z"),
    );
    const store = new MemoryObjectStore();
    const key = `${recordingPrefix(owner.id, "old")}chunks/000000.ndjson.gz`;
    await store.put(key, new Uint8Array([1]), "application/gzip");
    const removed = await applyRetention(
      database.db,
      store,
      30,
      new Date("2026-06-01T00:00:00.000Z"),
    );
    expect(removed).toBe(1);
    expect(await store.get(key)).toBeNull();
  });

  it("does not serve another user's frames", async () => {
    const alice = await createUser(database.db, "clerk_frames_alice");
    const bob = await createUser(database.db, "clerk_frames_bob");
    const device = await createRelayDevice(database.db, alice.id, "rig");
    const session = await createSession(database.db, {
      ownerUserId: alice.id,
      relayDeviceId: device.id,
      trackName: "Spa",
      carName: "GT3",
      sessionType: "race",
      startedAt: new Date("2026-06-01T12:00:00.000Z"),
      recordingObjectKey: null,
    });
    const store = new MemoryObjectStore();
    const recorder = new SessionRecorder(database.db, store, silentLog, 32);
    await recorder.accept(
      ingested(alice.id, device.id, infoMessage(session.id, 0, 4)),
    );
    await recorder.settled();
    await recorder.flush(alice.id, session.id);
    const app = await buildServer(
      loadConfig({ NODE_ENV: "test", DATABASE_URL: database.databaseUrl }),
      {
        database: database.db,
        verifier,
        objectStore: store,
      },
    );
    const denied = await app.inject({
      method: "GET",
      url: `/api/sessions/${session.id}/frames`,
      headers: { authorization: "Bearer user.clerk_frames_bob" },
    });
    expect(denied.statusCode).toBe(404);
    expect(JSON.stringify(denied.json())).not.toContain("Secret Name");
    const allowed = await app.inject({
      method: "GET",
      url: `/api/sessions/${session.id}/frames?every=1&limit=10`,
      headers: { authorization: "Bearer user.clerk_frames_alice" },
    });
    expect(allowed.statusCode).toBe(200);
    expect(allowed.json().frames.length).toBeGreaterThan(0);
    await app.close();
    expect(bob.id).not.toBe(alice.id);
  });

  it("checks neighbourFrames and serves a lap with its neighbours", async () => {
    const owner = await createUser(database.db, "clerk_frames_neighbours");
    const device = await createRelayDevice(database.db, owner.id, "rig");
    const session = await createSession(database.db, {
      ownerUserId: owner.id,
      relayDeviceId: device.id,
      trackName: "Spa",
      carName: "GT3",
      sessionType: "race",
      startedAt: new Date("2026-06-01T12:00:00.000Z"),
      recordingObjectKey: null,
    });
    const store = new MemoryObjectStore();
    const recorder = new SessionRecorder(database.db, store, silentLog, 32);
    await recorder.accept(
      ingested(owner.id, device.id, infoMessage(session.id, 0, 4)),
    );
    for (let seq = 1; seq <= 9; seq += 1) {
      const lap = Math.ceil(seq / 3);
      await recorder.accept(
        ingested(owner.id, device.id, rawFrame(session.id, seq, lap, 90)),
      );
    }
    await recorder.settled();
    await recorder.flush(owner.id, session.id);
    const app = await buildServer(
      loadConfig({ NODE_ENV: "test", DATABASE_URL: database.databaseUrl }),
      { database: database.db, verifier, objectStore: store },
    );
    const headers = { authorization: "Bearer user.clerk_frames_neighbours" };
    for (const bad of ["201", "-1", "1.5", "many"]) {
      const refused = await app.inject({
        method: "GET",
        url: `/api/sessions/${session.id}/frames?fromLap=2&toLap=2&neighbourFrames=${bad}`,
        headers,
      });
      expect(refused.statusCode).toBe(400);
    }
    const page = await app.inject({
      method: "GET",
      url: `/api/sessions/${session.id}/frames?fromLap=2&toLap=2&neighbourFrames=1`,
      headers,
    });
    expect(page.statusCode).toBe(200);
    const laps = (
      page.json() as { frames: Array<{ payload: { Lap: number } }> }
    ).frames.map((frame) => frame.payload.Lap);
    expect(laps).toEqual([1, 2, 2, 2, 3]);
    await app.close();
  });

  it("answers 400 to a frames cursor it cannot read", async () => {
    const owner = await createUser(database.db, "clerk_frames_cursor");
    const device = await createRelayDevice(database.db, owner.id, "rig");
    const session = await createSession(database.db, {
      ownerUserId: owner.id,
      relayDeviceId: device.id,
      trackName: "Spa",
      carName: "GT3",
      sessionType: "race",
      startedAt: new Date("2026-06-01T12:00:00.000Z"),
      recordingObjectKey: null,
    });
    const store = new MemoryObjectStore();
    const recorder = new SessionRecorder(database.db, store, silentLog, 32);
    await recorder.accept(
      ingested(owner.id, device.id, infoMessage(session.id, 0, 4)),
    );
    for (let seq = 1; seq <= 4; seq += 1) {
      await recorder.accept(
        ingested(owner.id, device.id, rawFrame(session.id, seq, 1, -1)),
      );
    }
    await recorder.settled();
    await recorder.flush(owner.id, session.id);
    const app = await buildServer(
      loadConfig({ NODE_ENV: "test", DATABASE_URL: database.databaseUrl }),
      { database: database.db, verifier, objectStore: store },
    );
    const headers = { authorization: "Bearer user.clerk_frames_cursor" };
    const first = await app.inject({
      method: "GET",
      url: `/api/sessions/${session.id}/frames?limit=1`,
      headers,
    });
    expect(first.statusCode).toBe(200);
    const cursor = (first.json() as { nextCursor: string | null }).nextCursor;
    expect(cursor).not.toBeNull();
    const next = await app.inject({
      method: "GET",
      url: `/api/sessions/${session.id}/frames?limit=1&cursor=${cursor}`,
      headers,
    });
    expect(next.statusCode).toBe(200);
    for (const bad of [
      "not-a-cursor",
      Buffer.from("../secrets:1", "utf8").toString("base64url"),
      "99:0",
    ]) {
      const refused = await app.inject({
        method: "GET",
        url: `/api/sessions/${session.id}/frames?cursor=${encodeURIComponent(bad)}`,
        headers,
      });
      expect(refused.statusCode).toBe(400);
      expect(refused.json()).toMatchObject({ error: "invalid_cursor" });
      expect(typeof refused.json().requestId).toBe("string");
    }
    await app.close();
  });

  it("writes no lap row for the lap before a recording that starts mid-session", async () => {
    const owner = await createUser(database.db, "clerk_mid_session");
    const device = await createRelayDevice(database.db, owner.id, "rig");
    const session = await createSession(database.db, {
      ownerUserId: owner.id,
      relayDeviceId: device.id,
      trackName: "Spa",
      carName: "GT3",
      sessionType: "race",
      startedAt: new Date("2026-06-01T12:00:00.000Z"),
      recordingObjectKey: null,
    });
    const store = new MemoryObjectStore();
    const errors: unknown[] = [];
    const log = {
      error(payload: unknown) {
        errors.push(payload);
      },
      info() {},
      warn() {},
    } as unknown as FastifyBaseLogger;
    const recorder = new SessionRecorder(database.db, store, log, 32);
    await recorder.accept(
      ingested(owner.id, device.id, infoMessage(session.id, 0, 4)),
    );
    // The relay connects during lap 5. Its frames already carry lap 4's time.
    let seq = 1;
    for (const [lap, lastLap] of [
      [5, 88.1],
      [5, 88.1],
      [6, 87.2],
      [5, 88.1],
      [6, 87.2],
      [7, 86.3],
    ] as const) {
      await recorder.accept(
        ingested(owner.id, device.id, rawFrame(session.id, seq, lap, lastLap)),
      );
      seq += 1;
    }
    await recorder.settled();
    const laps = await listLapsForOwner(database.db, owner.id, session.id);
    expect(
      laps
        .map((lap) => [lap.lapNumber, lap.lapTimeSeconds])
        .sort((a, b) => (a[0] ?? 0) - (b[0] ?? 0)),
    ).toEqual([
      [6, 87.2],
      [7, 86.3],
    ]);

    // The relay drops and comes back on the same iRacing session. The new
    // buffer starts from the chunks' lap index, so lap 7 is not written again
    // and lap 8 is.
    recorder.release(owner.id, session.id);
    await recorder.settled();
    const prefix = recordingPrefix(owner.id, session.id);
    const chunks = await store.list(`${prefix}chunks/`);
    const index = await store.list(`${prefix}chunk-laps/`);
    expect(index).toHaveLength(chunks.length);
    const again = new SessionRecorder(database.db, store, log, 32);
    await again.accept(
      ingested(owner.id, device.id, infoMessage(session.id, seq, 4)),
    );
    for (const [lap, lastLap] of [
      [7, 86.3],
      [8, 85.4],
    ] as const) {
      seq += 1;
      await again.accept(
        ingested(owner.id, device.id, rawFrame(session.id, seq, lap, lastLap)),
      );
    }
    await again.settled();
    const after = await listLapsForOwner(database.db, owner.id, session.id);
    expect(after.map((lap) => lap.lapNumber).sort()).toEqual([6, 7, 8]);
    expect(errors).toEqual([]);
  });

  /**
   * One relay connection on a fresh recorder. Each step is `[Lap,
   * LapLastLapTime]`. The socket is released afterwards, which flushes the
   * open chunk, so the next call reopens the buffer from the store.
   */
  async function connectAndDrive(
    store: MemoryObjectStore,
    ownerId: string,
    deviceId: string,
    sessionId: string,
    seq: number,
    steps: ReadonlyArray<readonly [number, number]>,
    log: FastifyBaseLogger = silentLog,
  ): Promise<number> {
    const recorder = new SessionRecorder(database.db, store, log, 1024 * 1024);
    await recorder.accept(
      ingested(ownerId, deviceId, infoMessage(sessionId, seq, 4)),
    );
    let next = seq;
    for (const [lap, time] of steps) {
      next += 1;
      await recorder.accept(
        ingested(ownerId, deviceId, rawFrame(sessionId, next, lap, time)),
      );
    }
    recorder.release(ownerId, sessionId);
    await recorder.settled();
    return next + 1;
  }

  async function lapRowsOf(
    ownerId: string,
    sessionId: string,
  ): Promise<Array<[number, number]>> {
    const laps = await listLapsForOwner(database.db, ownerId, sessionId);
    return laps
      .map((lap): [number, number] => [lap.lapNumber, lap.lapTimeSeconds])
      .sort((a, b) => a[0] - b[0]);
  }

  async function recordingFor(name: string) {
    const owner = await createUser(database.db, name);
    const device = await createRelayDevice(database.db, owner.id, "rig");
    const session = await createSession(database.db, {
      ownerUserId: owner.id,
      relayDeviceId: device.id,
      trackName: "Spa",
      carName: "GT3",
      sessionType: "race",
      startedAt: new Date("2026-06-01T12:00:00.000Z"),
      recordingObjectKey: null,
    });
    return { owner, device, session };
  }

  it("writes no row for a lap the relay missed while it was away", async () => {
    const { owner, device, session } = await recordingFor("clerk_skip_lap");
    const store = new MemoryObjectStore();
    let seq = await connectAndDrive(store, owner.id, device.id, session.id, 0, [
      [4, 90.1],
      [5, 89.4],
    ]);
    expect(await lapRowsOf(owner.id, session.id)).toEqual([[5, 89.4]]);
    // Laps 6 and 7 go by with no relay. The first resumed frame already
    // carries lap 7's time, but the recording has no lap 7 frames.
    seq = await connectAndDrive(store, owner.id, device.id, session.id, seq, [
      [8, 87.7],
      [8, 87.7],
      [9, 86.9],
    ]);
    expect(await lapRowsOf(owner.id, session.id)).toEqual([
      [5, 89.4],
      [9, 86.9],
    ]);
  });

  it("writes a lap row whose time comes in after a flush and a reopen", async () => {
    const { owner, device, session } = await recordingFor("clerk_late_time");
    const store = new MemoryObjectStore();
    // Lap turns 6 but iRacing has not filled in lap 5's time yet. The relay
    // drops right there, so the flushed chunk already holds a lap 6 frame.
    let seq = await connectAndDrive(store, owner.id, device.id, session.id, 0, [
      [5, 90.1],
      [6, 0],
    ]);
    expect(await lapRowsOf(owner.id, session.id)).toEqual([]);
    seq = await connectAndDrive(store, owner.id, device.id, session.id, seq, [
      [6, 0],
      [6, 88.2],
      [7, 87.5],
    ]);
    expect(await lapRowsOf(owner.id, session.id)).toEqual([
      [6, 88.2],
      [7, 87.5],
    ]);
  });

  it("writes a lap row once when a chunk has no lap index", async () => {
    const { owner, device, session } = await recordingFor("clerk_no_index");
    const store = new MemoryObjectStore();
    const errors: unknown[] = [];
    const log = {
      error(payload: unknown) {
        errors.push(payload);
      },
      info() {},
      warn() {},
    } as unknown as FastifyBaseLogger;
    let seq = await connectAndDrive(
      store,
      owner.id,
      device.id,
      session.id,
      0,
      [
        [5, 90.1],
        [6, 88.2],
      ],
      log,
    );
    // The index object never made it, so the reopened buffer cannot tell
    // which laps the chunk holds.
    const prefix = recordingPrefix(owner.id, session.id);
    for (const key of await store.list(`${prefix}chunk-laps/`)) {
      await store.delete(key);
    }
    seq = await connectAndDrive(
      store,
      owner.id,
      device.id,
      session.id,
      seq,
      [
        [6, 88.2],
        [7, 87.5],
      ],
      log,
    );
    expect(await lapRowsOf(owner.id, session.id)).toEqual([
      [6, 88.2],
      [7, 87.5],
    ]);
    expect(errors).toEqual([]);
  });

  it("writes no row for a missed lap after chunks without a lap index", async () => {
    const { owner, device, session } = await recordingFor("clerk_old_chunks");
    const store = new MemoryObjectStore();
    let seq = await connectAndDrive(store, owner.id, device.id, session.id, 0, [
      [5, 90.1],
      [6, 88.2],
    ]);
    // These chunks were written before the lap index existed.
    const prefix = recordingPrefix(owner.id, session.id);
    for (const key of await store.list(`${prefix}chunk-laps/`)) {
      await store.delete(key);
    }
    seq = await connectAndDrive(store, owner.id, device.id, session.id, seq, [
      [6, 88.2],
      [7, 87.5],
    ]);
    // Lap 8 goes by with no relay. Lap 9's first frame carries lap 8's time.
    seq = await connectAndDrive(store, owner.id, device.id, session.id, seq, [
      [9, 86.4],
      [9, 86.4],
      [10, 85.1],
    ]);
    expect(await lapRowsOf(owner.id, session.id)).toEqual([
      [6, 88.2],
      [7, 87.5],
      [10, 85.1],
    ]);
  });

  it("indexes a chunk from the lines it uploaded when closeOpen runs during the upload", async () => {
    const { owner, device, session } = await recordingFor("clerk_index_race");
    const memory = new MemoryObjectStore();
    const prefix = recordingPrefix(owner.id, session.id);
    let chunkPuts = 0;
    let entered: () => void = () => {};
    const uploadStarted = new Promise<void>((resolve) => {
      entered = resolve;
    });
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    // The second chunk upload (the lap 3 frame) hangs until released. The
    // first is session.info alone, written as soon as it lands.
    const store: ObjectStore = {
      get: (key) => memory.get(key),
      delete: (key) => memory.delete(key),
      list: (keyPrefix) => memory.list(keyPrefix),
      async put(key, body, contentType) {
        if (key.startsWith(`${prefix}chunks/`)) {
          chunkPuts += 1;
          if (chunkPuts === 2) {
            entered();
            await gate;
          }
        }
        await memory.put(key, body, contentType);
      },
    };
    const recorder = new SessionRecorder(database.db, store, silentLog, 32);
    recorder.accept(
      ingested(owner.id, device.id, infoMessage(session.id, 0, 4)),
    );
    recorder.accept(
      ingested(owner.id, device.id, rawFrame(session.id, 1, 3, 90.1)),
    );
    await uploadStarted;
    // closeOpen runs outside the per-session queue, so it flushes the same
    // buffer while the queue's upload is still in flight.
    const closing = recorder.closeOpen(owner.id, session.id);
    await new Promise((resolve) => setTimeout(resolve, 20));
    release();
    await closing;
    await recorder.settled();

    const chunks = sortChunkKeys(await memory.list(`${prefix}chunks/`));
    expect(chunks).toHaveLength(2);
    const second = chunks[1]?.slice(chunks[1].lastIndexOf("/") + 1);
    expect(
      (await memory.list(`${prefix}chunk-laps/`)).filter((key) =>
        key.includes(`/${second}/`),
      ),
    ).toEqual([`${prefix}chunk-laps/${second}/3x1`]);
    const page = await pageFrames(memory, prefix, {
      fromLap: 3,
      toLap: 3,
      every: 1,
      limit: 100,
      cursor: null,
    });
    expect(page.frames).toHaveLength(1);
  });

  it("keeps frames a second relay socket adds while a chunk uploads", async () => {
    const { owner, device, session } = await recordingFor("clerk_two_sockets");
    // A second relay session joins the same iRacing session, so its frames
    // go into the first recording's buffer from another queue.
    const other = await createSession(database.db, {
      ownerUserId: owner.id,
      relayDeviceId: device.id,
      trackName: "Spa",
      carName: "GT3",
      sessionType: "race",
      startedAt: new Date("2026-06-01T12:00:00.000Z"),
      recordingObjectKey: null,
    });
    const memory = new MemoryObjectStore();
    const prefix = recordingPrefix(owner.id, session.id);
    let chunkPuts = 0;
    let entered: () => void = () => {};
    const uploadStarted = new Promise<void>((resolve) => {
      entered = resolve;
    });
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const store: ObjectStore = {
      get: (key) => memory.get(key),
      delete: (key) => memory.delete(key),
      list: (keyPrefix) => memory.list(keyPrefix),
      async put(key, body, contentType) {
        if (key.startsWith(`${prefix}chunks/`)) {
          chunkPuts += 1;
          if (chunkPuts === 1) {
            entered();
            await gate;
          }
        }
        await memory.put(key, body, contentType);
      },
    };
    // Two session.info lines and one frame fill a chunk.
    const recorder = new SessionRecorder(database.db, store, silentLog, 3000);
    recorder.accept(
      ingested(owner.id, device.id, infoMessage(session.id, 0, 4)),
    );
    await recorder.settled();
    recorder.accept(ingested(owner.id, device.id, infoMessage(other.id, 0, 4)));
    await recorder.settled();
    recorder.accept(
      ingested(owner.id, device.id, rawFrame(session.id, 1, 3, 90.1)),
    );
    await uploadStarted;
    recorder.accept(
      ingested(owner.id, device.id, rawFrame(other.id, 1, 3, 90.1)),
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    release();
    await recorder.settled();
    await recorder.flush(owner.id, session.id);

    const lines = (await readRecordingLines(memory, prefix)).map(
      (line) => JSON.parse(line) as { type: string; sessionId: string },
    );
    expect(
      lines
        .filter((line) => line.type === "relay.raw_frame")
        .map((line) => line.sessionId)
        .sort(),
    ).toEqual([session.id, other.id].sort());
    expect(lines).toHaveLength(4);
  });

  /**
   * A recording that a second relay session also maps to. The first relay
   * session's row already carries the iRacing key, so the second one's
   * session.info finds it and joins it from its own queue.
   */
  async function sharedRecording(name: string) {
    const owner = await createUser(database.db, name);
    const device = await createRelayDevice(database.db, owner.id, "rig");
    const base = {
      ownerUserId: owner.id,
      relayDeviceId: device.id,
      trackName: "Spa",
      carName: "GT3",
      sessionType: "race",
      startedAt: new Date("2026-06-01T12:00:00.000Z"),
      recordingObjectKey: null,
    };
    const session = await createSession(database.db, {
      ...base,
      iracingSessionKey: iracingSessionKey(
        sessionPayload(infoMessage("any", 0, 4)),
      ),
    });
    const other = await createSession(database.db, base);
    return { owner, device, session, other };
  }

  /** A promise to wait on and the function that settles it. */
  function latch(): { wait: Promise<void>; open: () => void } {
    let open: () => void = () => {};
    const wait = new Promise<void>((resolve) => {
      open = resolve;
    });
    return { wait, open };
  }

  /** Yield until `ready` is true. Fails the test if it never is. */
  async function waitUntil(
    ready: () => boolean,
    yieldTurn: () => Promise<void> = () =>
      new Promise((resolve) => {
        setImmediate(resolve);
      }),
  ): Promise<void> {
    // Turns alone run out before a database answer on a busy machine.
    const deadline = Date.now() + 5000;
    for (let step = 0; step < 1000 || Date.now() < deadline; step += 1) {
      if (ready()) {
        return;
      }
      await yieldTurn();
    }
    throw new Error("condition not met");
  }

  async function linesOf(
    store: ObjectStore,
    prefix: string,
  ): Promise<Array<{ type: string; sessionId: string; seq: number }>> {
    return (await readRecordingLines(store, prefix)).map(
      (line) =>
        JSON.parse(line) as { type: string; sessionId: string; seq: number },
    );
  }

  /**
   * Holds the next `markRecording` after its update commits. The caller can
   * then end that recording before the waiting `session.info` maps to it.
   */
  function holdNextMarkRecording(db: AppDatabase): {
    db: AppDatabase;
    arm: () => void;
    held: Promise<void>;
    release: () => void;
  } {
    const held = latch();
    const gate = latch();
    let armed = false;
    let heldOnce = false;
    const wrapped = new Proxy(db, {
      get(target, property, receiver) {
        const value = Reflect.get(target, property, receiver);
        if (property !== "update" || typeof value !== "function") {
          return typeof value === "function" ? value.bind(target) : value;
        }
        return (table: unknown) => {
          const builder = (
            value as (table: unknown) => {
              set: (values: unknown) => {
                where: (clause: unknown) => PromiseLike<unknown>;
              };
            }
          ).call(target, table);
          return {
            set(values: unknown) {
              const afterSet = builder.set(values);
              const hold =
                armed &&
                !heldOnce &&
                typeof values === "object" &&
                values !== null &&
                "recordingObjectKey" in values;
              return {
                where(clause: unknown) {
                  const query = afterSet.where(clause);
                  if (!hold) {
                    return query;
                  }
                  heldOnce = true;
                  return Promise.resolve(query).then(async (result) => {
                    held.open();
                    await gate.wait;
                    return result;
                  });
                },
              };
            },
          };
        };
      },
    });
    return {
      db: wrapped as AppDatabase,
      arm() {
        armed = true;
      },
      held: held.wait,
      release() {
        gate.open();
      },
    };
  }

  /**
   * Holds `attachIracingSession` updates until the test releases them.
   * Both unkeyed `session.info` handlers can finish the open-key lookup
   * before either write, so the second attach hits the unique index.
   */
  function holdAttachIracingSession(db: AppDatabase): {
    db: AppDatabase;
    arm: () => void;
    heldCount: () => number;
    release: (which: number) => void;
    releaseAll: () => void;
  } {
    const gates = [latch(), latch()];
    let armed = false;
    let arrived = 0;
    const wrapped = new Proxy(db, {
      get(target, property, receiver) {
        const value = Reflect.get(target, property, receiver);
        if (property !== "update" || typeof value !== "function") {
          return typeof value === "function" ? value.bind(target) : value;
        }
        return (table: unknown) => {
          const builder = (
            value as (table: unknown) => {
              set: (values: unknown) => {
                where: (clause: unknown) => PromiseLike<unknown> & {
                  returning: () => PromiseLike<unknown>;
                };
              };
            }
          ).call(target, table);
          return {
            set(values: unknown) {
              const afterSet = builder.set(values);
              const hold =
                armed &&
                typeof values === "object" &&
                values !== null &&
                "iracingSessionKey" in values;
              return {
                where(clause: unknown) {
                  const query = afterSet.where(clause);
                  if (!hold) {
                    return query;
                  }
                  const index = arrived;
                  arrived += 1;
                  const gate = gates[index] ?? latch();
                  const pending = gate.wait.then(() => query.returning());
                  return Object.assign(pending, {
                    returning: () => pending,
                  });
                },
              };
            },
          };
        };
      },
    });
    return {
      db: wrapped as AppDatabase,
      arm() {
        armed = true;
      },
      heldCount() {
        return arrived;
      },
      release(which: number) {
        gates[which]?.open();
      },
      releaseAll() {
        for (const gate of gates) {
          gate.open();
        }
      },
    };
  }

  /**
   * Holds one `select` after it returns. `recordingAfterPendingSplit` reads
   * the recording with `getSessionForOwner`, which is the third select of a
   * joining `session.info` once the placeholder session is already ended.
   */
  function holdSelect(
    db: AppDatabase,
    which: number,
  ): {
    db: AppDatabase;
    arm: () => void;
    held: Promise<void>;
    release: () => void;
  } {
    const held = latch();
    const gate = latch();
    let armed = false;
    let seen = 0;
    const wrapped = new Proxy(db, {
      get(target, property, receiver) {
        const value = Reflect.get(target, property, receiver);
        if (property !== "select" || typeof value !== "function") {
          return typeof value === "function" ? value.bind(target) : value;
        }
        return (...args: unknown[]) => {
          const builder = (
            value as (...args: unknown[]) => {
              from: (table: unknown) => {
                where: (clause: unknown) => PromiseLike<unknown>;
              };
            }
          ).apply(target, args);
          return {
            from(table: unknown) {
              const afterFrom = builder.from(table);
              return {
                where(clause: unknown) {
                  const query = afterFrom.where(clause);
                  if (!armed) {
                    return query;
                  }
                  seen += 1;
                  if (seen !== which) {
                    return query;
                  }
                  return Promise.resolve(query).then(async (result) => {
                    held.open();
                    await gate.wait;
                    return result;
                  });
                },
              };
            },
          };
        };
      },
    });
    return {
      db: wrapped as AppDatabase,
      arm() {
        armed = true;
      },
      held: held.wait,
      release() {
        gate.open();
      },
    };
  }

  async function waitForEndedDrain(
    ownerId: string,
    previousId: string,
    recorder: SessionRecorder,
  ): Promise<void> {
    for (let step = 0; step < 1000; step += 1) {
      const rows = await listSessionsForOwner(database.db, ownerId);
      const previous = rows.find((row) => row.id === previousId);
      if (previous?.endedAt !== null && recorder.bufferCount() === 1) {
        return;
      }
      await new Promise((resolve) => {
        setImmediate(resolve);
      });
    }
    throw new Error("split did not drain the ended recording");
  }

  async function openWinner(
    ownerId: string,
    previousId: string,
  ): Promise<string> {
    const rows = await listSessionsForOwner(database.db, ownerId);
    const open = rows.filter(
      (row) =>
        row.iracingSessionKey ===
          iracingSessionKey(sessionPayload(infoMessage(previousId, 0, 4))) &&
        row.endedAt === null,
    );
    expect(open).toHaveLength(1);
    expect(open[0]?.id).not.toBe(previousId);
    return open[0]?.id ?? "";
  }

  it("opens one buffer when two relay sessions reach the same recording together", async () => {
    const { owner, device, session, other } =
      await sharedRecording("clerk_open_race");
    const memory = new MemoryObjectStore();
    const prefix = recordingPrefix(owner.id, session.id);
    let opens = 0;
    const started = latch();
    const gate = latch();
    // Listing the recording (what opening its buffer does) waits until
    // released, so both relay sessions can be opening it at once.
    const store: ObjectStore = {
      get: (key) => memory.get(key),
      delete: (key) => memory.delete(key),
      async list(keyPrefix) {
        if (keyPrefix === prefix) {
          opens += 1;
          started.open();
          await gate.wait;
        }
        return memory.list(keyPrefix);
      },
      put: (key, body, contentType) => memory.put(key, body, contentType),
    };
    // One session.info line fills a chunk.
    const recorder = new SessionRecorder(database.db, store, silentLog, 32);
    recorder.accept(
      ingested(owner.id, device.id, infoMessage(session.id, 0, 4)),
    );
    recorder.accept(ingested(owner.id, device.id, infoMessage(other.id, 0, 4)));
    await started.wait;
    for (let waited = 0; opens < 2 && waited < 500; waited += 10) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    gate.open();
    await recorder.settled();

    // Before, each open took the same chunk index under the same boot, and
    // the second upload overwrote the first.
    expect(
      (await linesOf(memory, prefix))
        .filter((line) => line.type === "session.info")
        .map((line) => line.sessionId)
        .sort(),
    ).toEqual([session.id, other.id].sort());
    expect(opens).toBe(1);
    expect(recorder.bufferCount()).toBe(1);
  });

  it("keeps the shared buffer when one relay socket releases during an upload", async () => {
    const { owner, device, session, other } =
      await sharedRecording("clerk_release_race");
    const memory = new MemoryObjectStore();
    const prefix = recordingPrefix(owner.id, session.id);
    let chunkPuts = 0;
    const started = latch();
    const gate = latch();
    const store: ObjectStore = {
      get: (key) => memory.get(key),
      delete: (key) => memory.delete(key),
      list: (keyPrefix) => memory.list(keyPrefix),
      async put(key, body, contentType) {
        if (key.startsWith(`${prefix}chunks/`)) {
          chunkPuts += 1;
          if (chunkPuts === 1) {
            started.open();
            await gate.wait;
          }
        }
        await memory.put(key, body, contentType);
      },
    };
    const recorder = new SessionRecorder(
      database.db,
      store,
      silentLog,
      1024 * 1024,
    );
    recorder.accept(
      ingested(owner.id, device.id, infoMessage(session.id, 0, 4)),
    );
    await recorder.settled();
    recorder.accept(ingested(owner.id, device.id, infoMessage(other.id, 0, 4)));
    await recorder.settled();
    expect(recorder.socketCount()).toBe(2);

    // The first socket leaves. Its flush uploads the open chunk while the
    // second socket keeps sending into the same buffer.
    recorder.release(owner.id, session.id);
    await started.wait;
    recorder.accept(
      ingested(owner.id, device.id, rawFrame(other.id, 1, 3, 90.1)),
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    gate.open();
    await recorder.settled();
    const socketsLeft = recorder.socketCount();
    const buffersLeft = recorder.bufferCount();

    recorder.accept(
      ingested(owner.id, device.id, rawFrame(other.id, 2, 3, 90.2)),
    );
    await recorder.settled();
    recorder.release(owner.id, other.id);
    await recorder.settled();

    const lines = await linesOf(memory, prefix);
    expect(
      lines
        .filter((line) => line.type === "relay.raw_frame")
        .map((line) => line.seq),
    ).toEqual([1, 2]);
    expect(lines).toHaveLength(4);
    // The second socket kept the buffer, and the last one out freed it.
    expect([socketsLeft, buffersLeft]).toEqual([1, 1]);
    expect(recorder.socketCount()).toBe(0);
    expect(recorder.bufferCount()).toBe(0);
  });

  it("keeps a line another socket adds while closeOpen flushes", async () => {
    const { owner, device, session, other } =
      await sharedRecording("clerk_finish_race");
    const memory = new MemoryObjectStore();
    const prefix = recordingPrefix(owner.id, session.id);
    let chunkPuts = 0;
    const started = latch();
    const gate = latch();
    const store: ObjectStore = {
      get: (key) => memory.get(key),
      delete: (key) => memory.delete(key),
      list: (keyPrefix) => memory.list(keyPrefix),
      async put(key, body, contentType) {
        if (key.startsWith(`${prefix}chunks/`)) {
          chunkPuts += 1;
          if (chunkPuts === 1) {
            started.open();
            await gate.wait;
          }
        }
        await memory.put(key, body, contentType);
      },
    };
    const recorder = new SessionRecorder(
      database.db,
      store,
      silentLog,
      1024 * 1024,
    );
    recorder.accept(
      ingested(owner.id, device.id, infoMessage(session.id, 0, 4)),
    );
    await recorder.settled();
    recorder.accept(ingested(owner.id, device.id, infoMessage(other.id, 0, 4)));
    await recorder.settled();

    const closing = recorder.closeOpen(owner.id, session.id);
    await started.wait;
    recorder.accept(
      ingested(owner.id, device.id, rawFrame(other.id, 1, 3, 90.1)),
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    gate.open();
    await closing;
    await recorder.settled();

    const lines = await linesOf(memory, prefix);
    expect(
      lines
        .filter((line) => line.type === "relay.raw_frame")
        .map((line) => line.sessionId),
    ).toEqual([other.id]);
    expect(lines).toHaveLength(3);
    expect(recorder.socketCount()).toBe(0);
    expect(recorder.bufferCount()).toBe(0);
  });

  it("frees a shared buffer when its last socket moves to another session", async () => {
    const { owner, device, session, other } =
      await sharedRecording("clerk_move_on");
    const memory = new MemoryObjectStore();
    const prefix = recordingPrefix(owner.id, session.id);
    const recorder = new SessionRecorder(
      database.db,
      memory,
      silentLog,
      1024 * 1024,
    );
    recorder.accept(
      ingested(owner.id, device.id, infoMessage(session.id, 0, 4)),
    );
    await recorder.settled();
    recorder.accept(ingested(owner.id, device.id, infoMessage(other.id, 0, 4)));
    await recorder.settled();
    recorder.release(owner.id, session.id);
    await recorder.settled();
    expect(recorder.bufferCount()).toBe(1);

    // The second socket's iRacing session changes, so it records elsewhere.
    recorder.accept(
      ingested(owner.id, device.id, rawFrame(other.id, 1, 3, 90.1)),
    );
    recorder.accept(ingested(owner.id, device.id, infoMessage(other.id, 2, 1)));
    await recorder.settled();
    expect(recorder.bufferCount()).toBe(1);
    expect(
      (await linesOf(memory, prefix))
        .filter((line) => line.type === "relay.raw_frame")
        .map((line) => line.seq),
    ).toEqual([1]);

    recorder.release(owner.id, other.id);
    await recorder.settled();
    expect(recorder.bufferCount()).toBe(0);
    expect(recorder.socketCount()).toBe(0);
  });

  it("keeps chunk sizes when two sockets share a recording during a slow upload", async () => {
    const { owner, device, session, other } = await sharedRecording(
      "clerk_shared_chunks",
    );
    const memory = new MemoryObjectStore();
    const prefix = recordingPrefix(owner.id, session.id);
    const chunkPuts: number[] = [];
    let entered: () => void = () => {};
    const uploadStarted = new Promise<void>((resolve) => {
      entered = resolve;
    });
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const store: ObjectStore = {
      get: (key) => memory.get(key),
      delete: (key) => memory.delete(key),
      list: (keyPrefix) => memory.list(keyPrefix),
      async put(key, body, contentType) {
        if (key.startsWith(`${prefix}chunks/`)) {
          const text = gunzipSync(body).toString("utf8");
          chunkPuts.push(
            text.split("\n").filter((line) => line.length > 0).length,
          );
          if (chunkPuts.length === 1) {
            entered();
            await gate;
          }
        }
        await memory.put(key, body, contentType);
      },
    };
    const frameBytes = Buffer.byteLength(
      `${JSON.stringify(rawFrame(session.id, 1, 3, 90.1))}\n`,
    );
    // About four frames fill a chunk, so a one-line leftover is easy to see.
    const recorder = new SessionRecorder(
      database.db,
      store,
      silentLog,
      frameBytes * 4,
    );
    recorder.accept(
      ingested(owner.id, device.id, infoMessage(session.id, 0, 4)),
    );
    await recorder.settled();
    recorder.accept(ingested(owner.id, device.id, infoMessage(other.id, 0, 4)));
    await recorder.settled();

    let seq = 0;
    for (; seq < 20 && chunkPuts.length === 0; seq += 1) {
      recorder.accept(
        ingested(owner.id, device.id, rawFrame(session.id, seq + 1, 3, 90.1)),
      );
      await Promise.race([
        uploadStarted,
        new Promise((resolve) => setTimeout(resolve, 20)),
      ]);
    }
    await uploadStarted;
    // The second socket adds one line while the first chunk is still uploading.
    // bytes still counts the in-flight lines, so this used to queue a tiny write.
    recorder.accept(
      ingested(owner.id, device.id, rawFrame(other.id, 1, 3, 90.1)),
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    release();
    await recorder.settled();

    let otherSeq = 1;
    for (let extra = 0; extra < 8; extra += 1) {
      seq += 1;
      otherSeq += 1;
      recorder.accept(
        ingested(owner.id, device.id, rawFrame(session.id, seq, 3, 90.1)),
      );
      recorder.accept(
        ingested(owner.id, device.id, rawFrame(other.id, otherSeq, 3, 90.1)),
      );
    }
    await recorder.settled();
    await recorder.flush(owner.id, session.id);

    const lines = await linesOf(memory, prefix);
    expect(
      lines.filter((line) => line.type === "relay.raw_frame").length,
    ).toBeGreaterThan(8);
    // Full chunks stay near the limit. A leftover of one or two lines is only
    // written by the final flush, not after every full chunk.
    const full = chunkPuts.filter((count) => count >= 3);
    const tiny = chunkPuts.filter((count) => count > 0 && count < 3);
    expect(full.length).toBeGreaterThan(1);
    expect(tiny.length).toBeLessThanOrEqual(1);
  });

  it("stores session.info when finishing the previous recording fails to drain", async () => {
    const owner = await createUser(database.db, "clerk_drain_info");
    const device = await createRelayDevice(database.db, owner.id, "rig");
    const session = await createSession(database.db, {
      ownerUserId: owner.id,
      relayDeviceId: device.id,
      trackName: "unknown",
      carName: "unknown",
      sessionType: "unknown",
      startedAt: new Date("2026-06-01T12:00:00.000Z"),
      recordingObjectKey: null,
    });
    const memory = new MemoryObjectStore();
    let failPuts = false;
    const errors: unknown[] = [];
    const store: ObjectStore = {
      get: (key) => memory.get(key),
      delete: (key) => memory.delete(key),
      list: (keyPrefix) => memory.list(keyPrefix),
      async put(key, body, contentType) {
        if (failPuts) {
          throw new Error("disk full");
        }
        await memory.put(key, body, contentType);
      },
    };
    const recorder = new SessionRecorder(
      database.db,
      store,
      {
        error(payload: unknown) {
          errors.push(payload);
        },
        info() {},
        warn() {},
      } as unknown as FastifyBaseLogger,
      1024 * 1024,
    );
    const spa = infoMessage(session.id, 0, 1);
    recorder.accept(ingested(owner.id, device.id, spa));
    recorder.accept(
      ingested(owner.id, device.id, rawFrame(session.id, 1, 1, -1)),
    );
    await recorder.settled();

    failPuts = true;
    const monza = infoMessage(session.id, 2, 2);
    recorder.accept(ingested(owner.id, device.id, monza));
    await recorder.settled();
    failPuts = false;

    const rows = await listSessionsForOwner(database.db, owner.id);
    const opened = rows.find(
      (row) =>
        row.iracingSessionKey === iracingSessionKey(sessionPayload(monza)),
    );
    expect(opened).toBeDefined();
    await recorder.flush(owner.id, opened?.id ?? "");
    const newLines = await readRecordingLines(
      memory,
      recordingPrefix(owner.id, opened?.id ?? ""),
    );
    expect(newLines.some((line) => line.includes(JSON.stringify(monza)))).toBe(
      true,
    );
    expect(errors.length).toBeGreaterThan(0);

    await recorder.flushAll();
    const oldLines = await readRecordingLines(
      memory,
      recordingPrefix(owner.id, session.id),
    );
    expect(oldLines.some((line) => line.includes("session.info"))).toBe(true);
    expect(oldLines.some((line) => line.includes("relay.raw_frame"))).toBe(
      true,
    );
  });

  it("retries a failed drain so the previous recording still keeps its lines", async () => {
    const owner = await createUser(database.db, "clerk_drain_retry");
    const device = await createRelayDevice(database.db, owner.id, "rig");
    const session = await createSession(database.db, {
      ownerUserId: owner.id,
      relayDeviceId: device.id,
      trackName: "unknown",
      carName: "unknown",
      sessionType: "unknown",
      startedAt: new Date("2026-06-01T12:00:00.000Z"),
      recordingObjectKey: null,
    });
    const memory = new MemoryObjectStore();
    let puts = 0;
    const store: ObjectStore = {
      get: (key) => memory.get(key),
      delete: (key) => memory.delete(key),
      list: (keyPrefix) => memory.list(keyPrefix),
      async put(key, body, contentType) {
        puts += 1;
        if (puts === 1) {
          throw new Error("disk full");
        }
        await memory.put(key, body, contentType);
      },
    };
    const recorder = new SessionRecorder(
      database.db,
      store,
      silentLog,
      1024 * 1024,
    );
    recorder.accept(
      ingested(owner.id, device.id, infoMessage(session.id, 0, 1)),
    );
    recorder.accept(
      ingested(owner.id, device.id, rawFrame(session.id, 1, 1, -1)),
    );
    await recorder.settled();
    recorder.accept(
      ingested(owner.id, device.id, infoMessage(session.id, 2, 2)),
    );
    await recorder.settled();

    const oldLines = await readRecordingLines(
      memory,
      recordingPrefix(owner.id, session.id),
    );
    expect(oldLines.some((line) => line.includes("session.info"))).toBe(true);
    expect(oldLines.some((line) => line.includes("relay.raw_frame"))).toBe(
      true,
    );
  });

  it("flushes a pending open before finish ends the session", async () => {
    const { owner, device, session } = await recordingFor(
      "clerk_finish_preflush",
    );
    const memory = new MemoryObjectStore();
    const prefix = recordingPrefix(owner.id, session.id);
    const listStarted = latch();
    const listGate = latch();
    const putStarted = latch();
    const putGate = latch();
    const store: ObjectStore = {
      get: (key) => memory.get(key),
      delete: (key) => memory.delete(key),
      async list(keyPrefix) {
        if (keyPrefix === prefix) {
          listStarted.open();
          await listGate.wait;
        }
        return memory.list(keyPrefix);
      },
      async put(key, body, contentType) {
        if (key.startsWith(`${prefix}chunks/`)) {
          putStarted.open();
          await putGate.wait;
        }
        await memory.put(key, body, contentType);
      },
    };
    const recorder = new SessionRecorder(
      database.db,
      store,
      silentLog,
      1024 * 1024,
    );
    const info = infoMessage(session.id, 0, 4);
    recorder.accept(ingested(owner.id, device.id, info));
    await listStarted.wait;
    const closing = recorder.closeOpen(owner.id, session.id);
    listGate.open();
    await putStarted.wait;
    // The pre-flush wait lets the open finish and the flush start while the
    // session is still open. The later post-drain wait can still write the
    // line, but only after the session has already ended.
    const duringFlush = await listSessionsForOwner(database.db, owner.id);
    expect(
      duringFlush.find((row) => row.id === session.id)?.endedAt,
    ).toBeNull();
    putGate.open();
    await closing;
    await recorder.settled();

    const lines = await readRecordingLines(memory, prefix);
    expect(lines).toEqual([JSON.stringify(info)]);
    const after = await listSessionsForOwner(database.db, owner.id);
    expect(after.find((row) => row.id === session.id)?.endedAt).not.toBeNull();
  });

  it("keeps a remapped socket's session.info, frames, and lap rows after finish unmaps", async () => {
    const { owner, device, session } = await recordingFor("clerk_finish_remap");
    const memory = new MemoryObjectStore();
    const prefix = recordingPrefix(owner.id, session.id);
    let chunkPuts = 0;
    const flushStarted = latch();
    const flushGate = latch();
    const drainStarted = latch();
    const drainGate = latch();
    const store: ObjectStore = {
      get: (key) => memory.get(key),
      delete: (key) => memory.delete(key),
      list: (keyPrefix) => memory.list(keyPrefix),
      async put(key, body, contentType) {
        if (key.startsWith(`${prefix}chunks/`)) {
          chunkPuts += 1;
          if (chunkPuts === 1) {
            flushStarted.open();
            await flushGate.wait;
          }
          if (chunkPuts === 2) {
            drainStarted.open();
            await drainGate.wait;
          }
        }
        await memory.put(key, body, contentType);
      },
    };
    const recorder = new SessionRecorder(
      database.db,
      store,
      silentLog,
      1024 * 1024,
    );
    recorder.accept(
      ingested(owner.id, device.id, infoMessage(session.id, 0, 4)),
    );
    recorder.accept(
      ingested(owner.id, device.id, rawFrame(session.id, 1, 5, 90.1)),
    );
    recorder.accept(
      ingested(owner.id, device.id, rawFrame(session.id, 2, 6, 88.2)),
    );
    await recorder.settled();
    expect(await lapRowsOf(owner.id, session.id)).toEqual([[6, 88.2]]);

    const closing = recorder.closeOpen(owner.id, session.id);
    await flushStarted.wait;
    // A frame during the flush stays in the buffer, so the drain after unmap
    // has a chunk to write.
    recorder.accept(
      ingested(owner.id, device.id, rawFrame(session.id, 3, 6, 88.2)),
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    flushGate.open();
    await drainStarted.wait;
    for (
      let waited = 0;
      recorder.socketCount() > 0 && waited < 500;
      waited += 10
    ) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(recorder.socketCount()).toBe(0);

    // The same relay session sends session.info again after finish unmapped
    // it. The ended recording is not mapped again. The new lines go to a
    // fresh open recording.
    const again = infoMessage(session.id, 4, 4);
    recorder.accept(ingested(owner.id, device.id, again));
    recorder.accept(
      ingested(owner.id, device.id, rawFrame(session.id, 5, 6, 88.2)),
    );
    recorder.accept(
      ingested(owner.id, device.id, rawFrame(session.id, 6, 7, 87.5)),
    );
    await recorder.settled();
    expect(recorder.socketCount()).toBe(1);
    drainGate.open();
    await closing;
    await recorder.settled();
    expect(recorder.socketCount()).toBe(1);
    recorder.accept(
      ingested(owner.id, device.id, rawFrame(session.id, 7, 7, 87.5)),
    );
    await recorder.settled();
    await recorder.flushAll();
    recorder.release(owner.id, session.id);
    await recorder.settled();

    const rows = await listSessionsForOwner(database.db, owner.id);
    const open = rows.filter(
      (row) =>
        row.iracingSessionKey === iracingSessionKey(sessionPayload(again)) &&
        row.endedAt === null,
    );
    expect(open).toHaveLength(1);
    expect(open[0]?.id).not.toBe(session.id);
    const previous = await linesOf(memory, prefix);
    expect(
      previous.some((line) => line.type === "session.info" && line.seq === 4),
    ).toBe(false);
    expect(
      previous
        .filter((line) => line.type === "relay.raw_frame")
        .map((line) => line.seq),
    ).toEqual([1, 2, 3]);
    const lines = await linesOf(
      memory,
      recordingPrefix(owner.id, open[0]?.id ?? ""),
    );
    expect(
      lines.some((line) => line.type === "session.info" && line.seq === 4),
    ).toBe(true);
    expect(
      lines
        .filter((line) => line.type === "relay.raw_frame")
        .map((line) => line.seq),
    ).toEqual([5, 6, 7]);
    expect(await lapRowsOf(owner.id, open[0]?.id ?? "")).toEqual([[7, 87.5]]);
    expect(recorder.bufferCount()).toBe(0);
  });

  it("stores session.info when the last shared socket moves on and the drain fails", async () => {
    const { owner, device, session, other } =
      await sharedRecording("clerk_move_drain");
    const memory = new MemoryObjectStore();
    let failPuts = false;
    const errors: unknown[] = [];
    const store: ObjectStore = {
      get: (key) => memory.get(key),
      delete: (key) => memory.delete(key),
      list: (keyPrefix) => memory.list(keyPrefix),
      async put(key, body, contentType) {
        if (failPuts) {
          throw new Error("disk full");
        }
        await memory.put(key, body, contentType);
      },
    };
    const recorder = new SessionRecorder(
      database.db,
      store,
      {
        error(payload: unknown) {
          errors.push(payload);
        },
        info() {},
        warn() {},
      } as unknown as FastifyBaseLogger,
      1024 * 1024,
    );
    recorder.accept(
      ingested(owner.id, device.id, infoMessage(session.id, 0, 4)),
    );
    await recorder.settled();
    recorder.accept(ingested(owner.id, device.id, infoMessage(other.id, 0, 4)));
    recorder.accept(
      ingested(owner.id, device.id, rawFrame(other.id, 1, 3, 90.1)),
    );
    await recorder.settled();
    recorder.release(owner.id, session.id);
    await recorder.settled();
    expect(recorder.socketCount()).toBe(1);
    // The release flushed the shared chunk. A later frame stays buffered so
    // the move-on drain has something to write.
    recorder.accept(
      ingested(owner.id, device.id, rawFrame(other.id, 2, 3, 90.1)),
    );
    await recorder.settled();

    failPuts = true;
    const moved = infoMessage(other.id, 3, 1);
    recorder.accept(ingested(owner.id, device.id, moved));
    await recorder.settled();
    failPuts = false;

    const rows = await listSessionsForOwner(database.db, owner.id);
    const opened = rows.find(
      (row) =>
        row.iracingSessionKey === iracingSessionKey(sessionPayload(moved)),
    );
    expect(opened).toBeDefined();
    await recorder.flush(owner.id, opened?.id ?? "");
    const newLines = await readRecordingLines(
      memory,
      recordingPrefix(owner.id, opened?.id ?? ""),
    );
    expect(newLines.some((line) => line.includes(JSON.stringify(moved)))).toBe(
      true,
    );
    expect(errors.length).toBeGreaterThan(0);

    await recorder.flushAll();
    const oldLines = await readRecordingLines(
      memory,
      recordingPrefix(owner.id, session.id),
    );
    expect(oldLines.some((line) => line.includes("relay.raw_frame"))).toBe(
      true,
    );
  });

  it("retries a failed move-on drain so the shared recording keeps its lines", async () => {
    const { owner, device, session, other } =
      await sharedRecording("clerk_move_retry");
    const memory = new MemoryObjectStore();
    let failNextChunk = false;
    const store: ObjectStore = {
      get: (key) => memory.get(key),
      delete: (key) => memory.delete(key),
      list: (keyPrefix) => memory.list(keyPrefix),
      async put(key, body, contentType) {
        if (failNextChunk && key.includes("/chunks/")) {
          failNextChunk = false;
          throw new Error("disk full");
        }
        await memory.put(key, body, contentType);
      },
    };
    const recorder = new SessionRecorder(
      database.db,
      store,
      silentLog,
      1024 * 1024,
    );
    recorder.accept(
      ingested(owner.id, device.id, infoMessage(session.id, 0, 4)),
    );
    await recorder.settled();
    recorder.accept(ingested(owner.id, device.id, infoMessage(other.id, 0, 4)));
    recorder.accept(
      ingested(owner.id, device.id, rawFrame(other.id, 1, 3, 90.1)),
    );
    await recorder.settled();
    recorder.release(owner.id, session.id);
    await recorder.settled();
    recorder.accept(
      ingested(owner.id, device.id, rawFrame(other.id, 2, 3, 90.1)),
    );
    await recorder.settled();

    failNextChunk = true;
    recorder.accept(ingested(owner.id, device.id, infoMessage(other.id, 3, 1)));
    await recorder.settled();

    const oldLines = await linesOf(
      memory,
      recordingPrefix(owner.id, session.id),
    );
    expect(
      oldLines
        .filter((line) => line.type === "relay.raw_frame")
        .map((line) => line.seq),
    ).toEqual([1, 2]);
  });

  it("waits for a pending buffer open before finish writes the recording", async () => {
    const { owner, device, session } = await recordingFor("clerk_finish_open");
    const memory = new MemoryObjectStore();
    const prefix = recordingPrefix(owner.id, session.id);
    const started = latch();
    const gate = latch();
    const store: ObjectStore = {
      get: (key) => memory.get(key),
      delete: (key) => memory.delete(key),
      async list(keyPrefix) {
        if (keyPrefix === prefix) {
          started.open();
          await gate.wait;
        }
        return memory.list(keyPrefix);
      },
      put: (key, body, contentType) => memory.put(key, body, contentType),
    };
    const recorder = new SessionRecorder(
      database.db,
      store,
      silentLog,
      1024 * 1024,
    );
    const info = infoMessage(session.id, 0, 4);
    recorder.accept(ingested(owner.id, device.id, info));
    await started.wait;
    let closed = false;
    const closing = recorder.closeOpen(owner.id, session.id).then(() => {
      closed = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    // finish() must stay in the wait while the buffer is still opening.
    expect(closed).toBe(false);
    gate.open();
    await closing;
    await recorder.settled();

    const lines = await readRecordingLines(memory, prefix);
    expect(lines).toEqual([JSON.stringify(info)]);
    expect(recorder.bufferCount()).toBe(0);
    expect(recorder.socketCount()).toBe(0);
  });

  it("pages and downsamples without reading every later chunk", async () => {
    const store = new MemoryObjectStore();
    const prefix = "owner/sessions/paged/";
    for (let index = 0; index < 5; index += 1) {
      const line = JSON.stringify({
        type: "relay.raw_frame",
        payload: { Lap: index + 1, UserName: "Eve", MemberID: 99 },
      });
      await store.put(
        `${prefix}chunks/${String(index).padStart(6, "0")}.ndjson.gz`,
        new Uint8Array(gzipSync(Buffer.from(`${line}\n`))),
        "application/gzip",
      );
    }
    let gets = 0;
    const original = store.get.bind(store);
    store.get = (key) => {
      gets += 1;
      return original(key);
    };
    const page = await pageFrames(store, prefix, {
      fromLap: 1,
      toLap: 5,
      every: 2,
      limit: 1,
      cursor: null,
    });
    expect(page.frames).toHaveLength(1);
    expect(page.nextCursor).not.toBeNull();
    expect(gets).toBeLessThan(5);
    expect(JSON.stringify(page.frames)).not.toContain("Eve");
    expect(JSON.stringify(page.frames)).not.toContain("MemberID");
  });

  it("records a later race at the same track as a new session", async () => {
    const owner = await createUser(database.db, "clerk_same_key");
    const device = await createRelayDevice(database.db, owner.id, "rig");
    const first = await createSession(database.db, {
      ownerUserId: owner.id,
      relayDeviceId: device.id,
      trackName: "unknown",
      carName: "unknown",
      sessionType: "unknown",
      startedAt: new Date("2026-06-01T12:00:00.000Z"),
      recordingObjectKey: null,
    });
    const store = new MemoryObjectStore();
    const recorder = new SessionRecorder(database.db, store, silentLog, 32);
    const spa = infoMessage(first.id, 0, 1);
    await recorder.accept(ingested(owner.id, device.id, spa));
    await recorder.settled();
    await recorder.closeOpen(owner.id, first.id);
    expect(recorder.bufferCount()).toBe(0);

    const later = await createSession(database.db, {
      ownerUserId: owner.id,
      relayDeviceId: device.id,
      trackName: "unknown",
      carName: "unknown",
      sessionType: "unknown",
      startedAt: new Date("2026-06-08T12:00:00.000Z"),
      recordingObjectKey: null,
    });
    const again = new SessionRecorder(database.db, store, silentLog, 32);
    await again.accept(
      ingested(owner.id, device.id, infoMessage(later.id, 0, 1)),
    );
    await again.accept(
      ingested(owner.id, device.id, rawFrame(later.id, 1, 1, 90.2)),
    );
    await again.settled();
    await again.flush(owner.id, later.id);

    const rows = await listSessionsForOwner(database.db, owner.id);
    const sameKey = rows.filter(
      (row) => row.iracingSessionKey === iracingSessionKey(sessionPayload(spa)),
    );
    expect(sameKey).toHaveLength(2);
    expect(sameKey.find((row) => row.id === first.id)?.endedAt).not.toBeNull();
    expect(sameKey.find((row) => row.id === later.id)?.endedAt).toBeNull();
    const oldLines = await readRecordingLines(
      store,
      recordingPrefix(owner.id, first.id),
    );
    const newLines = await readRecordingLines(
      store,
      recordingPrefix(owner.id, later.id),
    );
    expect(oldLines.some((line) => line.includes("90.2"))).toBe(false);
    expect(newLines.some((line) => line.includes("90.2"))).toBe(true);
  });

  it("drops frames that arrive before session.info once the pending cap is full", async () => {
    const owner = await createUser(database.db, "clerk_pending");
    const device = await createRelayDevice(database.db, owner.id, "rig");
    const session = await createSession(database.db, {
      ownerUserId: owner.id,
      relayDeviceId: device.id,
      trackName: "unknown",
      carName: "unknown",
      sessionType: "unknown",
      startedAt: new Date("2026-06-01T12:00:00.000Z"),
      recordingObjectKey: null,
    });
    const store = new MemoryObjectStore();
    const recorder = new SessionRecorder(
      database.db,
      store,
      silentLog,
      64 * 1024,
      80,
    );
    for (let seq = 1; seq <= 10; seq += 1) {
      recorder.accept(
        ingested(owner.id, device.id, rawFrame(session.id, seq, 0, 0)),
      );
    }
    await recorder.settled();
    await recorder.accept(
      ingested(owner.id, device.id, infoMessage(session.id, 11, 3)),
    );
    await recorder.settled();
    await recorder.flush(owner.id, session.id);
    const lines = await readRecordingLines(
      store,
      recordingPrefix(owner.id, session.id),
    );
    expect(lines.length).toBeLessThan(11);
    expect(lines.some((line) => line.includes("session.info"))).toBe(true);
  });

  it("ends an open recording that started before the retention window", async () => {
    const owner = await createUser(database.db, "clerk_stale");
    const device = await createRelayDevice(database.db, owner.id, "rig");
    const session = await createSession(database.db, {
      ownerUserId: owner.id,
      relayDeviceId: device.id,
      trackName: "Spa",
      carName: "GT3",
      sessionType: "race",
      startedAt: new Date("2020-01-01T00:00:00.000Z"),
      recordingObjectKey: recordingPrefix(owner.id, "stale"),
    });
    const store = new MemoryObjectStore();
    const key = `${recordingPrefix(owner.id, "stale")}chunks/000000.ndjson.gz`;
    await store.put(key, new Uint8Array([1]), "application/gzip");
    const removed = await applyRetention(
      database.db,
      store,
      30,
      new Date("2026-06-01T00:00:00.000Z"),
    );
    expect(removed).toBe(1);
    expect(await store.get(key)).toBeNull();
    const rows = await listSessionsForOwner(database.db, owner.id);
    expect(rows.find((row) => row.id === session.id)?.endedAt).not.toBeNull();
  });

  it("frees a pending buffer when the relay disconnects without session.info", async () => {
    const owner = await createUser(database.db, "clerk_disconnect");
    const device = await createRelayDevice(database.db, owner.id, "rig");
    const session = await createSession(database.db, {
      ownerUserId: owner.id,
      relayDeviceId: device.id,
      trackName: "unknown",
      carName: "unknown",
      sessionType: "unknown",
      startedAt: new Date("2026-06-01T12:00:00.000Z"),
      recordingObjectKey: null,
    });
    const store = new MemoryObjectStore();
    const recorder = new SessionRecorder(database.db, store, silentLog);
    recorder.accept(
      ingested(owner.id, device.id, rawFrame(session.id, 1, 0, 0)),
    );
    await recorder.settled();
    expect(recorder.bufferCount()).toBe(1);
    expect(recorder.socketCount()).toBe(0);

    recorder.release(owner.id, session.id);
    await recorder.settled();
    expect(recorder.bufferCount()).toBe(0);
    expect(recorder.socketCount()).toBe(0);
    expect(await store.list(recordingPrefix(owner.id, session.id))).toEqual([]);
  });

  it("drops the socket's recording when the session ends", async () => {
    const owner = await createUser(database.db, "clerk_socket_end");
    const device = await createRelayDevice(database.db, owner.id, "rig");
    const session = await createSession(database.db, {
      ownerUserId: owner.id,
      relayDeviceId: device.id,
      trackName: "unknown",
      carName: "unknown",
      sessionType: "unknown",
      startedAt: new Date("2026-06-01T12:00:00.000Z"),
      recordingObjectKey: null,
    });
    const store = new MemoryObjectStore();
    const recorder = new SessionRecorder(database.db, store, silentLog);
    await recorder.accept(
      ingested(owner.id, device.id, infoMessage(session.id, 0, 5)),
    );
    await recorder.settled();
    expect(recorder.socketCount()).toBe(1);
    await recorder.closeOpen(owner.id, session.id);
    expect(recorder.socketCount()).toBe(0);
    expect(recorder.bufferCount()).toBe(0);
  });

  it("gives two processes different chunk keys and reads the older boot first", async () => {
    const owner = await createUser(database.db, "clerk_bluegreen");
    const device = await createRelayDevice(database.db, owner.id, "rig");
    const session = await createSession(database.db, {
      ownerUserId: owner.id,
      relayDeviceId: device.id,
      trackName: "unknown",
      carName: "unknown",
      sessionType: "unknown",
      startedAt: new Date("2026-06-01T12:00:00.000Z"),
      recordingObjectKey: null,
    });
    const store = new MemoryObjectStore();
    const blue = new SessionRecorder(
      database.db,
      store,
      silentLog,
      1024 * 1024,
      1024 * 1024,
      () => new Date("2026-06-01T12:00:00.000Z"),
      { startedAtMs: 1_000, id: "blueblueblueblue" },
    );
    const green = new SessionRecorder(
      database.db,
      store,
      silentLog,
      1024 * 1024,
      1024 * 1024,
      () => new Date("2026-06-01T12:00:01.000Z"),
      { startedAtMs: 2_000, id: "greengreengreen" },
    );
    const blueInfo = infoMessage(session.id, 0, 8);
    const greenInfo = infoMessage(session.id, 1, 8);
    await blue.accept(ingested(owner.id, device.id, blueInfo));
    await green.accept(ingested(owner.id, device.id, greenInfo));
    await blue.settled();
    await green.settled();
    await blue.flush(owner.id, session.id);
    await green.flush(owner.id, session.id);

    const keys = await store.list(
      `${recordingPrefix(owner.id, session.id)}chunks/`,
    );
    expect(new Set(keys).size).toBe(keys.length);
    expect(keys).toHaveLength(2);
    const lines = await readRecordingLines(
      store,
      recordingPrefix(owner.id, session.id),
    );
    expect(lines[0]).toBe(JSON.stringify(blueInfo));
    expect(lines[1]).toBe(JSON.stringify(greenInfo));
  });

  it("reopens a recording after the highest chunk when one is missing", async () => {
    const owner = await createUser(database.db, "clerk_chunk_gap");
    const device = await createRelayDevice(database.db, owner.id, "rig");
    const session = await createSession(database.db, {
      ownerUserId: owner.id,
      relayDeviceId: device.id,
      trackName: "unknown",
      carName: "unknown",
      sessionType: "unknown",
      startedAt: new Date("2026-06-01T12:00:00.000Z"),
      recordingObjectKey: null,
    });
    const store = new MemoryObjectStore();
    const prefix = recordingPrefix(owner.id, session.id);
    await putChunk(store, prefix, chunkFileName(0, blueBoot), ["blue-0"]);
    await putChunk(store, prefix, chunkFileName(3, blueBoot), ["blue-3"]);
    const green = new SessionRecorder(
      database.db,
      store,
      silentLog,
      1024 * 1024,
      1024 * 1024,
      () => new Date("2026-06-01T12:00:01.000Z"),
      greenBoot,
    );
    const info = infoMessage(session.id, 0, 9);
    green.accept(ingested(owner.id, device.id, info));
    await green.settled();
    await green.flush(owner.id, session.id);

    expect(await store.list(`${prefix}chunks/`)).toContain(
      `${prefix}chunks/${chunkFileName(4, greenBoot)}`,
    );
    const lines = await readRecordingLines(store, prefix);
    expect(lines.at(-1)).toBe(JSON.stringify(info));
  });

  it("reads legacy chunk names in index order, including beside a later boot", async () => {
    const store = new MemoryObjectStore();
    const prefix = "owner/sessions/legacy/";
    const first = `${JSON.stringify({ type: "relay.raw_frame", payload: { Lap: 1, seq: "legacy-0" } })}\n`;
    const second = `${JSON.stringify({ type: "relay.raw_frame", payload: { Lap: 2, seq: "legacy-1" } })}\n`;
    const handoff = `${JSON.stringify({ type: "relay.raw_frame", payload: { Lap: 3, seq: "green" } })}\n`;
    await store.put(
      `${prefix}chunks/000000.ndjson.gz`,
      new Uint8Array(gzipSync(Buffer.from(first))),
      "application/gzip",
    );
    await store.put(
      `${prefix}chunks/000001.ndjson.gz`,
      new Uint8Array(gzipSync(Buffer.from(second))),
      "application/gzip",
    );
    await store.put(
      `${prefix}chunks/${chunkFileName(1, { startedAtMs: 5_000, id: "greengreengreen" })}`,
      new Uint8Array(gzipSync(Buffer.from(handoff))),
      "application/gzip",
    );
    const lines = await readRecordingLines(store, prefix);
    expect(lines.map((line) => JSON.parse(line).payload.seq)).toEqual([
      "legacy-0",
      "legacy-1",
      "green",
    ]);
  });

  it("starts a clean recording when a later event reuses the key", async () => {
    const owner = await createUser(database.db, "clerk_reuse_clean");
    const device = await createRelayDevice(database.db, owner.id, "rig");
    const first = await createSession(database.db, {
      ownerUserId: owner.id,
      relayDeviceId: device.id,
      trackName: "unknown",
      carName: "unknown",
      sessionType: "unknown",
      startedAt: new Date("2026-06-01T12:00:00.000Z"),
      recordingObjectKey: null,
    });
    const store = new MemoryObjectStore();
    const recorder = new SessionRecorder(database.db, store, silentLog);
    const spa = infoMessage(first.id, 0, 1);
    await recorder.accept(ingested(owner.id, device.id, spa));
    for (const [seq, lap, time] of [
      [1, 1, -1],
      [2, 2, 92],
      [3, 3, 93],
      [4, 4, 94],
      [5, 5, 95],
    ] as const) {
      await recorder.accept(
        ingested(owner.id, device.id, rawFrame(first.id, seq, lap, time)),
      );
    }
    await recorder.settled();
    recorder.release(owner.id, first.id);
    await recorder.settled();

    const later = await createSession(database.db, {
      ownerUserId: owner.id,
      relayDeviceId: device.id,
      trackName: "unknown",
      carName: "unknown",
      sessionType: "unknown",
      startedAt: new Date("2026-06-08T12:00:00.000Z"),
      recordingObjectKey: null,
    });
    const again = new SessionRecorder(database.db, store, silentLog);
    await again.accept(
      ingested(owner.id, device.id, infoMessage(later.id, 0, 1)),
    );
    for (const [seq, lap, time] of [
      [1, 1, -1],
      [2, 2, 82],
      [3, 3, 83],
      [4, 4, 84],
      [5, 5, 85],
      [6, 6, 86],
      [7, 7, 87],
    ] as const) {
      await again.accept(
        ingested(owner.id, device.id, rawFrame(later.id, seq, lap, time)),
      );
    }
    await again.settled();
    await again.flushAll();

    const rows = await listSessionsForOwner(database.db, owner.id);
    const keyed = rows.filter(
      (row) => row.iracingSessionKey === iracingSessionKey(sessionPayload(spa)),
    );
    const open = keyed.find((row) => row.endedAt === null);
    expect(keyed.length).toBeGreaterThanOrEqual(2);
    expect(open).toBeDefined();
    expect(open?.id).not.toBe(first.id);
    expect(await lapRowsOf(owner.id, first.id)).toEqual([
      [2, 92],
      [3, 93],
      [4, 94],
      [5, 95],
    ]);
    expect(await lapRowsOf(owner.id, open?.id ?? "")).toEqual([
      [2, 82],
      [3, 83],
      [4, 84],
      [5, 85],
      [6, 86],
      [7, 87],
    ]);
    const oldLines = await readRecordingLines(
      store,
      recordingPrefix(owner.id, first.id),
    );
    const newLines = await readRecordingLines(
      store,
      recordingPrefix(owner.id, open?.id ?? ""),
    );
    expect(oldLines.some((line) => line.includes('"LapLastLapTime":82'))).toBe(
      false,
    );
    expect(newLines.some((line) => line.includes('"LapLastLapTime":82'))).toBe(
      true,
    );
  });

  it("starts a clean recording when a later event's frames arrive before session.info", async () => {
    const owner = await createUser(database.db, "clerk_pending_restart");
    const device = await createRelayDevice(database.db, owner.id, "rig");
    const first = await createSession(database.db, {
      ownerUserId: owner.id,
      relayDeviceId: device.id,
      trackName: "unknown",
      carName: "unknown",
      sessionType: "unknown",
      startedAt: new Date("2026-06-01T12:00:00.000Z"),
      recordingObjectKey: null,
    });
    const store = new MemoryObjectStore();
    const recorder = new SessionRecorder(database.db, store, silentLog);
    const spa = infoMessage(first.id, 0, 1);
    await recorder.accept(ingested(owner.id, device.id, spa));
    for (const [seq, lap, time] of [
      [1, 1, -1],
      [2, 2, 92],
      [3, 3, 93],
      [4, 4, 94],
      [5, 5, 95],
    ] as const) {
      await recorder.accept(
        ingested(owner.id, device.id, rawFrame(first.id, seq, lap, time)),
      );
    }
    await recorder.settled();
    recorder.release(owner.id, first.id);
    await recorder.settled();

    const later = await createSession(database.db, {
      ownerUserId: owner.id,
      relayDeviceId: device.id,
      trackName: "unknown",
      carName: "unknown",
      sessionType: "unknown",
      startedAt: new Date("2026-06-08T12:00:00.000Z"),
      recordingObjectKey: null,
    });
    const again = new SessionRecorder(database.db, store, silentLog);
    for (const [seq, lap, time] of [
      [1, 1, -1],
      [2, 2, 82],
      [3, 3, 83],
    ] as const) {
      await again.accept(
        ingested(owner.id, device.id, rawFrame(later.id, seq, lap, time)),
      );
    }
    await again.accept(
      ingested(owner.id, device.id, infoMessage(later.id, 4, 1)),
    );
    for (const [seq, lap, time] of [
      [5, 4, 84],
      [6, 5, 85],
      [7, 6, 86],
      [8, 7, 87],
    ] as const) {
      await again.accept(
        ingested(owner.id, device.id, rawFrame(later.id, seq, lap, time)),
      );
    }
    await again.settled();
    await again.flushAll();

    const rows = await listSessionsForOwner(database.db, owner.id);
    const keyed = rows.filter(
      (row) => row.iracingSessionKey === iracingSessionKey(sessionPayload(spa)),
    );
    const open = keyed.find((row) => row.endedAt === null);
    expect(keyed.length).toBeGreaterThanOrEqual(2);
    expect(open?.id).not.toBe(first.id);
    expect(await lapRowsOf(owner.id, first.id)).toEqual([
      [2, 92],
      [3, 93],
      [4, 94],
      [5, 95],
    ]);
    expect(await lapRowsOf(owner.id, open?.id ?? "")).toEqual([
      [2, 82],
      [3, 83],
      [4, 84],
      [5, 85],
      [6, 86],
      [7, 87],
    ]);
  });

  it("reuses the open recording when a reconnect continues the lap count", async () => {
    const owner = await createUser(database.db, "clerk_reconnect_laps");
    const device = await createRelayDevice(database.db, owner.id, "rig");
    const first = await createSession(database.db, {
      ownerUserId: owner.id,
      relayDeviceId: device.id,
      trackName: "unknown",
      carName: "unknown",
      sessionType: "unknown",
      startedAt: new Date("2026-06-01T12:00:00.000Z"),
      recordingObjectKey: null,
    });
    const store = new MemoryObjectStore();
    const recorder = new SessionRecorder(database.db, store, silentLog);
    const spa = infoMessage(first.id, 0, 1);
    await recorder.accept(ingested(owner.id, device.id, spa));
    for (const [seq, lap, time] of [
      [1, 1, -1],
      [2, 2, 92],
      [3, 3, 93],
      [4, 4, 94],
      [5, 5, 95],
    ] as const) {
      await recorder.accept(
        ingested(owner.id, device.id, rawFrame(first.id, seq, lap, time)),
      );
    }
    await recorder.settled();
    recorder.release(owner.id, first.id);
    await recorder.settled();

    const reconnect = await createSession(database.db, {
      ownerUserId: owner.id,
      relayDeviceId: device.id,
      trackName: "unknown",
      carName: "unknown",
      sessionType: "unknown",
      startedAt: new Date("2026-06-01T13:00:00.000Z"),
      recordingObjectKey: null,
    });
    const again = new SessionRecorder(database.db, store, silentLog);
    await again.accept(
      ingested(owner.id, device.id, infoMessage(reconnect.id, 0, 1)),
    );
    for (const [seq, lap, time] of [
      [1, 5, 95],
      [2, 6, 96],
      [3, 7, 97],
    ] as const) {
      await again.accept(
        ingested(owner.id, device.id, rawFrame(reconnect.id, seq, lap, time)),
      );
    }
    await again.settled();

    const rows = await listSessionsForOwner(database.db, owner.id);
    const keyed = rows.filter(
      (row) => row.iracingSessionKey === iracingSessionKey(sessionPayload(spa)),
    );
    expect(keyed).toHaveLength(1);
    expect(keyed[0]?.id).toBe(first.id);
    expect(keyed[0]?.endedAt).toBeNull();
    expect(await lapRowsOf(owner.id, first.id)).toEqual([
      [2, 92],
      [3, 93],
      [4, 94],
      [5, 95],
      [6, 96],
      [7, 97],
    ]);
  });

  it("starts a clean recording when Lap restarts on the same socket", async () => {
    const { owner, device, session } = await recordingFor("clerk_lap_restart");
    const store = new MemoryObjectStore();
    const recorder = new SessionRecorder(database.db, store, silentLog);
    const spa = infoMessage(session.id, 0, 1);
    await recorder.accept(ingested(owner.id, device.id, spa));
    for (const [seq, lap, time] of [
      [1, 1, -1],
      [2, 2, 92],
      [3, 3, 93],
      [4, 4, 94],
      [5, 5, 95],
    ] as const) {
      await recorder.accept(
        ingested(owner.id, device.id, rawFrame(session.id, seq, lap, time)),
      );
    }
    await recorder.accept(
      ingested(owner.id, device.id, infoMessage(session.id, 6, 1)),
    );
    for (const [seq, lap, time] of [
      [7, 1, -1],
      [8, 2, 82],
      [9, 3, 83],
      [10, 4, 84],
      [11, 5, 85],
      [12, 6, 86],
      [13, 7, 87],
    ] as const) {
      await recorder.accept(
        ingested(owner.id, device.id, rawFrame(session.id, seq, lap, time)),
      );
    }
    await recorder.settled();
    await recorder.flushAll();

    const rows = await listSessionsForOwner(database.db, owner.id);
    const keyed = rows.filter(
      (row) => row.iracingSessionKey === iracingSessionKey(sessionPayload(spa)),
    );
    const open = keyed.find((row) => row.endedAt === null);
    expect(keyed).toHaveLength(2);
    expect(open?.id).not.toBe(session.id);
    expect(await lapRowsOf(owner.id, session.id)).toEqual([
      [2, 92],
      [3, 93],
      [4, 94],
      [5, 95],
    ]);
    expect(await lapRowsOf(owner.id, open?.id ?? "")).toEqual([
      [2, 82],
      [3, 83],
      [4, 84],
      [5, 85],
      [6, 86],
      [7, 87],
    ]);
  });

  it("does not split a recording when a late frame repeats the previous lap", async () => {
    const { owner, device, session } = await recordingFor("clerk_late_nosplit");
    const store = new MemoryObjectStore();
    const recorder = new SessionRecorder(database.db, store, silentLog);
    await recorder.accept(
      ingested(owner.id, device.id, infoMessage(session.id, 0, 4)),
    );
    for (const [seq, lap, time] of [
      [1, 5, 88.1],
      [2, 6, 87.2],
      [3, 5, 88.1],
      [4, 6, 87.2],
      [5, 7, 86.3],
    ] as const) {
      await recorder.accept(
        ingested(owner.id, device.id, rawFrame(session.id, seq, lap, time)),
      );
    }
    await recorder.settled();
    const rows = await listSessionsForOwner(database.db, owner.id);
    expect(
      rows.filter(
        (row) => row.iracingSessionKey !== null && row.endedAt === null,
      ),
    ).toHaveLength(1);
    expect(await lapRowsOf(owner.id, session.id)).toEqual([
      [6, 87.2],
      [7, 86.3],
    ]);
  });

  it("waits for a buffer reopened after finish drains it", async () => {
    const { owner, device, session } = await recordingFor("clerk_reopen_race");
    const memory = new MemoryObjectStore();
    const prefix = recordingPrefix(owner.id, session.id);
    const flushStarted = latch();
    const flushGate = latch();
    const drainStarted = latch();
    const drainGate = latch();
    let chunkPuts = 0;
    const store: ObjectStore = {
      get: (key) => memory.get(key),
      delete: (key) => memory.delete(key),
      list: (keyPrefix) => memory.list(keyPrefix),
      async put(key, body, contentType) {
        if (key.startsWith(`${prefix}chunks/`)) {
          chunkPuts += 1;
          if (chunkPuts === 1) {
            flushStarted.open();
            await flushGate.wait;
          }
          if (chunkPuts === 2) {
            drainStarted.open();
            await drainGate.wait;
          }
        }
        await memory.put(key, body, contentType);
      },
    };
    const recorder = new SessionRecorder(
      database.db,
      store,
      silentLog,
      1024 * 1024,
    );
    recorder.accept(
      ingested(owner.id, device.id, infoMessage(session.id, 0, 4)),
    );
    recorder.accept(
      ingested(owner.id, device.id, rawFrame(session.id, 1, 1, -1)),
    );
    await recorder.settled();

    let closed = false;
    const closing = recorder.closeOpen(owner.id, session.id).then(() => {
      closed = true;
    });
    await flushStarted.wait;
    recorder.accept(
      ingested(owner.id, device.id, rawFrame(session.id, 2, 1, -1)),
    );
    await recorder.settled();
    flushGate.open();
    await drainStarted.wait;

    // Hold session.info in its sessions lookup, before it can open the buffer.
    // finish() then drains while that lookup is still in flight.
    const locker = postgres(database.databaseUrl, {
      max: 1,
      onnotice: () => {},
    });
    const observer = postgres(database.databaseUrl, {
      max: 1,
      onnotice: () => {},
    });
    const locked = latch();
    const unlock = latch();
    const held = locker.begin(async (sql) => {
      await sql`lock table sessions in access exclusive mode`;
      locked.open();
      await unlock.wait;
    });
    try {
      await locked.wait;
      recorder.accept(
        ingested(owner.id, device.id, infoMessage(session.id, 3, 4)),
      );
      let blocked = false;
      for (let step = 0; step < 1000 && !blocked; step += 1) {
        const rows = await observer`
          select 1
          from pg_stat_activity
          where datname = current_database()
            and wait_event_type = 'Lock'
            and pid <> pg_backend_pid()
        `;
        blocked = rows.length > 0;
        if (!blocked) {
          await Promise.resolve();
        }
      }
      expect(blocked).toBe(true);
      drainGate.open();
      await waitUntil(
        () => recorder.bufferCount() === 0 || closed,
        () => Promise.resolve(),
      );
      expect(recorder.bufferCount()).toBe(0);
      // session.info is still blocked in its lookup, so finish() has nothing
      // left to await unless it waits for that lookup. Drain the microtask
      // queue: a finish() that ignores the lookup returns here.
      for (let step = 0; step < 1000; step += 1) {
        await Promise.resolve();
      }
      expect(closed).toBe(false);
      unlock.open();
      await held;
      await closing;
      await recorder.settled();
      recorder.release(owner.id, session.id);
      await recorder.settled();

      const rows = await listSessionsForOwner(database.db, owner.id);
      const open = rows.filter(
        (row) =>
          row.iracingSessionKey ===
            iracingSessionKey(sessionPayload(infoMessage(session.id, 3, 4))) &&
          row.endedAt === null,
      );
      expect(open).toHaveLength(1);
      expect(open[0]?.id).not.toBe(session.id);
      const previous = await linesOf(memory, prefix);
      expect(
        previous.some((line) => line.type === "session.info" && line.seq === 3),
      ).toBe(false);
      const lines = await linesOf(
        memory,
        recordingPrefix(owner.id, open[0]?.id ?? ""),
      );
      expect(
        lines.some((line) => line.type === "session.info" && line.seq === 3),
      ).toBe(true);
      expect(recorder.bufferCount()).toBe(0);
    } finally {
      unlock.open();
      await held.catch(() => undefined);
      await locker.end();
      await observer.end();
    }
  });

  it("does not split a recording when Lap is negative", async () => {
    const { owner, device, session } = await recordingFor("clerk_neg_lap");
    const store = new MemoryObjectStore();
    const recorder = new SessionRecorder(database.db, store, silentLog);
    await recorder.accept(
      ingested(owner.id, device.id, infoMessage(session.id, 0, 4)),
    );
    for (const [seq, lap, time] of [
      [1, 4, 88.1],
      [2, 5, 87.2],
      [3, -1, 87.2],
      [4, 6, 86.3],
    ] as const) {
      await recorder.accept(
        ingested(owner.id, device.id, rawFrame(session.id, seq, lap, time)),
      );
    }
    await recorder.settled();
    const rows = await listSessionsForOwner(database.db, owner.id);
    expect(
      rows.filter(
        (row) => row.iracingSessionKey !== null && row.endedAt === null,
      ),
    ).toHaveLength(1);
    expect(await lapRowsOf(owner.id, session.id)).toEqual([
      [5, 87.2],
      [6, 86.3],
    ]);
  });

  it("finishes two recordings that change keys at the same time", async () => {
    const firstOwner = await createUser(database.db, "clerk_dual_finish_a");
    const secondOwner = await createUser(database.db, "clerk_dual_finish_b");
    const firstDevice = await createRelayDevice(
      database.db,
      firstOwner.id,
      "rig",
    );
    const secondDevice = await createRelayDevice(
      database.db,
      secondOwner.id,
      "rig",
    );
    const first = await createSession(database.db, {
      ownerUserId: firstOwner.id,
      relayDeviceId: firstDevice.id,
      trackName: "Spa",
      carName: "GT3",
      sessionType: "race",
      startedAt: new Date("2026-06-01T12:00:00.000Z"),
      recordingObjectKey: null,
    });
    const second = await createSession(database.db, {
      ownerUserId: secondOwner.id,
      relayDeviceId: secondDevice.id,
      trackName: "Spa",
      carName: "GT3",
      sessionType: "race",
      startedAt: new Date("2026-06-01T12:00:00.000Z"),
      recordingObjectKey: null,
    });
    const memory = new MemoryObjectStore();
    const prefixes = new Set([
      recordingPrefix(firstOwner.id, first.id),
      recordingPrefix(secondOwner.id, second.id),
    ]);
    const bothFlushing = latch();
    const releaseFlush = latch();
    const started = new Set<string>();
    const store: ObjectStore = {
      get: (key) => memory.get(key),
      delete: (key) => memory.delete(key),
      list: (keyPrefix) => memory.list(keyPrefix),
      async put(key, body, contentType) {
        const prefix = [...prefixes].find((item) =>
          key.startsWith(`${item}chunks/`),
        );
        if (prefix !== undefined && !started.has(prefix)) {
          started.add(prefix);
          if (started.size === 2) {
            bothFlushing.open();
          }
          await releaseFlush.wait;
        }
        await memory.put(key, body, contentType);
      },
    };
    const recorder = new SessionRecorder(
      database.db,
      store,
      silentLog,
      1024 * 1024,
    );
    recorder.accept(
      ingested(firstOwner.id, firstDevice.id, infoMessage(first.id, 0, 1)),
    );
    recorder.accept(
      ingested(firstOwner.id, firstDevice.id, rawFrame(first.id, 1, 1, -1)),
    );
    recorder.accept(
      ingested(secondOwner.id, secondDevice.id, infoMessage(second.id, 0, 1)),
    );
    recorder.accept(
      ingested(secondOwner.id, secondDevice.id, rawFrame(second.id, 1, 1, -1)),
    );
    await recorder.settled();

    recorder.accept(
      ingested(firstOwner.id, firstDevice.id, infoMessage(first.id, 2, 2)),
    );
    recorder.accept(
      ingested(secondOwner.id, secondDevice.id, infoMessage(second.id, 2, 2)),
    );
    await bothFlushing.wait;
    releaseFlush.open();
    await recorder.settled();

    const firstRows = await listSessionsForOwner(database.db, firstOwner.id);
    const secondRows = await listSessionsForOwner(database.db, secondOwner.id);
    expect(
      firstRows.find((row) => row.id === first.id)?.endedAt,
    ).not.toBeNull();
    expect(
      secondRows.find((row) => row.id === second.id)?.endedAt,
    ).not.toBeNull();
    expect(firstRows.filter((row) => row.endedAt === null)).toHaveLength(1);
    expect(secondRows.filter((row) => row.endedAt === null)).toHaveLength(1);
  });

  it("finishes two recordings of one owner that change keys at the same time", async () => {
    const owner = await createUser(database.db, "clerk_dual_finish_same");
    const device = await createRelayDevice(database.db, owner.id, "rig");
    const base = {
      ownerUserId: owner.id,
      relayDeviceId: device.id,
      trackName: "Spa",
      carName: "GT3",
      sessionType: "race",
      startedAt: new Date("2026-06-01T12:00:00.000Z"),
      recordingObjectKey: null,
    };
    const first = await createSession(database.db, base);
    const second = await createSession(database.db, base);
    const memory = new MemoryObjectStore();
    const prefixes = new Set([
      recordingPrefix(owner.id, first.id),
      recordingPrefix(owner.id, second.id),
    ]);
    const bothFlushing = latch();
    const releaseFlush = latch();
    const started = new Set<string>();
    const store: ObjectStore = {
      get: (key) => memory.get(key),
      delete: (key) => memory.delete(key),
      list: (keyPrefix) => memory.list(keyPrefix),
      async put(key, body, contentType) {
        const prefix = [...prefixes].find((item) =>
          key.startsWith(`${item}chunks/`),
        );
        if (prefix !== undefined && !started.has(prefix)) {
          started.add(prefix);
          if (started.size === 2) {
            bothFlushing.open();
          }
          await releaseFlush.wait;
        }
        await memory.put(key, body, contentType);
      },
    };
    const recorder = new SessionRecorder(
      database.db,
      store,
      silentLog,
      1024 * 1024,
    );
    recorder.accept(ingested(owner.id, device.id, infoMessage(first.id, 0, 1)));
    recorder.accept(
      ingested(owner.id, device.id, rawFrame(first.id, 1, 1, -1)),
    );
    recorder.accept(
      ingested(owner.id, device.id, infoMessage(second.id, 0, 4)),
    );
    recorder.accept(
      ingested(owner.id, device.id, rawFrame(second.id, 1, 1, -1)),
    );
    await recorder.settled();

    recorder.accept(ingested(owner.id, device.id, infoMessage(first.id, 2, 2)));
    recorder.accept(
      ingested(owner.id, device.id, infoMessage(second.id, 2, 3)),
    );
    await bothFlushing.wait;
    releaseFlush.open();
    await recorder.settled();

    const rows = await listSessionsForOwner(database.db, owner.id);
    expect(rows.find((row) => row.id === first.id)?.endedAt).not.toBeNull();
    expect(rows.find((row) => row.id === second.id)?.endedAt).not.toBeNull();
    expect(
      rows.filter(
        (row) =>
          row.endedAt === null &&
          row.iracingSessionKey ===
            iracingSessionKey(sessionPayload(infoMessage(first.id, 2, 2))),
      ),
    ).toHaveLength(1);
    expect(
      rows.filter(
        (row) =>
          row.endedAt === null &&
          row.iracingSessionKey ===
            iracingSessionKey(sessionPayload(infoMessage(second.id, 2, 3))),
      ),
    ).toHaveLength(1);
  });

  it("does not remap a socket that released during a shared split", async () => {
    const { owner, device, session, other } = await sharedRecording(
      "clerk_split_release",
    );
    const memory = new MemoryObjectStore();
    const prefix = recordingPrefix(owner.id, session.id);
    const flushStarted = latch();
    const flushGate = latch();
    let armed = false;
    const store: ObjectStore = {
      get: (key) => memory.get(key),
      delete: (key) => memory.delete(key),
      list: (keyPrefix) => memory.list(keyPrefix),
      async put(key, body, contentType) {
        if (armed && key.startsWith(`${prefix}chunks/`)) {
          flushStarted.open();
          await flushGate.wait;
        }
        await memory.put(key, body, contentType);
      },
    };
    const recorder = new SessionRecorder(
      database.db,
      store,
      silentLog,
      1024 * 1024,
    );
    recorder.accept(
      ingested(owner.id, device.id, infoMessage(session.id, 0, 4)),
    );
    recorder.accept(ingested(owner.id, device.id, infoMessage(other.id, 0, 4)));
    for (const [seq, lap, time] of [
      [1, 1, -1],
      [2, 2, 92],
      [3, 3, 93],
      [4, 4, 94],
      [5, 5, 95],
    ] as const) {
      recorder.accept(
        ingested(owner.id, device.id, rawFrame(session.id, seq, lap, time)),
      );
    }
    await recorder.settled();
    armed = true;
    recorder.accept(
      ingested(owner.id, device.id, rawFrame(session.id, 6, 1, -1)),
    );
    await flushStarted.wait;
    recorder.release(owner.id, other.id);
    flushGate.open();
    await recorder.settled();
    expect(recorder.socketCount()).toBe(1);
    recorder.release(owner.id, session.id);
    await recorder.settled();
    expect(recorder.socketCount()).toBe(0);
    expect(recorder.bufferCount()).toBe(0);
  });

  it("does not remap a socket that moved on during a shared split", async () => {
    const { owner, device, session, other } =
      await sharedRecording("clerk_split_move");
    const memory = new MemoryObjectStore();
    const prefix = recordingPrefix(owner.id, session.id);
    const flushStarted = latch();
    const flushGate = latch();
    let armed = false;
    const store: ObjectStore = {
      get: (key) => memory.get(key),
      delete: (key) => memory.delete(key),
      list: (keyPrefix) => memory.list(keyPrefix),
      async put(key, body, contentType) {
        if (armed && key.startsWith(`${prefix}chunks/`)) {
          flushStarted.open();
          await flushGate.wait;
        }
        await memory.put(key, body, contentType);
      },
    };
    const recorder = new SessionRecorder(
      database.db,
      store,
      silentLog,
      1024 * 1024,
    );
    recorder.accept(
      ingested(owner.id, device.id, infoMessage(session.id, 0, 4)),
    );
    recorder.accept(ingested(owner.id, device.id, infoMessage(other.id, 0, 4)));
    for (const [seq, lap, time] of [
      [1, 1, -1],
      [2, 2, 92],
      [3, 3, 93],
      [4, 4, 94],
      [5, 5, 95],
    ] as const) {
      recorder.accept(
        ingested(owner.id, device.id, rawFrame(session.id, seq, lap, time)),
      );
    }
    await recorder.settled();
    armed = true;
    recorder.accept(
      ingested(owner.id, device.id, rawFrame(session.id, 6, 1, -1)),
    );
    await flushStarted.wait;
    const moved = infoMessage(other.id, 1, 1);
    recorder.accept(ingested(owner.id, device.id, moved));
    flushGate.open();
    await recorder.settled();
    await recorder.flushAll();

    const rows = await listSessionsForOwner(database.db, owner.id);
    const movedKey = iracingSessionKey(sessionPayload(moved));
    const movedRow = rows.find((row) => row.iracingSessionKey === movedKey);
    const clean = rows.find(
      (row) =>
        row.iracingSessionKey ===
          iracingSessionKey(sessionPayload(infoMessage(session.id, 0, 4))) &&
        row.endedAt === null,
    );
    expect(movedRow).toBeDefined();
    expect(clean).toBeDefined();
    const movedLines = await linesOf(
      memory,
      recordingPrefix(owner.id, movedRow?.id ?? ""),
    );
    const cleanLines = await linesOf(
      memory,
      recordingPrefix(owner.id, clean?.id ?? ""),
    );
    expect(
      movedLines.some((line) => line.type === "session.info" && line.seq === 1),
    ).toBe(true);
    expect(
      cleanLines.some((line) => line.type === "session.info" && line.seq === 1),
    ).toBe(false);
    recorder.accept(
      ingested(owner.id, device.id, rawFrame(other.id, 2, 2, 80)),
    );
    await recorder.settled();
    await recorder.flushAll();
    const movedAfter = await linesOf(
      memory,
      recordingPrefix(owner.id, movedRow?.id ?? ""),
    );
    const cleanAfter = await linesOf(
      memory,
      recordingPrefix(owner.id, clean?.id ?? ""),
    );
    expect(
      movedAfter.some(
        (line) => line.type === "relay.raw_frame" && line.seq === 2,
      ),
    ).toBe(true);
    expect(
      cleanAfter.some(
        (line) => line.type === "relay.raw_frame" && line.seq === 2,
      ),
    ).toBe(false);
    recorder.release(owner.id, session.id);
    recorder.release(owner.id, other.id);
    await recorder.settled();
    expect(recorder.bufferCount()).toBe(0);
  });

  it("opens one clean recording when two sockets restart together", async () => {
    const { owner, device, session, other } =
      await sharedRecording("clerk_split_once");
    const store = new MemoryObjectStore();
    const recorder = new SessionRecorder(database.db, store, silentLog);
    recorder.accept(
      ingested(owner.id, device.id, infoMessage(session.id, 0, 4)),
    );
    recorder.accept(ingested(owner.id, device.id, infoMessage(other.id, 0, 4)));
    for (const [seq, lap, time] of [
      [1, 1, -1],
      [2, 2, 92],
      [3, 3, 93],
      [4, 4, 94],
      [5, 5, 95],
    ] as const) {
      recorder.accept(
        ingested(owner.id, device.id, rawFrame(session.id, seq, lap, time)),
      );
    }
    await recorder.settled();
    recorder.accept(
      ingested(owner.id, device.id, rawFrame(session.id, 6, 1, -1)),
    );
    recorder.accept(
      ingested(owner.id, device.id, rawFrame(other.id, 1, 1, -1)),
    );
    await recorder.settled();
    await recorder.flushAll();
    const rows = await listSessionsForOwner(database.db, owner.id);
    const open = rows.filter(
      (row) =>
        row.iracingSessionKey ===
          iracingSessionKey(sessionPayload(infoMessage(session.id, 0, 4))) &&
        row.endedAt === null,
    );
    expect(open).toHaveLength(1);
    expect(open[0]?.id).not.toBe(session.id);
    const lines = await linesOf(
      store,
      recordingPrefix(owner.id, open[0]?.id ?? ""),
    );
    expect(
      lines
        .filter((line) => line.type === "relay.raw_frame")
        .map((line) => line.sessionId)
        .sort(),
    ).toEqual([other.id, session.id].sort());
  });

  it("finishes a raw split while a pending session.info is still replaying", async () => {
    const { owner, device, session, other } = await sharedRecording(
      "clerk_split_pending_info",
    );
    const store = new MemoryObjectStore();
    const heldMark = holdNextMarkRecording(database.db);
    const recorder = new SessionRecorder(
      heldMark.db,
      store,
      silentLog,
      1024 * 1024,
    );
    recorder.accept(
      ingested(owner.id, device.id, infoMessage(session.id, 0, 4)),
    );
    for (const [seq, lap, time] of [
      [1, 1, -1],
      [2, 2, 92],
      [3, 3, 93],
      [4, 4, 94],
      [5, 5, 95],
    ] as const) {
      recorder.accept(
        ingested(owner.id, device.id, rawFrame(session.id, seq, lap, time)),
      );
    }
    await recorder.settled();
    await endOwnedSession(database.db, owner.id, other.id, new Date());
    recorder.accept(
      ingested(owner.id, device.id, rawFrame(other.id, 1, 1, -1)),
    );
    await recorder.settled();

    heldMark.arm();
    recorder.accept(ingested(owner.id, device.id, infoMessage(other.id, 0, 4)));
    await heldMark.held;
    recorder.accept(
      ingested(owner.id, device.id, rawFrame(session.id, 6, 1, -1)),
    );
    await waitForEndedDrain(owner.id, session.id, recorder);
    heldMark.release();
    await recorder.settled();
    await recorder.flushAll();

    const winnerId = await openWinner(owner.id, session.id);
    const winner = await linesOf(store, recordingPrefix(owner.id, winnerId));
    expect(
      winner.filter(
        (line) =>
          line.type === "relay.raw_frame" &&
          line.sessionId === session.id &&
          line.seq === 6,
      ),
    ).toHaveLength(1);
    expect(
      winner.filter(
        (line) =>
          line.type === "relay.raw_frame" &&
          line.sessionId === other.id &&
          line.seq === 1,
      ),
    ).toHaveLength(1);
    recorder.accept(
      ingested(owner.id, device.id, rawFrame(other.id, 2, 2, 80)),
    );
    await recorder.settled();
    await recorder.flushAll();
    const winnerAfter = await linesOf(
      store,
      recordingPrefix(owner.id, winnerId),
    );
    const previousAfter = await linesOf(
      store,
      recordingPrefix(owner.id, session.id),
    );
    expect(
      winnerAfter.filter(
        (line) =>
          line.type === "relay.raw_frame" &&
          line.sessionId === other.id &&
          line.seq === 2,
      ),
    ).toHaveLength(1);
    expect(
      previousAfter.some(
        (line) =>
          line.type === "relay.raw_frame" &&
          line.sessionId === other.id &&
          line.seq === 2,
      ),
    ).toBe(false);
    recorder.release(owner.id, session.id);
    recorder.release(owner.id, other.id);
    await recorder.settled();
    expect(recorder.bufferCount()).toBe(0);
    expect(recorder.splitSocketCount()).toBe(0);
  }, 15_000);

  it("maps a pending session.info onto the winner when the lap did not restart", async () => {
    const { owner, device, session, other } = await sharedRecording(
      "clerk_split_pending_continue",
    );
    const store = new MemoryObjectStore();
    const heldMark = holdNextMarkRecording(database.db);
    const recorder = new SessionRecorder(
      heldMark.db,
      store,
      silentLog,
      1024 * 1024,
    );
    recorder.accept(
      ingested(owner.id, device.id, infoMessage(session.id, 0, 4)),
    );
    for (const [seq, lap, time] of [
      [1, 1, -1],
      [2, 2, 92],
      [3, 3, 93],
      [4, 4, 94],
      [5, 5, 95],
    ] as const) {
      recorder.accept(
        ingested(owner.id, device.id, rawFrame(session.id, seq, lap, time)),
      );
    }
    await recorder.settled();
    await endOwnedSession(database.db, owner.id, other.id, new Date());
    recorder.accept(
      ingested(owner.id, device.id, rawFrame(other.id, 1, 5, 95)),
    );
    await recorder.settled();

    heldMark.arm();
    recorder.accept(ingested(owner.id, device.id, infoMessage(other.id, 0, 4)));
    await heldMark.held;
    recorder.accept(
      ingested(owner.id, device.id, rawFrame(session.id, 6, 1, -1)),
    );
    await waitForEndedDrain(owner.id, session.id, recorder);
    heldMark.release();
    await recorder.settled();
    await recorder.flushAll();

    const winnerId = await openWinner(owner.id, session.id);
    const winner = await linesOf(store, recordingPrefix(owner.id, winnerId));
    expect(
      winner.filter(
        (line) =>
          line.type === "relay.raw_frame" &&
          line.sessionId === other.id &&
          line.seq === 1,
      ),
    ).toHaveLength(1);
    recorder.accept(
      ingested(owner.id, device.id, rawFrame(other.id, 2, 5, 96)),
    );
    await recorder.settled();
    await recorder.flushAll();
    const winnerAfter = await linesOf(
      store,
      recordingPrefix(owner.id, winnerId),
    );
    const previousAfter = await linesOf(
      store,
      recordingPrefix(owner.id, session.id),
    );
    expect(
      winnerAfter.filter(
        (line) =>
          line.type === "relay.raw_frame" &&
          line.sessionId === other.id &&
          line.seq === 2,
      ),
    ).toHaveLength(1);
    expect(
      previousAfter.some(
        (line) =>
          line.type === "relay.raw_frame" &&
          line.sessionId === other.id &&
          line.seq === 2,
      ),
    ).toBe(false);
    recorder.release(owner.id, session.id);
    recorder.release(owner.id, other.id);
    await recorder.settled();
    expect(recorder.bufferCount()).toBe(0);
  }, 15_000);

  it("maps a session.info paused in the ended-recording lookup onto the winner", async () => {
    const { owner, device, session, other } = await sharedRecording(
      "clerk_split_lookup_pause",
    );
    const store = new MemoryObjectStore();
    const heldLookup = holdSelect(database.db, 3);
    const recorder = new SessionRecorder(
      heldLookup.db,
      store,
      silentLog,
      1024 * 1024,
    );
    recorder.accept(
      ingested(owner.id, device.id, infoMessage(session.id, 0, 4)),
    );
    for (const [seq, lap, time] of [
      [1, 1, -1],
      [2, 2, 92],
      [3, 3, 93],
      [4, 4, 94],
      [5, 5, 95],
    ] as const) {
      recorder.accept(
        ingested(owner.id, device.id, rawFrame(session.id, seq, lap, time)),
      );
    }
    await recorder.settled();
    await endOwnedSession(database.db, owner.id, other.id, new Date());
    recorder.accept(
      ingested(owner.id, device.id, rawFrame(other.id, 1, 5, 95)),
    );
    await recorder.settled();

    heldLookup.arm();
    recorder.accept(ingested(owner.id, device.id, infoMessage(other.id, 0, 4)));
    await heldLookup.held;
    recorder.accept(
      ingested(owner.id, device.id, rawFrame(session.id, 6, 1, -1)),
    );
    await waitForEndedDrain(owner.id, session.id, recorder);
    heldLookup.release();
    await recorder.settled();
    await recorder.flushAll();

    const winnerId = await openWinner(owner.id, session.id);
    recorder.accept(
      ingested(owner.id, device.id, rawFrame(other.id, 2, 5, 96)),
    );
    await recorder.settled();
    await recorder.flushAll();
    const winner = await linesOf(store, recordingPrefix(owner.id, winnerId));
    const previous = await linesOf(
      store,
      recordingPrefix(owner.id, session.id),
    );
    expect(
      winner.filter(
        (line) => line.type === "session.info" && line.sessionId === other.id,
      ),
    ).toHaveLength(1);
    expect(
      winner.filter(
        (line) =>
          line.type === "relay.raw_frame" &&
          line.sessionId === other.id &&
          line.seq === 1,
      ),
    ).toHaveLength(1);
    expect(
      winner.filter(
        (line) =>
          line.type === "relay.raw_frame" &&
          line.sessionId === other.id &&
          line.seq === 2,
      ),
    ).toHaveLength(1);
    expect(previous.some((line) => line.sessionId === other.id)).toBe(false);
    recorder.release(owner.id, session.id);
    recorder.release(owner.id, other.id);
    await recorder.settled();
    expect(recorder.bufferCount()).toBe(0);
  }, 15_000);

  it("stores a paused restart session.info on the winner", async () => {
    const { owner, device, session, other } = await sharedRecording(
      "clerk_split_lookup_restart",
    );
    const store = new MemoryObjectStore();
    const heldLookup = holdSelect(database.db, 3);
    const recorder = new SessionRecorder(
      heldLookup.db,
      store,
      silentLog,
      1024 * 1024,
    );
    recorder.accept(
      ingested(owner.id, device.id, infoMessage(session.id, 0, 4)),
    );
    for (const [seq, lap, time] of [
      [1, 1, -1],
      [2, 2, 92],
      [3, 3, 93],
      [4, 4, 94],
      [5, 5, 95],
    ] as const) {
      recorder.accept(
        ingested(owner.id, device.id, rawFrame(session.id, seq, lap, time)),
      );
    }
    await recorder.settled();
    await endOwnedSession(database.db, owner.id, other.id, new Date());
    recorder.accept(
      ingested(owner.id, device.id, rawFrame(other.id, 1, 1, -1)),
    );
    await recorder.settled();

    heldLookup.arm();
    recorder.accept(ingested(owner.id, device.id, infoMessage(other.id, 0, 4)));
    await heldLookup.held;
    recorder.accept(
      ingested(owner.id, device.id, rawFrame(session.id, 6, 1, -1)),
    );
    await waitForEndedDrain(owner.id, session.id, recorder);
    heldLookup.release();
    await recorder.settled();
    await recorder.flushAll();

    const winnerId = await openWinner(owner.id, session.id);
    const winner = await linesOf(store, recordingPrefix(owner.id, winnerId));
    const previous = await linesOf(
      store,
      recordingPrefix(owner.id, session.id),
    );
    expect(
      winner.filter(
        (line) => line.type === "session.info" && line.sessionId === other.id,
      ),
    ).toHaveLength(1);
    expect(
      winner.filter(
        (line) =>
          line.type === "relay.raw_frame" &&
          line.sessionId === other.id &&
          line.seq === 1,
      ),
    ).toHaveLength(1);
    expect(previous.some((line) => line.sessionId === other.id)).toBe(false);
    recorder.release(owner.id, session.id);
    recorder.release(owner.id, other.id);
    await recorder.settled();
    expect(recorder.bufferCount()).toBe(0);
  }, 15_000);

  it("maps a session.info onto the winner when a split starts before the map", async () => {
    const { owner, device, session, other } = await sharedRecording(
      "clerk_split_before_map",
    );
    const store = new MemoryObjectStore();
    const recorder = new SessionRecorder(
      database.db,
      store,
      silentLog,
      1024 * 1024,
    );
    recorder.accept(
      ingested(owner.id, device.id, infoMessage(session.id, 0, 4)),
    );
    for (const [seq, lap, time] of [
      [1, 1, -1],
      [2, 2, 92],
      [3, 3, 93],
      [4, 4, 94],
      [5, 5, 95],
    ] as const) {
      recorder.accept(
        ingested(owner.id, device.id, rawFrame(session.id, seq, lap, time)),
      );
    }
    await recorder.settled();
    await endOwnedSession(database.db, owner.id, other.id, new Date());
    recorder.accept(
      ingested(owner.id, device.id, rawFrame(other.id, 1, 5, 95)),
    );
    await recorder.settled();

    const proto = SessionRecorder.prototype as unknown as {
      recordingAfterPendingSplit: (
        message: IngestedMessage,
        key: string,
        recordingId: string,
      ) => Promise<string>;
    };
    const original = proto.recordingAfterPendingSplit;
    const held = latch();
    const gate = latch();
    let armed = true;
    proto.recordingAfterPendingSplit = async function (
      message,
      key,
      recordingId,
    ) {
      const id = await original.call(this, message, key, recordingId);
      if (armed && message.sessionId === other.id) {
        armed = false;
        held.open();
        await gate.wait;
      }
      return id;
    };
    try {
      recorder.accept(
        ingested(owner.id, device.id, infoMessage(other.id, 0, 4)),
      );
      await held.wait;
      recorder.accept(
        ingested(owner.id, device.id, rawFrame(session.id, 6, 1, -1)),
      );
      for (let step = 0; step < 1000; step += 1) {
        const rows = await listSessionsForOwner(database.db, owner.id);
        const previous = rows.find((row) => row.id === session.id);
        if (previous?.endedAt !== null) {
          break;
        }
        await new Promise((resolve) => {
          setImmediate(resolve);
        });
        if (step === 999) {
          throw new Error("split did not end the shared recording");
        }
      }
      gate.open();
      await recorder.settled();
      await recorder.flushAll();

      const winnerId = await openWinner(owner.id, session.id);
      recorder.accept(
        ingested(owner.id, device.id, rawFrame(other.id, 2, 5, 96)),
      );
      await recorder.settled();
      await recorder.flushAll();
      const winner = await linesOf(store, recordingPrefix(owner.id, winnerId));
      const previous = await linesOf(
        store,
        recordingPrefix(owner.id, session.id),
      );
      expect(
        winner.filter(
          (line) => line.type === "session.info" && line.sessionId === other.id,
        ),
      ).toHaveLength(1);
      expect(
        winner.filter(
          (line) =>
            line.type === "relay.raw_frame" &&
            line.sessionId === other.id &&
            line.seq === 1,
        ),
      ).toHaveLength(1);
      expect(
        winner.filter(
          (line) =>
            line.type === "relay.raw_frame" &&
            line.sessionId === other.id &&
            line.seq === 2,
        ),
      ).toHaveLength(1);
      expect(previous.some((line) => line.sessionId === other.id)).toBe(false);
      recorder.release(owner.id, session.id);
      recorder.release(owner.id, other.id);
      await recorder.settled();
      expect(recorder.bufferCount()).toBe(0);
    } finally {
      gate.open();
      proto.recordingAfterPendingSplit = original;
    }
  }, 15_000);

  it("keeps a shared socket frame that arrives while a split is unmapped", async () => {
    const { owner, device, session, other } = await sharedRecording(
      "clerk_split_unmap_frame",
    );
    const memory = new MemoryObjectStore();
    const prefix = recordingPrefix(owner.id, session.id);
    const flushStarted = latch();
    const flushGate = latch();
    const drainStarted = latch();
    const drainGate = latch();
    let armed = false;
    let chunkPuts = 0;
    const store: ObjectStore = {
      get: (key) => memory.get(key),
      delete: (key) => memory.delete(key),
      list: (keyPrefix) => memory.list(keyPrefix),
      async put(key, body, contentType) {
        if (armed && key.startsWith(`${prefix}chunks/`)) {
          chunkPuts += 1;
          if (chunkPuts === 1) {
            flushStarted.open();
            await flushGate.wait;
          }
          if (chunkPuts === 2) {
            drainStarted.open();
            await drainGate.wait;
          }
        }
        await memory.put(key, body, contentType);
      },
    };
    const recorder = new SessionRecorder(
      database.db,
      store,
      silentLog,
      1024 * 1024,
    );
    recorder.accept(
      ingested(owner.id, device.id, infoMessage(session.id, 0, 4)),
    );
    recorder.accept(ingested(owner.id, device.id, infoMessage(other.id, 0, 4)));
    for (const [seq, lap, time] of [
      [1, 1, -1],
      [2, 2, 92],
      [3, 3, 93],
      [4, 4, 94],
      [5, 5, 95],
    ] as const) {
      recorder.accept(
        ingested(owner.id, device.id, rawFrame(session.id, seq, lap, time)),
      );
    }
    await recorder.settled();
    armed = true;
    recorder.accept(
      ingested(owner.id, device.id, rawFrame(session.id, 6, 1, -1)),
    );
    await flushStarted.wait;
    recorder.accept(
      ingested(owner.id, device.id, rawFrame(other.id, 1, 6, 96)),
    );
    // The split is holding this flush, so settled() cannot return yet.
    // Lap 6 writes a row only after the frame is on the open recording.
    let sawLap = false;
    for (let step = 0; step < 1000 && !sawLap; step += 1) {
      const laps = await listLapsForOwner(database.db, owner.id, session.id);
      sawLap = laps.some((lap) => lap.lapNumber === 6);
      if (!sawLap) {
        await new Promise((resolve) => {
          setImmediate(resolve);
        });
      }
    }
    expect(sawLap).toBe(true);
    flushGate.open();
    await drainStarted.wait;
    recorder.accept(
      ingested(owner.id, device.id, rawFrame(other.id, 2, 1, -1)),
    );
    drainGate.open();
    await recorder.settled();
    await recorder.flushAll();

    const rows = await listSessionsForOwner(database.db, owner.id);
    const open = rows.find(
      (row) =>
        row.iracingSessionKey ===
          iracingSessionKey(sessionPayload(infoMessage(session.id, 0, 4))) &&
        row.endedAt === null,
    );
    expect(open).toBeDefined();
    const winner = await linesOf(
      memory,
      recordingPrefix(owner.id, open?.id ?? ""),
    );
    expect(
      winner.filter(
        (line) =>
          line.type === "relay.raw_frame" &&
          line.sessionId === other.id &&
          line.seq === 2,
      ),
    ).toHaveLength(1);
    expect(await memory.list(recordingPrefix(owner.id, other.id))).toEqual([]);
    recorder.release(owner.id, session.id);
    recorder.release(owner.id, other.id);
    await recorder.settled();
    expect(recorder.bufferCount()).toBe(0);
    expect(recorder.splitSocketCount()).toBe(0);
  });

  it("clears split socket routing after a lap-restart split finishes", async () => {
    const { owner, device, session, other } = await sharedRecording(
      "clerk_split_socket_clear",
    );
    const store = new MemoryObjectStore();
    const recorder = new SessionRecorder(database.db, store, silentLog);
    recorder.accept(
      ingested(owner.id, device.id, infoMessage(session.id, 0, 4)),
    );
    recorder.accept(ingested(owner.id, device.id, infoMessage(other.id, 0, 4)));
    for (const [seq, lap, time] of [
      [1, 1, -1],
      [2, 2, 92],
      [3, 3, 93],
      [4, 4, 94],
      [5, 5, 95],
    ] as const) {
      recorder.accept(
        ingested(owner.id, device.id, rawFrame(session.id, seq, lap, time)),
      );
    }
    await recorder.settled();
    recorder.accept(
      ingested(owner.id, device.id, rawFrame(session.id, 6, 1, -1)),
    );
    await recorder.settled();
    expect(recorder.splitSocketCount()).toBe(0);
    recorder.release(owner.id, session.id);
    recorder.release(owner.id, other.id);
    await recorder.settled();
    expect(recorder.bufferCount()).toBe(0);
  });

  it("routes a lap-restart split onto the recording that claimed the key during drain", async () => {
    const { owner, device, session } = await recordingFor(
      "clerk_split_key_claim",
    );
    const store = new MemoryObjectStore();
    const errors: string[] = [];
    const log = {
      error(_payload: unknown, message?: string) {
        errors.push(message ?? "error");
      },
      info() {},
      warn() {},
    } as unknown as FastifyBaseLogger;
    const recorder = new SessionRecorder(database.db, store, log);
    const spa = infoMessage(session.id, 0, 1);
    await recorder.accept(ingested(owner.id, device.id, spa));
    for (const [seq, lap, time] of [
      [1, 1, -1],
      [2, 2, 92],
      [3, 3, 93],
      [4, 4, 94],
      [5, 5, 95],
    ] as const) {
      await recorder.accept(
        ingested(owner.id, device.id, rawFrame(session.id, seq, lap, time)),
      );
    }
    await recorder.settled();

    const other = await createSession(database.db, {
      ownerUserId: owner.id,
      relayDeviceId: device.id,
      trackName: "unknown",
      carName: "unknown",
      sessionType: "unknown",
      startedAt: new Date("2026-06-01T13:00:00.000Z"),
      recordingObjectKey: null,
    });
    const drainHeld = latch();
    const drainGate = latch();
    let holdDrain = false;
    const drainTarget = recorder as unknown as {
      drain: (
        ownerUserId: string,
        sessionId: string,
        keep: () => boolean,
      ) => Promise<void>;
    };
    const originalDrain = drainTarget.drain.bind(recorder);
    drainTarget.drain = async (ownerUserId, sessionId, keep) => {
      if (holdDrain && sessionId === session.id) {
        holdDrain = false;
        drainHeld.open();
        await drainGate.wait;
      }
      return originalDrain(ownerUserId, sessionId, keep);
    };
    try {
      holdDrain = true;
      recorder.accept(
        ingested(owner.id, device.id, rawFrame(session.id, 6, 1, -1)),
      );
      await drainHeld.wait;
      recorder.accept(
        ingested(owner.id, device.id, infoMessage(other.id, 0, 1)),
      );
      for (let step = 0; step < 1000; step += 1) {
        const rows = await listSessionsForOwner(database.db, owner.id);
        if (
          rows.find((row) => row.id === other.id)?.iracingSessionKey ===
          iracingSessionKey(sessionPayload(spa))
        ) {
          break;
        }
        await new Promise((resolve) => {
          setImmediate(resolve);
        });
        if (step === 999) {
          throw new Error("claiming connection did not attach the key");
        }
      }
      drainGate.open();
      await recorder.settled();
      recorder.accept(
        ingested(owner.id, device.id, rawFrame(session.id, 7, 2, 82)),
      );
      recorder.accept(
        ingested(owner.id, device.id, rawFrame(other.id, 1, 2, 83)),
      );
      await recorder.settled();
      await recorder.flushAll();

      expect(errors).toEqual([]);
      const rows = await listSessionsForOwner(database.db, owner.id);
      expect(rows.find((row) => row.id === session.id)?.endedAt).not.toBeNull();
      const open = rows.filter(
        (row) =>
          row.endedAt === null &&
          row.iracingSessionKey === iracingSessionKey(sessionPayload(spa)),
      );
      expect(open).toHaveLength(1);
      expect(open[0]?.id).toBe(other.id);

      const endedLines = await linesOf(
        store,
        recordingPrefix(owner.id, session.id),
      );
      const openLines = await linesOf(
        store,
        recordingPrefix(owner.id, other.id),
      );
      expect(
        endedLines.some(
          (line) =>
            line.type === "relay.raw_frame" &&
            line.sessionId === session.id &&
            line.seq === 6,
        ),
      ).toBe(false);
      expect(
        endedLines.some(
          (line) =>
            line.type === "relay.raw_frame" &&
            line.sessionId === session.id &&
            line.seq === 7,
        ),
      ).toBe(false);
      expect(
        openLines.some(
          (line) =>
            line.type === "relay.raw_frame" &&
            line.sessionId === session.id &&
            line.seq === 6,
        ),
      ).toBe(true);
      expect(
        openLines.some(
          (line) =>
            line.type === "relay.raw_frame" &&
            line.sessionId === session.id &&
            line.seq === 7,
        ),
      ).toBe(true);
      expect(
        openLines.some(
          (line) =>
            line.type === "relay.raw_frame" &&
            line.sessionId === other.id &&
            line.seq === 1,
        ),
      ).toBe(true);
    } finally {
      drainGate.open();
      drainTarget.drain = originalDrain;
    }
  }, 15_000);

  it("opens a fresh recording when the split winner ends before the remap", async () => {
    const { owner, device, session } = await recordingFor(
      "clerk_split_winner_ended",
    );
    const store = new MemoryObjectStore();
    const errors: string[] = [];
    const log = {
      error(_payload: unknown, message?: string) {
        errors.push(message ?? "error");
      },
      info() {},
      warn() {},
    } as unknown as FastifyBaseLogger;
    const heldMark = holdNextMarkRecording(database.db);
    const recorder = new SessionRecorder(heldMark.db, store, log, 1024 * 1024);
    const spa = infoMessage(session.id, 0, 1);
    await recorder.accept(ingested(owner.id, device.id, spa));
    for (const [seq, lap, time] of [
      [1, 1, -1],
      [2, 2, 92],
      [3, 3, 93],
      [4, 4, 94],
      [5, 5, 95],
    ] as const) {
      await recorder.accept(
        ingested(owner.id, device.id, rawFrame(session.id, seq, lap, time)),
      );
    }
    await recorder.settled();

    const other = await createSession(database.db, {
      ownerUserId: owner.id,
      relayDeviceId: device.id,
      trackName: "unknown",
      carName: "unknown",
      sessionType: "unknown",
      startedAt: new Date("2026-06-01T13:00:00.000Z"),
      recordingObjectKey: null,
    });
    const drainHeld = latch();
    const drainGate = latch();
    let holdDrain = false;
    const drainTarget = recorder as unknown as {
      drain: (
        ownerUserId: string,
        sessionId: string,
        keep: () => boolean,
      ) => Promise<void>;
    };
    const originalDrain = drainTarget.drain.bind(recorder);
    drainTarget.drain = async (ownerUserId, sessionId, keep) => {
      if (holdDrain && sessionId === session.id) {
        holdDrain = false;
        drainHeld.open();
        await drainGate.wait;
      }
      return originalDrain(ownerUserId, sessionId, keep);
    };
    try {
      holdDrain = true;
      recorder.accept(
        ingested(owner.id, device.id, rawFrame(session.id, 6, 1, -1)),
      );
      await drainHeld.wait;
      recorder.accept(
        ingested(owner.id, device.id, infoMessage(other.id, 0, 1)),
      );
      // A time limit, not a poll count: a busy database outlasts 1,000 polls.
      const claimBy = Date.now() + 10_000;
      for (;;) {
        const rows = await listSessionsForOwner(database.db, owner.id);
        // The key comes first and the claim's own mark after it. Arming between
        // the two would hold that one and block this connection for good.
        const claimed = rows.find((row) => row.id === other.id);
        if (
          claimed?.iracingSessionKey ===
            iracingSessionKey(sessionPayload(spa)) &&
          claimed.recordingObjectKey !== null
        ) {
          break;
        }
        await new Promise((resolve) => {
          setImmediate(resolve);
        });
        if (Date.now() > claimBy) {
          throw new Error("claiming connection did not attach the key");
        }
      }
      heldMark.arm();
      drainGate.open();
      await heldMark.held;
      recorder.accept(
        ingested(owner.id, device.id, infoMessage(other.id, 1, 2)),
      );
      const endBy = Date.now() + 10_000;
      for (;;) {
        const rows = await listSessionsForOwner(database.db, owner.id);
        if (rows.find((row) => row.id === other.id)?.endedAt !== null) {
          break;
        }
        await new Promise((resolve) => {
          setImmediate(resolve);
        });
        if (Date.now() > endBy) {
          throw new Error("winner recording did not end");
        }
      }
      heldMark.release();
      await recorder.settled();
      recorder.accept(
        ingested(owner.id, device.id, rawFrame(session.id, 7, 2, 82)),
      );
      await recorder.settled();
      await recorder.flushAll();

      expect(errors).toEqual([]);
      const rows = await listSessionsForOwner(database.db, owner.id);
      expect(rows.find((row) => row.id === session.id)?.endedAt).not.toBeNull();
      expect(rows.find((row) => row.id === other.id)?.endedAt).not.toBeNull();
      const open = rows.filter(
        (row) =>
          row.endedAt === null &&
          row.iracingSessionKey === iracingSessionKey(sessionPayload(spa)),
      );
      expect(open).toHaveLength(1);
      expect(open[0]?.id).not.toBe(session.id);
      expect(open[0]?.id).not.toBe(other.id);

      const endedLines = await linesOf(
        store,
        recordingPrefix(owner.id, session.id),
      );
      const winnerLines = await linesOf(
        store,
        recordingPrefix(owner.id, other.id),
      );
      const freshLines = await linesOf(
        store,
        recordingPrefix(owner.id, open[0]?.id ?? ""),
      );
      const restartOn = (
        lines: Array<{ type: string; sessionId: string; seq: number }>,
        seq: number,
      ) =>
        lines.filter(
          (line) =>
            line.type === "relay.raw_frame" &&
            line.sessionId === session.id &&
            line.seq === seq,
        );
      expect(restartOn(endedLines, 6)).toHaveLength(0);
      expect(restartOn(endedLines, 7)).toHaveLength(0);
      expect(restartOn(winnerLines, 6)).toHaveLength(0);
      expect(restartOn(winnerLines, 7)).toHaveLength(0);
      expect(restartOn(freshLines, 6)).toHaveLength(1);
      expect(restartOn(freshLines, 7)).toHaveLength(1);
    } finally {
      drainGate.open();
      heldMark.release();
      drainTarget.drain = originalDrain;
    }
  }, 30_000);

  it("follows the current mapping when the split winner splits before the restart append", async () => {
    const { owner, device, session } = await recordingFor(
      "clerk_split_winner_resplit",
    );
    const store = new MemoryObjectStore();
    const errors: string[] = [];
    const log = {
      error(_payload: unknown, message?: string) {
        errors.push(message ?? "error");
      },
      info() {},
      warn() {},
    } as unknown as FastifyBaseLogger;
    const recorder = new SessionRecorder(database.db, store, log, 1024 * 1024);
    const spa = infoMessage(session.id, 0, 1);
    await recorder.accept(ingested(owner.id, device.id, spa));
    for (const [seq, lap, time] of [
      [1, 1, -1],
      [2, 2, 92],
      [3, 3, 93],
      [4, 4, 94],
      [5, 5, 95],
    ] as const) {
      await recorder.accept(
        ingested(owner.id, device.id, rawFrame(session.id, seq, lap, time)),
      );
    }
    await recorder.settled();

    const other = await createSession(database.db, {
      ownerUserId: owner.id,
      relayDeviceId: device.id,
      trackName: "unknown",
      carName: "unknown",
      sessionType: "unknown",
      startedAt: new Date("2026-06-01T13:00:00.000Z"),
      recordingObjectKey: null,
    });
    const drainHeld = latch();
    const drainGate = latch();
    let holdDrain = false;
    const drainTarget = recorder as unknown as {
      drain: (
        ownerUserId: string,
        sessionId: string,
        keep: () => boolean,
      ) => Promise<void>;
    };
    const originalDrain = drainTarget.drain.bind(recorder);
    drainTarget.drain = async (ownerUserId, sessionId, keep) => {
      if (holdDrain && sessionId === session.id) {
        holdDrain = false;
        drainHeld.open();
        await drainGate.wait;
      }
      return originalDrain(ownerUserId, sessionId, keep);
    };
    const appendHeld = latch();
    const appendGate = latch();
    let holdAppend = false;
    const appendTarget = recorder as unknown as {
      append: (
        ownerUserId: string,
        sessionId: string,
        line: string,
      ) => Promise<void>;
    };
    const originalAppend = appendTarget.append.bind(recorder);
    appendTarget.append = async (ownerUserId, sessionId, line) => {
      await originalAppend(ownerUserId, sessionId, line);
      if (
        holdAppend &&
        sessionId === other.id &&
        line.includes('"type":"session.info"')
      ) {
        holdAppend = false;
        appendHeld.open();
        await appendGate.wait;
      }
    };
    try {
      holdDrain = true;
      recorder.accept(
        ingested(owner.id, device.id, rawFrame(session.id, 6, 1, -1)),
      );
      await drainHeld.wait;
      recorder.accept(
        ingested(owner.id, device.id, infoMessage(other.id, 0, 1)),
      );
      for (let step = 0; step < 1000; step += 1) {
        const rows = await listSessionsForOwner(database.db, owner.id);
        if (
          rows.find((row) => row.id === other.id)?.iracingSessionKey ===
          iracingSessionKey(sessionPayload(spa))
        ) {
          break;
        }
        await new Promise((resolve) => {
          setImmediate(resolve);
        });
        if (step === 999) {
          throw new Error("claiming connection did not attach the key");
        }
      }
      for (const [seq, lap, time] of [
        [1, 1, -1],
        [2, 2, 92],
        [3, 3, 93],
        [4, 4, 94],
        [5, 5, 95],
      ] as const) {
        recorder.accept(
          ingested(owner.id, device.id, rawFrame(other.id, seq, lap, time)),
        );
      }
      const tails = recorder as unknown as {
        tail: Map<string, Promise<void>>;
      };
      await tails.tail.get(other.id);
      holdAppend = true;
      drainGate.open();
      await appendHeld.wait;
      recorder.accept(
        ingested(owner.id, device.id, rawFrame(other.id, 6, 1, -1)),
      );
      let nextId = "";
      for (let step = 0; step < 1000; step += 1) {
        const rows = await listSessionsForOwner(database.db, owner.id);
        const ended = rows.find((row) => row.id === other.id)?.endedAt !== null;
        const open = rows.find(
          (row) =>
            row.endedAt === null &&
            row.id !== session.id &&
            row.id !== other.id &&
            row.iracingSessionKey === iracingSessionKey(sessionPayload(spa)),
        );
        if (ended && open !== undefined) {
          nextId = open.id;
          break;
        }
        await new Promise((resolve) => {
          setImmediate(resolve);
        });
        if (step === 999) {
          throw new Error("winner recording did not split");
        }
      }
      appendGate.open();
      await recorder.settled();
      await recorder.flushAll();

      expect(errors).toEqual([]);
      const rows = await listSessionsForOwner(database.db, owner.id);
      expect(rows.find((row) => row.id === session.id)?.endedAt).not.toBeNull();
      expect(rows.find((row) => row.id === other.id)?.endedAt).not.toBeNull();
      expect(rows.find((row) => row.id === nextId)?.endedAt).toBeNull();

      const endedLines = await linesOf(
        store,
        recordingPrefix(owner.id, session.id),
      );
      const winnerLines = await linesOf(
        store,
        recordingPrefix(owner.id, other.id),
      );
      const currentLines = await linesOf(
        store,
        recordingPrefix(owner.id, nextId),
      );
      const restartOn = (
        lines: Array<{ type: string; sessionId: string; seq: number }>,
      ) =>
        lines.filter(
          (line) =>
            line.type === "relay.raw_frame" &&
            line.sessionId === session.id &&
            line.seq === 6,
        );
      expect(restartOn(endedLines)).toHaveLength(0);
      expect(restartOn(winnerLines)).toHaveLength(0);
      expect(restartOn(currentLines)).toHaveLength(1);
    } finally {
      drainGate.open();
      appendGate.open();
      drainTarget.drain = originalDrain;
      appendTarget.append = originalAppend;
    }
  }, 15_000);

  it("joins the winning recording when two unkeyed connections attach the same key", async () => {
    const owner = await createUser(database.db, "clerk_attach_race");
    const device = await createRelayDevice(database.db, owner.id, "rig");
    const first = await createSession(database.db, {
      ownerUserId: owner.id,
      relayDeviceId: device.id,
      trackName: "unknown",
      carName: "unknown",
      sessionType: "unknown",
      startedAt: new Date("2026-06-01T12:00:00.000Z"),
      recordingObjectKey: null,
    });
    const second = await createSession(database.db, {
      ownerUserId: owner.id,
      relayDeviceId: device.id,
      trackName: "unknown",
      carName: "unknown",
      sessionType: "unknown",
      startedAt: new Date("2026-06-01T12:00:01.000Z"),
      recordingObjectKey: null,
    });
    const store = new MemoryObjectStore();
    const errors: string[] = [];
    const log = {
      error(_payload: unknown, message?: string) {
        errors.push(message ?? "error");
      },
      info() {},
      warn() {},
    } as unknown as FastifyBaseLogger;
    const heldAttach = holdAttachIracingSession(database.db);
    const recorder = new SessionRecorder(
      heldAttach.db,
      store,
      log,
      1024 * 1024,
    );
    const spa = infoMessage(first.id, 0, 1);
    try {
      recorder.accept(
        ingested(owner.id, device.id, rawFrame(second.id, 0, 1, 91)),
      );
      await recorder.settled();
      heldAttach.arm();
      recorder.accept(ingested(owner.id, device.id, spa));
      recorder.accept(
        ingested(owner.id, device.id, infoMessage(second.id, 1, 1)),
      );
      await waitUntil(() => heldAttach.heldCount() === 2);
      heldAttach.release(0);
      for (let step = 0; step < 1000; step += 1) {
        const rows = await listSessionsForOwner(database.db, owner.id);
        const keyed = rows.filter(
          (row) =>
            row.endedAt === null &&
            row.iracingSessionKey === iracingSessionKey(sessionPayload(spa)),
        );
        if (keyed.length === 1) {
          break;
        }
        await new Promise((resolve) => {
          setImmediate(resolve);
        });
        if (step === 999) {
          throw new Error("first attach did not claim the key");
        }
      }
      heldAttach.release(1);
      await recorder.settled();
      recorder.accept(
        ingested(owner.id, device.id, rawFrame(first.id, 1, 2, 92)),
      );
      recorder.accept(
        ingested(owner.id, device.id, rawFrame(second.id, 2, 2, 93)),
      );
      await recorder.settled();
      await recorder.flushAll();

      expect(errors).toEqual([]);
      const rows = await listSessionsForOwner(database.db, owner.id);
      const open = rows.filter(
        (row) =>
          row.endedAt === null &&
          row.iracingSessionKey === iracingSessionKey(sessionPayload(spa)),
      );
      expect(open).toHaveLength(1);
      expect(recorder.socketCount()).toBe(2);
      const winnerId = open[0]?.id ?? "";
      const loserId = winnerId === first.id ? second.id : first.id;
      expect(rows.find((row) => row.id === loserId)?.endedAt).not.toBeNull();
      const winnerLines = await linesOf(
        store,
        recordingPrefix(owner.id, winnerId),
      );
      expect(
        winnerLines.some(
          (line) =>
            line.type === "relay.raw_frame" &&
            line.sessionId === second.id &&
            line.seq === 0,
        ),
      ).toBe(true);
      expect(
        winnerLines.some(
          (line) =>
            line.type === "relay.raw_frame" &&
            line.sessionId === first.id &&
            line.seq === 1,
        ),
      ).toBe(true);
      expect(
        winnerLines.some(
          (line) =>
            line.type === "relay.raw_frame" &&
            line.sessionId === second.id &&
            line.seq === 2,
        ),
      ).toBe(true);
    } finally {
      heldAttach.releaseAll();
    }
  }, 15_000);
});

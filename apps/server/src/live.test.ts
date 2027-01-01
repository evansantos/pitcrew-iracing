import { readFileSync } from "node:fs";
import type { FastifyBaseLogger } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_LIVE_LIMITS,
  LIVE_CLOSE,
  LIVE_STREAM_ID,
  LIVE_TICKET,
  LiveHub,
  type LiveLimits,
  type LiveMessage,
  type LiveSocket,
  LiveTicketStore,
} from "./live.js";

const canonical = JSON.parse(
  readFileSync(
    new URL(
      "../../../packages/protocol/fixtures/canonical.json",
      import.meta.url,
    ),
    "utf8",
  ),
) as Record<string, LiveMessage>;

const silentLog = {
  info() {},
  debug() {},
  warn() {},
  error() {},
} as unknown as FastifyBaseLogger;

function message(
  key: "sessionInfo" | "domainSnapshot" | "strategy" | "pitEvent" | "lapEvent",
  sessionId: string,
  seq: number,
  streamId = "source",
): LiveMessage {
  const base = canonical[key];
  if (base === undefined) {
    throw new Error(`missing fixture ${key}`);
  }
  return { ...base, sessionId, seq, streamId } as LiveMessage;
}

class FakeSocket implements LiveSocket {
  readyState = 1;
  bufferedAmount = 0;
  readonly sent: Array<LiveMessage & { streamId: string; seq: number }> = [];
  readonly sentTimes: number[] = [];
  closedWith: { code?: number; reason?: string } | null = null;
  private readonly closeListeners: Array<() => void> = [];

  send(data: string): void {
    this.sent.push(JSON.parse(data));
    this.sentTimes.push(Date.now());
  }

  close(code?: number, reason?: string): void {
    if (this.readyState !== 1) {
      return;
    }
    this.readyState = 3;
    this.closedWith = { code, reason };
    for (const listener of this.closeListeners) {
      listener();
    }
  }

  on(_event: "close", listener: () => void): this {
    this.closeListeners.push(listener);
    return this;
  }

  types(): string[] {
    return this.sent.map((sent) => sent.type);
  }
}

describe("LiveHub", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-09T12:00:00.000Z"));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  function hub(limits: Partial<LiveLimits> = {}) {
    return new LiveHub({ ...DEFAULT_LIVE_LIMITS, ...limits }, () => Date.now());
  }

  function viewer(
    live: LiveHub,
    sessionId: string,
    userId = "user-1",
  ): FakeSocket {
    const socket = new FakeSocket();
    live.attach(socket, { userId, sessionId }, silentLog);
    return socket;
  }

  it("caches no values of one event for the next with the same number", () => {
    const live = hub();
    const info = (seq: number, trackId: number) => {
      const sent = message("sessionInfo", "session-a", seq);
      if (sent.type !== "session.info") {
        throw new Error("expected session.info");
      }
      const { track } = sent.payload;
      return {
        ...sent,
        payload: { ...sent.payload, track: { ...track, id: trackId } },
      };
    };
    const num = info(0, 1).payload.session.num;
    live.publish(info(0, 1));
    live.publish(message("strategy", "session-a", 1), num);
    // Another track, and the same session number.
    live.publish(info(2, 2));
    const spectator = new FakeSocket();
    live.attach(
      spectator,
      {
        userId: "user-1",
        sessionId: "session-a",
        shareLink: { id: "link", maxViewers: 5, expiresAt: Date.now() + 1e6 },
      },
      silentLog,
    );
    const owner = viewer(live, "session-a");
    expect(spectator.types()).toEqual(["session.info"]);
    expect(owner.types()).toContain("strategy.recommendation");
    vi.advanceTimersByTime(1000);
    live.publish(message("strategy", "session-a", 3), num);
    expect(spectator.types()).toEqual([
      "session.info",
      "strategy.recommendation",
    ]);
    live.closeAll();
  });

  it("keeps the track's shape for spectators when the event changes", () => {
    const live = hub();
    const info = (seq: number, num: number) => {
      const sent = message("sessionInfo", "session-a", seq);
      if (sent.type !== "session.info") {
        throw new Error("expected session.info");
      }
      const { session } = sent.payload;
      return {
        ...sent,
        payload: { ...sent.payload, session: { ...session, num } },
      };
    };
    live.publish(info(0, 0));
    const { id, configName } = info(0, 0).payload.track;
    const points = [
      [0, 0],
      [100, 0],
      [100, 50],
    ];
    live.publish({
      ...message("domainSnapshot", "session-a", 1),
      type: "track.outline",
      payload: { trackId: id, configName, points },
    } as LiveMessage);
    // Practice to race on the same track: the shape is not sent again.
    live.publish(info(2, 2));
    const spectator = new FakeSocket();
    live.attach(
      spectator,
      {
        userId: "user-1",
        sessionId: "session-a",
        shareLink: { id: "link", maxViewers: 5, expiresAt: Date.now() + 1e6 },
      },
      silentLog,
    );
    expect(spectator.types()).toEqual(["session.info", "track.outline"]);
    expect(spectator.sent[1]?.payload).toMatchObject({ trackId: id, points });
    live.closeAll();
  });

  it("gives a spectator no stream just because it runs under their session's id", () => {
    const live = hub();
    const connected = new Set(["relay-a", "relay-b"]);
    live.isRelayConnected = (id) => connected.has(id);
    // Both relays record the practice, which has relay-a's own id.
    live.follow("relay-a", "relay-a", "practice");
    live.follow("relay-b", "relay-a", "practice");
    const spectator = new FakeSocket();
    live.attach(
      spectator,
      {
        userId: "user-1",
        sessionId: "relay-a",
        shareLink: { id: "link", maxViewers: 5, expiresAt: Date.now() + 1e6 },
      },
      silentLog,
    );
    const owner = viewer(live, "relay-a");

    // relay-a goes into the race. The code stays with the practice.
    live.follow("relay-a", "race", "race");
    live.publish(message("lapEvent", "relay-b", 0));
    expect(spectator.types()).toEqual(["event.lap"]);
    // The practice has no relay left, and relay-a is still there.
    connected.delete("relay-b");
    live.relayClosed();
    live.publish(message("lapEvent", "relay-a", 0));
    expect(spectator.types()).toEqual(["event.lap"]);
    expect(owner.types().filter((type) => type === "event.lap")).toHaveLength(
      2,
    );
    live.closeAll();
  });

  it("sends a viewer only its own session's messages", () => {
    const live = hub();
    const mine = viewer(live, "session-a");
    const theirs = viewer(live, "session-b", "user-2");

    live.publish(message("sessionInfo", "session-a", 0));
    live.publish(message("domainSnapshot", "session-a", 1));
    live.publish(message("pitEvent", "session-a", 2));
    live.publish(message("lapEvent", "session-b", 0));

    expect(mine.types()).toEqual([
      "session.info",
      "domain.snapshot",
      "event.pit",
    ]);
    expect(mine.sent.every((sent) => sent.sessionId === "session-a")).toBe(
      true,
    );
    expect(theirs.types()).toEqual(["event.lap"]);
    expect(theirs.sent[0]?.sessionId).toBe("session-b");
  });

  it("re-stamps each viewer's messages onto its own stream and keeps the session id", () => {
    const live = hub();
    const first = viewer(live, "session-a");
    live.publish(message("pitEvent", "session-a", 7, "relay"));
    const second = viewer(live, "session-a");
    live.publish(message("lapEvent", "session-a", 8, "relay"));

    expect(first.sent.map(({ streamId, seq }) => [streamId, seq])).toEqual([
      [LIVE_STREAM_ID, 0],
      [LIVE_STREAM_ID, 1],
    ]);
    expect(second.sent.map(({ streamId, seq }) => [streamId, seq])).toEqual([
      [LIVE_STREAM_ID, 0],
    ]);
    const source = message("lapEvent", "session-a", 8, "relay");
    expect(second.sent[0]).toEqual({
      ...source,
      streamId: LIVE_STREAM_ID,
      seq: 0,
    });
  });

  it("gives a reconnecting viewer the latest info, snapshot and strategy at once", () => {
    const live = hub();
    live.publish(message("sessionInfo", "session-a", 0));
    live.publish(message("domainSnapshot", "session-a", 1));
    live.publish(message("strategy", "session-a", 2));
    live.publish(message("pitEvent", "session-a", 3));
    vi.advanceTimersByTime(1000);
    live.publish(message("domainSnapshot", "session-a", 4));

    const first = viewer(live, "session-a");
    first.close(1006);
    const again = viewer(live, "session-a");

    expect(again.types()).toEqual([
      "session.info",
      "domain.snapshot",
      "strategy.recommendation",
    ]);
    // Events are not replayed, and the snapshot is the newest one.
    expect(again.sent[1]?.sentAt).toBe(
      message("domainSnapshot", "session-a", 4).sentAt,
    );
    expect(live.viewerCount("session-a")).toBe(1);
  });

  it("drops repeated and older messages so nothing is sent twice", () => {
    const live = hub();
    const socket = viewer(live, "session-a");

    expect(live.publish(message("pitEvent", "session-a", 5))).toBe(true);
    expect(live.publish(message("pitEvent", "session-a", 5))).toBe(false);
    expect(live.publish(message("lapEvent", "session-a", 4))).toBe(false);
    expect(
      live.publish(message("lapEvent", "session-a", 4, "other-stream")),
    ).toBe(true);

    expect(socket.types()).toEqual(["event.pit", "event.lap"]);
    expect(live.metrics().duplicatesDropped).toBe(2);
  });

  it("does not send a viewer a pending snapshot it already got on connect", () => {
    const live = hub();
    live.publish(message("domainSnapshot", "session-a", 0));
    live.publish(message("domainSnapshot", "session-a", 1));
    // Snapshot 1 is now waiting for the throttle.
    const socket = viewer(live, "session-a");
    expect(socket.sent.map((sent) => sent.type)).toEqual(["domain.snapshot"]);

    vi.advanceTimersByTime(1000);
    expect(socket.sent).toHaveLength(1);
  });

  it("throttles snapshots to sendHz and ends on the newest one", () => {
    const live = hub({ sendHz: 15 });
    const socket = viewer(live, "session-a");

    // A relay at 100 Hz for one second, each snapshot tagged by its lap.
    for (let seq = 0; seq < 100; seq += 1) {
      const snapshot = message("domainSnapshot", "session-a", seq);
      live.publish({
        ...snapshot,
        payload: { ...snapshot.payload, lap: seq },
      } as LiveMessage);
      vi.advanceTimersByTime(10);
    }
    vi.advanceTimersByTime(1000);

    const gaps = socket.sentTimes.slice(1).map((at, i) => {
      const previous = socket.sentTimes[i] ?? at;
      return at - previous;
    });
    expect(Math.min(...gaps)).toBeGreaterThanOrEqual(Math.floor(1000 / 15));
    expect(socket.sent.length).toBeGreaterThanOrEqual(14);
    expect(socket.sent.length).toBeLessThanOrEqual(17);
    expect(live.metrics().published).toBe(100);

    const last = socket.sent.at(-1) as { payload: { lap: number } };
    expect(last.payload.lap).toBe(99);
  });

  it("throttles each session on its own", () => {
    const live = hub({ sendHz: 10 });
    const a = viewer(live, "session-a");
    const b = viewer(live, "session-b");
    live.publish(message("domainSnapshot", "session-a", 0));
    live.publish(message("domainSnapshot", "session-b", 0));
    expect(a.sent).toHaveLength(1);
    expect(b.sent).toHaveLength(1);
  });

  it("sends events at once and in order, without throttling", () => {
    const live = hub({ sendHz: 10 });
    const socket = viewer(live, "session-a");
    live.publish(message("domainSnapshot", "session-a", 0));
    live.publish(message("domainSnapshot", "session-a", 1));
    live.publish(message("pitEvent", "session-a", 2));
    live.publish(message("lapEvent", "session-a", 3));
    live.publish(message("pitEvent", "session-a", 4));

    expect(socket.types()).toEqual([
      "domain.snapshot",
      "event.pit",
      "event.lap",
      "event.pit",
    ]);
    vi.advanceTimersByTime(100);
    expect(socket.types().at(-1)).toBe("domain.snapshot");
  });

  it("skips snapshots for a backed-up viewer but still sends events", () => {
    const live = hub();
    const socket = viewer(live, "session-a");
    socket.bufferedAmount = DEFAULT_LIVE_LIMITS.softBufferedBytes + 1;

    live.publish(message("domainSnapshot", "session-a", 0));
    live.publish(message("pitEvent", "session-a", 1));

    expect(socket.types()).toEqual(["event.pit"]);
    expect(live.metrics().skippedSlow).toBe(1);

    socket.bufferedAmount = 0;
    vi.advanceTimersByTime(1000);
    live.publish(message("domainSnapshot", "session-a", 2));
    expect(socket.types()).toEqual(["event.pit", "domain.snapshot"]);
  });

  it("sends a backed-up viewer session info, which may not change again", () => {
    const live = hub();
    const socket = viewer(live, "session-a");
    socket.bufferedAmount = DEFAULT_LIVE_LIMITS.softBufferedBytes + 1;

    live.publish(message("sessionInfo", "session-a", 0));

    expect(socket.types()).toEqual(["session.info"]);
    expect(live.metrics().skippedSlow).toBe(0);
  });

  it("closes a viewer that is far too slow", () => {
    const live = hub();
    const socket = viewer(live, "session-a");
    socket.bufferedAmount = DEFAULT_LIVE_LIMITS.hardBufferedBytes + 1;

    live.publish(message("pitEvent", "session-a", 0));

    expect(socket.sent).toHaveLength(0);
    expect(socket.closedWith).toEqual({
      code: LIVE_CLOSE.tryAgainLater,
      reason: "slow_consumer",
    });
    expect(live.viewerCount("session-a")).toBe(0);
  });

  it("refuses viewers past the per-session limit", () => {
    const live = hub({ maxViewersPerSession: 2 });
    viewer(live, "session-a");
    viewer(live, "session-a");
    const extra = viewer(live, "session-a");

    expect(extra.closedWith).toEqual({
      code: LIVE_CLOSE.tryAgainLater,
      reason: "too_many_viewers",
    });
    expect(live.viewerCount("session-a")).toBe(2);
    expect(live.metrics().refusedViewers).toBe(1);
  });

  it("closes viewers when their session ends, and forgets it", () => {
    const live = hub();
    const socket = viewer(live, "session-a");
    live.publish(message("domainSnapshot", "session-a", 0));
    live.publish(message("domainSnapshot", "session-a", 1));

    live.endSession("session-a");
    vi.advanceTimersByTime(1000);

    expect(socket.closedWith?.code).toBe(LIVE_CLOSE.sessionEnded);
    expect(socket.sent).toHaveLength(1);
    expect(live.metrics().sessions).toBe(0);
  });

  it("closes every viewer on shutdown", () => {
    const live = hub();
    const a = viewer(live, "session-a");
    const b = viewer(live, "session-b");
    live.closeAll();
    expect(a.closedWith?.code).toBe(LIVE_CLOSE.goingAway);
    expect(b.closedWith?.code).toBe(LIVE_CLOSE.goingAway);
    expect(live.metrics()).toMatchObject({ sessions: 0, viewers: 0 });
  });

  it("forgets sessions nobody has watched or published to for a while", () => {
    const live = hub({ idleSessionMs: 60_000 });
    live.publish(message("sessionInfo", "session-a", 0));
    const watcher = viewer(live, "session-b");

    vi.advanceTimersByTime(120_000);
    live.publish(message("sessionInfo", "session-c", 0));

    expect(live.metrics().sessions).toBe(2);
    expect(viewer(live, "session-a").sent).toHaveLength(0);
    expect(watcher.closedWith).toBeNull();
  });

  it("keeps session info while a relay is connected, however long it is quiet", () => {
    const live = hub({ idleSessionMs: 60_000 });
    let connected = true;
    live.isRelayConnected = (sessionId) =>
      sessionId === "session-a" && connected;
    live.publish(message("sessionInfo", "session-a", 0));

    vi.advanceTimersByTime(16 * 60_000);
    live.publish(message("pitEvent", "session-b", 0));
    const late = viewer(live, "session-a");
    expect(late.types()).toEqual(["session.info"]);
    late.close();

    connected = false;
    vi.advanceTimersByTime(120_000);
    live.publish(message("pitEvent", "session-b", 1));
    expect(viewer(live, "session-a").sent).toHaveLength(0);
  });

  describe("withdrawn consent", () => {
    const pit = {
      stops: 0,
      lastStopLap: null,
      inPitLane: false,
      lastPitLaneTimeS: null,
      stintLaps: null,
    };

    function rival(carIdx: number, displayName: string) {
      return {
        carIdx,
        carClass: "GT3",
        carNumber: String(carIdx),
        label: `#${carIdx}`,
        overallPosition: carIdx,
        classPosition: carIdx,
        lapCountSource: null,
        gapToClassLeaderS: null,
        intervalToCarAheadS: null,
        lapsToClassLeader: null,
        recentPaceS: null,
        pit,
        gapToPlayerS: null,
        lapsAheadOfPlayer: null,
        lapsBehindPlayer: null,
        gapTrend: null,
        consent: true,
        displayName,
      };
    }

    function strategyWith(names: Record<number, string>) {
      const base = message("strategy", "session-a", 0, "engine");
      const none = {
        status: "insufficient_data",
        reason: "no_gap",
        targetCarIdx: null,
      };
      return {
        ...base,
        payload: {
          ...base.payload,
          rivals: {
            status: "ok",
            playerClass: "GT3",
            player: null,
            rivals: Object.entries(names).map(([idx, name]) =>
              rival(Number(idx), name),
            ),
            pitLoss: null,
            degradation: null,
            undercut: none,
            overcut: none,
          },
        },
      } as unknown as LiveMessage;
    }

    function infoWith(seq: number, names: Record<number, string | null>) {
      const base = message("sessionInfo", "session-a", seq);
      return {
        ...base,
        payload: {
          ...base.payload,
          drivers: Object.entries(names).map(([idx, displayName]) => ({
            carIdx: Number(idx),
            carNumber: idx,
            carClass: "GT3",
            carScreenName: "Test GT3",
            consent: displayName !== null,
            displayName,
          })),
        },
      } as unknown as LiveMessage;
    }

    it("takes the name out of the cached strategy for a viewer who joins later", () => {
      const live = hub();
      live.publish(infoWith(0, { 4: "Alice Consented", 5: "Bob Consented" }));
      live.publish(strategyWith({ 4: "Alice Consented", 5: "Bob Consented" }));

      live.publish(infoWith(1, { 4: null, 5: "Bob Consented" }));

      const { sent } = viewer(live, "session-a");
      expect(sent.map((each) => each.type)).toEqual([
        "session.info",
        "strategy.recommendation",
      ]);
      expect(JSON.stringify(sent)).not.toContain("Alice");
      expect(sent[1]).toMatchObject({
        payload: {
          rivals: {
            rivals: [
              { carIdx: 4, label: "#4", consent: false, displayName: null },
              { carIdx: 5, consent: true, displayName: "Bob Consented" },
            ],
          },
        },
      });
    });

    it("takes the name out of the cached snapshot too", () => {
      const live = hub();
      const base = message("domainSnapshot", "session-a", 0, "snapshots");
      const car = (carIdx: number, displayName: string) => ({
        carIdx,
        carNumber: String(carIdx),
        position: carIdx,
        lapDistPct: 0.5,
        consent: true,
        displayName,
      });
      live.publish({
        ...base,
        payload: {
          ...base.payload,
          opponents: [car(4, "Alice Consented"), car(5, "Bob Consented")],
        },
      } as unknown as LiveMessage);
      live.publish(infoWith(1, { 4: null, 5: "Bob Consented" }));

      const { sent } = viewer(live, "session-a");
      expect(JSON.stringify(sent)).not.toContain("Alice");
      expect(sent[1]).toMatchObject({
        type: "domain.snapshot",
        payload: {
          opponents: [
            { carIdx: 4, consent: false, displayName: null },
            { carIdx: 5, consent: true, displayName: "Bob Consented" },
          ],
        },
      });
    });

    it("takes it out when the driver leaves or another takes the car", () => {
      const lists: Array<Record<number, string>> = [
        {},
        { 4: "Carol Consented" },
      ];
      for (const after of lists) {
        const live = hub();
        live.publish(strategyWith({ 4: "Alice Consented" }));
        live.publish(infoWith(1, after));
        expect(JSON.stringify(viewer(live, "session-a").sent)).not.toContain(
          "Alice",
        );
      }
    });
  });

  describe("spectators", () => {
    const inAnHour = () => Date.now() + 3_600_000;

    function spectator(
      live: LiveHub,
      sessionId: string,
      link: { id: string; maxViewers?: number; expiresAt?: number },
      userId = "user-1",
    ): FakeSocket {
      const socket = new FakeSocket();
      live.attach(
        socket,
        {
          userId,
          sessionId,
          shareLink: {
            id: link.id,
            maxViewers: link.maxViewers ?? 10,
            expiresAt: link.expiresAt ?? inAnHour(),
          },
        },
        silentLog,
      );
      return socket;
    }

    function viewerCounts(socket: FakeSocket) {
      return socket.sent
        .filter((sent) => sent.type === "session.viewers")
        .map((sent) => sent.payload);
    }

    it("sends spectators the session but never the viewer counts", () => {
      const live = hub();
      live.publish(message("sessionInfo", "session-a", 0));
      const watcher = spectator(live, "session-a", { id: "link-1" });
      spectator(live, "session-a", { id: "link-1" });
      live.publish(message("pitEvent", "session-a", 1));

      expect(watcher.types()).toEqual(["session.info", "event.pit"]);
    });

    it("tells the owner's tabs how many spectators watch, per link", () => {
      const live = hub();
      const owner = viewer(live, "session-a");
      const first = spectator(live, "session-a", { id: "link-1" });
      spectator(live, "session-a", { id: "link-2" });
      spectator(live, "session-a", { id: "link-2" });
      first.close();

      expect(viewerCounts(owner)).toEqual([
        { spectators: 1, links: [{ shareLinkId: "link-1", viewers: 1 }] },
        {
          spectators: 2,
          links: [
            { shareLinkId: "link-1", viewers: 1 },
            { shareLinkId: "link-2", viewers: 1 },
          ],
        },
        {
          spectators: 3,
          links: [
            { shareLinkId: "link-1", viewers: 1 },
            { shareLinkId: "link-2", viewers: 2 },
          ],
        },
        { spectators: 2, links: [{ shareLinkId: "link-2", viewers: 2 }] },
      ]);
      expect(owner.sent.map((sent) => sent.seq)).toEqual([0, 1, 2, 3]);

      const lateTab = viewer(live, "session-a");
      expect(viewerCounts(lateTab)).toEqual([
        { spectators: 2, links: [{ shareLinkId: "link-2", viewers: 2 }] },
      ]);
      expect(live.shareLinkViewerCount("link-2")).toBe(2);
    });

    it("caps spectators per link and per owner, apart from the owner's tabs", () => {
      const live = hub({ maxViewersPerSession: 1, maxSpectatorsPerOwner: 3 });
      viewer(live, "session-a");
      spectator(live, "session-a", { id: "link-1", maxViewers: 2 });
      spectator(live, "session-a", { id: "link-1", maxViewers: 2 });
      const overLink = spectator(live, "session-a", {
        id: "link-1",
        maxViewers: 2,
      });
      spectator(live, "session-b", { id: "link-2" });
      const overOwner = spectator(live, "session-b", { id: "link-2" });
      const otherOwner = spectator(
        live,
        "session-c",
        { id: "link-3" },
        "user-2",
      );

      expect(overLink.closedWith).toEqual({
        code: LIVE_CLOSE.tryAgainLater,
        reason: "too_many_viewers",
      });
      expect(overOwner.closedWith?.code).toBe(LIVE_CLOSE.tryAgainLater);
      expect(otherOwner.closedWith).toBeNull();
      expect(live.metrics().refusedViewers).toBe(2);
    });

    it("closes a revoked link's spectators and nobody else", () => {
      const live = hub();
      const owner = viewer(live, "session-a");
      const revoked = spectator(live, "session-a", { id: "link-1" });
      const kept = spectator(live, "session-a", { id: "link-2" });

      live.disconnectShareLink("link-1");

      expect(revoked.closedWith).toEqual({
        code: LIVE_CLOSE.shareRevoked,
        reason: "share_revoked",
      });
      expect(kept.closedWith).toBeNull();
      expect(owner.closedWith).toBeNull();
      expect(live.shareLinkViewerCount("link-1")).toBe(0);
      expect(viewerCounts(owner).at(-1)).toEqual({
        spectators: 1,
        links: [{ shareLinkId: "link-2", viewers: 1 }],
      });
    });

    it("closes spectators when their link expires and refuses an expired link", () => {
      const live = hub();
      const expiresAt = Date.now() + 60_000;
      const watcher = spectator(live, "session-a", { id: "link-1", expiresAt });

      vi.advanceTimersByTime(59_999);
      expect(watcher.closedWith).toBeNull();
      vi.advanceTimersByTime(1);
      expect(watcher.closedWith).toEqual({
        code: LIVE_CLOSE.shareExpired,
        reason: "share_expired",
      });

      const late = spectator(live, "session-a", { id: "link-1", expiresAt });
      expect(late.closedWith?.code).toBe(LIVE_CLOSE.shareExpired);
      expect(live.viewerCount("session-a")).toBe(0);
    });

    it("closes spectators with the owner's tabs when the session ends", () => {
      const live = hub();
      const owner = viewer(live, "session-a");
      const watcher = spectator(live, "session-a", { id: "link-1" });

      live.endSession("session-a");

      expect(watcher.closedWith?.code).toBe(LIVE_CLOSE.sessionEnded);
      expect(owner.closedWith?.code).toBe(LIVE_CLOSE.sessionEnded);
      expect(live.shareLinkViewerCount("link-1")).toBe(0);
    });
  });

  it("only accepts a send rate within the ADR's 10 to 20 Hz", () => {
    expect(() => hub({ sendHz: 9 })).toThrow(RangeError);
    expect(() => hub({ sendHz: 21 })).toThrow(RangeError);
    expect(() => hub({ sendHz: 10 })).not.toThrow();
    expect(() => hub({ sendHz: 20 })).not.toThrow();
  });
});

describe("LiveTicketStore", () => {
  const grant = { userId: "user-1", sessionId: "session-a" };

  it("issues tickets in the documented shape", () => {
    const store = new LiveTicketStore();
    const { ticket, expiresAt } = store.issue(grant);
    expect(ticket).toMatch(LIVE_TICKET);
    expect(expiresAt.getTime()).toBeGreaterThan(Date.now());
  });

  it("keeps a spectator's share link on the ticket", () => {
    const store = new LiveTicketStore();
    const spectatorGrant = {
      ...grant,
      shareLink: { id: "link-1", maxViewers: 5, expiresAt: 123 },
    };
    const { ticket } = store.issue(spectatorGrant);
    expect(store.redeem(ticket)).toEqual(spectatorGrant);
  });

  it("redeems a ticket once", () => {
    const store = new LiveTicketStore();
    const { ticket } = store.issue(grant);
    expect(store.redeem(ticket)).toEqual(grant);
    expect(store.redeem(ticket)).toBeNull();
  });

  it("refuses unknown and expired tickets", () => {
    let now = 1_000;
    const store = new LiveTicketStore({ ttlMs: 30_000 }, () => now);
    const { ticket } = store.issue(grant);
    expect(store.redeem(`plt_${"x".repeat(43)}`)).toBeNull();
    now += 30_000;
    expect(store.redeem(ticket)).toBeNull();
  });

  it("caps outstanding tickets by dropping expired, then oldest", () => {
    let now = 0;
    const store = new LiveTicketStore(
      { ttlMs: 10, maxOutstanding: 2 },
      () => now,
    );
    store.issue(grant);
    now = 20;
    const oldest = store.issue(grant).ticket;
    const middle = store.issue(grant).ticket;
    expect(store.size).toBe(2);
    const newest = store.issue(grant).ticket;
    expect(store.size).toBe(2);
    expect(store.redeem(oldest)).toBeNull();
    expect(store.redeem(middle)).toEqual(grant);
    expect(store.redeem(newest)).toEqual(grant);
  });
});

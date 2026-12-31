import { describe, expect, it } from "vitest";
import {
  selectFuelLiters,
  selectGear,
  selectLinkViewers,
  selectRpm,
  selectSpectatorCount,
  selectSpeedMps,
} from "./selectors";
import {
  createLiveStore,
  initialLiveState,
  type LiveAction,
  type LiveState,
  MAX_LIVE_EVENTS,
  reduceLive as reduceLiveAt,
} from "./store";
import { live, SESSION, snapshotWith } from "./test-fixtures";

const NOW = Date.parse("2026-12-28T12:00:00.000Z");

function reduceLive(state: LiveState, action: LiveAction, now = NOW) {
  return reduceLiveAt(state, action, now);
}

/** A fuel message the server sent `agoMs` before `NOW`, by its own clock. */
function fuelSent(seq: number, agoMs: number): LiveAction {
  const sentAt = new Date(NOW - agoMs).toISOString();
  return {
    type: "message",
    message: { ...live("strategy.recommendation", seq), sentAt },
  };
}

function opened(sessionId: string | null = SESSION): LiveState {
  return reduceLive(initialLiveState(sessionId), { type: "opened" });
}

describe("reduceLive", () => {
  it("applies the latest-wins messages the server replays on connect", () => {
    let state = opened();
    for (const message of [
      live("session.info", 0),
      live("domain.snapshot", 1),
      live("strategy.recommendation", 2),
    ]) {
      state = reduceLive(state, { type: "message", message });
    }
    expect(state.status).toBe("open");
    expect(state.sessionInfo?.track.name).toBe("Summit Circuit");
    expect(state.snapshot?.player.rpm).toBe(6400);
    expect(state.strategy?.fuel.status).toBe("estimated");
    expect(state.lastSeq).toBe(2);
  });

  it("drops duplicate and out-of-order frames", () => {
    let state = reduceLive(opened(), {
      type: "message",
      message: snapshotWith(5, { rpm: 7000 }),
    });
    const before = state;
    for (const seq of [5, 4, 0]) {
      state = reduceLive(state, {
        type: "message",
        message: snapshotWith(seq, { rpm: 1 }),
      });
    }
    expect(state).toBe(before);
    expect(state.snapshot?.player.rpm).toBe(7000);
  });

  it("starts counting again on a new connection", () => {
    let state = reduceLive(opened(), {
      type: "message",
      message: snapshotWith(40, { rpm: 7000 }),
    });
    state = reduceLive(state, { type: "connecting", reconnect: true });
    expect(state.status).toBe("reconnecting");
    // The last frame stays on screen while reconnecting.
    expect(state.snapshot?.player.rpm).toBe(7000);
    state = reduceLive(state, { type: "opened" });
    state = reduceLive(state, {
      type: "message",
      message: snapshotWith(0, { rpm: 6900 }),
    });
    expect(state.snapshot?.player.rpm).toBe(6900);
  });

  it("never shows another session's racer", () => {
    const state = opened("session-1");
    const next = reduceLive(state, {
      type: "message",
      message: live("domain.snapshot", 0, { sessionId: "session-2" }),
    });
    expect(next).toBe(state);
    expect(next.snapshot).toBeNull();
  });

  it("pins a spectator to the first session it hears from", () => {
    let state = opened(null);
    state = reduceLive(state, {
      type: "message",
      message: live("domain.snapshot", 0, { sessionId: "session-9" }),
    });
    expect(state.sessionId).toBe("session-9");
    const pinned = state;
    state = reduceLive(state, {
      type: "message",
      message: live("domain.snapshot", 1, { sessionId: "session-2" }),
    });
    expect(state).toBe(pinned);
  });

  it("drops everything of the last session when a share link moves on", () => {
    let state = opened(null);
    for (const message of [
      live("session.info", 0, { sessionId: "practice" }),
      live("domain.snapshot", 1, { sessionId: "practice" }),
      live("strategy.recommendation", 2, { sessionId: "practice" }),
      live("event.lap", 3, { sessionId: "practice" }),
    ]) {
      state = reduceLive(state, { type: "message", message });
    }
    state = reduceLive(state, { type: "opened" });
    // Nothing new yet, so what is known stays.
    expect(state.snapshot).not.toBeNull();

    state = reduceLive(state, {
      type: "message",
      message: live("session.info", 0, { sessionId: "race" }),
    });
    expect(state.sessionId).toBe("race");
    expect(state.sessionInfo).not.toBeNull();
    expect(state.snapshot).toBeNull();
    expect(state.snapshotSentAt).toBeNull();
    expect(state.strategy).toBeNull();
    expect(state.strategySentAt).toBeNull();
    expect(state.events).toEqual([]);
  });

  it("keeps the last snapshot when a share link reconnects to the same session", () => {
    let state = opened(null);
    state = reduceLive(state, {
      type: "message",
      message: live("domain.snapshot", 0),
    });
    state = reduceLive(state, { type: "opened" });
    state = reduceLive(state, {
      type: "message",
      message: live("session.info", 0),
    });
    expect(state.snapshot).not.toBeNull();
  });

  it("dates a snapshot like a plan", () => {
    const sentAt = new Date(NOW - 60_000).toISOString();
    const state = reduceLive(opened(), {
      type: "message",
      message: { ...live("domain.snapshot", 0), sentAt },
    });
    expect(state.snapshotSentAt).toBe(NOW - 60_000);
  });

  it("keeps the newest events, bounded", () => {
    let state = opened();
    for (let seq = 0; seq < MAX_LIVE_EVENTS + 5; seq += 1) {
      state = reduceLive(state, {
        type: "message",
        message: live("event.lap", seq),
      });
    }
    expect(state.events).toHaveLength(MAX_LIVE_EVENTS);
    expect(state.events.at(-1)?.seq).toBe(MAX_LIVE_EVENTS + 4);
  });

  it("records viewer counts for the owner", () => {
    const state = reduceLive(opened(), {
      type: "message",
      message: live("session.viewers", 0),
    });
    expect(selectSpectatorCount(state)).toBe(3);
  });

  it("drops an old viewer count when the owner reconnects", () => {
    // Everybody may have left meanwhile, and the server doesn't send a zero.
    const counted = reduceLive(opened(), {
      type: "message",
      message: live("session.viewers", 0),
    });
    const state = reduceLive(counted, { type: "opened" });
    expect(selectSpectatorCount(state)).toBe(0);
    expect(selectLinkViewers(state)).toEqual([]);
    expect(selectLinkViewers(opened())).toBeNull();
  });

  it("ignores raw relay frames", () => {
    const state = opened();
    expect(
      reduceLive(state, {
        type: "message",
        message: live("relay.raw_frame", 0),
      }),
    ).toBe(state);
  });

  it("stays ended once the server says the session is over", () => {
    let state = reduceLive(opened(), {
      type: "ended",
      reason: "session_ended",
    });
    state = reduceLive(state, { type: "connecting", reconnect: true });
    state = reduceLive(state, { type: "opened" });
    state = reduceLive(state, {
      type: "message",
      message: live("domain.snapshot", 0),
    });
    expect(state.status).toBe("ended");
    expect(state.endReason).toBe("session_ended");
    expect(state.snapshot).toBeNull();
  });
});

describe("when the plan was sent, on the viewer's clock", () => {
  const MINUTE = 60_000;

  it.each([
    ["right", 0],
    ["5 minutes fast", 5 * MINUTE],
    ["5 minutes slow", -5 * MINUTE],
  ])("dates a replayed plan with a viewer clock that is %s", (_, wrongBy) => {
    const viewerNow = NOW + wrongBy;
    let state = reduceLive(
      initialLiveState(SESSION),
      { type: "server_time", serverTime: NOW, askedAt: viewerNow },
      viewerNow,
    );
    state = reduceLive(state, { type: "opened" }, viewerNow);
    state = reduceLive(state, fuelSent(0, 3 * MINUTE), viewerNow);
    expect(state.strategySentAt).toBe(viewerNow - 3 * MINUTE);
  });

  it("dates the first message of a connection as old as it can be", () => {
    // The ticket took 8 seconds, and the server made it 3 seconds in.
    const ticket: LiveAction = {
      type: "server_time",
      serverTime: NOW - 5_000,
      askedAt: NOW - 8_000,
    };
    let state = reduceLive(opened(), ticket);
    state = reduceLive(state, fuelSent(0, MINUTE));
    expect(state.strategySentAt).toBe(NOW - MINUTE - 3_000);
    // Later ones as new as they can be: here, just sent.
    state = reduceLive(state, fuelSent(1, 0));
    expect(state.strategySentAt).toBe(NOW);
    // That one showed that the clocks agree, so an older one is dated exactly.
    state = reduceLive(state, fuelSent(2, 2_000));
    expect(state.strategySentAt).toBe(NOW - 2_000);

    // A new connection may start with a replay again.
    state = reduceLive(state, ticket);
    state = reduceLive(state, { type: "opened" });
    state = reduceLive(state, fuelSent(0, MINUTE));
    expect(state.strategySentAt).toBe(NOW - MINUTE - 3_000);
  });

  it("never dates a plan later than its arrival", () => {
    const state = reduceLive(opened(), fuelSent(0, -MINUTE));
    expect(state.strategySentAt).toBe(NOW);
  });
});

describe("createLiveStore", () => {
  it("does not wake subscribers for a dropped frame", () => {
    const store = createLiveStore(SESSION);
    store.dispatch({ type: "opened" });
    store.dispatch({ type: "message", message: live("domain.snapshot", 3) });
    let notified = 0;
    store.subscribe(() => {
      notified += 1;
    });
    store.dispatch({ type: "message", message: live("domain.snapshot", 3) });
    store.dispatch({
      type: "message",
      message: live("domain.snapshot", 4, { sessionId: "session-2" }),
    });
    expect(notified).toBe(0);
  });

  it("keeps gauge values stable when only the fuel changes", () => {
    // `useLive(selector)` re-renders only when the selected value changes
    // (useSyncExternalStore compares with Object.is), so stable selector
    // output means the RPM, gear and speed gauges skip a fuel-only frame.
    const store = createLiveStore(SESSION);
    store.dispatch({ type: "opened" });
    store.dispatch({ type: "message", message: snapshotWith(0, {}) });

    const gauges = [selectRpm, selectGear, selectSpeedMps];
    const changed = new Map<unknown, number>();
    for (const selector of [...gauges, selectFuelLiters]) {
      let previous = selector(store.getState());
      changed.set(selector, 0);
      store.subscribe((state) => {
        const next = selector(state);
        if (!Object.is(next, previous)) {
          changed.set(selector, (changed.get(selector) ?? 0) + 1);
        }
        previous = next;
      });
    }

    store.dispatch({
      type: "message",
      message: snapshotWith(1, { fuelLiters: 40.9, fuelPct: 0.54 }),
    });

    expect(changed.get(selectFuelLiters)).toBe(1);
    for (const selector of gauges) {
      expect(changed.get(selector)).toBe(0);
    }
  });
});

describe("unreadable session info on a share link that moved", () => {
  it("stays until session info of the new session can be read", () => {
    const inSession = <T extends { sessionId: string }>(
      message: T,
      sessionId: string,
    ) => ({ ...message, sessionId });
    const store = createLiveStore(null);
    const receive = (message: Parameters<typeof inSession>[0]) =>
      store.dispatch({
        type: "message",
        message: message as ReturnType<typeof live>,
      });
    store.dispatch({ type: "opened" });
    receive(inSession(live("session.info", 0), "event-a"));
    // The link moved to the next event, whose session info can't be read.
    store.dispatch({ type: "opened" });
    store.dispatch({ type: "session_info_unreadable" });
    receive(inSession(live("domain.snapshot", 1), "event-b"));
    expect(store.getState()).toMatchObject({
      shownSessionId: "event-b",
      sessionInfo: null,
      sessionInfoUnreadable: true,
    });
    receive(inSession(live("session.info", 2), "event-b"));
    expect(store.getState().sessionInfoUnreadable).toBe(false);
  });
});

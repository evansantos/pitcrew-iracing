import { useCallback, useSyncExternalStore } from "react";
import { useLive, useLiveStore } from "./provider";
import { selectDataSentAt } from "./selectors";
import type { LiveState } from "./store";

/**
 * A plan this old is shown as old. The server sends up to 15 a second while the
 * relay streams, so 10 seconds of silence is more than a hiccup or a quick
 * reconnect, and still less than a lap even on a short oval.
 */
export const OLD_PLAN_MS = 10_000;

const SECOND_MS = 1000;

/**
 * The plan's age in whole seconds once it is old, and null while it is fresh
 * or there is none. The component re-renders only when that changes. `sentAt`
 * is on this viewer's clock.
 */
export function useOldPlanAge(sentAt: number | null): number | null {
  const subscribe = useCallback(
    (onChange: () => void) => {
      if (sentAt === null) {
        return () => {};
      }
      let timer: ReturnType<typeof setTimeout>;
      const look = () => {
        clearTimeout(timer);
        wait();
        onChange();
      };
      const wait = () => {
        const age = Date.now() - sentAt;
        timer = setTimeout(
          look,
          // Nothing to do until it goes old, then once each second of age.
          age < OLD_PLAN_MS ? OLD_PLAN_MS - age : SECOND_MS - (age % SECOND_MS),
        );
      };
      wait();
      // Timers stand still while a page is frozen or its device sleeps, so
      // don't wait for this one when somebody looks at the page again.
      document.addEventListener("visibilitychange", look);
      return () => {
        clearTimeout(timer);
        document.removeEventListener("visibilitychange", look);
      };
    },
    [sentAt],
  );
  return useSyncExternalStore(
    subscribe,
    () => oldPlanAge(sentAt, Date.now()),
    () => null,
  );
}

function oldPlanAge(sentAt: number | null, now: number): number | null {
  if (sentAt === null || now - sentAt < OLD_PLAN_MS) {
    return null;
  }
  return Math.floor((now - sentAt) / SECOND_MS);
}

function isNotLive(state: LiveState, now: number): boolean {
  return (
    state.status === "ended" ||
    oldPlanAge(selectDataSentAt(state), now) !== null
  );
}

/**
 * Whether one kind of message, last sent at `sentAt`, is still coming. The
 * snapshot and the strategy can stop separately.
 */
export function isFresh(
  state: LiveState,
  sentAt: number | null,
  now: number,
): boolean {
  return (
    state.status !== "ended" &&
    sentAt !== null &&
    oldPlanAge(sentAt, now) === null
  );
}

/**
 * Whether what is known about the car is no longer live: nothing new came for
 * `OLD_PLAN_MS`, or the view has ended. The component re-renders only when
 * that changes, not on every message.
 */
export function useNotLive(): boolean {
  const store = useLiveStore();
  const subscribe = useCallback(
    (onChange: () => void) => {
      let timer: ReturnType<typeof setTimeout> | null = null;
      const look = () => {
        if (timer !== null) {
          clearTimeout(timer);
          timer = null;
        }
        wait();
        onChange();
      };
      // One timer at a time: messages don't move it, it looks again instead.
      const wait = () => {
        const state = store.getState();
        const sentAt = selectDataSentAt(state);
        if (timer !== null || sentAt === null || state.status === "ended") {
          return;
        }
        const left = OLD_PLAN_MS - (Date.now() - sentAt);
        if (left > 0) {
          timer = setTimeout(look, left);
        }
      };
      wait();
      const unsubscribe = store.subscribe(() => {
        wait();
        onChange();
      });
      document.addEventListener("visibilitychange", look);
      return () => {
        if (timer !== null) {
          clearTimeout(timer);
        }
        unsubscribe();
        document.removeEventListener("visibilitychange", look);
      };
    },
    [store],
  );
  return useSyncExternalStore(
    subscribe,
    () => isNotLive(store.getState(), Date.now()),
    () => false,
  );
}

/**
 * Like `useLive`, for a reading that means nothing once it is old, such as
 * speed or a pedal. Null then.
 */
export function useLiveNow<T>(selector: (state: LiveState) => T): T | null {
  const value = useLive(selector);
  return useNotLive() ? null : value;
}

/** Seconds under a minute, then whole minutes, then whole hours. */
export function inWholeUnits(seconds: number): {
  unit: "second" | "minute" | "hour";
  count: number;
} {
  if (seconds < 60) {
    return { unit: "second", count: seconds };
  }
  if (seconds < 3600) {
    return { unit: "minute", count: Math.floor(seconds / 60) };
  }
  return { unit: "hour", count: Math.floor(seconds / 3600) };
}

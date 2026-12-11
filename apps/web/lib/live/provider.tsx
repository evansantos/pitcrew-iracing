"use client";

import {
  createContext,
  type ReactNode,
  useContext,
  useEffect,
  useRef,
  useState,
} from "react";
import { useStore } from "zustand";
import { useShallow } from "zustand/shallow";
import type { ApiClient } from "../api";
import { webEnv } from "../env";
import { startLiveConnection } from "./connection";
import { createLiveStore, type LiveState, type LiveStore } from "./store";

/** Who is watching: the session's owner, or anyone holding a share code. */
export type LiveSource =
  | { kind: "owner"; sessionId: string }
  | { kind: "share"; code: string };

type TicketApi = Pick<ApiClient, "liveTicket" | "shareLiveTicket">;

const LiveStoreContext = createContext<LiveStore | null>(null);

export interface LiveSessionProviderProps {
  source: LiveSource;
  /**
   * Owners need a client that sends the Clerk token. Spectators can use one
   * whose `getToken` returns null.
   */
  api: TicketApi;
  /** Defaults to `webEnv.wsUrl`, the same config the REST client uses. */
  wsUrl?: string | null;
  children: ReactNode;
}

/**
 * Opens one live socket for its subtree and keeps it until unmount. Every
 * component below reads from the same store with `useLive`, so a dashboard
 * never opens a second connection for the same session.
 */
export function LiveSessionProvider(props: LiveSessionProviderProps) {
  const key =
    props.source.kind === "owner"
      ? `owner:${props.source.sessionId}`
      : `share:${props.source.code}`;
  return <LiveSession key={key} {...props} />;
}

function LiveSession({
  source,
  api,
  wsUrl = webEnv.wsUrl,
  children,
}: LiveSessionProviderProps) {
  const [store] = useState(() =>
    createLiveStore(source.kind === "owner" ? source.sessionId : null),
  );
  // The socket must not restart when the caller passes a new client object.
  // `source` never changes here: the parent remounts on a new one.
  const sourceRef = useRef(source);
  const apiRef = useRef(api);
  useEffect(() => {
    apiRef.current = api;
  });

  useEffect(() => {
    store.dispatch({ type: "reset" });
    const connection = startLiveConnection({
      wsUrl,
      dispatch: store.dispatch,
      getTicket: async () => {
        const current = sourceRef.current;
        return current.kind === "owner"
          ? (await apiRef.current.liveTicket(current.sessionId)).ticket
          : (await apiRef.current.shareLiveTicket(current.code)).ticket;
      },
    });
    return () => connection.stop();
  }, [store, wsUrl]);

  return <LiveStoreProvider store={store}>{children}</LiveStoreProvider>;
}

/**
 * Hands an existing store to `useLive` without opening a socket. Tests and
 * previews use it with a store they drive by hand.
 */
export function LiveStoreProvider({
  store,
  children,
}: {
  store: LiveStore;
  children: ReactNode;
}) {
  return <LiveStoreContext value={store}>{children}</LiveStoreContext>;
}

export function useLiveStore(): LiveStore {
  const store = useContext(LiveStoreContext);
  if (store === null) {
    throw new Error("useLive must be used inside <LiveSessionProvider>");
  }
  return store;
}

/**
 * Reads one slice of the live state. The component re-renders only when the
 * selected value changes (`Object.is`), so pass a selector from
 * `./selectors` or one that returns a primitive.
 */
export function useLive<T>(selector: (state: LiveState) => T): T {
  return useStore(useLiveStore(), selector);
}

/** Like `useLive`, for a selector that builds a flat object or array. */
export function useLiveShallow<T>(selector: (state: LiveState) => T): T {
  return useStore(useLiveStore(), useShallow(selector));
}

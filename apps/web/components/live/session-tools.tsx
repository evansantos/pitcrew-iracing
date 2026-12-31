"use client";

import { useAuth } from "@clerk/nextjs";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ApiError, createApiClient } from "@/lib/api";
import { webEnv } from "@/lib/env";
import { useLive } from "@/lib/live/provider";
import { selectLinkViewers } from "@/lib/live/selectors";
import { RelayDevices } from "./relay-devices";
import { ShareLinks } from "./share-links";

function useOwnerApi() {
  const { getToken } = useAuth();
  return useMemo(
    () =>
      createApiClient({ baseUrl: webEnv.apiUrl, getToken: () => getToken() }),
    [getToken],
  );
}

/**
 * A list of the owner's things and the actions on it. A failed load keeps the
 * last list and is told apart from an empty one, and a failed action is kept
 * until the next one starts.
 */
function useOwnedList<T, Action extends string>(load: () => Promise<T[]>) {
  const [items, setItems] = useState<T[] | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState<{
    action: Action;
    error: unknown;
  } | null>(null);
  const latest = useRef(0);

  const reload = useCallback(async () => {
    latest.current += 1;
    const mine = latest.current;
    const loaded = await load().catch(() => null);
    // An older answer must not replace a newer one.
    if (mine !== latest.current) {
      return;
    }
    setLoadFailed(loaded === null);
    if (loaded !== null) {
      setItems(loaded);
    }
  }, [load]);

  useEffect(() => {
    void reload();
  }, [reload]);

  async function run(action: Action, work: () => Promise<void>) {
    setPending(true);
    setFailed(null);
    try {
      await work();
    } catch (error) {
      setFailed({ action, error });
    }
    await reload();
    setPending(false);
  }

  return { items, loadFailed, pending, failed, reload, run };
}

/** Render inside the owner's live provider, which carries the viewer counts. */
export function SessionShareLinks({ sessionId }: { sessionId: string }) {
  const api = useOwnerApi();
  const load = useCallback(() => api.shareLinks(sessionId), [api, sessionId]);
  const list = useOwnedList<
    Awaited<ReturnType<typeof load>>[number],
    "create" | "revoke"
  >(load);
  const [createdCode, setCreatedCode] = useState<string | null>(null);
  const viewers = useLive(selectLinkViewers);

  const links = useMemo(
    () =>
      list.items === null || viewers === null
        ? list.items
        : list.items.map((link) => ({
            ...link,
            // The server lists only the links somebody is watching.
            viewers:
              viewers.find((entry) => entry.shareLinkId === link.id)?.viewers ??
              0,
          })),
    [list.items, viewers],
  );
  const refused =
    list.failed?.action === "create" &&
    list.failed.error instanceof ApiError &&
    list.failed.error.status === 409;

  return (
    <ShareLinks
      links={links}
      loadFailed={list.loadFailed}
      failed={refused ? "createRefused" : (list.failed?.action ?? null)}
      createdCode={createdCode}
      pending={list.pending}
      onRetry={() => void list.reload()}
      onCreate={() =>
        void list.run("create", async () => {
          setCreatedCode((await api.createShareLink(sessionId)).code);
        })
      }
      onRevoke={(id) => void list.run("revoke", () => api.revokeShareLink(id))}
      // Without HTTPS there is no `navigator.clipboard`, and this rejects.
      onCopy={async (link) => navigator.clipboard.writeText(link)}
    />
  );
}

export function RelayManager() {
  const api = useOwnerApi();
  const load = useCallback(() => api.relayDevices(), [api]);
  const list = useOwnedList<
    Awaited<ReturnType<typeof load>>[number],
    "pair" | "revoke"
  >(load);
  const [pairingCode, setPairingCode] = useState<string | null>(null);

  return (
    <RelayDevices
      devices={list.items}
      loadFailed={list.loadFailed}
      failed={list.failed?.action ?? null}
      pairingCode={pairingCode}
      pending={list.pending}
      onRetry={() => void list.reload()}
      onPair={() =>
        void list.run("pair", async () => {
          setPairingCode((await api.createPairingCode()).code);
        })
      }
      onRevoke={(id) =>
        void list.run("revoke", () => api.revokeRelayDevice(id))
      }
    />
  );
}

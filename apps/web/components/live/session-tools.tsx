"use client";

import { useAuth } from "@clerk/nextjs";
import type { ApiRelayDevice, ApiShareLink } from "@pitcrew/protocol";
import { useCallback, useEffect, useMemo, useState } from "react";
import { createApiClient } from "@/lib/api";
import { webEnv } from "@/lib/env";
import { RelayDevices } from "./relay-devices";
import { ShareLinks } from "./share-links";

export function SessionShareLinks({ sessionId }: { sessionId: string }) {
  const { getToken } = useAuth();
  const api = useMemo(
    () =>
      createApiClient({ baseUrl: webEnv.apiUrl, getToken: () => getToken() }),
    [getToken],
  );
  const [links, setLinks] = useState<ApiShareLink[]>([]);
  const [createdCode, setCreatedCode] = useState<string | null>(null);
  const [pending, setPending] = useState(false);

  const reload = useCallback(async () => {
    setLinks(await api.shareLinks(sessionId));
  }, [api, sessionId]);

  useEffect(() => {
    void reload().catch(() => setLinks([]));
  }, [reload]);

  return (
    <ShareLinks
      links={links}
      createdCode={createdCode}
      pending={pending}
      onCreate={() => {
        setPending(true);
        void api
          .createShareLink(sessionId)
          .then(async (created) => {
            setCreatedCode(created.code);
            await reload();
          })
          .finally(() => setPending(false));
      }}
      onRevoke={(id) => {
        setPending(true);
        void api
          .revokeShareLink(id)
          .then(reload)
          .finally(() => setPending(false));
      }}
      onCopy={(link) => {
        void navigator.clipboard?.writeText(link);
      }}
    />
  );
}

export function RelayManager() {
  const { getToken } = useAuth();
  const api = useMemo(
    () =>
      createApiClient({ baseUrl: webEnv.apiUrl, getToken: () => getToken() }),
    [getToken],
  );
  const [devices, setDevices] = useState<ApiRelayDevice[]>([]);
  const [pairingCode, setPairingCode] = useState<string | null>(null);
  const [pending, setPending] = useState(false);

  const reload = useCallback(async () => {
    setDevices(await api.relayDevices());
  }, [api]);

  useEffect(() => {
    void reload().catch(() => setDevices([]));
  }, [reload]);

  return (
    <RelayDevices
      devices={devices}
      pairingCode={pairingCode}
      pending={pending}
      onPair={() => {
        setPending(true);
        void api
          .createPairingCode()
          .then(async (created) => {
            setPairingCode(created.code);
            await reload();
          })
          .finally(() => setPending(false));
      }}
      onRevoke={(id) => {
        setPending(true);
        void api
          .revokeRelayDevice(id)
          .then(reload)
          .finally(() => setPending(false));
      }}
    />
  );
}

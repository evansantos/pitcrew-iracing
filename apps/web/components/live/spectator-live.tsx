"use client";

import type { UnitSystem } from "@pitcrew/core";
import { useEffect, useMemo, useState } from "react";
import { createApiClient } from "@/lib/api";
import { webEnv } from "@/lib/env";
import { LiveSessionProvider, LiveStoreProvider } from "@/lib/live/provider";
import { createLiveStore } from "@/lib/live/store";
import { shareCodeFromHash } from "@/lib/share-link";
import { GlanceView } from "./glance-view";

/**
 * Logged-out live view. The share code comes from the URL fragment and goes
 * in the POST body of `/share/live-ticket`. A 404 (unknown, expired, revoked,
 * or ended) ends the view with a clear message.
 */
export function SpectatorLive({
  code,
  units,
}: {
  code: string;
  units: UnitSystem;
}) {
  const api = useMemo(
    () =>
      createApiClient({
        baseUrl: webEnv.apiUrl,
        getToken: async () => null,
      }),
    [],
  );
  return (
    <LiveSessionProvider source={{ kind: "share", code }} api={api}>
      <GlanceView units={units} readOnly />
    </LiveSessionProvider>
  );
}

/**
 * Reads `location.hash` after mount. A missing, empty, or unusable fragment
 * is the not-found state and does not call the API. The path is never read
 * for the code.
 */
export function SpectatorFromHash({ units }: { units: UnitSystem }) {
  const [code, setCode] = useState<string | null | undefined>(undefined);

  useEffect(() => {
    setCode(shareCodeFromHash(window.location.hash));
  }, []);

  if (code === undefined) {
    return null;
  }
  if (code === null) {
    return <MissingShare units={units} />;
  }
  return <SpectatorLive code={code} units={units} />;
}

function MissingShare({ units }: { units: UnitSystem }) {
  const [store] = useState(() => {
    const created = createLiveStore(null);
    created.dispatch({ type: "ended", reason: "not_found" });
    return created;
  });
  return (
    <LiveStoreProvider store={store}>
      <GlanceView units={units} readOnly />
    </LiveStoreProvider>
  );
}

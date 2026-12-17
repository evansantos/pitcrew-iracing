"use client";

import type { UnitSystem } from "@pitcrew/core";
import { useMemo } from "react";
import { createApiClient } from "@/lib/api";
import { webEnv } from "@/lib/env";
import { LiveSessionProvider } from "@/lib/live/provider";
import { GlanceView } from "./glance-view";

/**
 * Logged-out live view. The share code goes in the POST body of
 * `/share/live-ticket`. A 404 (unknown, expired, revoked, or ended) ends
 * the view with a clear message.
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

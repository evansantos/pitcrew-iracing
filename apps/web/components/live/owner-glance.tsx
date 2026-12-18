"use client";

import { useAuth } from "@clerk/nextjs";
import type { UnitSystem } from "@pitcrew/core";
import { useMemo } from "react";
import { createApiClient } from "@/lib/api";
import { webEnv } from "@/lib/env";
import { LiveSessionProvider } from "@/lib/live/provider";
import { GlanceView } from "./glance-view";

/** Signed-in glance for one session. Tickets use the Clerk session token. */
export function OwnerGlance({
  sessionId,
  units,
}: {
  sessionId: string;
  units: UnitSystem;
}) {
  const { getToken } = useAuth();
  const api = useMemo(
    () =>
      createApiClient({ baseUrl: webEnv.apiUrl, getToken: () => getToken() }),
    [getToken],
  );
  return (
    <LiveSessionProvider source={{ kind: "owner", sessionId }} api={api}>
      <GlanceView units={units} />
    </LiveSessionProvider>
  );
}

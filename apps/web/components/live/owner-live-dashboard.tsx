"use client";

import { useAuth } from "@clerk/nextjs";
import type { UnitSystem } from "@pitcrew/core";
import { type ReactNode, useMemo } from "react";
import { createApiClient } from "@/lib/api";
import { webEnv } from "@/lib/env";
import { LiveSessionProvider } from "@/lib/live/provider";
import { LiveDashboard } from "./live-dashboard";

/**
 * The signed-in owner's live view. Tickets are fetched with the Clerk session
 * token; render it only where Clerk is configured. `children` go below the
 * dashboard and read the same live state.
 */
export function OwnerLiveDashboard({
  sessionId,
  units,
  children,
}: {
  sessionId: string;
  units: UnitSystem;
  children?: ReactNode;
}) {
  const { getToken } = useAuth();
  const api = useMemo(
    () =>
      createApiClient({ baseUrl: webEnv.apiUrl, getToken: () => getToken() }),
    [getToken],
  );
  return (
    <LiveSessionProvider source={{ kind: "owner", sessionId }} api={api}>
      <LiveDashboard units={units} />
      {children}
    </LiveSessionProvider>
  );
}

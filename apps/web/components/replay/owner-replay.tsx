"use client";

import { useAuth } from "@clerk/nextjs";
import type { UnitSystem } from "@pitcrew/core";
import { useMemo } from "react";
import { createApiClient } from "@/lib/api";
import { webEnv } from "@/lib/env";
import { cachedLapLoader, loadLapFrames, type ReplayLap } from "@/lib/replay";
import { ReplayPlayer } from "./replay-player";

/**
 * The signed-in owner's replay. Frames are read with the Clerk session token;
 * render it only where Clerk is configured.
 */
export function OwnerReplay({
  sessionId,
  laps,
  units,
}: {
  sessionId: string;
  laps: ReplayLap[];
  units: UnitSystem;
}) {
  const { getToken } = useAuth();
  const loadLap = useMemo(() => {
    const api = createApiClient({
      baseUrl: webEnv.apiUrl,
      getToken: () => getToken(),
    });
    return cachedLapLoader((lap) => loadLapFrames(api, sessionId, lap));
  }, [getToken, sessionId]);
  return (
    <ReplayPlayer
      key={sessionId}
      recordingId={sessionId}
      laps={laps}
      units={units}
      loadLap={loadLap}
    />
  );
}

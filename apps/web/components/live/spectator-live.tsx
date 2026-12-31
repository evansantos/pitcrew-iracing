"use client";

import type { UnitSystem } from "@pitcrew/core";
import { useTranslations } from "next-intl";
import { useMemo, useState, useSyncExternalStore } from "react";
import { createApiClient } from "@/lib/api";
import { webEnv } from "@/lib/env";
import { LiveSessionProvider, useLive } from "@/lib/live/provider";
import { selectStatus } from "@/lib/live/selectors";
import { shareCodeFromHash } from "@/lib/share-link";
import { GlanceView } from "./glance-view";
import { ShareCodeForm } from "./share-code-form";

/**
 * Logged-out live view. The share code comes from the URL fragment and goes
 * in the POST body of `/share/live-ticket`. A 404 (unknown, expired, revoked,
 * or ended) ends the view with a clear message and asks for another code.
 */
export function SpectatorLive({
  code,
  units,
  onCode,
}: {
  code: string;
  units: UnitSystem;
  onCode: (code: string) => void;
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
      <GlanceView units={units} readOnly>
        <EndedCodeForm onCode={onCode} />
      </GlanceView>
    </LiveSessionProvider>
  );
}

function EndedCodeForm({ onCode }: { onCode: (code: string) => void }) {
  return useLive(selectStatus) === "ended" ? (
    <ShareCodeForm onCode={onCode} />
  ) : null;
}

function onHashChange(listener: () => void): () => void {
  window.addEventListener("hashchange", listener);
  return () => window.removeEventListener("hashchange", listener);
}

const readHash = () => window.location.hash;
const noHash = () => null;

/**
 * Follows `location.hash`, so a new link pasted into the same tab opens. A
 * missing or unusable fragment asks for a code and does not call the API. The
 * path is never read for the code.
 */
export function SpectatorFromHash({ units }: { units: UnitSystem }) {
  const t = useTranslations("live");
  const hash = useSyncExternalStore(onHashChange, readHash, noHash);
  const [attempt, setAttempt] = useState(0);

  if (hash === null) {
    return null;
  }
  const code = shareCodeFromHash(hash);
  const open = (next: string) => {
    if (next === code) {
      // The same code again: the address doesn't change, so start over here.
      setAttempt(attempt + 1);
    } else {
      window.location.hash = next;
    }
  };
  if (code === null) {
    return (
      <>
        {hash.length > 1 && (
          <p
            role="alert"
            className="rounded-lg border border-destructive px-4 py-2 text-sm text-destructive"
          >
            {t("ended.not_found")}
          </p>
        )}
        <ShareCodeForm onCode={open} />
      </>
    );
  }
  return (
    <SpectatorLive key={attempt} code={code} units={units} onCode={open} />
  );
}

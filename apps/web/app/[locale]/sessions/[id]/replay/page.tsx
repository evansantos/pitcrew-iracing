import type { ApiLap, ApiSession } from "@pitcrew/protocol";
import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { hasLocale } from "next-intl";
import { getTranslations, setRequestLocale } from "next-intl/server";
import { OwnerReplay } from "@/components/replay/owner-replay";
import { Link } from "@/i18n/navigation";
import { routing } from "@/i18n/routing";
import { ApiError, ApiUnavailableError } from "@/lib/api";
import { readUnitSystem } from "@/lib/preferences";
import { replayLaps } from "@/lib/replay";
import { serverApi } from "@/lib/server-api";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function generateMetadata({
  params,
}: {
  params: Promise<{ locale: string }>;
}): Promise<Metadata> {
  const { locale } = await params;
  const t = await getTranslations({ locale, namespace: "replay" });
  return { title: t("metaTitle") };
}

type Loaded =
  | { kind: "signed-out" }
  | { kind: "unavailable" }
  | { kind: "failed" }
  | { kind: "not-found" }
  | { kind: "loaded"; session: ApiSession; laps: ApiLap[] };

async function loadSession(id: string): Promise<Loaded> {
  const api = await serverApi();
  if (api === null) {
    return { kind: "signed-out" };
  }
  try {
    const [session, laps] = await Promise.all([api.session(id), api.laps(id)]);
    return { kind: "loaded", session, laps };
  } catch (error) {
    if (error instanceof ApiUnavailableError) {
      return { kind: "unavailable" };
    }
    if (error instanceof ApiError && error.status === 404) {
      return { kind: "not-found" };
    }
    console.error("loading the replay failed", error);
    return { kind: "failed" };
  }
}

export default async function ReplayPage({
  params,
}: {
  params: Promise<{ locale: string; id: string }>;
}) {
  const { locale, id } = await params;
  if (!hasLocale(routing.locales, locale) || !UUID.test(id)) {
    notFound();
  }
  setRequestLocale(locale);
  const t = await getTranslations("replay");
  const loaded = await loadSession(id);
  if (loaded.kind === "not-found") {
    notFound();
  }
  const units = await readUnitSystem();

  return (
    <main className="mx-auto flex w-full max-w-6xl flex-col gap-6 px-4 py-8 sm:px-6">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">
            {t("title")}
          </h1>
          {loaded.kind === "loaded" && (
            <p className="text-sm text-muted-foreground">
              {t("subtitle", {
                track: loaded.session.trackName,
                car: loaded.session.carName,
              })}
            </p>
          )}
        </div>
        <Link
          href="/sessions"
          className="text-sm underline-offset-4 hover:underline"
        >
          {t("back")}
        </Link>
      </div>
      {loaded.kind === "signed-out" && <p>{t("signInRequired")}</p>}
      {loaded.kind === "unavailable" && <p>{t("apiUnavailable")}</p>}
      {loaded.kind === "failed" && <p role="alert">{t("loadFailed")}</p>}
      {loaded.kind === "loaded" && !loaded.session.hasRecording && (
        <p>{t("noRecording")}</p>
      )}
      {loaded.kind === "loaded" && loaded.session.hasRecording && (
        <OwnerReplay
          sessionId={id}
          laps={replayLaps(loaded.laps)}
          units={units}
        />
      )}
    </main>
  );
}

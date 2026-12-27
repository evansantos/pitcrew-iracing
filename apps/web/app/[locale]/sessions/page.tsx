import type { ApiSession } from "@pitcrew/protocol";
import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { hasLocale } from "next-intl";
import {
  getFormatter,
  getTranslations,
  setRequestLocale,
} from "next-intl/server";
import { Link } from "@/i18n/navigation";
import { routing } from "@/i18n/routing";
import { ApiUnavailableError } from "@/lib/api";
import { serverApi } from "@/lib/server-api";

export async function generateMetadata({
  params,
}: {
  params: Promise<{ locale: string }>;
}): Promise<Metadata> {
  const { locale } = await params;
  const t = await getTranslations({ locale, namespace: "sessions" });
  return { title: t("metaTitle") };
}

type Loaded =
  | { kind: "signed-out" }
  | { kind: "unavailable" }
  | { kind: "failed" }
  | { kind: "loaded"; sessions: ApiSession[] };

async function loadSessions(): Promise<Loaded> {
  const api = await serverApi();
  if (api === null) {
    return { kind: "signed-out" };
  }
  try {
    return { kind: "loaded", sessions: await api.sessions() };
  } catch (error) {
    if (error instanceof ApiUnavailableError) {
      return { kind: "unavailable" };
    }
    console.error("loading sessions failed", error);
    return { kind: "failed" };
  }
}

export default async function SessionsPage({
  params,
}: {
  params: Promise<{ locale: string }>;
}) {
  const { locale } = await params;
  if (!hasLocale(routing.locales, locale)) {
    notFound();
  }
  setRequestLocale(locale);
  const t = await getTranslations("sessions");
  const format = await getFormatter();
  const loaded = await loadSessions();

  return (
    <main className="mx-auto flex max-w-4xl flex-col gap-6 px-6 py-10">
      <h1 className="text-2xl font-semibold tracking-tight">{t("title")}</h1>
      {loaded.kind === "signed-out" && <p>{t("signInRequired")}</p>}
      {loaded.kind === "unavailable" && <p>{t("apiUnavailable")}</p>}
      {loaded.kind === "failed" && <p role="alert">{t("loadFailed")}</p>}
      {loaded.kind === "loaded" && loaded.sessions.length === 0 && (
        <p>{t("empty")}</p>
      )}
      {loaded.kind === "loaded" && loaded.sessions.length > 0 && (
        <ul className="grid gap-3">
          {loaded.sessions.map((session) => (
            <li key={session.id} className="rounded-lg border p-4">
              <h2 className="font-medium">{session.trackName}</h2>
              <dl className="mt-2 grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-sm">
                <dt className="text-muted-foreground">{t("car")}</dt>
                <dd>{session.carName}</dd>
                <dt className="text-muted-foreground">{t("type")}</dt>
                <dd>{session.sessionType}</dd>
                <dt className="text-muted-foreground">{t("started")}</dt>
                <dd>
                  {format.dateTime(new Date(session.startedAt), {
                    dateStyle: "medium",
                    timeStyle: "short",
                  })}
                </dd>
              </dl>
              {session.endedAt === null && (
                <p className="mt-3 flex gap-4 text-sm font-medium">
                  <Link
                    href={`/sessions/${session.id}/live`}
                    className="underline-offset-4 hover:underline"
                  >
                    {t("watchLive")}
                  </Link>
                  <Link
                    href={`/sessions/${session.id}/glance`}
                    className="underline-offset-4 hover:underline"
                  >
                    {t("glance")}
                  </Link>
                </p>
              )}
              {session.hasRecording && (
                <p className="mt-2 flex gap-4 text-sm">
                  <span className="text-muted-foreground">
                    {t("recording")}
                  </span>
                  <Link
                    href={`/sessions/${session.id}/replay`}
                    className="font-medium underline-offset-4 hover:underline"
                  >
                    {t("replay")}
                  </Link>
                </p>
              )}
            </li>
          ))}
        </ul>
      )}
    </main>
  );
}

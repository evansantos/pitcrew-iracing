import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { hasLocale } from "next-intl";
import { getTranslations, setRequestLocale } from "next-intl/server";
import { OwnerLiveDashboard } from "@/components/live/owner-live-dashboard";
import { SessionShareLinks } from "@/components/live/session-tools";
import { Link } from "@/i18n/navigation";
import { routing } from "@/i18n/routing";
import { webEnv } from "@/lib/env";
import { readUnitSystem } from "@/lib/preferences";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function generateMetadata({
  params,
}: {
  params: Promise<{ locale: string }>;
}): Promise<Metadata> {
  const { locale } = await params;
  const t = await getTranslations({ locale, namespace: "live" });
  return { title: t("metaTitle") };
}

export default async function LiveSessionPage({
  params,
}: {
  params: Promise<{ locale: string; id: string }>;
}) {
  const { locale, id } = await params;
  if (!hasLocale(routing.locales, locale) || !UUID.test(id)) {
    notFound();
  }
  setRequestLocale(locale);
  const t = await getTranslations("live");
  const units = await readUnitSystem();

  return (
    <main className="mx-auto flex w-full max-w-6xl flex-col gap-6 px-4 py-8 sm:px-6">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h1 className="text-2xl font-semibold tracking-tight">{t("title")}</h1>
        <Link
          href="/sessions"
          className="text-sm underline-offset-4 hover:underline"
        >
          {t("back")}
        </Link>
      </div>
      {webEnv.clerkEnabled ? (
        <OwnerLiveDashboard sessionId={id} units={units}>
          <SessionShareLinks sessionId={id} />
        </OwnerLiveDashboard>
      ) : (
        <p>{t("signInRequired")}</p>
      )}
    </main>
  );
}

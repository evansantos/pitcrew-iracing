import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { hasLocale } from "next-intl";
import { getTranslations, setRequestLocale } from "next-intl/server";
import { OwnerGlance } from "@/components/live/owner-glance";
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
  const t = await getTranslations({ locale, namespace: "glance" });
  return { title: t("metaTitle") };
}

export default async function GlancePage({
  params,
}: {
  params: Promise<{ locale: string; id: string }>;
}) {
  const { locale, id } = await params;
  if (!hasLocale(routing.locales, locale) || !UUID.test(id)) {
    notFound();
  }
  setRequestLocale(locale);
  const t = await getTranslations("glance");
  const units = await readUnitSystem();

  return (
    <main className="mx-auto flex w-full max-w-lg flex-col gap-6 px-4 py-6">
      <div className="flex items-baseline justify-between gap-2">
        <h1 className="text-xl font-semibold tracking-tight">{t("title")}</h1>
        <Link
          href="/sessions"
          className="text-sm underline-offset-4 hover:underline"
        >
          {t("back")}
        </Link>
      </div>
      {webEnv.clerkEnabled ? (
        <OwnerGlance sessionId={id} units={units} />
      ) : (
        <p>{t("signInRequired")}</p>
      )}
    </main>
  );
}

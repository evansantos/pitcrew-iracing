import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { hasLocale } from "next-intl";
import { getTranslations, setRequestLocale } from "next-intl/server";
import { SpectatorLive } from "@/components/live/spectator-live";
import { routing } from "@/i18n/routing";
import { readUnitSystem } from "@/lib/preferences";

const CODE = /^[A-Za-z0-9-]{4,16}$/;

export async function generateMetadata({
  params,
}: {
  params: Promise<{ locale: string }>;
}): Promise<Metadata> {
  const { locale } = await params;
  const t = await getTranslations({ locale, namespace: "spectator" });
  return { title: t("metaTitle") };
}

export default async function SpectatorPage({
  params,
}: {
  params: Promise<{ locale: string; code: string }>;
}) {
  const { locale, code } = await params;
  if (!hasLocale(routing.locales, locale) || !CODE.test(code)) {
    notFound();
  }
  setRequestLocale(locale);
  const t = await getTranslations("spectator");
  const units = await readUnitSystem();

  return (
    <main className="mx-auto flex w-full max-w-lg flex-col gap-6 px-4 py-6">
      <h1 className="text-xl font-semibold tracking-tight">{t("title")}</h1>
      <SpectatorLive code={code} units={units} />
    </main>
  );
}

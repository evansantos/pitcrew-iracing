"use client";

import { APP_LOCALES } from "@pitcrew/core";
import { useLocale, useTranslations } from "next-intl";
import { useSyncExternalStore } from "react";
import { usePathname } from "@/i18n/navigation";

function onHashChange(listener: () => void): () => void {
  window.addEventListener("hashchange", listener);
  return () => window.removeEventListener("hashchange", listener);
}

const suffixOfUrl = () => window.location.search + window.location.hash;
const noSuffix = () => "";

/**
 * Opens the same page in the other language. The fragment comes along because
 * on `/view` it is the share code. These are plain links: a client navigation
 * keeps the root layout, and with it the old `<html lang>`.
 */
export function LanguageSwitch() {
  const t = useTranslations("language");
  const current = useLocale();
  const pathname = usePathname();
  const suffix = useSyncExternalStore(onHashChange, suffixOfUrl, noSuffix);

  return (
    <nav aria-label={t("label")} className="ml-auto flex gap-3 text-sm">
      {APP_LOCALES.map((locale) => (
        <a
          key={locale}
          href={`/${locale}${pathname === "/" ? "" : pathname}${suffix}`}
          hrefLang={locale}
          aria-current={locale === current ? "true" : undefined}
        >
          {t(locale)}
        </a>
      ))}
    </nav>
  );
}

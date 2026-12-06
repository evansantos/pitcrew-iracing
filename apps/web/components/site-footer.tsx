import { getTranslations } from "next-intl/server";

/** Shown on every page. EVA-28 requires the affiliation notice to be visible. */
export async function SiteFooter() {
  const t = await getTranslations("footer");
  return (
    <footer
      id="notice"
      className="mx-auto w-full max-w-4xl border-t px-6 py-6 text-sm text-muted-foreground"
    >
      {t("disclaimer")}
    </footer>
  );
}

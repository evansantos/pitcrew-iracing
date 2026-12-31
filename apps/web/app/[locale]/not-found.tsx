import { useTranslations } from "next-intl";
import { Link } from "@/i18n/navigation";

export default function NotFound() {
  const t = useTranslations("notFound");
  return (
    <main className="mx-auto flex max-w-2xl flex-col gap-4 px-6 py-16">
      <h1 className="text-2xl font-semibold tracking-tight">{t("title")}</h1>
      <p>{t("body")}</p>
      <Link href="/" className="w-fit underline underline-offset-4">
        {t("home")}
      </Link>
    </main>
  );
}

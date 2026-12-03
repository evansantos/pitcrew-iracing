import { notFound } from "next/navigation";
import { hasLocale } from "next-intl";
import {
  getFormatter,
  getTranslations,
  setRequestLocale,
} from "next-intl/server";
import { buttonVariants } from "@/components/ui/button";
import { Link } from "@/i18n/navigation";
import { routing } from "@/i18n/routing";
import { formatLapTime } from "@/lib/format";
import { readUnitSystem } from "@/lib/preferences";
import {
  displayFuel,
  displayPressure,
  displaySpeed,
  displayTemperature,
} from "@/lib/units";
import { setUnitSystem } from "./actions";

const SAMPLE_AT = new Date("2026-12-03T12:00:00.000Z");
const SAMPLE_FUEL_LITERS = 41.2;
const SAMPLE_SPEED_MPS = 62.4;
const SAMPLE_TEMP_C = 32.5;
const SAMPLE_PRESSURE_KPA = 101.3;
const SAMPLE_LAP_SECONDS = 92.4;

export default async function HomePage({
  params,
}: {
  params: Promise<{ locale: string }>;
}) {
  const { locale } = await params;
  if (!hasLocale(routing.locales, locale)) {
    notFound();
  }

  setRequestLocale(locale);
  const t = await getTranslations("home");
  const language = await getTranslations("language");
  const unitsLabel = await getTranslations("units");
  const sample = await getTranslations("sample");
  const format = await getFormatter();
  const units = await readUnitSystem();

  const fuel = displayFuel(SAMPLE_FUEL_LITERS, units);
  const speed = displaySpeed(SAMPLE_SPEED_MPS, units);
  const temperature = displayTemperature(SAMPLE_TEMP_C, units);
  const pressure = displayPressure(SAMPLE_PRESSURE_KPA, units);

  const quantity = (label: string, value: number, unit: string) =>
    `${label}: ${format.number(value, { maximumFractionDigits: 1 })} ${unit}`;

  return (
    <main className="mx-auto flex min-h-svh max-w-2xl flex-col justify-center gap-6 px-6 py-16">
      <p className="text-sm text-muted-foreground">{t("kicker")}</p>
      <h1 className="text-3xl font-semibold tracking-tight">{t("title")}</h1>
      <p className="text-base leading-7">{t("summary")}</p>
      <a
        href="#notice"
        className={buttonVariants({ variant: "outline", className: "w-fit" })}
      >
        {t("noticeLink")}
      </a>

      <nav aria-label={language("label")} className="flex gap-3 text-sm">
        <Link href="/" locale="en">
          {language("en")}
        </Link>
        <Link href="/" locale="pt-BR">
          {language("pt-BR")}
        </Link>
      </nav>

      <form
        action={setUnitSystem}
        className="flex flex-wrap items-center gap-2"
      >
        <span className="text-sm">{unitsLabel("label")}</span>
        <button
          type="submit"
          name="units"
          value="metric"
          aria-pressed={units === "metric"}
          className={buttonVariants({
            variant: units === "metric" ? "default" : "outline",
            className: "w-fit",
          })}
        >
          {unitsLabel("metric")}
        </button>
        <button
          type="submit"
          name="units"
          value="imperial"
          aria-pressed={units === "imperial"}
          className={buttonVariants({
            variant: units === "imperial" ? "default" : "outline",
            className: "w-fit",
          })}
        >
          {unitsLabel("imperial")}
        </button>
      </form>

      <section aria-label={sample("title")} className="grid gap-1 text-sm">
        <h2 className="font-medium">{sample("title")}</h2>
        <p>{quantity(sample("fuel"), fuel.value, fuel.unit)}</p>
        <p>{quantity(sample("speed"), speed.value, speed.unit)}</p>
        <p>
          {quantity(sample("temperature"), temperature.value, temperature.unit)}
        </p>
        <p>{quantity(sample("pressure"), pressure.value, pressure.unit)}</p>
        <p>
          {sample("lap")}: {formatLapTime(SAMPLE_LAP_SECONDS, locale)}
        </p>
        <p>
          {sample("when")}:{" "}
          {format.dateTime(SAMPLE_AT, {
            dateStyle: "medium",
            timeStyle: "short",
            timeZone: "UTC",
          })}
        </p>
      </section>

      <footer id="notice" className="text-sm text-muted-foreground">
        {t("disclaimer")}
      </footer>
    </main>
  );
}

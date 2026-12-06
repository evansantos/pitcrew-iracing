import { SignIn } from "@clerk/nextjs";
import { notFound } from "next/navigation";
import { hasLocale } from "next-intl";
import { getTranslations, setRequestLocale } from "next-intl/server";
import { routing } from "@/i18n/routing";
import { signInPath } from "@/lib/auth-routes";
import { webEnv } from "@/lib/env";

export default async function SignInPage({
  params,
}: {
  params: Promise<{ locale: string }>;
}) {
  const { locale } = await params;
  if (!hasLocale(routing.locales, locale)) {
    notFound();
  }
  setRequestLocale(locale);
  const auth = await getTranslations("auth");

  return (
    <main className="mx-auto flex max-w-4xl justify-center px-6 py-10">
      {webEnv.clerkEnabled ? (
        <SignIn
          routing="path"
          path={signInPath(locale)}
          fallbackRedirectUrl={`/${locale}/sessions`}
        />
      ) : (
        <p>{auth("notConfigured")}</p>
      )}
    </main>
  );
}

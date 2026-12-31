import { Show, SignInButton, UserButton } from "@clerk/nextjs";
import { getTranslations } from "next-intl/server";
import { LanguageSwitch } from "@/components/language-switch";
import { buttonVariants } from "@/components/ui/button";
import { Link } from "@/i18n/navigation";
import { webEnv } from "@/lib/env";

export async function SiteHeader() {
  const nav = await getTranslations("nav");
  const auth = await getTranslations("auth");

  return (
    <header className="mx-auto flex w-full max-w-4xl flex-wrap items-center gap-4 border-b px-6 py-4">
      <Link href="/" className="font-semibold tracking-tight">
        PitCrew
      </Link>
      <nav aria-label={nav("label")} className="flex gap-4 text-sm">
        <Link href="/">{nav("home")}</Link>
        <Link href="/sessions">{nav("sessions")}</Link>
        <Link href="/relay">{nav("relay")}</Link>
      </nav>
      <LanguageSwitch />
      {webEnv.clerkEnabled ? (
        <>
          <Show when="signed-out">
            <SignInButton mode="redirect">
              <button
                type="button"
                className={buttonVariants({ variant: "outline", size: "sm" })}
              >
                {auth("signIn")}
              </button>
            </SignInButton>
          </Show>
          <Show when="signed-in">
            <UserButton />
          </Show>
        </>
      ) : (
        <span className="text-sm text-muted-foreground">
          {auth("notConfigured")}
        </span>
      )}
    </header>
  );
}

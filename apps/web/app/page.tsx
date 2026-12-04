import { buttonVariants } from "@/components/ui/button";

export default function HomePage() {
  return (
    <main className="mx-auto flex min-h-svh max-w-2xl flex-col justify-center gap-6 px-6 py-16">
      <p className="text-sm text-muted-foreground">PitCrew</p>
      <h1 className="text-3xl font-semibold tracking-tight">v2</h1>
      <p className="text-base leading-7">
        Noncommercial iRacing companion. The first playable slice is one
        recorded GT3 stint, a fuel recommendation, and one read-only dashboard
        card.
      </p>
      <a
        href="#notice"
        className={buttonVariants({ variant: "outline", className: "w-fit" })}
      >
        Affiliation notice
      </a>
      <footer id="notice" className="text-sm text-muted-foreground">
        Not affiliated with iRacing. iRacing is a trademark of iRacing.com
        Motorsport Simulations.
      </footer>
    </main>
  );
}

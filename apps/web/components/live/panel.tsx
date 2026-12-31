import { type ReactNode, useId } from "react";
import { cn } from "@/lib/utils";

/** A labelled dashboard card. Screen readers list it as a region by its title. */
export function Panel({
  title,
  className,
  children,
}: {
  title: string;
  className?: string;
  children: ReactNode;
}) {
  const id = useId();
  return (
    <section
      aria-labelledby={id}
      className={cn(
        "flex min-w-0 flex-col gap-4 rounded-xl border bg-card p-4 text-card-foreground",
        className,
      )}
    >
      <h2
        id={id}
        className="text-sm font-semibold uppercase tracking-wide text-muted-foreground"
      >
        {title}
      </h2>
      {children}
    </section>
  );
}

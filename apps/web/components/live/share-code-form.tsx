"use client";

import { useTranslations } from "next-intl";
import { useId, useState } from "react";
import { buttonVariants } from "@/components/ui/button";
import { shareCodeFromInput } from "@/lib/share-link";

/** Takes a share code, or the whole link, from somebody who was sent one. */
export function ShareCodeForm({ onCode }: { onCode: (code: string) => void }) {
  const t = useTranslations("spectator");
  const id = useId();
  const [value, setValue] = useState("");
  const [invalid, setInvalid] = useState(false);

  return (
    <form
      className="flex flex-col gap-2"
      onSubmit={(event) => {
        event.preventDefault();
        const code = shareCodeFromInput(value);
        setInvalid(code === null);
        if (code !== null) {
          onCode(code);
        }
      }}
    >
      <label htmlFor={id} className="text-sm font-medium">
        {t("code")}
      </label>
      <div className="flex gap-2">
        <input
          id={id}
          value={value}
          onChange={(event) => setValue(event.target.value)}
          autoCapitalize="characters"
          autoComplete="off"
          autoCorrect="off"
          spellCheck={false}
          aria-describedby={`${id}-hint`}
          aria-invalid={invalid}
          // 16 px, or iOS zooms the page in on focus.
          className="min-w-0 flex-1 rounded-lg border bg-background px-3 py-1.5 font-mono text-base"
        />
        <button type="submit" className={buttonVariants()}>
          {t("watch")}
        </button>
      </div>
      <p id={`${id}-hint`} className="text-sm text-muted-foreground">
        {t("codeHint")}
      </p>
      {invalid && (
        <p role="alert" className="text-sm text-destructive">
          {t("codeInvalid")}
        </p>
      )}
    </form>
  );
}

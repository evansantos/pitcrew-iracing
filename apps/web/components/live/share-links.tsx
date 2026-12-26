"use client";

import type { ApiShareLink } from "@pitcrew/protocol";
import { useLocale, useTranslations } from "next-intl";
import { useState } from "react";
import { buttonVariants } from "@/components/ui/button";
import { shareLinkUrl } from "@/lib/share-link";

export interface ShareLinksProps {
  links: readonly ApiShareLink[];
  /** The code from the latest create, shown once. */
  createdCode: string | null;
  onCreate: () => void;
  onRevoke: (id: string) => void;
  /** Receives the full spectator URL, with the code in the fragment. */
  onCopy: (link: string) => void;
  pending?: boolean;
}

/** Create, copy, and revoke share links. The code is not stored after this. */
export function ShareLinks({
  links,
  createdCode,
  onCreate,
  onRevoke,
  onCopy,
  pending = false,
}: ShareLinksProps) {
  const t = useTranslations("share");
  const locale = useLocale();
  const [copied, setCopied] = useState(false);

  return (
    <section aria-label={t("label")} className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-lg font-medium">{t("title")}</h2>
        <button
          type="button"
          className={buttonVariants({ size: "sm" })}
          disabled={pending}
          onClick={onCreate}
        >
          {t("create")}
        </button>
      </div>
      <p className="text-sm text-muted-foreground">{t("fuelVisible")}</p>
      {createdCode !== null && (
        <p className="rounded-lg border px-3 py-2 text-sm">
          {t("codeOnce")} <strong className="font-mono">{createdCode}</strong>{" "}
          <button
            type="button"
            className="underline"
            onClick={() => {
              onCopy(shareLinkUrl(window.location.origin, locale, createdCode));
              setCopied(true);
            }}
          >
            {copied ? t("copied") : t("copy")}
          </button>
        </p>
      )}
      {links.length === 0 ? (
        <p className="text-sm text-muted-foreground">{t("empty")}</p>
      ) : (
        <ul className="grid gap-2">
          {links.map((link) => (
            <li
              key={link.id}
              className="flex flex-wrap items-center justify-between gap-2 rounded-lg border px-3 py-2 text-sm"
            >
              <span>
                {t("viewers", { count: link.viewers })}
                {link.revokedAt !== null ? ` · ${t("revoked")}` : ""}
              </span>
              {link.revokedAt === null && (
                <button
                  type="button"
                  className="underline"
                  onClick={() => onRevoke(link.id)}
                >
                  {t("revoke")}
                </button>
              )}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

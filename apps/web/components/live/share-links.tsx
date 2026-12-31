"use client";

import type { ApiShareLink } from "@pitcrew/protocol";
import { useLocale, useTranslations } from "next-intl";
import { useState } from "react";
import { buttonVariants } from "@/components/ui/button";
import { shareLinkUrl } from "@/lib/share-link";

export interface ShareLinksProps {
  /** Null until a load succeeds. */
  links: readonly ApiShareLink[] | null;
  /** The code from the latest create, shown once. */
  createdCode: string | null;
  loadFailed?: boolean;
  /** The last action, when it failed. */
  failed?: "create" | "createRefused" | "revoke" | null;
  onRetry?: () => void;
  onCreate: () => void;
  onRevoke: (id: string) => void;
  /**
   * Receives the full spectator URL, with the code in the fragment. Rejects
   * when nothing was copied.
   */
  onCopy: (link: string) => Promise<void>;
  pending?: boolean;
}

const FAILED_TEXT = {
  create: "createFailed",
  createRefused: "createRefused",
  revoke: "revokeFailed",
} as const;

/** Create, copy, and revoke share links. The code is not stored after this. */
export function ShareLinks({
  links,
  createdCode,
  loadFailed = false,
  failed = null,
  onRetry,
  onCreate,
  onRevoke,
  onCopy,
  pending = false,
}: ShareLinksProps) {
  const t = useTranslations("share");
  const locale = useLocale();
  const [copy, setCopy] = useState<{ link: string; copied: boolean } | null>(
    null,
  );
  const link =
    createdCode === null
      ? null
      : shareLinkUrl(window.location.origin, locale, createdCode);
  // A result for an earlier link says nothing about this one.
  const result = copy !== null && copy.link === link ? copy : null;

  async function onCopyClick(url: string) {
    try {
      await onCopy(url);
      setCopy({ link: url, copied: true });
    } catch {
      setCopy({ link: url, copied: false });
    }
  }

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
      <p className="text-sm text-muted-foreground">{t("whatIsVisible")}</p>
      {failed !== null && (
        <p role="alert" className="text-sm text-destructive">
          {t(FAILED_TEXT[failed])}
        </p>
      )}
      {link !== null && (
        <div className="rounded-lg border px-3 py-2 text-sm">
          {t("codeOnce")} <strong className="font-mono">{createdCode}</strong>{" "}
          <button
            type="button"
            className="underline"
            onClick={() => void onCopyClick(link)}
          >
            {result?.copied === true ? t("copied") : t("copy")}
          </button>
          {result?.copied === false && (
            <p role="alert" className="mt-2 text-destructive">
              {t("copyFailed")}{" "}
              <span className="font-mono break-all text-foreground select-all">
                {link}
              </span>
            </p>
          )}
        </div>
      )}
      {loadFailed && (
        <p role="alert" className="text-sm text-destructive">
          {t("loadFailed")}{" "}
          <button type="button" className="underline" onClick={onRetry}>
            {t("retry")}
          </button>
        </p>
      )}
      {links === null ? null : links.length === 0 ? (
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
                  disabled={pending}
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

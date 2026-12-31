"use client";

import type { ApiRelayDevice } from "@pitcrew/protocol";
import { useTranslations } from "next-intl";
import { buttonVariants } from "@/components/ui/button";

export interface RelayDevicesProps {
  /** Null until a load succeeds. */
  devices: readonly ApiRelayDevice[] | null;
  pairingCode: string | null;
  loadFailed?: boolean;
  /** The last action, when it failed. */
  failed?: "pair" | "revoke" | null;
  onRetry?: () => void;
  onPair: () => void;
  onRevoke: (id: string) => void;
  pending?: boolean;
}

/** Pair a new relay and revoke one that is already paired. */
export function RelayDevices({
  devices,
  pairingCode,
  loadFailed = false,
  failed = null,
  onRetry,
  onPair,
  onRevoke,
  pending = false,
}: RelayDevicesProps) {
  const t = useTranslations("relay");
  const active = devices?.filter((device) => device.revokedAt === null);

  return (
    <section aria-label={t("label")} className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-lg font-medium">{t("title")}</h2>
        <button
          type="button"
          className={buttonVariants({ size: "sm" })}
          disabled={pending}
          onClick={onPair}
        >
          {t("pair")}
        </button>
      </div>
      <p className="text-sm text-muted-foreground">{t("hint")}</p>
      {failed !== null && (
        <p role="alert" className="text-sm text-destructive">
          {failed === "pair" ? t("pairFailed") : t("revokeFailed")}
        </p>
      )}
      {pairingCode !== null && (
        <p className="rounded-lg border px-3 py-2 text-sm">
          {t("codeOnce")} <strong className="font-mono">{pairingCode}</strong>
        </p>
      )}
      {loadFailed && (
        <p role="alert" className="text-sm text-destructive">
          {t("loadFailed")}{" "}
          <button type="button" className="underline" onClick={onRetry}>
            {t("retry")}
          </button>
        </p>
      )}
      {active === undefined ? null : active.length === 0 ? (
        <p className="text-sm text-muted-foreground">{t("empty")}</p>
      ) : (
        <ul className="grid gap-2">
          {active.map((device) => (
            <li
              key={device.id}
              className="flex flex-wrap items-center justify-between gap-2 rounded-lg border px-3 py-2 text-sm"
            >
              <span>{device.label}</span>
              <button
                type="button"
                className="underline"
                disabled={pending}
                onClick={() => onRevoke(device.id)}
              >
                {t("revoke")}
              </button>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

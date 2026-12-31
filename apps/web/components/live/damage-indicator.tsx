"use client";

import { useFormatter, useTranslations } from "next-intl";
import {
  DAMAGE_VISIBLE_FROM,
  type DamageLevel,
  damageLevel,
} from "@/lib/live/dashboard";
import { useNotLive } from "@/lib/live/plan-age";
import { useLiveShallow } from "@/lib/live/provider";
import { cn } from "@/lib/utils";
import { Panel } from "./panel";

const CORNERS = ["lf", "rf", "lr", "rr"] as const;

const LEVEL_TONE: Record<DamageLevel, string> = {
  ok: "bg-green-500",
  minor: "bg-yellow-400",
  moderate: "bg-orange-500",
  severe: "bg-red-500",
  critical: "bg-red-700",
};

/**
 * Corner damage. Hidden until some corner reaches 10%, and for cars that do
 * not report damage at all.
 */
export function DamageIndicator() {
  const t = useTranslations("live");
  const format = useFormatter();
  // Whole percents, so tiny changes do not wake the panel.
  const damage = useLiveShallow((state) => {
    const corners = state.snapshot?.damage;
    if (corners === null || corners === undefined) {
      return null;
    }
    return {
      lf: Math.round(corners.lf * 100),
      rf: Math.round(corners.rf * 100),
      lr: Math.round(corners.lr * 100),
      rr: Math.round(corners.rr * 100),
    };
  });
  const dimmed = useNotLive();
  if (damage === null) {
    return null;
  }
  const worst = Math.max(damage.lf, damage.rf, damage.lr, damage.rr) / 100;
  if (worst < DAMAGE_VISIBLE_FROM) {
    return null;
  }
  const critical = worst >= 0.5;

  return (
    <Panel
      title={t("damage")}
      className={cn(
        !dimmed && (critical ? "border-destructive" : "border-yellow-500"),
      )}
    >
      <p
        role="status"
        className={cn(
          "text-sm",
          dimmed
            ? "text-muted-foreground"
            : critical && "font-medium text-destructive",
        )}
      >
        {critical ? t("damageCritical") : t("damageWarning")}
      </p>
      <ul
        className={cn(
          "grid grid-cols-2 gap-3 sm:grid-cols-4",
          dimmed && "opacity-50",
        )}
      >
        {CORNERS.map((corner) => {
          const level = damageLevel(damage[corner] / 100);
          return (
            <li key={corner} className="flex items-center gap-2 text-sm">
              <span
                aria-hidden
                className={cn(
                  "size-3 shrink-0 rounded-full",
                  LEVEL_TONE[level],
                )}
              />
              <span className="flex flex-col">
                <span>{t(`corners.${corner}`)}</span>
                <span className="text-muted-foreground">
                  {t(`damageLevels.${level}`)} ·{" "}
                  {format.number(damage[corner] / 100, { style: "percent" })}
                </span>
              </span>
            </li>
          );
        })}
      </ul>
    </Panel>
  );
}

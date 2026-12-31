"use client";

import { useFormatter, useTranslations } from "next-intl";
import { useSyncExternalStore } from "react";

const never = () => () => {};
const viewerTimeZone = () =>
  new Intl.DateTimeFormat().resolvedOptions().timeZone;
const unknownTimeZone = () => null;

/**
 * When a session started, in the viewer's own time zone. The server can't know
 * that zone, so the page arrives with UTC, says so, and changes in the browser.
 */
export function SessionStarted({ at }: { at: string }) {
  const format = useFormatter();
  const timeZone = useSyncExternalStore(never, viewerTimeZone, unknownTimeZone);
  const text = format.dateTime(new Date(at), {
    dateStyle: "medium",
    timeStyle: "short",
    timeZone: timeZone ?? "UTC",
  });
  return <time dateTime={at}>{timeZone === null ? `${text} UTC` : text}</time>;
}

/** The session type in the reader's language, or as stored when it is new. */
export function SessionType({ type }: { type: string }) {
  const t = useTranslations("live.types");
  return t.has(type) ? t(type) : type;
}

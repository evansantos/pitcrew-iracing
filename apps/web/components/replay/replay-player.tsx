"use client";

import type { UnitSystem } from "@pitcrew/core";
import type { RawSdkFrame } from "@pitcrew/protocol";
import { useFormatter, useLocale, useTranslations } from "next-intl";
import { useEffect, useMemo, useRef, useState } from "react";
import { Panel } from "@/components/live/panel";
import { formatLapTime } from "@/lib/format";
import {
  analyzeLoadedLap,
  compareLaps,
  type LoadedLapAnalysis,
} from "@/lib/lap-compare";
import { gearLabel } from "@/lib/live/dashboard";
import {
  type LapTrace,
  type LoadedLap,
  lapTrace,
  nextDefaultLap,
  PLAYBACK_RATES,
  type PlaybackRate,
  type ReplayLap,
  stepPlayback,
} from "@/lib/replay";
import { displaySpeed } from "@/lib/units";
import { cn } from "@/lib/utils";
import { LapComparisonSummary, LapUnavailable } from "./lap-comparison";
import { ReplayTraces } from "./replay-traces";

export interface ReplayPlayerProps {
  laps: readonly ReplayLap[];
  units: UnitSystem;
  /** Reads one lap's frames. Keep it stable; a new function reloads. */
  loadLap: (lap: number) => Promise<LoadedLap>;
  /**
   * Identifies the recording. A new id clears remembered bridged marks and
   * the lap picks, so a reused player cannot keep the previous session's
   * labels (EVA-94).
   */
  recordingId: string;
}

type LapLoad =
  | { status: "idle" }
  | { status: "loading" }
  | { status: "error" }
  | ({ status: "ready" } & LoadedLap);

const IDLE: LapLoad = { status: "idle" };
const LOADING: LapLoad = { status: "loading" };

/**
 * Replays one recorded lap of the player's own car: pick a lap, scrub or
 * play it, and read speed, gear and pedals at that point. Other cars'
 * CarIdx data is never shown.
 *
 * The session is keyed by recording id so a reused player cannot keep the
 * previous recording's bridged marks or lap picks (EVA-94).
 */
export function ReplayPlayer(props: ReplayPlayerProps) {
  return <ReplaySession key={props.recordingId} {...props} />;
}

function ReplaySession({ laps, units, loadLap }: ReplayPlayerProps) {
  const t = useTranslations("replay");
  const locale = useLocale();
  const [selectedLap, setSelectedLap] = useState<number | null>(
    laps[0]?.lap ?? null,
  );
  const [compareLap, setCompareLap] = useState<number | null>(null);
  const [lapPicked, setLapPicked] = useState(false);
  const [bridgedLaps, setBridgedLaps] = useState<ReadonlySet<number>>(
    () => new Set(),
  );
  const primary = useLapFrames(selectedLap, loadLap);
  const compare = useLapFrames(compareLap, loadLap);
  const emptyDefault =
    !lapPicked && primary.status === "ready" && primary.frames.length === 0;
  const primaryAnalysis = useMemo(
    () => loadedAnalysis(selectedLap, primary),
    [primary, selectedLap],
  );
  const compareAnalysis = useMemo(
    () => loadedAnalysis(compareLap, compare),
    [compare, compareLap],
  );

  // Older recordings may list a first lap with no frames (EVA-77). Until the
  // user picks a lap, open the next one instead.
  useEffect(() => {
    if (emptyDefault && selectedLap !== null) {
      const next = nextDefaultLap(laps, selectedLap);
      if (next !== null) {
        setSelectedLap(next);
        setCompareLap((current) => (current === next ? null : current));
      }
    }
  }, [emptyDefault, laps, selectedLap]);

  // Learn bridged status from the analyses of the loads the player already
  // makes. Laps stay unmarked until they have been opened as the selected
  // or comparison lap. The same analysis is passed into the lap view.
  useEffect(() => {
    rememberBridged(selectedLap, primaryAnalysis, setBridgedLaps);
  }, [primaryAnalysis, selectedLap]);
  useEffect(() => {
    rememberBridged(compareLap, compareAnalysis, setBridgedLaps);
  }, [compareAnalysis, compareLap]);

  if (laps.length === 0 || selectedLap === null) {
    return <p>{t("noLaps")}</p>;
  }

  const lapLabel = (lap: ReplayLap) => {
    const bridged = bridgedLaps.has(lap.lap);
    const key = lap.isValid
      ? bridged
        ? "lapOptionBridged"
        : "lapOption"
      : bridged
        ? "lapOptionInvalidBridged"
        : "lapOptionInvalid";
    return t(key, {
      lap: lap.lap,
      time: formatLapTime(lap.lapTimeSeconds, locale),
    });
  };

  return (
    <div className="grid gap-6">
      <div className="flex flex-wrap items-end gap-4">
        <label className="grid gap-1 text-sm">
          <span className="text-muted-foreground">{t("lap")}</span>
          <select
            className="rounded-md border bg-background px-2 py-1"
            value={selectedLap}
            onChange={(event) => {
              const lap = Number(event.target.value);
              setLapPicked(true);
              setSelectedLap(lap);
              if (compareLap === lap) {
                setCompareLap(null);
              }
            }}
          >
            {laps.map((lap) => (
              <option key={lap.lap} value={lap.lap}>
                {lapLabel(lap)}
              </option>
            ))}
          </select>
        </label>
        <label className="grid gap-1 text-sm">
          <span className="text-muted-foreground">{t("compare")}</span>
          <select
            className="rounded-md border bg-background px-2 py-1"
            value={compareLap ?? ""}
            onChange={(event) =>
              setCompareLap(
                event.target.value === "" ? null : Number(event.target.value),
              )
            }
          >
            <option value="">{t("compareNone")}</option>
            {laps
              .filter((lap) => lap.lap !== selectedLap)
              .map((lap) => (
                <option key={lap.lap} value={lap.lap}>
                  {lapLabel(lap)}
                </option>
              ))}
          </select>
        </label>
      </div>

      {primary.status === "loading" && <p>{t("loadingLap")}</p>}
      {primary.status === "error" && <p role="alert">{t("lapFailed")}</p>}
      {primary.status === "ready" && primary.frames.length === 0 && (
        <p>{t("lapEmpty")}</p>
      )}
      {primary.status === "ready" &&
        primary.frames.length > 0 &&
        primaryAnalysis !== null && (
          <LapReplay
            key={selectedLap}
            lap={selectedLap}
            loaded={primary}
            compareLap={compareLap}
            compare={compare}
            primaryAnalysis={primaryAnalysis}
            compareAnalysis={compareAnalysis}
            units={units}
          />
        )}
    </div>
  );
}

function LapReplay({
  lap,
  loaded,
  compareLap,
  compare,
  primaryAnalysis,
  compareAnalysis,
  units,
}: {
  lap: number;
  loaded: LoadedLap;
  compareLap: number | null;
  compare: LapLoad;
  primaryAnalysis: LoadedLapAnalysis;
  compareAnalysis: LoadedLapAnalysis | null;
  units: UnitSystem;
}) {
  const t = useTranslations("replay");
  const locale = useLocale();
  const format = useFormatter();
  const { frames, truncated } = loaded;
  const times = useMemo(
    () => frames.map((frame) => frame.SessionTime),
    [frames],
  );
  const playback = usePlayback(times);
  const frame = frames[playback.index] ?? frames[0];

  const primaryTrace = useMemo(() => lapTrace(frames, units), [frames, units]);
  const compareTrace = useMemo<LapTrace | null>(
    () =>
      compare.status === "ready" && compare.frames.length > 0
        ? lapTrace(compare.frames, units)
        : null,
    [compare, units],
  );

  const comparison = useMemo(
    () =>
      primaryAnalysis.status === "ok" && compareAnalysis?.status === "ok"
        ? compareLaps(primaryAnalysis.lap, compareAnalysis.lap)
        : null,
    [primaryAnalysis, compareAnalysis],
  );

  if (frame === undefined) {
    return null;
  }
  return (
    <>
      {truncated && <p>{t("truncated")}</p>}
      {primaryAnalysis.status === "ok" && primaryAnalysis.lap.bridged && (
        <p>{t("bridged")}</p>
      )}
      <Panel title={t("player")}>
        <FrameReadout frame={frame} units={units} />
        <div className="flex flex-wrap items-center gap-3">
          <button
            type="button"
            className="rounded-md border px-3 py-1 text-sm font-medium"
            onClick={playback.toggle}
          >
            {playback.playing ? t("pause") : t("play")}
          </button>
          <fieldset className="flex items-center gap-1">
            <legend className="sr-only">{t("rate")}</legend>
            {PLAYBACK_RATES.map((rate) => (
              <button
                key={rate}
                type="button"
                aria-pressed={playback.rate === rate}
                className={cn(
                  "rounded-md border px-2 py-1 text-xs tabular-nums",
                  playback.rate === rate &&
                    "bg-primary text-primary-foreground",
                )}
                onClick={() => playback.setRate(rate)}
              >
                {t("rateOption", { rate: format.number(rate) })}
              </button>
            ))}
          </fieldset>
        </div>
        <input
          type="range"
          className="w-full"
          min={0}
          max={frames.length - 1}
          step={1}
          value={playback.index}
          aria-label={t("scrub")}
          aria-valuetext={lapTimeText(frame, locale, t("noLapTime"))}
          onChange={(event) => playback.seek(Number(event.target.value))}
        />
      </Panel>
      <Panel title={t("traces")}>
        {compareLap !== null && compare.status === "loading" && (
          <p className="text-sm">{t("loadingCompare")}</p>
        )}
        {compareLap !== null && compare.status === "error" && (
          <p role="alert" className="text-sm">
            {t("compareFailed")}
          </p>
        )}
        {compareLap !== null &&
          compare.status === "ready" &&
          compare.frames.length === 0 && (
            <p className="text-sm">{t("compareEmpty")}</p>
          )}
        {compareLap !== null &&
          compare.status === "ready" &&
          compare.frames.length > 0 &&
          compare.truncated && (
            <p className="text-sm">
              {t("compareTruncated", { lap: compareLap })}
            </p>
          )}
        {compareLap !== null &&
          compareAnalysis?.status === "ok" &&
          compareAnalysis.lap.bridged && (
            <p className="text-sm">
              {t("compareBridged", { lap: compareLap })}
            </p>
          )}
        <ReplayTraces
          primary={primaryTrace}
          compare={compareTrace}
          primaryLap={lap}
          compareLap={compareTrace === null ? null : compareLap}
          markerDistance={frame.LapDistPct}
          speedUnit={displaySpeed(0, units).unit}
          delta={comparison?.delta ?? null}
        />
      </Panel>
      {compareLap !== null && compareAnalysis !== null && (
        <ComparisonPanel
          lap={lap}
          compareLap={compareLap}
          primary={primaryAnalysis}
          compare={compareAnalysis}
          comparison={comparison}
          primaryTruncated={truncated}
          compareTruncated={compare.status === "ready" && compare.truncated}
        />
      )}
    </>
  );
}

/**
 * Comparison results. A truncated lap already has one notice above, so the
 * matching "can't be compared" line is left out (EVA-87).
 */
function ComparisonPanel({
  lap,
  compareLap,
  primary,
  compare,
  comparison,
  primaryTruncated,
  compareTruncated,
}: {
  lap: number;
  compareLap: number;
  primary: LoadedLapAnalysis;
  compare: LoadedLapAnalysis;
  comparison: ReturnType<typeof compareLaps> | null;
  primaryTruncated: boolean;
  compareTruncated: boolean;
}) {
  const t = useTranslations("replay");
  const primaryReason =
    primary.status === "unavailable" &&
    !(primaryTruncated && primary.reason === "truncated")
      ? primary.reason
      : null;
  const compareReason =
    compare.status === "unavailable" &&
    !(compareTruncated && compare.reason === "truncated")
      ? compare.reason
      : null;
  if (comparison === null && primaryReason === null && compareReason === null) {
    return null;
  }
  return (
    <Panel title={t("comparison")}>
      {primaryReason !== null && (
        <LapUnavailable lap={lap} reason={primaryReason} />
      )}
      {compareReason !== null && (
        <LapUnavailable lap={compareLap} reason={compareReason} />
      )}
      {comparison !== null && (
        <LapComparisonSummary
          comparison={comparison}
          lap={lap}
          compareLap={compareLap}
        />
      )}
    </Panel>
  );
}

/** Analyses a ready load once. Empty or unfinished loads stay unanalysed. */
function loadedAnalysis(
  lap: number | null,
  load: LapLoad,
): LoadedLapAnalysis | null {
  if (lap === null || load.status !== "ready" || load.frames.length === 0) {
    return null;
  }
  return analyzeLoadedLap(load, lap);
}

/** Records a bridged lap from the analysis the lap view already uses. */
function rememberBridged(
  lap: number | null,
  analysis: LoadedLapAnalysis | null,
  setBridgedLaps: (
    update: (current: ReadonlySet<number>) => ReadonlySet<number>,
  ) => void,
) {
  if (lap === null || analysis === null) {
    return;
  }
  if (analysis.status !== "ok" || !analysis.lap.bridged) {
    return;
  }
  setBridgedLaps((current) => {
    if (current.has(lap)) {
      return current;
    }
    const next = new Set(current);
    next.add(lap);
    return next;
  });
}

function FrameReadout({
  frame,
  units,
}: {
  frame: RawSdkFrame;
  units: UnitSystem;
}) {
  const t = useTranslations("replay");
  const locale = useLocale();
  const format = useFormatter();
  const speed = displaySpeed(frame.Speed, units);
  const items: { label: string; value: string }[] = [
    {
      label: t("speed"),
      value: t("speedValue", {
        speed: format.number(Math.round(speed.value)),
        unit: speed.unit,
      }),
    },
    { label: t("gear"), value: gearLabel(frame.Gear) },
    { label: t("throttle"), value: percent(format, frame.Throttle) },
    { label: t("brake"), value: percent(format, frame.Brake) },
    { label: t("lapTime"), value: lapTimeText(frame, locale, t("noLapTime")) },
    { label: t("distance"), value: percent(format, frame.LapDistPct) },
  ];
  return (
    <dl className="grid grid-cols-3 gap-3 sm:grid-cols-6">
      {items.map((item) => (
        <div key={item.label} className="grid gap-0.5">
          <dt className="text-xs text-muted-foreground">{item.label}</dt>
          <dd className="text-lg font-semibold tabular-nums">{item.value}</dd>
        </div>
      ))}
    </dl>
  );
}

function percent(
  format: ReturnType<typeof useFormatter>,
  fraction: number,
): string {
  return format.number(fraction, {
    style: "percent",
    maximumFractionDigits: 0,
  });
}

/** iRacing sends a negative lap time before it has one. */
function lapTimeText(
  frame: RawSdkFrame,
  locale: string,
  fallback: string,
): string {
  if (
    !Number.isFinite(frame.LapCurrentLapTime) ||
    frame.LapCurrentLapTime < 0
  ) {
    return fallback;
  }
  return formatLapTime(frame.LapCurrentLapTime, locale);
}

/** Loads a lap when it changes. Null means no lap is picked. */
function useLapFrames(
  lap: number | null,
  loadLap: (lap: number) => Promise<LoadedLap>,
): LapLoad {
  const [state, setState] = useState<{ lap: number; load: LapLoad } | null>(
    null,
  );
  useEffect(() => {
    if (lap === null) {
      return;
    }
    let cancelled = false;
    setState({ lap, load: LOADING });
    loadLap(lap).then(
      (loaded) => {
        if (!cancelled) {
          setState({ lap, load: { status: "ready", ...loaded } });
        }
      },
      () => {
        if (!cancelled) {
          setState({ lap, load: { status: "error" } });
        }
      },
    );
    return () => {
      cancelled = true;
    };
  }, [lap, loadLap]);
  if (lap === null) {
    return IDLE;
  }
  return state?.lap === lap ? state.load : LOADING;
}

interface Playback {
  index: number;
  playing: boolean;
  rate: PlaybackRate;
  toggle(): void;
  seek(index: number): void;
  setRate(rate: PlaybackRate): void;
}

/**
 * The replay clock. It runs on `requestAnimationFrame` while playing and
 * picks frames by session time, so 2x plays the lap in half its real time.
 */
function usePlayback(times: readonly number[]): Playback {
  const [index, setIndex] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [rate, setRate] = useState<PlaybackRate>(1);
  const clock = useRef(times[0] ?? 0);

  useEffect(() => {
    if (!playing) {
      return;
    }
    let handle = 0;
    let previous: number | null = null;
    const tick = (now: number) => {
      const elapsed = previous === null ? 0 : (now - previous) / 1000;
      previous = now;
      const step = stepPlayback(times, clock.current, elapsed, rate);
      clock.current = step.time;
      setIndex(step.index);
      if (step.ended) {
        setPlaying(false);
        return;
      }
      handle = requestAnimationFrame(tick);
    };
    handle = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(handle);
  }, [playing, rate, times]);

  return {
    index,
    playing,
    rate,
    setRate,
    toggle: () => {
      if (!playing && index >= times.length - 1) {
        clock.current = times[0] ?? 0;
        setIndex(0);
      }
      setPlaying(!playing);
    },
    seek: (next) => {
      clock.current = times[next] ?? clock.current;
      setIndex(next);
    },
  };
}

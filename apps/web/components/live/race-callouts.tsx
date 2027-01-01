"use client";

import type { UnitSystem } from "@pitcrew/core";
import { useFormatter, useLocale, useTranslations } from "next-intl";
import { useEffect, useId, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import {
  type Callout,
  CalloutPicker,
  calloutFacts,
  type ReportEvery,
  type SpokenCar,
} from "@/lib/live/callouts";
import { useLiveStore } from "@/lib/live/provider";
import { Speaker, type SpeechProblem, voiceState } from "@/lib/live/speaker";
import { roundedFuel, roundedLapsOfFuel } from "@/lib/units";
import { Panel } from "./panel";

const REPORT_CHOICES = ["1", "3", "warnings"] as const;
type ReportChoice = (typeof REPORT_CHOICES)[number];

const REPORT_EVERY: Record<ReportChoice, ReportEvery> = {
  "1": 1,
  "3": 3,
  warnings: null,
};

/** A page that gets no messages must still notice that the data stopped. */
const LOOK_AGAIN_MS = 1_000;

/**
 * Reads the race out loud with the browser's own speech: flags, the fuel, the
 * stop and the cars around. Off until the driver turns it on, because browsers
 * speak only after a click.
 */
export function RaceCallouts({ units }: { units: UnitSystem }) {
  const t = useTranslations("callouts");
  const locale = useLocale();
  const words = useCalloutWords(units);
  const store = useLiveStore();
  const [on, setOn] = useState(false);
  const [choice, setChoice] = useState<ReportChoice>("3");
  const [last, setLast] = useState<string | null>(null);
  const [problem, setProblem] = useState<"no_speech" | SpeechProblem | null>(
    null,
  );
  const speaker = useRef<Speaker | null>(null);
  const picker = useRef<CalloutPicker | null>(null);
  const wordsNow = useRef(words);
  const lookNow = useRef<() => void>(() => {});
  useEffect(() => {
    wordsNow.current = words;
  });

  useEffect(() => {
    // Chrome lists no voices the first time, and loads them because of it.
    voiceState(locale);
  }, [locale]);

  useEffect(() => {
    picker.current?.setReportEvery(REPORT_EVERY[choice]);
  }, [choice]);

  useEffect(() => {
    if (!on) {
      return;
    }
    const look = () => {
      const state = store.getState();
      const now = Date.now();
      const facts = calloutFacts(state, now);
      picker.current?.see(facts, now);
      const voice = speaker.current;
      const next = voice && picker.current?.next(facts, now, voice.state);
      if (next) {
        const text = wordsNow.current(next.callout);
        voice.say(text, next.urgent);
        setLast(text);
      }
    };
    lookNow.current = look;
    const unsubscribe = store.subscribe(look);
    const timer = setInterval(look, LOOK_AGAIN_MS);
    const release = keepAwake();
    return () => {
      lookNow.current = () => {};
      unsubscribe();
      clearInterval(timer);
      release();
      speaker.current?.stop();
      speaker.current = null;
      picker.current = null;
    };
  }, [on, store]);

  function turnOn() {
    const voice = voiceState(locale);
    if (voice !== "ready") {
      setProblem(voice);
      return;
    }
    setProblem(null);
    picker.current = new CalloutPicker(REPORT_EVERY[choice]);
    speaker.current = new Speaker(
      locale,
      () => lookNow.current(),
      (found) => {
        setProblem(found);
        if (found === null) {
          picker.current?.heard();
        }
        if (found === "refused" || found === "no_voice") {
          setOn(false);
        }
      },
      () => picker.current?.unheard() ?? false,
    );
    // Inside the click, which is what lets later calls be heard. It also tells
    // the driver that the sound works.
    setLast(t("check"));
    setOn(true);
    speaker.current.say(t("check"), false);
  }

  const reportId = useId();
  return (
    <Panel title={t("title")}>
      <div className="flex flex-wrap items-center gap-3">
        <Button
          type="button"
          variant={on ? "outline" : "default"}
          onClick={() => (on ? setOn(false) : turnOn())}
        >
          {t(on ? "turnOff" : "turnOn")}
        </Button>
        <label htmlFor={reportId} className="text-sm text-muted-foreground">
          {t("report")}
        </label>
        <select
          id={reportId}
          className="rounded-md border bg-background px-2 py-1.5 text-sm"
          value={choice}
          onChange={(event) => setChoice(event.target.value as ReportChoice)}
        >
          {REPORT_CHOICES.map((option) => (
            <option key={option} value={option}>
              {t(`every.${option}`)}
            </option>
          ))}
        </select>
      </div>
      {problem !== null && (
        <p role="alert" className="text-sm text-destructive">
          {t(`problem.${problem}`)}
        </p>
      )}
      <p className="text-sm text-muted-foreground">
        {on && last !== null ? t("last", { text: last }) : t("about")}
      </p>
    </Panel>
  );
}

/** Each call in the page's language, with the numbers the cards show. */
function useCalloutWords(units: UnitSystem): (callout: Callout) => string {
  const t = useTranslations("callouts.say");
  const format = useFormatter();
  const unit = units === "imperial" ? "gallons" : "liters";
  const number = (value: number, digits: number) =>
    format.number(value, { maximumFractionDigits: digits });
  const car = ({ position, carNumber }: SpokenCar) =>
    // A blank number arrives as a dash.
    /[0-9a-z]/i.test(carNumber)
      ? t("car", { position, number: carNumber })
      : t("carWithoutNumber", { position });
  // `count` chooses between "segundo" and "segundos".
  const seconds = (value: number) => ({
    count: Math.round(value * 10) / 10,
    seconds: format.number(value, {
      minimumFractionDigits: 1,
      maximumFractionDigits: 1,
    }),
  });

  return (callout) => {
    switch (callout.kind) {
      case "lost_data":
        return t("lostData");
      case "lost_plan":
        return t("lostPlan");
      case "flag":
        return t(`flag.${callout.flag}`);
      case "runs_dry":
        return t("runsDry");
      case "last_lap_short":
        return t("lastLapShort");
      case "stop_off":
        return t("stopOff");
      case "stop": {
        const { value } = roundedFuel(callout.addLiters, units, "up");
        const key = callout.tight
          ? "stopTight"
          : callout.lapsFromNow === 0
            ? "stopNow"
            : "stopBy";
        return t(key, {
          lap: callout.inLap,
          amount: number(value, units === "imperial" ? 2 : 1),
          unit: t(`unit.${unit}`, { count: value }),
          rough: callout.rough ? "yes" : "no",
        });
      }
      case "closing_behind":
      case "closing_ahead":
        return t(callout.kind === "closing_ahead" ? "catching" : "caught", {
          car: car(callout.gap.car),
          ...seconds(callout.gap.seconds),
        });
      case "report": {
        const { fuel, ahead, behind, lap } = callout;
        const lapsOfFuel = roundedLapsOfFuel(fuel?.lapsUntilEmpty ?? 0);
        const parts = [t("lap", { lap })];
        if (fuel !== null) {
          parts.push(
            fuel.canFinish || fuel.reachesFlag === true
              ? t(
                  !fuel.canFinish
                    ? "fuelShort"
                    : fuel.rough || fuel.followsLeader
                      ? "fuelGoodEstimate"
                      : "fuelGood",
                )
              : t("fuelLaps", {
                  laps: number(lapsOfFuel, 1),
                  count: lapsOfFuel,
                  rough: fuel.rough ? "yes" : "no",
                }),
          );
        }
        for (const [key, gap] of [
          ["ahead", ahead],
          ["behind", behind],
        ] as const) {
          if (gap !== null) {
            parts.push(t(key, { car: car(gap.car), ...seconds(gap.seconds) }));
          }
        }
        return parts.join(" ");
      }
    }
  };
}

/** Keeps a phone's screen on. Once it sleeps, the page can no longer speak. */
function keepAwake(): () => void {
  let lock: WakeLockSentinel | null = null;
  let over = false;
  const ask = async () => {
    if (over || document.visibilityState !== "visible") {
      return;
    }
    try {
      // The browser lets go of it whenever the page is hidden.
      lock = await navigator.wakeLock?.request("screen");
      if (over) {
        void lock?.release();
      }
    } catch {
      // Low battery, or not allowed. The calls work until the screen sleeps.
    }
  };
  void ask();
  document.addEventListener("visibilitychange", ask);
  return () => {
    over = true;
    document.removeEventListener("visibilitychange", ask);
    void lock?.release();
  };
}

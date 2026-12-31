// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LiveStoreProvider } from "@/lib/live/provider";
import { voiceFor } from "@/lib/live/speaker";
import { createLiveStore } from "@/lib/live/store";
import { live, SESSION } from "@/lib/live/test-fixtures";
import en from "@/messages/en.json";
import ptBR from "@/messages/pt-BR.json";
import { RaceCallouts } from "./race-callouts";

class FakeUtterance {
  lang = "";
  voice: unknown = null;
  onend: (() => void) | null = null;
  onerror: ((event: { error: string }) => void) | null = null;
  constructor(readonly text: string) {}
}

const voice = (lang: string, localService = true, name = lang) =>
  ({ lang, localService, name }) as SpeechSynthesisVoice;

/** The browser's speech, which finishes a call only when the test says so. */
function fakeSpeech(voices: SpeechSynthesisVoice[] = [voice("en-US")]) {
  const said: FakeUtterance[] = [];
  let current: FakeUtterance | null = null;
  const speech = {
    getVoices: () => voices,
    speak(utterance: FakeUtterance) {
      said.push(utterance);
      current = utterance;
    },
    cancel() {
      const cut = current;
      current = null;
      cut?.onerror?.({ error: "interrupted" });
    },
  };
  vi.stubGlobal("speechSynthesis", speech);
  vi.stubGlobal("SpeechSynthesisUtterance", FakeUtterance);
  return {
    said,
    speaking: () => current !== null,
    texts: () => said.map(({ text }) => text),
    finish: () =>
      act(() => {
        const done = current;
        current = null;
        done?.onend?.();
      }),
  };
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

type Snapshot = ReturnType<typeof live<"domain.snapshot">>["payload"];

function setup(
  locale: "en" | "pt-BR" = "en",
  units: "metric" | "imperial" = "metric",
) {
  const store = createLiveStore(SESSION);
  let seq = 0;
  render(
    <NextIntlClientProvider
      locale={locale}
      messages={locale === "en" ? en : ptBR}
      timeZone="UTC"
    >
      <LiveStoreProvider store={store}>
        <RaceCallouts units={units} />
      </LiveStoreProvider>
    </NextIntlClientProvider>,
  );
  const send = (message: ReturnType<typeof live>) =>
    act(() => store.dispatch({ type: "message", message }));
  return {
    snapshot(change: Partial<Snapshot>) {
      const message = live("domain.snapshot", seq++);
      send({ ...message, payload: { ...message.payload, ...change } });
    },
    fuel(change: object) {
      const message = live("strategy.recommendation", seq++);
      send({
        ...message,
        payload: {
          ...message.payload,
          fuel: {
            status: "estimated",
            litersRemaining: 20,
            litersPerLap: 2.5,
            litersToAdd: 33.71,
            lapsUntilEmpty: 8.19,
            canFinish: false,
            ...change,
          },
        },
      });
    },
  };
}

const press = (name: string) =>
  fireEvent.click(screen.getByRole("button", { name }));

describe("RaceCallouts", () => {
  it("stays silent until it is turned on, and after it is turned off", () => {
    const speech = fakeSpeech();
    const race = setup();
    race.snapshot({ flags: ["red"] });
    expect(speech.texts()).toEqual([]);

    press("Turn on race calls");
    expect(speech.texts()).toEqual(["Radio check. Race calls are on."]);
    speech.finish();
    act(() => vi.advanceTimersByTime(1000));
    expect(speech.texts().at(-1)).toBe("Red flag.");
    expect(screen.getByText("Last call: Red flag.")).toBeTruthy();

    expect(speech.speaking()).toBe(true);
    press("Turn off race calls");
    expect(speech.speaking()).toBe(false);
    const count = speech.said.length;
    race.snapshot({ flags: ["black"] });
    act(() => vi.advanceTimersByTime(60_000));
    expect(speech.said).toHaveLength(count);
  });

  it("lets a red flag cut off an ordinary call, and speaks the rest after", () => {
    const speech = fakeSpeech();
    const race = setup();
    press("Turn on race calls");
    race.snapshot({ flags: ["white"] });
    // The radio check is still being spoken.
    expect(speech.said).toHaveLength(1);
    race.snapshot({ flags: ["white", "red"] });
    expect(speech.texts().at(-1)).toBe("Red flag.");
    speech.finish();
    expect(speech.texts().at(-1)).toBe("White flag. Last lap for the leader.");
  });

  it.each([
    ["en", "metric", "Box by the end of lap 12. Add 33.8 liters."],
    ["en", "imperial", "Box by the end of lap 12. Add 8.91 gallons."],
    ["pt-BR", "metric", "Pare até o fim da volta 12. Coloque 33,8 litros."],
  ] as const)("calls the stop in %s, %s", (locale, units, text) => {
    const speech = fakeSpeech([voice("en-US"), voice("pt-BR")]);
    const race = setup(locale, units);
    press(locale === "en" ? "Turn on race calls" : "Ligar os avisos");
    speech.finish();
    // Rounded up, like the fuel to add on the card.
    race.fuel({ nextStop: { inLap: 12, lapsFromNow: 3, addLiters: 33.71 } });
    expect(speech.texts().at(-1)).toBe(text);
    expect(speech.said.at(-1)?.lang).toBe(locale);
    expect(speech.said.at(-1)?.voice).toMatchObject({
      lang: locale === "en" ? "en-US" : "pt-BR",
    });
  });

  it("reports the fuel on every lap when asked to", () => {
    const speech = fakeSpeech();
    const race = setup();
    fireEvent.change(screen.getByLabelText("Report"), {
      target: { value: "1" },
    });
    press("Turn on race calls");
    speech.finish();
    race.fuel({});
    race.snapshot({ lap: 7 });
    race.snapshot({ lap: 8 });
    expect(speech.texts().at(-1)).toBe("Lap 8. 8.1 laps of fuel.");
    speech.finish();
    race.fuel({ canFinish: true });
    race.snapshot({ lap: 9 });
    expect(speech.texts().at(-1)).toBe("Lap 9. Fuel looks good to the end.");
  });

  it("notices by itself that the data stopped", () => {
    const speech = fakeSpeech();
    const race = setup();
    press("Turn on race calls");
    speech.finish();
    race.snapshot({});
    act(() => vi.advanceTimersByTime(9_000));
    expect(speech.said).toHaveLength(1);
    act(() => vi.advanceTimersByTime(2_000));
    expect(speech.texts().at(-1)).toBe(
      "I've lost your data. Go by your own dash.",
    );
  });

  it("goes on when the browser never says a call is done", () => {
    const speech = fakeSpeech();
    const race = setup();
    press("Turn on race calls");
    act(() => vi.advanceTimersByTime(14_000));
    race.snapshot({ flags: ["white"] });
    expect(speech.said).toHaveLength(1);
    act(() => vi.advanceTimersByTime(2_000));
    expect(speech.texts().at(-1)).toContain("White flag");
  });

  it("tells the browser to give up on a call that is stuck", () => {
    const speech = fakeSpeech();
    setup();
    press("Turn on race calls");
    act(() => vi.advanceTimersByTime(16_000));
    expect(speech.said).toHaveLength(1);
    expect(speech.speaking()).toBe(false);
  });

  it("says why it can't speak", () => {
    fakeSpeech([voice("en-US")]);
    setup("pt-BR");
    press("Ligar os avisos");
    expect(screen.getByRole("alert").textContent).toContain(
      "não tem voz em português",
    );
    cleanup();
    vi.unstubAllGlobals();
    setup();
    press("Turn on race calls");
    expect(screen.getByRole("alert").textContent).toContain("can't speak");
  });

  it("turns itself off when the browser blocks the sound", () => {
    const speech = fakeSpeech();
    setup();
    press("Turn on race calls");
    act(() => speech.said[0]?.onerror?.({ error: "not-allowed" }));
    expect(screen.getByRole("alert").textContent).toContain("blocked");
    expect(
      screen.getByRole("button", { name: "Turn on race calls" }),
    ).toBeTruthy();
  });
});

describe("voiceFor", () => {
  it.each([
    [["en-GB", "pt-PT", "pt-BR"], "pt-BR", "pt-BR"],
    [["en-GB", "pt_BR"], "pt-BR", "pt_BR"],
    [["en-GB", "pt-PT"], "pt-BR", "pt-PT"],
    [["de-DE"], "en", null],
    [["de-DE", "en-GB"], "en", "en-GB"],
  ])("of %j for %s takes %s", (langs, locale, expected) => {
    const found = voiceFor(
      langs.map((lang) => voice(lang)),
      locale,
    );
    expect(found?.lang ?? null).toBe(expected);
  });

  it("prefers a voice on the device to one on a server", () => {
    const voices = [voice("pt-BR", false), voice("pt-PT", true)];
    expect(voiceFor(voices, "pt-BR")?.lang).toBe("pt-PT");
  });
});

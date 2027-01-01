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
    fail: (error: string) =>
      act(() => {
        const failed = current;
        current = null;
        failed?.onerror?.({ error });
      }),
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
    known(fuel: object) {
      const message = live("strategy.recommendation", seq++);
      send({
        ...message,
        payload: { ...message.payload, fuel } as typeof message.payload,
      });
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
    race.snapshot({});
    race.fuel({ nextStop: { inLap: 12, lapsFromNow: 3, addLiters: 33.71 } });
    act(() => vi.advanceTimersByTime(3000));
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
    act(() => vi.advanceTimersByTime(3000));
    expect(speech.texts().at(-1)).toBe("Lap 8. 8.1 laps of fuel.");
    speech.finish();
    race.fuel({ canFinish: true });
    race.snapshot({ lap: 9 });
    act(() => vi.advanceTimersByTime(3000));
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

  it("never reads out a plan that stopped coming while the car goes on", () => {
    const speech = fakeSpeech();
    const race = setup();
    fireEvent.change(screen.getByRole("combobox"), { target: { value: "1" } });
    press("Turn on race calls");
    speech.finish();
    race.fuel({});
    /** The car's snapshots, one a second, and every call spoken at once. */
    const drive = (laps: readonly number[], plan: boolean) => {
      for (const lap of laps) {
        for (let i = 0; i < 6; i += 1) {
          race.snapshot({ lap });
          if (plan) {
            race.fuel({});
          }
          act(() => vi.advanceTimersByTime(1000));
          speech.finish();
        }
      }
    };
    drive([7, 8], true);
    expect(speech.texts().at(-1)).toBe("Lap 8. 8.1 laps of fuel.");
    const before = speech.said.length;
    drive([8, 8, 9, 10, 11], false);
    expect(speech.texts().slice(before)).toEqual([
      "I've lost the fuel plan and the gaps. Go by your own dash for those.",
    ]);
    drive([12], true);
    expect(speech.texts().at(-1)).toBe("Lap 12. 8.1 laps of fuel.");

    // The other way round, the plan alone says nothing about the car.
    const then = speech.said.length;
    for (let i = 0; i < 30; i += 1) {
      race.fuel({ nextStop: { inLap: 12, lapsFromNow: 0, addLiters: 20 } });
      act(() => vi.advanceTimersByTime(1000));
      speech.finish();
    }
    expect(speech.texts().slice(then)).toContain(
      "I've lost your data. Go by your own dash.",
    );
    expect(speech.texts().at(-1)).toBe(
      "I've lost your data. Go by your own dash.",
    );
  });

  it("does not go back to a stop it was reading out when the data stopped", () => {
    const speech = fakeSpeech();
    const race = setup();
    press("Turn on race calls");
    speech.finish();
    const plan = { nextStop: { inLap: 12, lapsFromNow: 1, addLiters: 20 } };
    race.snapshot({ lap: 11 });
    // The plan goes on throughout. The car's snapshots do not.
    for (let i = 0; i < 9; i += 1) {
      race.fuel(plan);
      act(() => vi.advanceTimersByTime(1000));
    }
    const stop = "Box by the end of lap 12. Add 20 liters.";
    expect(speech.texts().at(-1)).toBe(stop);
    race.fuel(plan);
    act(() => vi.advanceTimersByTime(1000));
    // It never finished: the warning cuts it off.
    const lost = "I've lost your data. Go by your own dash.";
    expect(speech.texts().at(-1)).toBe(lost);
    const count = speech.said.length;
    speech.finish();
    for (let i = 0; i < 20; i += 1) {
      race.fuel(plan);
      act(() => vi.advanceTimersByTime(1000));
    }
    expect(speech.said).toHaveLength(count);

    // Back again, and steady for two seconds, before it is called afresh.
    race.snapshot({ lap: 11 });
    race.fuel(plan);
    expect(speech.said).toHaveLength(count);
    act(() => vi.advanceTimersByTime(3000));
    expect(speech.texts().at(-1)).toBe(stop);
  });

  it.each([
    [{ canFinish: true }, "Fuel looks good to the end."],
    [
      {
        canFinish: true,
        assumptions: ["player_laps_follow_leader_finish"],
      },
      "By estimate, the fuel lasts to the end.",
    ],
  ])("says so when the plan is an estimate: %j", (change, text) => {
    const speech = fakeSpeech();
    const race = setup();
    fireEvent.change(screen.getByRole("combobox"), { target: { value: "1" } });
    press("Turn on race calls");
    speech.finish();
    race.snapshot({ lap: 7 });
    race.fuel(change);
    race.snapshot({ lap: 8 });
    act(() => vi.advanceTimersByTime(3000));
    expect(speech.texts().at(-1)).toBe(`Lap 8. ${text}`);
  });

  it.each([
    ["en", "Turn on race calls", "Add about 20 liters.", "About 2.1 laps of"],
    ["pt-BR", "Ligar os avisos", "Coloque cerca de 20 litros.", "cerca de 2,1"],
  ] as const)(
    "calls it about when there is only a known use, in %s",
    (locale, button, add, laps) => {
      const speech = fakeSpeech([voice("en-US"), voice("pt-BR")]);
      const race = setup(locale);
      fireEvent.change(screen.getByRole("combobox"), {
        target: { value: "1" },
      });
      press(button);
      speech.finish();
      race.snapshot({ lap: 7 });
      const known = {
        status: "insufficient_data",
        litersRemaining: 5,
        litersPerLap: null,
        known: {
          litersPerLap: 2.5,
          lapsUntilEmpty: 2.1,
          source: "last_stint",
          canFinish: false,
          nextStop: { inLap: 8, lapsFromNow: 1, addLiters: 20 },
        },
      };
      race.known(known);
      act(() => vi.advanceTimersByTime(3000));
      expect(speech.texts().at(-1)).toContain(add);
      speech.finish();
      race.snapshot({ lap: 8 });
      act(() => vi.advanceTimersByTime(3000));
      expect(speech.texts().at(-1)).toContain(laps);
    },
  );

  it.each([
    [
      "en",
      "Turn on race calls",
      "Last lap. The fuel should reach the flag, but save some.",
    ],
    [
      "pt-BR",
      "Ligar os avisos",
      "Última volta. O combustível deve chegar à bandeirada, mas economize.",
    ],
  ] as const)(
    "says on a last lap without the reserve to save fuel, in %s",
    (locale, button, text) => {
      const speech = fakeSpeech([voice("en-US"), voice("pt-BR")]);
      const race = setup(locale);
      press(button);
      speech.finish();
      race.snapshot({ lap: 20 });
      race.fuel({ canFinish: true, lastLapShortOfReserve: true });
      act(() => vi.advanceTimersByTime(3000));
      expect(speech.texts().at(-1)).toBe(text);
    },
  );

  it.each([
    ["heard before the data was lost", "before", 1],
    ["heard to its end while the data was lost", "after", 1],
    ["broken off while the data was lost", "never", 2],
  ])(
    "says a last-lap warning again only if nobody heard it: %s",
    (_what, heard, times) => {
      const warning =
        "Last lap. The fuel should reach the flag, but save some.";
      const speech = fakeSpeech();
      const race = setup();
      press("Turn on race calls");
      speech.finish();
      const isShort = () => {
        race.snapshot({ lap: 20 });
        race.fuel({ canFinish: true, lastLapShortOfReserve: true });
      };
      isShort();
      act(() => vi.advanceTimersByTime(3000));
      expect(speech.texts().at(-1)).toBe(warning);
      if (heard === "before") {
        speech.finish();
      }
      // Long enough for the data to be old, and not for the voice to be stuck.
      act(() => vi.advanceTimersByTime(8000));
      if (heard === "after") {
        speech.finish();
      } else if (heard === "never") {
        speech.fail("synthesis-failed");
      }
      act(() => vi.advanceTimersByTime(1000));
      expect(speech.texts().at(-1)).toBe(
        "I've lost your data. Go by your own dash.",
      );
      speech.finish();
      isShort();
      act(() => vi.advanceTimersByTime(3000));
      expect(speech.texts().filter((text) => text === warning)).toHaveLength(
        times,
      );
    },
  );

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

  it("asks for the voices early, and never speaks with another language's", () => {
    // Chrome lists none until it has been asked once.
    const voices: SpeechSynthesisVoice[] = [];
    const speech = fakeSpeech(voices);
    const asked = vi.spyOn(window.speechSynthesis, "getVoices");
    const race = setup("pt-BR");
    expect(asked).toHaveBeenCalled();
    press("Ligar os avisos");
    speech.finish();
    voices.push(voice("en-US"));
    race.snapshot({ flags: ["red"] });
    expect(speech.said).toHaveLength(1);
    expect(screen.getByRole("alert").textContent).toContain(
      "não tem voz em português",
    );
    expect(
      screen.getByRole("button", { name: "Ligar os avisos" }),
    ).toBeTruthy();
  });

  it("tries an urgent call again when the browser fails, and says so", () => {
    const speech = fakeSpeech();
    const race = setup();
    press("Turn on race calls");
    speech.finish();
    race.snapshot({ flags: ["red"] });
    speech.fail("network");
    expect(speech.texts().slice(1)).toEqual(["Red flag.", "Red flag."]);
    expect(screen.queryByRole("alert")).toBeNull();
    speech.fail("network");
    expect(speech.said).toHaveLength(3);
    expect(screen.getByRole("alert").textContent).toContain(
      "could not be spoken",
    );
    // The next one is heard, so nothing is wrong any more.
    race.snapshot({ flags: ["red", "black"] });
    expect(speech.texts().at(-1)).toBe("Black flag.");
    speech.finish();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it.each([
    ["en", 1.04, 1, "1 lap of fuel", "Add 1 liter."],
    ["en", 1.5, 1.5, "1.5 laps of fuel", "Add 1.5 liters."],
    ["pt-BR", 1.04, 1, "para 1 volta.", "Coloque 1 litro."],
    ["pt-BR", 1.5, 1.5, "para 1,5 volta.", "Coloque 1,5 litro."],
    ["pt-BR", 2.5, 2, "para 2,5 voltas.", "Coloque 2 litros."],
  ] as const)(
    "counts right in %s: %f laps, %f liters",
    (locale, laps, liters, lapWords, literWords) => {
      const speech = fakeSpeech([voice("en-US"), voice("pt-BR")]);
      const race = setup(locale);
      fireEvent.change(screen.getByRole("combobox"), {
        target: { value: "1" },
      });
      press(locale === "en" ? "Turn on race calls" : "Ligar os avisos");
      speech.finish();
      race.snapshot({ lap: 7 });
      race.fuel({
        lapsUntilEmpty: laps,
        nextStop: { inLap: 8, lapsFromNow: 1, addLiters: liters },
      });
      act(() => vi.advanceTimersByTime(3000));
      expect(speech.texts().at(-1)).toContain(literWords);
      speech.finish();
      race.snapshot({ lap: 8 });
      act(() => vi.advanceTimersByTime(3000));
      expect(speech.texts().at(-1)).toContain(lapWords);
    },
  );

  describe("when an urgent call fails", () => {
    const box = "Box this lap. Add 20 liters.";
    const nextStop = { inLap: 11, lapsFromNow: 0, addLiters: 20 };

    /** A driver being told to box, on the lap to do it. */
    function boxing() {
      const speech = fakeSpeech();
      const race = setup();
      press("Turn on race calls");
      speech.finish();
      race.snapshot({ lap: 11, lapDistPct: 0.8 });
      race.fuel({ nextStop });
      act(() => vi.advanceTimersByTime(3000));
      expect(speech.texts().at(-1)).toBe(box);
      return { speech, race, count: speech.said.length };
    }

    it("tries a stop once more while it still holds", () => {
      const { speech, count } = boxing();
      speech.fail("network");
      speech.fail("network");
      act(() => vi.advanceTimersByTime(3000));
      expect(speech.texts().slice(count)).toEqual([box]);
    });

    it("does not tell a car on pit road to box", () => {
      const { speech, race, count } = boxing();
      race.snapshot({ lap: 11, lapDistPct: 0.9, onPitRoad: true });
      speech.fail("network");
      act(() => vi.advanceTimersByTime(3000));
      expect(speech.said).toHaveLength(count);
    });

    it("does not repeat a stop from a plan that went old", () => {
      const { speech, race, count } = boxing();
      for (let i = 0; i < 9; i += 1) {
        race.snapshot({ lap: 11, lapDistPct: 0.8 });
        act(() => vi.advanceTimersByTime(1000));
      }
      speech.fail("network");
      expect(speech.texts().slice(count)).toEqual([
        "I've lost the fuel plan and the gaps. Go by your own dash for those.",
      ]);
    });

    it("warns about the fuel when the stop was never heard", () => {
      const { speech, race, count } = boxing();
      speech.fail("network");
      speech.fail("network");
      race.fuel({ nextStop, dryBeforeNextPit: true, mayReachPits: true });
      race.snapshot({ lap: 11, lapDistPct: 0.9 });
      act(() => vi.advanceTimersByTime(3000));
      expect(speech.texts().slice(count)).toEqual([
        box,
        "The tank may not last to the pits. Save fuel.",
      ]);
    });

    /** Time goes by with fresh messages, and the browser says nothing. */
    const wait = (
      race: ReturnType<typeof setup>,
      seconds: number,
      car: Partial<Snapshot>,
      plan: object,
    ) => {
      for (let i = 0; i < seconds; i += 1) {
        race.snapshot(car);
        race.fuel(plan);
        act(() => vi.advanceTimersByTime(1000));
      }
    };
    const tight = { nextStop, dryBeforeNextPit: true, mayReachPits: true };

    it("warns about the fuel when the browser never said it spoke the stop", () => {
      const { speech, race, count } = boxing();
      wait(race, 8, { lap: 11, lapDistPct: 0.9 }, tight);
      expect(speech.said).toHaveLength(count);
      wait(race, 8, { lap: 11, lapDistPct: 0.9 }, tight);
      expect(speech.texts().slice(count)).toEqual([
        "The tank may not last to the pits. Save fuel.",
      ]);
      // It may well have been heard, so nothing is said to be wrong.
      expect(screen.queryByRole("alert")).toBeNull();
    });

    it("tries a stop that got stuck once more, and no more", () => {
      const { speech, race, count } = boxing();
      wait(race, 60, { lap: 11, lapDistPct: 0.8 }, { nextStop });
      expect(speech.texts().slice(count)).toEqual([box]);
    });

    it.each(["canceled", "interrupted"])(
      "tries a stop again that something else %s",
      (error) => {
        const { speech, race, count } = boxing();
        speech.fail(error);
        expect(speech.texts().slice(count)).toEqual([box]);
        speech.fail(error);
        wait(race, 4, { lap: 11, lapDistPct: 0.9 }, tight);
        expect(speech.texts().slice(count)).toEqual([
          box,
          "The tank may not last to the pits. Save fuel.",
        ]);
      },
    );

    it("does not try again what was turned off", () => {
      const { speech, race, count } = boxing();
      press("Turn off race calls");
      wait(race, 20, { lap: 11, lapDistPct: 0.8 }, { nextStop });
      expect(speech.said).toHaveLength(count);
      expect(screen.queryByRole("alert")).toBeNull();
    });

    it("does not call a red flag that is gone", () => {
      const speech = fakeSpeech();
      const race = setup();
      press("Turn on race calls");
      speech.finish();
      race.snapshot({ flags: ["red"] });
      const count = speech.said.length;
      race.snapshot({ flags: [] });
      speech.fail("network");
      act(() => vi.advanceTimersByTime(3000));
      expect(speech.said).toHaveLength(count);
    });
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

  it("takes the device's own choice among equals", () => {
    const voices = [
      voice("en-AU"),
      { ...voice("en-US"), default: true } as SpeechSynthesisVoice,
      voice("en-GB"),
    ];
    expect(voiceFor(voices, "en")?.lang).toBe("en-US");
  });

  it("prefers a voice on the device to one on a server", () => {
    const voices = [voice("pt-BR", false), voice("pt-PT", true)];
    expect(voiceFor(voices, "pt-BR")?.lang).toBe("pt-PT");
  });
});

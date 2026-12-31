/** What the browser's own speech says about this language. */
export type VoiceState = "ready" | "no_speech" | "no_voice";

/** Longer than any call. Some browsers never say that a word is done. */
const STUCK_MS = 15_000;

/**
 * Speaks one call at a time with the browser's built-in speech. Nothing is
 * queued here: the caller asks again when `onIdle` runs, so a call is never
 * spoken with values from a while ago.
 */
export class Speaker {
  private speaking: "nothing" | "ordinary" | "urgent" = "nothing";
  private current: SpeechSynthesisUtterance | null = null;
  private stuck: ReturnType<typeof setTimeout> | undefined;

  constructor(
    private readonly locale: string,
    /** The last call is over, and another may follow. */
    private readonly onIdle: () => void,
    /** The browser refused to speak at all. */
    private readonly onRefused: () => void,
  ) {}

  get state(): "nothing" | "ordinary" | "urgent" {
    return this.speaking;
  }

  /** Cuts off what is being spoken. */
  say(text: string, urgent: boolean): void {
    const speech = window.speechSynthesis;
    this.stop();
    const utterance = new SpeechSynthesisUtterance(text);
    utterance.lang = this.locale;
    // Voices can load late, so look again for every call.
    utterance.voice = voiceFor(speech.getVoices(), this.locale);
    const done = () => {
      // A call that was cut off ends too, after the next one has begun.
      if (this.current === utterance) {
        this.clear();
        this.onIdle();
      }
    };
    utterance.onend = done;
    utterance.onerror = (event) => {
      if (this.current === utterance && event.error === "not-allowed") {
        this.clear();
        this.onRefused();
        return;
      }
      done();
    };
    this.current = utterance;
    this.speaking = urgent ? "urgent" : "ordinary";
    this.stuck = setTimeout(() => {
      speech.cancel();
      done();
    }, STUCK_MS);
    speech.speak(utterance);
  }

  stop(): void {
    if (this.current !== null) {
      this.clear();
      window.speechSynthesis.cancel();
    }
  }

  private clear(): void {
    clearTimeout(this.stuck);
    this.current = null;
    this.speaking = "nothing";
  }
}

/**
 * The voice for a locale: the same region first, and one on this device before
 * one that sends the text to a server.
 */
export function voiceFor(
  voices: readonly SpeechSynthesisVoice[],
  locale: string,
): SpeechSynthesisVoice | null {
  const wanted = locale.toLowerCase();
  const [language] = wanted.split("-");
  const score = (voice: SpeechSynthesisVoice) => {
    // Android writes pt_BR.
    const lang = voice.lang.toLowerCase().replace("_", "-");
    return lang.split("-")[0] !== language
      ? 0
      : 1 + (lang === wanted ? 1 : 0) + (voice.localService ? 2 : 0);
  };
  let best: SpeechSynthesisVoice | null = null;
  for (const voice of voices) {
    if (score(voice) > (best === null ? 0 : score(best))) {
      best = voice;
    }
  }
  return best;
}

export function voiceState(locale: string): VoiceState {
  if (
    typeof window === "undefined" ||
    !("speechSynthesis" in window) ||
    !("SpeechSynthesisUtterance" in window)
  ) {
    return "no_speech";
  }
  const voices = window.speechSynthesis.getVoices();
  // Some browsers list none, or none yet, and still speak.
  return voices.length > 0 && voiceFor(voices, locale) === null
    ? "no_voice"
    : "ready";
}

/** What the browser's own speech says about this language. */
export type VoiceState = "ready" | "no_speech" | "no_voice";

/** Why calls are not heard. After "failed" the next call is still tried. */
export type SpeechProblem = "no_voice" | "refused" | "failed";

/** Longer than any call. Some browsers never say that a word is done. */
const STUCK_MS = 15_000;

/**
 * Speaks one call at a time with the browser's built-in speech. Nothing is
 * queued or repeated here: the caller asks again when `onIdle` runs, so a call
 * is never spoken with values from a while ago.
 */
export class Speaker {
  private speaking: "nothing" | "ordinary" | "urgent" = "nothing";
  private current: SpeechSynthesisUtterance | null = null;
  private stuck: ReturnType<typeof setTimeout> | undefined;

  constructor(
    private readonly locale: string,
    /** The last call is over, and another may follow. */
    private readonly onIdle: () => void,
    /** Something is wrong, or, with null, a call was heard after all. */
    private readonly onProblem: (problem: SpeechProblem | null) => void,
    /**
     * The call ended without the browser saying that it was spoken. True if it
     * will be tried again.
     */
    private readonly onUnheard: () => boolean,
  ) {}

  get state(): "nothing" | "ordinary" | "urgent" {
    return this.speaking;
  }

  /** Cuts off what is being spoken. */
  say(text: string, urgent: boolean): void {
    const speech = window.speechSynthesis;
    this.stop();
    // Voices can load late, so look again for every call.
    const voices = speech.getVoices();
    const voice = voiceFor(voices, this.locale);
    if (voice === null && voices.length > 0) {
      // Another language's voice would make a mess of the words and numbers.
      this.onProblem("no_voice");
      return;
    }
    const utterance = new SpeechSynthesisUtterance(text);
    utterance.lang = this.locale;
    utterance.voice = voice;
    /** False for a call that was cut off, which ends after the next began. */
    const end = () => {
      const isCurrent = this.current === utterance;
      if (isCurrent) {
        this.clear();
      }
      return isCurrent;
    };
    utterance.onend = () => {
      if (end()) {
        this.onProblem(null);
        this.onIdle();
      }
    };
    utterance.onerror = ({ error }) => {
      if (!end()) {
        return;
      }
      if (error === "not-allowed") {
        this.onProblem("refused");
        return;
      }
      // A call that this class cut off is not the current one any more, so
      // even "interrupted" and "canceled" mean that something went wrong.
      if (!this.onUnheard()) {
        this.onProblem("failed");
      }
      this.onIdle();
    };
    this.current = utterance;
    this.speaking = urgent ? "urgent" : "ordinary";
    this.stuck = setTimeout(() => {
      if (end()) {
        speech.cancel();
        // It may have been heard, so it is no problem to show. But nothing
        // says so, and an urgent call must not count as heard on a guess.
        this.onUnheard();
        this.onIdle();
      }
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
 * The voice for a locale: one on this device before one that sends the text to
 * a server, then the same region, then the one the device would choose.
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
      : 1 +
          (voice.localService ? 4 : 0) +
          (lang === wanted ? 2 : 0) +
          (voice.default ? 1 : 0);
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

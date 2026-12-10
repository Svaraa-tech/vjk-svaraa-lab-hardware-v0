/**
 * Browser speech-to-text, standing in for the backend's speech recognition (the real path is
 * pendant audio -> phone -> Svaraa voice socket). Chrome/Edge only; Chrome sends the audio to
 * Google's servers to recognise it. Also hosts the experimental "Hey Svaraa" detector, which is a
 * browser-side stand-in for an on-device keyword spotter.
 */
type Alt = { transcript: string };
type Result = { isFinal: boolean; 0: Alt; length: number };
type ResultEvent = { resultIndex: number; results: ArrayLike<Result> };
type Recognition = {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  start(): void;
  stop(): void;
  abort(): void;
  onresult: ((e: ResultEvent) => void) | null;
  onend: (() => void) | null;
  onerror: ((e: { error: string }) => void) | null;
};
type RecognitionCtor = new () => Recognition;

// "Hey Svaraa" as browser recognisers tend to spell it.
// Includes common mishearings with an Indian accent (Swara, Shwara, Ishwara, Zara, Sahara) and Hindi script.
export const WAKE_RE =
  /\b(?:hey|hi|hai|hay|he|a|ok|okay)\s*,?\s*(?:s[vw]?aa?raa?h?|i?sh?wa+ra+h?|eshwara|sw?era|sarah?|swar|sura|saara|sora|zaa?ra|sahara|sabra)\b|\bs[vw]araa?\b|(?:हे|है|हाय)\s*(?:स्वरा|स्वर|सरा|स्वारा)/i;

function ctor(): RecognitionCtor | undefined {
  if (typeof window === 'undefined') return undefined;
  const w = window as unknown as { SpeechRecognition?: RecognitionCtor; webkitSpeechRecognition?: RecognitionCtor };
  return w.SpeechRecognition ?? w.webkitSpeechRecognition;
}

export class SpeechToText {
  lang = 'en-IN';
  onWake?: () => void;
  /** What the recogniser heard while waiting for the wake word (shown so you can see why it did or didn't fire). */
  onHeard?: (text: string) => void;
  onText?: (text: string, final: boolean) => void;
  onError?: (msg: string) => void;
  private rec?: Recognition;
  private running = false;
  private wakeOn = false;
  private inUtterance = false;
  private finals: string[] = [];
  private interim = '';
  private carry = '';
  private wantRun = false;
  private lastWake = 0;
  /**
   * The result (index in the recogniser's session) that already fired. Chrome sends the same result again and again
   * while it grows ("hey svaraa" -> "hey svaraa what's the weather" -> final): it must wake the pendant only once.
   */
  private firedResult = -1;

  static supported(): boolean {
    return !!ctor();
  }

  /** Continuous listening for "Hey Svaraa" (experimental). */
  setWake(on: boolean) {
    this.wakeOn = on;
    this.sync();
  }

  beginUtterance() {
    this.inUtterance = true;
    this.finals = this.carry ? [this.carry] : [];
    this.interim = '';
    this.carry = '';
    this.sync();
  }

  /** Utterance over: waits briefly for the recogniser's final result and returns the text. */
  async endUtterance(waitMs = 1500): Promise<string> {
    const started = Date.now();
    while (Date.now() - started < waitMs && this.interim && this.running) await new Promise((r) => setTimeout(r, 100));
    const text = [...this.finals, this.interim].join(' ').replace(/\s+/g, ' ').trim();
    this.inUtterance = false;
    this.finals = [];
    this.interim = '';
    this.sync();
    return text;
  }

  stop() {
    this.wakeOn = false;
    this.inUtterance = false;
    this.sync();
  }

  private sync() {
    this.wantRun = this.wakeOn || this.inUtterance;
    if (this.wantRun && !this.running) this.startRec();
    if (!this.wantRun && this.running) this.rec?.stop();
  }

  private startRec() {
    const C = ctor();
    if (!C) return;
    const rec = new C();
    this.firedResult = -1; // result indexes start again in a new session
    rec.lang = this.lang;
    rec.continuous = true;
    rec.interimResults = true;
    rec.onresult = (e) => {
      let interim = '';
      for (let i = e.resultIndex; i < e.results.length; i++) {
        const r = e.results[i];
        const t = r[0].transcript;
        if (!this.inUtterance) {
          if (this.wakeOn) this.onHeard?.(t.trim());
          const m = this.wakeOn ? WAKE_RE.exec(t) : null;
          // One wake per result (it repeats as it grows), and at most one per 2.5 s across results.
          if (m && i !== this.firedResult && Date.now() - this.lastWake > 2500) {
            this.firedResult = i;
            this.lastWake = Date.now();
            // Words after "hey svaraa" in the same breath belong to the request.
            this.carry = t.slice(m.index + m[0].length).trim();
            this.onWake?.();
          }
          continue;
        }
        if (r.isFinal) this.finals.push(t.trim());
        else interim += t;
      }
      if (this.inUtterance) {
        this.interim = interim.trim();
        this.onText?.([...this.finals, this.interim].join(' ').trim(), !this.interim);
      }
    };
    rec.onerror = (e) => {
      if (e.error !== 'no-speech' && e.error !== 'aborted') this.onError?.(`speech recognition: ${e.error}`);
    };
    rec.onend = () => {
      this.running = false;
      if (this.wantRun) setTimeout(() => this.wantRun && !this.running && this.startRec(), 250);  // Chrome stops on its own
    };
    this.rec = rec;
    try {
      rec.start();
      this.running = true;
    } catch (err) {
      this.onError?.(String(err));
    }
  }
}

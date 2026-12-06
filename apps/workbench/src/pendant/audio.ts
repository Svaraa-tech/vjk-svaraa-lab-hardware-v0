/**
 * Browser stand-ins for the pendant's speaker and buzzer.
 * - Spoken prompts/replies: Web Speech synthesis (the real pendant plays pre-recorded clips / phone TTS frames).
 * - "Bhajan": a generated tanpura-style drone, a placeholder with no copyright.
 * - Buzzer: a beeping square wave.
 */

type SpeakItem = { text: string; source: 'pendant' | 'phone'; onEnd?: () => void };

export class PendantAudio {
  private ctx?: AudioContext;
  private drone?: { gain: GainNode; nodes: AudioScheduledSourceNode[] };
  private buzzer?: { osc: OscillatorNode; gain: GainNode; timer: number };
  private queue: SpeakItem[] = [];
  private speaking = false;
  muted = false;
  /** Called with what the speaker is saying now ('' when silent). */
  onCaption: (text: string, source: 'pendant' | 'phone' | '') => void = () => {};

  private audio(): AudioContext | undefined {
    if (typeof window === 'undefined' || !('AudioContext' in window)) return undefined;
    this.ctx ??= new AudioContext();
    if (this.ctx.state === 'suspended') void this.ctx.resume();
    return this.ctx;
  }

  // ------------------------------------------------------------ speech

  say(text: string, source: 'pendant' | 'phone', onEnd?: () => void) {
    this.queue.push({ text, source, onEnd });
    if (!this.speaking) this.next();
  }

  stopSpeech() {
    const pending = this.queue;
    this.queue = [];
    this.speaking = false;
    if (typeof speechSynthesis !== 'undefined') speechSynthesis.cancel();
    this.onCaption('', '');
    for (const p of pending) p.onEnd?.();
  }

  private next() {
    const item = this.queue.shift();
    if (!item) {
      this.speaking = false;
      this.onCaption('', '');
      return;
    }
    this.speaking = true;
    this.onCaption(item.text, item.source);
    const done = () => {
      item.onEnd?.();
      this.next();
    };
    if (this.muted || typeof speechSynthesis === 'undefined') {
      // No speech: hold the caption long enough to read it.
      window.setTimeout(done, Math.min(6000, 600 + item.text.length * 45));
      return;
    }
    const u = new SpeechSynthesisUtterance(item.text);
    u.lang = 'en-IN';
    u.rate = 0.95;
    const voice = speechSynthesis.getVoices().find((v) => v.lang === 'en-IN') ?? null;
    if (voice) u.voice = voice;
    u.onend = done;
    u.onerror = done;
    speechSynthesis.speak(u);
  }

  // ------------------------------------------------------------ recite (placeholder drone)

  play() {
    const ctx = this.audio();
    if (!ctx || this.drone) return;
    const gain = ctx.createGain();
    gain.gain.value = 0;
    gain.connect(ctx.destination);
    const nodes: AudioScheduledSourceNode[] = [];
    // Sa (C3), Pa (G3), upper Sa (C4), low Sa (C2): a simple tanpura-like bed.
    for (const [f, level] of [
      [130.81, 0.12],
      [196.0, 0.08],
      [261.63, 0.07],
      [65.41, 0.1],
    ] as const) {
      const o = ctx.createOscillator();
      o.type = 'sawtooth';
      o.frequency.value = f;
      const filt = ctx.createBiquadFilter();
      filt.type = 'lowpass';
      filt.frequency.value = 900;
      const g = ctx.createGain();
      g.gain.value = level;
      // Slow swell per string.
      const lfo = ctx.createOscillator();
      lfo.frequency.value = 0.18 + f / 2000;
      const lfoGain = ctx.createGain();
      lfoGain.gain.value = level * 0.6;
      lfo.connect(lfoGain).connect(g.gain);
      o.connect(filt).connect(g).connect(gain);
      o.start();
      lfo.start();
      nodes.push(o, lfo);
    }
    gain.gain.linearRampToValueAtTime(this.muted ? 0 : 0.25, ctx.currentTime + 1.2);
    this.drone = { gain, nodes };
  }

  pause(paused: boolean) {
    const ctx = this.ctx;
    if (!ctx || !this.drone) return;
    this.drone.gain.gain.linearRampToValueAtTime(paused || this.muted ? 0 : 0.25, ctx.currentTime + 0.4);
  }

  stop() {
    const ctx = this.ctx;
    if (!ctx || !this.drone) return;
    const d = this.drone;
    this.drone = undefined;
    d.gain.gain.linearRampToValueAtTime(0, ctx.currentTime + 0.5);
    window.setTimeout(() => d.nodes.forEach((n) => n.stop()), 600);
  }

  // ------------------------------------------------------------ buzzer / tones

  setBuzzer(on: boolean) {
    const ctx = this.audio();
    if (!ctx) return;
    if (on && !this.buzzer) {
      const osc = ctx.createOscillator();
      osc.type = 'square';
      osc.frequency.value = 2300;
      const gain = ctx.createGain();
      gain.gain.value = 0;
      osc.connect(gain).connect(ctx.destination);
      osc.start();
      let high = false;
      const timer = window.setInterval(() => {
        high = !high;
        gain.gain.value = high && !this.muted ? 0.05 : 0;
      }, 250);
      this.buzzer = { osc, gain, timer };
    } else if (!on && this.buzzer) {
      window.clearInterval(this.buzzer.timer);
      this.buzzer.osc.stop();
      this.buzzer = undefined;
    }
  }

  tone(kind: 'find' | 'chime' | 'beep') {
    const ctx = this.audio();
    if (!ctx || this.muted) return;
    const notes = kind === 'find' ? [1760, 1320, 1760, 1320, 1760] : kind === 'beep' ? [1000] : [880, 1320];
    notes.forEach((f, i) => {
      const o = ctx.createOscillator();
      const g = ctx.createGain();
      o.frequency.value = f;
      g.gain.setValueAtTime(0.08, ctx.currentTime + i * 0.2);
      g.gain.exponentialRampToValueAtTime(0.0001, ctx.currentTime + i * 0.2 + 0.18);
      o.connect(g).connect(ctx.destination);
      o.start(ctx.currentTime + i * 0.2);
      o.stop(ctx.currentTime + i * 0.2 + 0.2);
    });
  }

  setMuted(m: boolean) {
    this.muted = m;
    if (m && typeof speechSynthesis !== 'undefined') speechSynthesis.cancel();
    this.pause(false);
  }

  /** Plays 16 kHz mono PCM (what the phone received from the pendant microphone). */
  playPcm(pcm: Int16Array, rate = 16000) {
    const ctx = this.audio();
    if (!ctx || !pcm.length) return;
    const buf = ctx.createBuffer(1, pcm.length, rate);
    const ch = buf.getChannelData(0);
    for (let i = 0; i < pcm.length; i++) ch[i] = pcm[i] / 32768;
    const src = ctx.createBufferSource();
    src.buffer = buf;
    src.connect(ctx.destination);
    src.start();
  }

  private streamAt = 0;

  /**
   * Plays streamed 16 kHz mono PCM (reply frames from the phone) as it arrives: each piece starts where the previous
   * one ends. After a gap (the first frame, or the radio fell behind) it starts 150 ms from now, so small delays on
   * the radio do not cut the reply.
   */
  queuePcm(pcm: Int16Array, rate = 16000) {
    const ctx = this.audio();
    if (!ctx || !pcm.length) return;
    const buf = ctx.createBuffer(1, pcm.length, rate);
    const ch = buf.getChannelData(0);
    for (let i = 0; i < pcm.length; i++) ch[i] = pcm[i] / 32768;
    const src = ctx.createBufferSource();
    src.buffer = buf;
    src.connect(ctx.destination);
    if (this.streamAt < ctx.currentTime) this.streamAt = ctx.currentTime + 0.15;
    src.start(this.streamAt);
    this.streamAt += buf.duration;
  }

  dispose() {
    this.stopSpeech();
    this.stop();
    this.setBuzzer(false);
  }
}

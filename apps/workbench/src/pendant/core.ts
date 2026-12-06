/**
 * Typed wrapper around the pendant firmware core compiled to WebAssembly.
 * Every behaviour (SOS, falls, reminders, LEDs, BLE bytes) comes from the C++ in firmware/pendant;
 * this file only moves values across the boundary.
 */
import createPendantCore, { type PendantCoreModule } from './generated/pendant_core.mjs';
import { fromHex } from './protocol';

export type Rgb = [number, number, number];

export type PendantState = {
  now_ms: number;
  fw: string;
  phase: 'ready' | 'prealert' | 'pending' | 'server_accepted' | 'human_ack' | 'resolved';
  mode: 'live' | 'drill';
  countdown_ms?: number;
  ack_by: string;
  face: { anim: number; px: Rgb[] };
  buzzer: boolean;
  hold_progress: number;
  privacy: boolean;
  battery: number | null;
  charging: boolean;
  link: { connected: boolean; ready: boolean; mtu: number };
  utc_known: boolean;
  utc_ms?: number;
  voice: 'idle' | 'listening' | 'speaking' | 'recording';
  fall_detector: string;
  playing: { track_id: string; title: string; paused: boolean } | null;
  reminders: Array<{
    reminder_id: string;
    text: string;
    due_at: number;
    next_at: number;
    attempts: number;
    repeat: boolean;
    clip: boolean;
    state: 'waiting' | 'ringing' | 'done';
  }>;
  outbox: Array<{ kind: string; event_id: string; sent: boolean; bytes: number }>;
  library: Array<{ track_id: string; title: string }>;
  power: 'active' | 'resting' | 'powering_off' | 'off';
  mic: {
    open: boolean;
    frames: number;
    level_db: number;
    /** Audio held in the rolling buffer while the mic is closed (never sent unless a wake word asks). */
    preroll_ms: number;
    /** Hands-free session: after "Hey Svaraa", follow-ups need no wake word until follow_up_ms of quiet. */
    hands_free: { session: boolean; ms_left: number; follow_up_ms: number };
  };
  flash: {
    total: number;
    partitions: Array<{ name: string; size: number; used: number }>;
    items: Array<{ id: string; kind: string; title: string; bytes: number; received: number; duration_ms: number; complete: boolean; factory: boolean }>;
    transfers: number;
  };
};

export type Effect = { type: string; id: string; text: string };
export type Drained = { packets: Array<{ ch: number; data: Uint8Array }>; effects: Effect[]; log: string[] };

export const FACE_ANIM = ['solid', 'pulse', 'blink', 'breathe', 'countdown'] as const;

export class PendantCore {
  private constructor(
    private readonly m: PendantCoreModule,
    private readonly fns: Record<string, (...a: unknown[]) => unknown>,
  ) {}

  static async load(): Promise<PendantCore> {
    const m = await createPendantCore();
    const w = (name: string, ret: 'string' | 'number' | null, args: Array<'string' | 'number'>) =>
      m.cwrap(name, ret, args);
    const fns = {
      init: w('pd_init', null, ['number', 'string', 'number', 'number', 'number']),
      audio: w('pd_audio', null, ['number', 'number', 'number']),
      wake: w('pd_wake_word', null, ['number', 'number']),
      tick: w('pd_tick', null, ['number']),
      button: w('pd_button', null, ['number', 'number']),
      privacy: w('pd_privacy', null, ['number', 'number']),
      accel: w('pd_accel', null, ['number', 'number', 'number', 'number']),
      altitude: w('pd_altitude', null, ['number']),
      battery: w('pd_battery', null, ['number', 'number', 'number']),
      link: w('pd_link', null, ['number', 'number']),
      write: w('pd_ble_write', null, ['number', 'number', 'number', 'number']),
      voiceEnd: w('pd_voice_end', null, ['number', 'number']),
      state: w('pd_state', 'string', ['number']),
      drain: w('pd_drain', 'string', []),
      clip: w('pd_clip', 'string', ['string']),
    };
    return new PendantCore(m, fns);
  }

  /** ADPCM bytes of a reminder clip stored on flash (empty when the pendant has none). */
  clipAudio(id: string): Uint8Array {
    const hex = this.fns.clip(id) as string;
    const out = new Uint8Array(hex.length / 2);
    for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.substr(i * 2, 2), 16);
    return out;
  }

  init(seed: number, deviceId: string, now: number, buttonDown = false, flashMb = 16) {
    this.fns.init(seed, deviceId, now, buttonDown ? 1 : 0, flashMb);
  }
  /** Microphone: one 20 ms frame of 16 kHz mono PCM (320 samples). */
  audio(pcm: Int16Array, now: number) {
    const p = this.m._malloc(pcm.byteLength);
    this.m.HEAPU8.set(new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength), p);
    this.fns.audio(p, pcm.length, now);
    this.m._free(p);
  }
  /** The on-device wake-word detector fired. `prerollMs`: buffered audio from before the detection to send first. */
  wakeWord(now: number, prerollMs = 0) {
    this.fns.wake(now, prerollMs);
  }
  tick(now: number) {
    this.fns.tick(now);
  }
  button(down: boolean, now: number) {
    this.fns.button(down ? 1 : 0, now);
  }
  privacy(on: boolean, now: number) {
    this.fns.privacy(on ? 1 : 0, now);
  }
  accel(x: number, y: number, z: number, now: number) {
    this.fns.accel(x, y, z, now);
  }
  altitude(m: number) {
    this.fns.altitude(m);
  }
  battery(pct: number, charging: boolean, now: number) {
    this.fns.battery(pct, charging ? 1 : 0, now);
  }
  link(up: boolean, now: number) {
    this.fns.link(up ? 1 : 0, now);
  }
  voiceEnd(frames: number, now: number) {
    this.fns.voiceEnd(frames, now);
  }
  /** Phone -> pendant write on a characteristic. */
  write(channel: number, data: Uint8Array, now: number) {
    const p = this.m._malloc(data.length);
    this.m.HEAPU8.set(data, p);
    this.fns.write(channel, p, data.length, now);
    this.m._free(p);
  }
  state(now: number): PendantState {
    return JSON.parse(this.fns.state(now) as string) as PendantState;
  }
  drain(): Drained {
    const raw = JSON.parse(this.fns.drain() as string) as {
      packets: Array<{ ch: number; hex: string }>;
      effects: Effect[];
      log: string[];
    };
    return { ...raw, packets: raw.packets.map((p) => ({ ch: p.ch, data: fromHex(p.hex) })) };
  }
}

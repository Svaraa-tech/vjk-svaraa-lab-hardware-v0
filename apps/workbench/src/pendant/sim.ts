/**
 * Browser pendant simulation: the WebAssembly firmware core + a virtual phone + a mock backend/family app.
 *
 * Honest boundaries:
 * - Pendant behaviour, LEDs, events, microphone frames, flash bookkeeping and BLE bytes come from the C++
 *   core (firmware/pendant).
 * - The virtual phone speaks protocol v2 byte for byte, but stands in for the React Native app.
 * - "Real phone" mode replaces the virtual phone with the actual app over Bluetooth: the BLE bridge
 *   (services/ble_bridge/bridge.py) advertises the pendant and relays every byte to and from this core.
 * - The mock backend stands in for the Svaraa API; signatures are a SIM marker, not Ed25519.
 * - Speech-to-text is the browser's (or a scripted transcript in tests), standing in for the backend's.
 * - Bhajan / clip bytes are generated filler with real sizes and real SHA-256 checks, not real audio.
 */
import { ADPCM_FRAME_BYTES, decodeAdpcmFrame, decodeAdpcmStream } from './adpcm';
import { PendantAudio } from './audio';
import { BleBridgeClient, DEFAULT_BRIDGE_URL, type BridgeInfo, type SocketLike } from './bridge';
import { PendantCore, type Effect, type PendantState } from './core';
import {
  CHANNEL_NAME,
  CMD_NAME,
  Channel,
  Cmd,
  FrameKind,
  Op,
  Reassembler,
  contentPacket,
  decodeReply,
  decodeStatus,
  describeControl,
  encodeCommand,
  eventToJson,
  fragment,
  parseContentPacket,
  uuidToBytes,
  type DeviceEvent,
  type PendantStatusV2,
} from './protocol';
import { sha256, toHexString } from './sha256';
import { REST, TRACES, type MotionTrace, type Sample } from './traces';

export const STEP_MS = 20;
/** Most real time one tick replays after a gap (a hidden page, a laptop that slept). */
const MAX_CATCH_UP_MS = 10 * 60_000;
export const DEVICE_ID = 'svp-sim-2041';
const SIM_SIG = 'sim-ed25519:lab-only-not-a-real-signature';
const WEARER = 'Amma';
const GUARDIAN = 'Anu (daughter)';
const CONTENT_CHUNK = 185 - 3 - 6;         // ATT payload minus the CONTENT header
const DOWNLOAD_PACKETS_PER_STEP = 4;       // ≈ 35 KB/s: a realistic phone write-without-response rate

export type Who = 'pendant' | 'phone' | 'backend' | 'family' | 'note';
export type TimelineItem = {
  id: number;
  t: number;
  who: Who;
  /** pendant -> phone ('up') or phone -> pendant ('down') over BLE. */
  dir?: 'up' | 'down';
  channel?: string;
  title: string;
  detail?: string;
  bytes?: number;
  json?: unknown;
};
export type FamilyCard = {
  id: number;
  t: number;
  tone: 'red' | 'amber' | 'green' | 'info';
  title: string;
  body?: string;
  incidentId?: string;
  actions?: Array<'ack' | 'resolve'>;
  audioId?: number;
};
export type Note = { id: number; text: string; status: 'pending_review' | 'kept'; audioId?: number };
export type Phrase = { id: string; text: string; pillar: string };

export const PHRASES: Phrase[] = [
  { id: 'briefing', text: 'Good morning! What is my day today?', pillar: 'Recall' },
  { id: 'bhajan', text: 'Play Hanuman Chalisa', pillar: 'Recite' },
  { id: 'riddle', text: 'Tell me a riddle', pillar: 'Riddle' },
  { id: 'riddle_answer', text: 'Is it an echo?', pillar: 'Riddle' },
  { id: 'remember', text: 'Remember: the doctor said walk 20 minutes every evening', pillar: 'Repository' },
  { id: 'tell_daughter', text: 'Tell my daughter I am fine', pillar: 'Respond' },
  { id: 'weather', text: 'What is the weather today?', pillar: 'Respond' },
  { id: 'taken', text: 'I have taken my medicine', pillar: 'Remind' },
  { id: 'help', text: 'Help me! I need help', pillar: 'Rescue' },
];

/** Free text -> intent (stand-in for the backend's language understanding). English + common Hindi words. */
const INTENTS: Array<{ id: string; re: RegExp }> = [
  { id: 'help', re: /\b(help|bachao|madad|emergency|i fell|gir gay)/i },
  { id: 'taken', re: /\b(taken|took|have had|kha li|le li|ho gaya|done with) .*?(medicine|tablet|pill|dawai|dawa)|\b(medicine|tablet|dawai).*\b(taken|took|le li|kha li)/i },
  { id: 'riddle_answer', re: /\becho\b|pratidhwani/i },
  { id: 'riddle', re: /\briddle|paheli|puzzle/i },
  { id: 'bhajan', re: /\b(play|chalao|sunao|bajao)\b|bhajan|chalisa|aarti|mantra|song|music/i },
  { id: 'remember', re: /\b(remember|note|yaad|don't forget|remind me that)/i },
  { id: 'tell_daughter', re: /\b(tell|message|bol do|bata do)\b.*\b(daughter|anu|beti|son|family)/i },
  { id: 'weather', re: /weather|mausam|temperature|rain|baarish/i },
  { id: 'briefing', re: /good morning|my day|today|aaj|what.*(plan|schedule)/i },
];
export function intentOf(text: string): Phrase | null {
  for (const i of INTENTS) {
    if (i.re.test(text)) {
      const base = PHRASES.find((p) => p.id === i.id)!;
      return { ...base, text };
    }
  }
  return null;
}

/** The phone's bhajan catalogue (what the app could copy onto the pendant). Sizes: IMA ADPCM 16 kHz. */
export type CatalogTrack = { track_id: string; title: string; minutes: number; match: RegExp };
export const CATALOG: CatalogTrack[] = [
  { track_id: 'sim-morning-bhajan', title: 'Morning bhajan (placeholder drone)', minutes: 5, match: /morning/i },
  { track_id: 'sim-hanuman-chalisa', title: 'Hanuman Chalisa (placeholder drone)', minutes: 8, match: /chalisa|hanuman/i },
  { track_id: 'sim-om-jai-jagdish', title: 'Om Jai Jagdish Hare (placeholder drone)', minutes: 6, match: /aarti|jagdish/i },
  { track_id: 'sim-gayatri-108', title: 'Gayatri Mantra ×108 (placeholder drone)', minutes: 20, match: /gayatri|mantra/i },
];
// Everything stored on the pendant is IMA ADPCM, 16 kHz, in 164-byte frames of 20 ms (≈ 8.2 KB/s).
export const AUDIO_CODEC = 'ima-adpcm-16k';
const adpcmBytes = (ms: number) => Math.ceil(ms / 20) * ADPCM_FRAME_BYTES;
export const trackBytes = (minutes: number) => adpcmBytes(minutes * 60_000);
export const clipMs = (text: string) => 1200 + 65 * text.length;              // must match the firmware
const clipBytes = (text: string) => adpcmBytes(clipMs(text));

type ScheduleItem = { reminder_id: string; text: string; due_at: number; repeat_until_confirmed: boolean; clip_id: string };
type Download = {
  tid: number;
  contentId: string;
  kind: 'track' | 'reminder_clip';
  title: string;
  data: Uint8Array;
  offset: number;
  state: 'begin' | 'sending' | 'commit';
  started: number;
  then?: () => void;
};
type Upload = { tid: number; noteId: string; size: number; buf: Uint8Array; got: number };
export type PhoneMode = 'virtual' | 'ble';
export type RealPhone = { linked: boolean; mtu: number; fromPhone: number; toPhone: number; lastFromPhone: string };
export type Utterance = { frames: number; bytes: number; pcm: Int16Array; transcript: string; ms: number };
export type InventoryItem = { content_id: string; kind: string; title: string; bytes: number; complete: boolean; factory: boolean };

export type SimSnapshot = {
  now: number;
  utcMs: number;
  speed: number;
  paused: boolean;
  state: PendantState;
  caption: { text: string; source: 'pendant' | 'phone' | '' };
  haptic: { pattern: string; seq: number };
  timeline: TimelineItem[];
  backend: DeviceEvent[];
  family: FamilyCard[];
  notes: Note[];
  phone: {
    inRange: boolean;
    listening: boolean;
    status: PendantStatusV2 | null;
    autoAck: boolean;
    micLive: boolean;
    heard: string;
    downloads: Array<{ contentId: string; title: string; kind: string; offset: number; size: number }>;
    inventory: InventoryItem[];
    /** virtual = the in-browser phone; ble = the real app over Bluetooth via the bridge. */
    mode: PhoneMode;
    bridge: { url: string; state: string; info: BridgeInfo | null; radioOn: boolean; error: string } | null;
    real: RealPhone;
  };
  lastUtterance: Utterance | null;
  motion: { id: string; label: string } | null;
  narration: string;
  schedule: ScheduleItem[];
  flashMb: number;
};

function uuid4(): string {
  const b = new Uint8Array(16);
  crypto.getRandomValues(b);
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

function hash32(s: string) {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619) >>> 0;
  return h;
}

/** Deterministic filler bytes for a content item (stands in for the encoded audio). */
function fillerBytes(id: string, size: number): Uint8Array {
  const out = new Uint8Array(size);
  let x = hash32(id) || 1;
  for (let i = 0; i < size; i++) {
    x ^= x << 13; x >>>= 0;
    x ^= x >>> 17;
    x ^= x << 5; x >>>= 0;
    out[i] = x & 0xff;
  }
  return out;
}

/** Synthetic "speech" for headless runs: a voiced, amplitude-modulated tone (enough for the firmware's VAD). */
export function syntheticSpeech(ms: number, offset = 0): Int16Array[] {
  const frames: Int16Array[] = [];
  for (let f = 0; f < ms / STEP_MS; f++) {
    const pcm = new Int16Array(320);
    for (let i = 0; i < 320; i++) {
      const t = (offset + f * 320 + i) / 16000;
      const env = 0.55 + 0.45 * Math.sin(2 * Math.PI * 4 * t);
      pcm[i] = Math.round(9000 * env * (Math.sin(2 * Math.PI * 180 * t) + 0.5 * Math.sin(2 * Math.PI * 360 * t)) / 1.5);
    }
    frames.push(pcm);
  }
  return frames;
}

/** Transcriber hook: the UI plugs in browser speech recognition; tests use scripted text. */
export type Transcriber = { begin(): void; end(): Promise<string> };

export class PendantSim {
  readonly audio = new PendantAudio();
  private core!: PendantCore;
  private now = 0;
  private utcBase = Date.now();
  speed = 1;
  paused = false;
  flashMb = 16;
  private loop?: { stop(): void };
  private lastReal = 0;
  private listeners = new Set<() => void>();
  private snapshotCache?: SimSnapshot;
  private dirty = true;

  // pendant inputs
  private motion: { trace: MotionTrace; start: number } | null = null;
  private pose: Sample = REST;
  private batteryPct = 82;
  private charging = false;
  private micLive = false;
  private scripted: Int16Array[] = [];
  private prevPower: PendantState['power'] = 'active';

  // phone
  private inRange = false;
  private listening = false;
  private pendingPhrase: Phrase | null = null;
  private scriptedTranscript = '';
  private heard = '';
  transcriber?: Transcriber;
  private utt: { frames: number; bytes: number; pcm: Int16Array[]; started: number } | null = null;
  private lastUtterance: Utterance | null = null;
  private status: PendantStatusV2 | null = null;
  private events = new Reassembler();
  private msgId = 0;
  private tid = 0;
  private mtu = 185;
  private askedRiddle = false;
  private phoneMode: PhoneMode = 'virtual';
  private bridge: BleBridgeClient | null = null;
  private real: RealPhone = { linked: false, mtu: 0, fromPhone: 0, toPhone: 0, lastFromPhone: '' };
  private phoneCmds = new Reassembler();
  private rxPcm: Int16Array[] = [];
  private rxTimer = 0;
  private downloads: Download[] = [];
  private uploads = new Map<number, Upload>();
  private inventory: InventoryItem[] = [];
  autoAck = false;

  // backend + family
  private backend: DeviceEvent[] = [];
  private seen = new Set<string>();
  private incidents = new Map<string, { revision: number; drill: boolean; open: boolean }>();
  private family: FamilyCard[] = [];
  private notes: Note[] = [];
  private schedule: ScheduleItem[] = [];
  private audioStore = new Map<number, Int16Array>();
  private noteTranscripts = new Map<string, string>();

  // ui
  private timeline: TimelineItem[] = [];
  private seq = 0;
  private caption: SimSnapshot['caption'] = { text: '', source: '' };
  private haptic = { pattern: '', seq: 0 };
  private narration = '';
  private tasks: Array<{ at: number; fn: () => void }> = [];
  private waiters: Array<{ at: number; resolve: () => void }> = [];

  static async create(): Promise<PendantSim> {
    const sim = new PendantSim();
    sim.core = await PendantCore.load();
    sim.reset();
    return sim;
  }

  // ================================================================ lifecycle

  reset() {
    this.audio.dispose();
    this.now = 0;
    this.utcBase = Date.now();
    this.motion = null;
    this.pose = REST;
    this.batteryPct = 82;
    this.charging = false;
    this.scripted = [];
    this.prevPower = 'active';
    this.inRange = false;
    this.listening = false;
    this.pendingPhrase = null;
    this.scriptedTranscript = '';
    this.heard = '';
    this.utt = null;
    this.lastUtterance = null;
    this.status = null;
    this.events = new Reassembler();
    this.downloads = [];
    this.uploads.clear();
    this.inventory = [];
    this.backend = [];
    this.seen.clear();
    this.incidents.clear();
    this.family = [];
    this.notes = [];
    this.schedule = [];
    this.audioStore.clear();
    this.noteTranscripts.clear();
    this.timeline = [];
    this.tasks = [];
    for (const w of this.waiters) w.resolve();
    this.waiters = [];
    this.caption = { text: '', source: '' };
    this.narration = '';
    this.askedRiddle = false;
    const seed = crypto.getRandomValues(new Uint32Array(2));
    this.core.init(seed[0] * 4294967296 + seed[1], DEVICE_ID, 0, false, this.flashMb);
    this.core.battery(this.batteryPct, this.charging, 0);
    this.core.altitude(10);
    this.audio.onCaption = (text, source) => {
      this.caption = { text, source };
      this.touch();
    };
    this.drain();
    this.note(`Pendant booted (firmware core running as WebAssembly, ${this.flashMb} MB external flash). Phone not connected yet.`);
    if (this.phoneMode === 'virtual') {
      this.setInRange(true);
    } else {
      // The phone is still connected to the bridge (a reset does not drop the radio here): link the new pendant to it
      // straight away, as if the phone had just connected. Its HELLO tells the app to set the clock again.
      const mtu = this.real.linked ? this.real.mtu : 0;
      this.real.linked = false;
      this.phoneCmds = new Reassembler();
      this.rxPcm = [];
      if (this.bridge && !this.bridge.radioOn) this.bridge.radio(true);
      if (mtu && this.bridge?.state === 'open') {
        this.note('🔵 Pendant restarted: still linked to the phone app (it gets a fresh HELLO).');
        this.fromRealPhone(Channel.CONTROL, Uint8Array.of(Op.LINK_READY, mtu >> 8, mtu & 0xff));
      } else {
        this.note('🔵 Pendant restarted: waiting for the phone app (the bridge keeps advertising).');
      }
    }
    this.touch();
  }

  start() {
    if (this.loop) return;
    this.lastReal = performance.now();
    this.loop = steadyInterval(() => {
      const real = performance.now();
      // With the real phone, catch up all of the real time that passed (a busy or hidden page ticks late), so the
      // pendant's clock and timers keep pace with the phone; a long gap (laptop asleep) is not replayed beyond 10
      // minutes. The virtual phone (sped up, nobody waiting on it) just skips a gap, as before.
      let dt = Math.min(this.phoneMode === 'ble' ? MAX_CATCH_UP_MS : 250, real - this.lastReal);
      this.lastReal = real;
      if (this.paused) return;
      while (dt > 0) {
        const chunk = Math.min(1000, dt);
        this.advance(chunk * this.speed);
        dt -= chunk;
      }
    }, STEP_MS);
  }

  stop() {
    this.loop?.stop();
    this.loop = undefined;
    this.audio.dispose();
  }

  subscribe(fn: () => void) {
    this.listeners.add(fn);
    return () => void this.listeners.delete(fn);
  }

  private touch() {
    this.dirty = true;
    for (const l of this.listeners) l();
  }

  // ================================================================ clock

  private accum = 0;
  /** Advance simulated time in 20 ms firmware steps (motion sampled at 50 Hz). */
  advance(ms: number) {
    this.accum = Math.min(this.accum + ms, 5000);
    while (this.accum >= STEP_MS) {
      this.accum -= STEP_MS;
      // Stop at a scripted wait point so the next input (e.g. a button release) lands at the exact
      // simulated time; the remaining time runs on the next tick. Keeps taps short at high speed.
      if (this.step()) break;
    }
  }

  /** Jump ahead quickly (e.g. to the next reminder). Coarser steps; the wearer is at rest. */
  fastForward(ms: number) {
    const end = this.now + ms;
    this.note(`⏩ Skipped ahead ${Math.round(ms / 60000)} min`);
    while (this.now < end) this.step(100);
  }

  /** One firmware step. Returns true when a scripted wait finished at this step. */
  private step(dt = STEP_MS): boolean {
    let woke = false;
    this.now += dt;
    const s = this.sampleMotion();
    this.core.accel(s.x, s.y, s.z, this.now);
    if (s.alt !== undefined) this.core.altitude(s.alt);
    // Scripted microphone (tests/scenarios): one 20 ms frame per step. Live mic frames arrive via micFrame().
    if (this.scripted.length && dt === STEP_MS) this.core.audio(this.scripted.shift()!, this.now);
    this.core.tick(this.now);
    this.drain();
    this.pumpDownloads();
    if (this.tasks.length) {
      const due = this.tasks.filter((t) => t.at <= this.now);
      this.tasks = this.tasks.filter((t) => t.at > this.now);
      for (const t of due) t.fn();
    }
    if (this.waiters.length) {
      const due = this.waiters.filter((w) => w.at <= this.now);
      this.waiters = this.waiters.filter((w) => w.at > this.now);
      for (const w of due) w.resolve();
      woke = due.length > 0;
    }
    const st = this.stateNow();
    // Phone forgets "listening" once the pendant stops listening (timeout, tap, privacy).
    if (this.listening && st.voice !== 'listening') this.listening = false;
    this.watchPower(st.power);
    this.dirty = true;
    return woke;
  }

  private stateNow(): PendantState {
    return this.core.state(this.now);
  }

  private later(ms: number, fn: () => void) {
    this.tasks.push({ at: this.now + ms, fn });
  }

  /** Resolves after `ms` of simulated time. */
  wait(ms: number): Promise<void> {
    return new Promise((resolve) => this.waiters.push({ at: this.now + ms, resolve }));
  }

  private sampleMotion(): Sample {
    if (this.motion) {
      const i = Math.floor((this.now - this.motion.start) / STEP_MS);
      const tr = this.motion.trace.samples;
      if (i < tr.length) {
        this.pose = tr[i];
        return tr[i];
      }
      // Trace finished: stay in its final pose (e.g. lying on the floor).
      this.note(`Motion "${this.motion.trace.label}" finished; pendant stays in that position.`);
      this.motion = null;
    }
    // Small sensor noise at rest.
    const n = () => (Math.random() * 2 - 1) * 8;
    return { t: 0, x: this.pose.x + n(), y: this.pose.y + n(), z: this.pose.z + n(), alt: this.pose.alt };
  }

  // ================================================================ pendant inputs (the wearer)

  button(down: boolean) {
    this.core.button(down, this.now);
    this.drain();
    this.touch();
  }
  privacy(on: boolean) {
    this.core.privacy(on, this.now);
    this.drain();
    this.touch();
  }
  setBattery(pct: number, charging = this.charging) {
    this.batteryPct = pct;
    this.charging = charging;
    this.core.battery(pct, charging, this.now);
    this.drain();
    this.watchPower(this.stateNow().power);
    this.touch();
  }
  playMotion(id: keyof typeof TRACES) {
    const trace = TRACES[id];
    this.motion = { trace, start: this.now };
    this.note(`Motion: ${trace.label}. ${trace.note}`);
  }
  standUp() {
    this.motion = null;
    this.pose = REST;
    this.note('Wearer is upright again.');
  }
  /** Changing the flash chip restarts the pendant. */
  setFlash(mb: number) {
    this.flashMb = mb;
    this.reset();
  }

  /** Real microphone on/off. While on, the simulation runs in real time (speech can't be sped up). */
  setMicLive(on: boolean) {
    this.micLive = on;
    if (on) this.speed = 1;
    this.note(on ? '🎙️ Laptop microphone connected to the pendant’s mic input (16 kHz).' : 'Laptop microphone disconnected.');
    this.touch();
  }
  /** One 20 ms frame from the laptop microphone. The firmware decides whether the mic is open. */
  micFrame(pcm: Int16Array) {
    if (!this.micLive) return;
    this.core.audio(pcm, this.now);
    this.drain();
  }
  /** The on-device "Hey Svaraa" detector fired (button in the UI, or the browser stand-in). */
  /** `prerollMs`: how much buffered audio from before the detection the pendant sends first (detector latency). */
  wakeWord(source = 'simulated detector', prerollMs = 0) {
    this.log({ who: 'note', title: `🗣️ “Hey Svaraa” (${source})` });
    this.core.wakeWord(this.now, prerollMs);
    this.drain();
    this.touch();
  }

  // ================================================================ phone: link

  setInRange(on: boolean) {
    if (on === this.inRange) return;
    this.inRange = on;
    if (on) {
      this.note('📱 Phone in range: connecting over BLE.');
      this.connect();
    } else {
      this.core.link(false, this.now);
      this.listening = false;
      this.downloads = [];
      this.uploads.clear();
      this.note('📵 Phone out of range: the pendant keeps working and queues its events.');
    }
    this.drain();
    this.touch();
  }

  private connect() {
    if (this.stateNow().power === 'off') {
      this.note('Pendant is switched off: nothing to connect to (it is not advertising).');
      return;
    }
    this.core.link(true, this.now);
    this.write(Channel.CONTROL, Uint8Array.of(Op.LINK_READY, this.mtu >> 8, this.mtu & 0xff), 'LINK_READY mtu 185');
  }

  /** The phone notices the pendant disappearing (switched off) and coming back (charger). */
  private watchPower(p: PendantState['power']) {
    if (p === this.prevPower) return;
    const was = this.prevPower;
    this.prevPower = p;
    if (this.phoneMode === 'ble') {
      if (p === 'off') {
        this.real.linked = false;
        this.audio.setBuzzer(false);
        this.audio.stop();
        this.bridge?.radio(false);
        this.log({ who: 'phone', title: '📵 Pendant switched off: the bridge stops advertising, so the phone sees a disconnect' });
      } else if (was === 'off') {
        this.bridge?.radio(true);
        this.log({ who: 'phone', title: '🔵 Pendant is on again: advertising; reconnect from the phone app' });
      }
      return;
    }
    if (p === 'off') {
      this.listening = false;
      this.status = null;
      this.downloads = [];
      this.uploads.clear();
      this.audio.setBuzzer(false);
      this.audio.stop();
      if (this.inRange) this.log({ who: 'phone', title: '📵 Pendant disconnected: it switched itself off' });
    } else if (was === 'off' && this.inRange) {
      this.log({ who: 'phone', title: '📱 Pendant is advertising again: reconnecting' });
      this.later(600, () => this.connect());
    }
  }

  private write(ch: number, data: Uint8Array, title: string) {
    if (!this.inRange) return;
    this.log({ who: 'phone', dir: 'down', channel: CHANNEL_NAME[ch], title, bytes: data.length });
    this.core.write(ch, data, this.now);
  }

  private command(code: number, body: Record<string, unknown>, signed = false, quiet = false) {
    if (!this.inRange) return;
    const payload = encodeCommand(code, body, signed ? SIM_SIG : undefined);
    const frags = fragment(signed ? FrameKind.SIGNED_COMMAND : FrameKind.COMMAND, ++this.msgId & 0xffff, payload, this.mtu);
    if (!quiet) {
      this.log({
        who: 'phone',
        dir: 'down',
        channel: 'COMMAND',
        title: `${CMD_NAME[code]}${signed ? ' (signed)' : ''}`,
        bytes: payload.length,
        json: body,
        detail: frags.length > 1 ? `${frags.length} fragments` : undefined,
      });
    }
    for (const f of frags) this.core.write(Channel.COMMAND, f, this.now);
    this.drain();
  }

  private syncPendant() {
    this.command(Cmd.TIME_SYNC, { utc_ms: this.utc() });
    this.command(Cmd.SETTINGS, { volume_max: 80 });
    this.pushSchedule();
  }

  private utc() {
    return Math.round(this.utcBase + this.now);
  }

  // ================================================================ phone: the real app over Bluetooth (bridge)

  get mode(): PhoneMode {
    return this.phoneMode;
  }

  /**
   * Swap the virtual phone for the real app: the BLE bridge advertises this pendant on the computer's Bluetooth
   * and relays bytes. Runs in real time (the phone's clock and timeouts can't be sped up).
   */
  useRealPhone(url = DEFAULT_BRIDGE_URL, makeSocket?: (url: string) => SocketLike) {
    if (this.phoneMode === 'ble') return;
    this.setInRange(false);
    this.phoneMode = 'ble';
    this.speed = 1;
    this.real = { linked: false, mtu: 0, fromPhone: 0, toPhone: 0, lastFromPhone: '' };
    this.phoneCmds = new Reassembler();
    this.events = new Reassembler();
    const bridge = new BleBridgeClient(url, makeSocket);
    this.bridge = bridge;
    bridge.onWrite = (ch, data) => this.fromRealPhone(ch, data);
    bridge.onChange = () => {
      if (this.bridge !== bridge) return;
      // A pendant that is switched off must not advertise, even if the bridge was (re)started meanwhile.
      if (bridge.state === 'open' && bridge.radioOn && this.stateNow().power === 'off') bridge.radio(false);
      if (bridge.state === 'closed' && this.real.linked) this.realPhoneGone('bridge connection lost; reconnecting, the phone\'s link comes back with it');
      this.touch();
    };
    bridge.onSpeaker = (r) => {
      if (this.bridge !== bridge) return;
      const title =
        r.state === 'open' ? `🔈 This computer is now ${r.detail || 'the phone'}'s Bluetooth speaker (A2DP): music plays here`
        : r.state === 'closed' ? '🔇 This computer stopped being the phone\'s speaker: the phone plays on its own again'
        : r.state === 'unsupported' ? `Speaker stays on the phone: ${r.detail || 'this bridge has no speaker'}`
        : `⚠️ Could not make this computer the phone's speaker: ${r.detail}`;
      this.log({ who: 'pendant', title });
      this.touch();
    };
    bridge.connect();
    this.note(`🔵 Real phone mode: connecting to the BLE bridge at ${url}. The virtual phone is off.`);
    this.touch();
  }

  /** Back to the in-browser phone. */
  useVirtualPhone() {
    if (this.phoneMode === 'virtual') return;
    if (this.real.linked) this.realPhoneGone('switched to the virtual phone');
    const bridge = this.bridge;
    this.bridge = null;
    bridge?.close();
    this.phoneMode = 'virtual';
    this.events = new Reassembler();
    this.note('Virtual phone is back.');
    this.setInRange(true);
    this.touch();
  }

  /** The phone dropped (bless can't always report it, so the UI has a button for it too). */
  realPhoneGone(why = 'phone disconnected') {
    if (!this.real.linked) return;
    this.real.linked = false;
    this.core.link(false, this.now);
    this.flushRxAudio();
    if (this.listening) {
      this.listening = false;
      void this.transcriber?.end();
    }
    this.log({ who: 'phone', title: `📵 Real phone link down (${why}): the pendant queues its events` });
    this.drain();
    this.touch();
  }

  /** A write from the real phone app, relayed by the bridge. */
  private fromRealPhone(ch: number, data: Uint8Array) {
    if (this.phoneMode !== 'ble') return;
    this.real.fromPhone++;
    // A LINK_READY on a link that is already up: the bridge handing the link back after this page reconnected, or
    // the phone reconnecting without us seeing it leave. Either way, start the link afresh.
    if (ch === Channel.CONTROL && data[0] === Op.LINK_READY && data.length === 3) {
      if (this.stateNow().power === 'off') {
        this.log({ who: 'phone', title: 'LINK_READY ignored: the pendant is switched off' });
        return;
      }
      if (this.real.linked) this.core.link(false, this.now); // the phone reconnected without us seeing it leave
      this.core.link(true, this.now);
      this.real.linked = true;
      this.real.mtu = (data[1] << 8) | data[2];
      this.phoneCmds = new Reassembler();
      this.events = new Reassembler();
      this.log({ who: 'phone', title: `📱 Real phone connected over Bluetooth (MTU ${this.real.mtu})` });
    }
    if (!this.real.linked) {
      this.log({ who: 'phone', title: `${CHANNEL_NAME[ch] ?? ch} write before LINK_READY ignored`, bytes: data.length });
      return;
    }
    const title = this.describeFromPhone(ch, data);
    if (title) {
      this.real.lastFromPhone = title;
      this.log({ who: 'phone', dir: 'down', channel: CHANNEL_NAME[ch], title, bytes: data.length, detail: 'from the real phone app' });
    }
    if (ch === Channel.AUDIO_RX && data.length > 2) this.queueRxAudio(data);
    if (ch === Channel.CONTROL && data[0] === Op.PLAYBACK_END) this.flushRxAudio();
    this.core.write(ch, data, this.now);
    this.drain();
    this.touch();
  }

  private describeFromPhone(ch: number, data: Uint8Array): string {
    if (ch === Channel.CONTROL) return describeControl(data);
    if (ch === Channel.AUDIO_RX) return this.rxPcm.length ? '' : 'reply audio (AUDIO_RX) started';
    if (ch === Channel.CONTENT) {
      try {
        const { transferId, offset } = parseContentPacket(data);
        return offset === 0 ? `content transfer ${transferId} started` : '';
      } catch (err) {
        return `bad CONTENT packet: ${String(err)}`;
      }
    }
    if (ch === Channel.COMMAND) {
      try {
        const m = this.phoneCmds.accept(data);
        if (!m) return '';
        const { code } = decodeReply(m.payload); // same {1: code, 2: body} envelope as a reply
        return `${CMD_NAME[code] ?? `command ${code}`}${m.kind === FrameKind.SIGNED_COMMAND ? ' (signed)' : ''}`;
      } catch (err) {
        this.phoneCmds = new Reassembler();
        return `COMMAND fragment rejected: ${String(err)}`;
      }
    }
    return `${CHANNEL_NAME[ch] ?? ch} write`;
  }

  /** A packet from the firmware core goes to the real phone through the bridge; the timeline shows it decoded. */
  private toRealPhone(ch: number, data: Uint8Array) {
    if (!this.real.linked || !this.bridge) return;
    this.bridge.notify(ch, data);
    this.real.toPhone++;
    const sent = 'sent to the real phone app';
    if (ch === Channel.CONTROL) {
      this.log({ who: 'pendant', dir: 'up', channel: 'CONTROL', title: describeControl(data), bytes: data.length, detail: sent });
      // The phone (and the backend) turn the audio into words; the browser recogniser must still know a request is
      // in progress, so it stops looking for "Hey Svaraa" inside it (and shows what it hears as a caption).
      if (data[0] === Op.WAKE_DETECTED) {
        this.listening = true;
        this.transcriber?.begin();
      }
      if (data[0] === Op.UTTERANCE_END) {
        this.listening = false;
        void this.transcriber?.end();
      }
    } else if (ch === Channel.STATUS) {
      try {
        this.status = decodeStatus(data);
        this.log({ who: 'pendant', dir: 'up', channel: 'STATUS', title: `status: ${this.status.phase}, battery ${this.status.battery ?? '?'}%, ${this.status.power}`, bytes: data.length, json: this.status, detail: sent });
      } catch {
        /* the core produced it; a decode failure here only affects the display */
      }
    } else if (ch === Channel.EVENT) {
      try {
        const msg = this.events.accept(data);
        if (!msg) return;
        if (msg.kind === FrameKind.REPLY) {
          const r = decodeReply(msg.payload);
          this.log({ who: 'pendant', dir: 'up', channel: 'EVENT', title: `${r.name} ${String(r.body.result ?? '')}`.trim(), bytes: msg.payload.length, json: r.body, detail: sent });
        } else {
          const ev = eventToJson(msg.payload);
          this.log({ who: 'pendant', dir: 'up', channel: 'EVENT', title: ev.kind, bytes: msg.payload.length, json: ev, detail: `${sent}; resent every 20 s until the app sends event.receipt` });
        }
      } catch {
        this.events = new Reassembler();
      }
    }
    // AUDIO_TX and CONTENT go out without a timeline line each: one per packet would flood it.
  }

  /** Reply audio from the backend (relayed by the phone): ADPCM frames, played on this computer's speaker. */
  private queueRxAudio(data: Uint8Array) {
    const pcm = decodeAdpcmFrame(data.subarray(2));
    this.rxPcm.push(pcm);
    // Played as it arrives, right after the previous frame, so a pause on the radio never splits the reply.
    this.audio.queuePcm(pcm);
    window.clearTimeout(this.rxTimer);
    this.rxTimer = window.setTimeout(() => this.flushRxAudio(), 400);
  }

  /** The reply ended (PLAYBACK_END, or 400 ms with no frame). Its audio already played as it arrived. */
  private flushRxAudio() {
    window.clearTimeout(this.rxTimer);
    this.rxPcm = [];
  }

  // ================================================================ pendant outputs

  private drain() {
    const d = this.core.drain();
    for (const line of d.log) this.log({ who: 'pendant', title: line });
    for (const e of d.effects) this.effect(e);
    for (const p of d.packets) this.onPacket(p.ch, p.data);
  }

  private effect(e: Effect) {
    switch (e.type) {
      case 'say':
        this.audio.say(e.text, 'pendant');
        break;
      case 'clip': {
        // Reminder clip from flash: the audio the phone copied (ADPCM), played as the pendant's speaker would.
        const bytes = this.core.clipAudio(e.id);
        const pcm = bytes.length >= ADPCM_FRAME_BYTES ? decodeAdpcmStream(bytes) : new Int16Array(0);
        if (pcm.some((v) => v !== 0)) {
          this.audio.queuePcm(pcm);
          this.log({ who: 'pendant', title: `🔊 reminder clip from flash: ${(pcm.length / 16000).toFixed(1)} s of the phone's audio` });
        } else {
          this.audio.say(e.text, 'pendant');  // silent placeholder (virtual phone): the browser voice reads the text
        }
        break;
      }
      case 'play':
        this.audio.play();
        break;
      case 'pause':
        this.audio.pause(true);
        break;
      case 'resume':
        this.audio.pause(false);
        break;
      case 'stop':
        this.audio.stop();
        break;
      case 'speaker': {
        // speaker.mode: on the nRF5340 this switches LE Audio media on or off, so the phone streams its music to the
        // pendant's speaker. In real-phone mode the bridge can make this computer the phone's Bluetooth speaker
        // (Windows A2DP sink, WB-046); otherwise the music stays on the phone.
        const on = e.id === 'on';
        const laptop = this.phoneMode === 'ble' && this.bridge?.info?.speaker === 'a2dp';
        this.log({
          who: 'pendant',
          title: on
            ? laptop
              ? '🔈 Speaker mode on: making this computer the phone\'s Bluetooth speaker (A2DP stand-in for LE Audio)…'
              : '🔈 Speaker mode on: the phone may stream music here (LE Audio on hardware; this tab keeps it on the phone)'
            : `🔇 Speaker mode off (${e.text})`,
        });
        if (this.phoneMode === 'ble') this.bridge?.speaker(on, on ? '' : e.text);
        break;
      }
      case 'buzzer':
        this.audio.setBuzzer(e.id === 'on');
        break;
      case 'tone':
        this.audio.tone(e.id === 'beep' ? 'beep' : 'find');
        break;
      case 'stop_speech':
        this.audio.stopSpeech();
        break;
      case 'haptic':
        this.haptic = { pattern: e.id, seq: this.haptic.seq + 1 };
        break;
    }
  }

  private onPacket(ch: number, data: Uint8Array) {
    if (this.phoneMode === 'ble') {
      this.toRealPhone(ch, data);
      return;
    }
    if (!this.inRange) return;
    if (ch === Channel.AUDIO_TX) {
      // [seq u16 BE][ADPCM frame]: decoded on the phone, then (in the real app) sent to the voice socket.
      if (!this.utt) this.utt = { frames: 0, bytes: 0, pcm: [], started: this.now };
      this.utt.frames++;
      this.utt.bytes += data.length;
      this.utt.pcm.push(decodeAdpcmFrame(data.subarray(2)));
    } else if (ch === Channel.CONTENT) {
      const { transferId, offset, data: d } = parseContentPacket(data);
      const up = this.uploads.get(transferId);
      if (up && offset + d.length <= up.size) {
        up.buf.set(d, offset);
        up.got += d.length;
      }
    } else if (ch === Channel.CONTROL) {
      this.log({ who: 'pendant', dir: 'up', channel: 'CONTROL', title: describeControl(data), bytes: data.length });
      this.onControl(data);
    } else if (ch === Channel.STATUS) {
      try {
        this.status = decodeStatus(data);
        this.log({ who: 'pendant', dir: 'up', channel: 'STATUS', title: `status: ${this.status.phase}, battery ${this.status.battery ?? '?'}%, ${this.status.power}`, bytes: data.length, json: this.status });
      } catch (err) {
        this.log({ who: 'phone', title: `bad STATUS: ${String(err)}` });
      }
    } else if (ch === Channel.EVENT) {
      try {
        const msg = this.events.accept(data);
        if (!msg) return;
        if (msg.kind === FrameKind.REPLY) {
          this.onReply(msg.payload);
          return;
        }
        const ev = eventToJson(msg.payload);
        this.log({ who: 'pendant', dir: 'up', channel: 'EVENT', title: ev.kind, bytes: msg.payload.length, json: ev });
        this.ingest(ev);
      } catch (err) {
        this.log({ who: 'phone', title: `dropped EVENT fragment: ${String(err)}` });
      }
    }
  }

  private onControl(b: Uint8Array) {
    switch (b[0]) {
      case Op.HELLO:
        this.write(Channel.CONTROL, Uint8Array.of(Op.HELLO_ACK), 'HELLO_ACK');
        this.syncPendant();
        break;
      case Op.WAKE_DETECTED:
        this.listening = true;
        this.heard = '';
        this.utt = null;
        this.transcriber?.begin();
        this.note(this.micLive ? '🎙️ Pendant is listening: speak now.' : '🎙️ Pendant is listening. Pick what the wearer says.');
        break;
      case Op.UTTERANCE_END: {
        this.listening = false;
        const frames = (b[1] << 8) | b[2];
        void this.finishUtterance(frames);
        break;
      }
      case Op.PLAYBACK_INTERRUPT:
        this.audio.stopSpeech();
        break;
    }
  }

  /** UTTERANCE_END: summarise the audio that arrived, get the words, act on them. */
  private async finishUtterance(frames: number) {
    const u = this.utt;
    this.utt = null;
    const phrase = this.pendingPhrase;
    this.pendingPhrase = null;
    if (frames === 0 && !phrase) {
      // 0 frames = cancelled (reminder answered with a tap, privacy switch): discard whatever arrived.
      this.transcriber?.end();
      this.scriptedTranscript = '';
      return;
    }
    let transcript = '';
    if (u) {
      const pcm = new Int16Array(u.pcm.reduce((n, p) => n + p.length, 0));
      let o = 0;
      for (const p of u.pcm) {
        pcm.set(p, o);
        o += p.length;
      }
      const ms = u.frames * STEP_MS;
      this.log({
        who: 'pendant',
        dir: 'up',
        channel: 'AUDIO_TX',
        title: `voice: ${u.frames} frames · ${(u.bytes / 1024).toFixed(1)} KB · ${(ms / 1000).toFixed(1)} s (IMA ADPCM 16 kHz, 64 kbit/s)`,
        bytes: u.bytes,
        detail: `Each packet: 2-byte sequence + 164-byte ADPCM frame = 166 B, one every 20 ms. The phone decoded ${pcm.length} samples; the real app sends them to the Svaraa voice socket as 16-bit PCM.`,
      });
      if (this.scriptedTranscript) {
        transcript = this.scriptedTranscript;
      } else if (this.transcriber) {
        transcript = await this.transcriber.end();
      }
      this.scriptedTranscript = '';
      this.lastUtterance = { frames: u.frames, bytes: u.bytes, pcm, transcript, ms };
    } else if (this.transcriber && !phrase) {
      transcript = await this.transcriber.end();
    }
    if (phrase) {
      this.later(400, () => this.understand(phrase));
    } else if (transcript) {
      this.heard = transcript;
      this.log({ who: 'backend', title: `speech-to-text: “${transcript}”`, detail: 'Browser speech recognition (or the scripted test transcript) standing in for the backend.' });
      const p = intentOf(transcript);
      this.later(300, () => (p ? this.understand(p) : this.reply(`You said: ${transcript}. In this simulator I only know a few things, like the weather, a riddle, a bhajan, or a message to Anu.`)));
    } else if (u && frames > 10) {
      this.later(300, () => this.reply("Sorry, I didn't catch that."));
    }
    this.touch();
    void frames;
  }

  private onReply(payload: Uint8Array) {
    const r = decodeReply(payload);
    const b = r.body;
    if (r.name === 'content.inventory') {
      this.inventory = ((b.items as InventoryItem[]) ?? []).map((x) => ({ ...x }));
      this.log({ who: 'pendant', dir: 'up', channel: 'EVENT', title: `reply: inventory (${this.inventory.length} items on flash)`, bytes: payload.length, json: b });
      return;
    }
    this.log({ who: 'pendant', dir: 'up', channel: 'EVENT', title: `reply: ${String(b.result)} ${String(b.content_id ?? '')}`, bytes: payload.length, json: b });
    const tid = Number(b.transfer_id);
    const dl = this.downloads.find((d) => d.tid === tid);
    switch (b.result) {
      case 'ready':
        if (dl) {
          dl.state = 'sending';
          dl.offset = Number(b.bytes) || 0;
          if (dl.offset) this.log({ who: 'phone', title: `resuming ${dl.title} at ${(dl.offset / 1024).toFixed(0)} KB` });
        }
        break;
      case 'bad_offset':
        if (dl) dl.offset = Number(b.bytes);
        break;
      case 'stored':
      case 'already_stored':
        if (dl) {
          this.downloads = this.downloads.filter((d) => d !== dl);
          const secs = (this.now - dl.started) / 1000;
          this.log({ who: 'phone', title: `✅ ${dl.title} is on the pendant (${(dl.data.length / 1024).toFixed(0)} KB in ${secs.toFixed(1)} s, ${(dl.data.length / 1024 / Math.max(secs, 0.02)).toFixed(0)} KB/s)` });
          dl.then?.();
        }
        break;
      case 'no_space':
      case 'hash_mismatch':
      case 'incomplete':
      case 'protected':
      case 'bad_request':
        if (dl) {
          this.downloads = this.downloads.filter((d) => d !== dl);
          const msg = b.result === 'no_space' ? `not enough space on the pendant (${(Number(b.bytes) / 1024 / 1024).toFixed(1)} MB free)` : String(b.result);
          this.log({ who: 'phone', title: `❌ ${dl.title}: ${msg}` });
          if (dl.kind === 'track') this.card('amber', `Couldn’t copy ${dl.title.replace(/ \(placeholder drone\)/, '')}`, msg);
        }
        break;
      case 'sending':
        break;
      case 'sent': {
        const up = this.uploads.get(tid);
        if (!up) break;
        this.uploads.delete(tid);
        const ok = up.got === up.size && toHexString(sha256(up.buf)) === b.detail;
        this.log({ who: 'phone', title: `voice note received: ${(up.size / 1024).toFixed(1)} KB, SHA-256 ${ok ? 'matches' : 'MISMATCH'}` });
        if (!ok) break;
        const pcm = decodeAdpcmStream(up.buf);
        const audioId = ++this.seq;
        this.audioStore.set(audioId, pcm);
        const text = this.noteTranscripts.get(up.noteId) ?? '';
        this.log({ who: 'backend', title: `stored voice note (${(pcm.length / 16000).toFixed(1)} s of audio${text ? `, transcript “${text}”` : ''})` });
        this.notes.push({ id: ++this.seq, text: text ? `“${text}” (voice note)` : `Voice note, ${(pcm.length / 16000).toFixed(0)} s (transcribed on the backend)`, status: 'pending_review', audioId });
        this.card('info', 'Voice message from Amma', `Recorded on the pendant while the phone was away${text ? `: “${text}”` : '.'}`, undefined, undefined, audioId);
        this.command(Cmd.NOTE_DELETE, { note_id: uuidToBytes(up.noteId) });
        break;
      }
    }
    this.touch();
  }

  // ================================================================ content copies (phone -> pendant flash)

  /** Copy a bhajan or reminder clip into pendant flash: content.begin, CONTENT packets, content.commit. */
  copyContent(contentId: string, kind: 'track' | 'reminder_clip', title: string, size: number, durationMs: number, then?: () => void) {
    if (!this.inRange || this.stateNow().power === 'off') return;
    if (this.downloads.some((d) => d.contentId === contentId)) return;
    // The virtual phone has no text-to-speech: its clips are silent ADPCM frames (the Lab speaks the text
    // instead). The real app sends real speech, which the Lab plays from the pendant's flash.
    const data = kind === 'reminder_clip' ? new Uint8Array(size) : fillerBytes(contentId, size);
    const tid = ++this.tid & 0xffff;
    this.downloads.push({ tid, contentId, kind, title, data, offset: 0, state: 'begin', started: this.now, then });
    this.command(Cmd.CONTENT_BEGIN, {
      transfer_id: tid,
      content_id: contentId,
      kind,
      title,
      size,
      sha256: sha256(data),
      codec: AUDIO_CODEC,
      duration_ms: durationMs,
    });
  }

  copyTrack(trackId: string, then?: () => void) {
    const t = CATALOG.find((x) => x.track_id === trackId);
    if (!t) return;
    this.copyContent(t.track_id, 'track', t.title, trackBytes(t.minutes), t.minutes * 60_000, then);
  }

  deleteContent(contentId: string) {
    this.command(Cmd.CONTENT_DELETE, { content_id: contentId });
  }

  private pumpDownloads() {
    if (!this.inRange) return;
    const dl = this.downloads.find((d) => d.state === 'sending');
    if (!dl) return;
    for (let k = 0; k < DOWNLOAD_PACKETS_PER_STEP && dl.offset < dl.data.length; k++) {
      const len = Math.min(CONTENT_CHUNK, dl.data.length - dl.offset);
      this.core.write(Channel.CONTENT, contentPacket(dl.tid, dl.offset, dl.data.subarray(dl.offset, dl.offset + len)), this.now);
      dl.offset += len;
    }
    this.drain();
    if (dl.offset >= dl.data.length && dl.state === 'sending') {
      dl.state = 'commit';
      this.log({
        who: 'phone',
        dir: 'down',
        channel: 'CONTENT',
        title: `${dl.title}: ${Math.ceil(dl.data.length / CONTENT_CHUNK)} packets · ${(dl.data.length / 1024).toFixed(0)} KB`,
        bytes: dl.data.length,
        detail: 'Write without response: [transfer_id u16 LE][offset u32 LE][up to 176 bytes]. The pendant hashes as it writes to flash.',
      });
      this.command(Cmd.CONTENT_COMMIT, { transfer_id: dl.tid });
    }
  }

  // ================================================================ voice (phone + cloud side)

  /** The wearer says one of the phrases while the pendant is listening (no audio: simulated speech). */
  speak(phraseId: string) {
    const p = PHRASES.find((x) => x.id === phraseId);
    const v = this.stateNow().voice;
    if (!p || v !== 'listening') return;
    this.pendingPhrase = p;
    this.log({ who: 'note', title: `🗣️ Wearer: “${p.text}”`, detail: 'Simulated speech: the phrase is handed to the phone instead of recognised audio.' });
    this.core.voiceEnd(Math.max(10, Math.round(p.text.length * 2.5)), this.now);
    this.drain();
    this.touch();
  }

  /**
   * Headless/scripted speech with real audio frames: synthetic voiced audio goes through the pendant's
   * microphone input (ADPCM, AUDIO_TX or flash), and `text` stands in for what speech-to-text would return.
   */
  speakAudio(text: string, ms = 1800) {
    this.scriptedTranscript = text;
    this.scripted = [...syntheticSpeech(ms), ...Array.from({ length: 80 }, () => new Int16Array(320))];
    this.log({ who: 'note', title: `🗣️ Wearer (audio): “${text}”`, detail: 'Synthetic voiced audio through the firmware microphone input; the text stands in for speech-to-text.' });
  }

  /** Phone reply played on the pendant: AUDIO_RX frames, then PLAYBACK_END. */
  private reply(text: string, then?: () => void) {
    if (!this.inRange) return;
    this.write(Channel.AUDIO_RX, Uint8Array.of(0, 0, 0, 0), 'reply audio (frames start)');
    this.drain();
    this.audio.say(text, 'phone', () => {
      if (!this.inRange) return;
      this.write(Channel.CONTROL, Uint8Array.of(Op.PLAYBACK_END), 'PLAYBACK_END');
      this.drain();
      then?.();
    });
  }

  private onPendant(trackId: string) {
    return this.inventory.some((i) => i.content_id === trackId && i.complete);
  }

  private understand(p: Phrase) {
    this.log({ who: 'backend', title: `voice → intent: ${p.id} (${p.pillar})` });
    const st = this.stateNow();
    switch (p.id) {
      case 'briefing': {
        const day = new Date(this.utc()).toLocaleDateString('en-IN', { weekday: 'long' });
        const upcoming = this.schedule
          .filter((s) => s.due_at > this.utc())
          .slice(0, 2)
          .map((s) => `${s.text.replace(/\.$/, '')} at ${new Date(s.due_at).toLocaleTimeString('en-IN', { hour: 'numeric', minute: '2-digit' })}`);
        this.reply(
          `Good morning ${WEARER}. It's ${day}, 24 degrees and sunny. ` +
            (upcoming.length ? `Today: ${upcoming.join(', and ')}. ` : 'No reminders today. ') +
            `Anu sent a message: I'll call you at seven.`,
        );
        break;
      }
      case 'bhajan': {
        const t = CATALOG.find((c) => c.match.test(p.text)) ?? CATALOG[1];
        const name = t.title.replace(/ \(placeholder drone\)/, '');
        if (this.onPendant(t.track_id)) {
          this.reply(`Playing ${name}.`, () => this.command(Cmd.RECITE_PLAY, { track_id: t.track_id, title: t.title }));
        } else {
          const secs = Math.round(trackBytes(t.minutes) / (DOWNLOAD_PACKETS_PER_STEP * CONTENT_CHUNK * (1000 / STEP_MS)));
          this.reply(`${name} isn't on your pendant yet. I'm copying it now; it will start in about ${secs} seconds.`, () =>
            this.copyTrack(t.track_id, () => this.command(Cmd.RECITE_PLAY, { track_id: t.track_id, title: t.title })),
          );
        }
        break;
      }
      case 'riddle':
        this.askedRiddle = true;
        this.reply("Here's a riddle. I speak without a mouth and hear without ears. I have no body, but I come alive with the wind. What am I?");
        break;
      case 'riddle_answer':
        this.reply(this.askedRiddle ? "Yes! It's an echo. Well done!" : 'Shall I tell you a riddle first? Just ask.');
        this.askedRiddle = false;
        break;
      case 'remember': {
        const fixed = p.text === PHRASES.find((x) => x.id === 'remember')!.text;
        const what = fixed ? 'Doctor said: walk 20 minutes every evening.' : p.text.replace(/^(please )?(remember|note( that)?|yaad rakhna)[:,]?\s*/i, '');
        this.notes.push({ id: ++this.seq, text: what, status: 'pending_review' });
        this.reply(`I've noted that: ${what} It's waiting for your review before I keep it.`);
        this.card('info', 'New note from Amma (pending review)', `“${what}”`);
        break;
      }
      case 'tell_daughter': {
        const fixed = p.text === PHRASES.find((x) => x.id === 'tell_daughter')!.text;
        const msg = fixed ? 'I am fine.' : p.text.replace(/^.*?\b(daughter|anu|beti|son|family)\b\s*(that)?\s*/i, '') || p.text;
        this.reply(`I've sent Anu: ${msg}`);
        this.card('green', 'Message from Amma', `“${msg}” (sent by voice from the pendant)`);
        break;
      }
      case 'weather':
        this.reply("It's 24 degrees and sunny in Delhi today, with a cool breeze in the evening.");
        break;
      case 'taken': {
        const ringing = st.reminders.find((r) => r.state === 'ringing');
        if (ringing) {
          this.command(Cmd.REMINDER_RESPOND, {
            reminder_id: uuidToBytes(ringing.reminder_id),
            due_at: ringing.due_at,
            response: 'taken',
          });
        } else {
          this.reply("There's no reminder right now. I'll tell you when the next one is due.");
        }
        break;
      }
      case 'help':
        this.command(Cmd.VOICE_SOS, {});
        break;
    }
  }

  // ================================================================ backend + family app (mock)

  private ingest(ev: DeviceEvent) {
    const dup = this.seen.has(ev.event_id);
    this.command(Cmd.EVENT_RECEIPT, { ids: [uuidToBytes(ev.event_id)], level: 'server' });
    if (dup) {
      this.log({ who: 'backend', title: `duplicate ${ev.kind} ignored (same event_id)` });
      return;
    }
    this.seen.add(ev.event_id);
    this.backend.unshift(ev);
    this.log({ who: 'backend', title: `stored ${ev.kind}`, json: ev });
    const p = ev.payload;
    const textOf = (id: unknown) => this.schedule.find((s) => s.reminder_id === id)?.text ?? 'a reminder';

    switch (ev.kind) {
      case 'sos.created': {
        const inc = ev.incident_id!;
        const drill = ev.mode === 'drill';
        this.incidents.set(inc, { revision: 0, drill, open: true });
        const why =
          p.trigger === 'fall_candidate_confirmed'
            ? 'Possible fall — Amma did not respond to the check'
            : p.trigger === 'local_voice_intent'
              ? 'Amma asked for help by voice'
              : p.trigger === 'drill'
                ? 'Practice alert'
                : 'Amma held the SOS button';
        this.card(drill ? 'info' : 'red', drill ? 'Practice SOS from Amma' : `SOS from ${WEARER}`, why, inc, ['ack', 'resolve']);
        this.later(1200, () => this.sosUpdate(inc, 'server_accepted'));
        if (!drill) {
          // The phone adds its own location (pendant has no GNSS): a separate, phone-authored event.
          this.later(1500, () => this.phoneLocation(inc));
          if (this.autoAck) this.later(7000, () => this.ack(inc));
        }
        break;
      }
      case 'sos.cancel_requested':
        this.card('amber', 'Amma says it may be a false alarm', 'The incident stays open until someone resolves it.', ev.incident_id ?? undefined, ['resolve']);
        break;
      case 'fall.detected':
        this.card('amber', 'Possible fall detected', `Waiting 20 s for Amma to respond on the pendant. Impact ${(p.features as Record<string, number>)?.impact_peak_g ?? '?'} g.`);
        break;
      case 'fall.dismissed':
        this.card('green', 'Amma said she is okay', 'Fall check dismissed on the pendant.');
        break;
      case 'reminder.responded': {
        const what = textOf(p.reminder_id);
        if (p.response === 'taken') this.card('green', `Done: ${what}`, `Confirmed ${p.via === 'voice' ? 'by voice' : 'with a tap'} on try ${p.attempt}.`);
        else if (p.response === 'snoozed') this.card('info', `Snoozed: ${what}`, 'Amma asked to be reminded in 10 minutes.');
        else if (p.response === 'no_response') this.card('red', `Not confirmed: ${what}`, `Amma did not respond after ${p.attempt} tries. You may want to call her.`);
        break;
      }
      case 'privacy.changed':
        this.card('info', p.state === 'on' ? 'Pendant microphone switched off' : 'Pendant microphone switched on');
        break;
      case 'device.heartbeat':
        if (typeof p.battery_percent === 'number' && p.battery_percent <= 20) {
          this.card(p.battery_percent <= 10 ? 'amber' : 'info', 'Pendant battery low', `${Math.round(p.battery_percent)}% — please remind Amma to charge it.`);
        }
        break;
      case 'device.power_off':
        if (p.reason === 'battery_empty') {
          this.card('red', 'Pendant switched off: battery empty', 'Amma is not protected until the pendant is charged. Please call her.');
        } else {
          this.card('info', 'Pendant switched off (storage mode)', `By ${String(p.by ?? 'the family app')}. It turns on again when placed on the charger.`);
        }
        break;
      case 'device.power_on':
        this.card('green', 'Pendant is on again', p.previous_off_reason === 'battery_empty' ? 'Charging after the battery ran out.' : 'Placed on the charger.');
        break;
      case 'voice_note.recorded': {
        // Fetch the audio from the pendant (CONTENT notifications), then upload and delete it there.
        const tid = ++this.tid & 0xffff;
        const size = Number(p.bytes);
        const noteId = String(p.note_id);
        if (this.scriptedNote) this.noteTranscripts.set(noteId, this.scriptedNote);
        this.scriptedNote = '';
        this.uploads.set(tid, { tid, noteId, size, buf: new Uint8Array(size), got: 0 });
        this.command(Cmd.NOTE_FETCH, { note_id: uuidToBytes(noteId), transfer_id: tid });
        break;
      }
    }
  }

  private scriptedNote = '';
  /** Scripted offline voice note: the audio is recorded by the firmware; `text` is the backend transcript. */
  recordNoteAudio(text: string, ms = 2400) {
    this.scriptedNote = text;
    this.scripted = [...syntheticSpeech(ms), ...Array.from({ length: 80 }, () => new Int16Array(320))];
    this.log({ who: 'note', title: `🗣️ Wearer (audio, phone away): “${text}”` });
  }

  private phoneLocation(incident: string) {
    const ev = {
      schema_version: '1.1',
      event_id: uuid4(),
      device_id: DEVICE_ID,
      author: 'phone_gateway',
      kind: 'location.updated',
      occurred_at: new Date(this.utc()).toISOString(),
      incident_id: incident,
      payload: {
        location: {
          source: 'phone',
          valid: true,
          latitude: 28.6139,
          longitude: 77.209,
          accuracy_m: 18,
          fix_at: new Date(this.utc() - 4000).toISOString(),
          age_ms: 4000,
        },
      },
    };
    this.log({ who: 'phone', title: 'location.updated (phone-authored, sent straight to the backend)', json: ev });
    this.card('info', 'Location from Amma’s phone', '28.6139, 77.2090 (±18 m, 4 s old) — sample coordinates');
  }

  private sosUpdate(incident: string, phase: 'server_accepted' | 'human_ack' | 'resolved', by = '') {
    const inc = this.incidents.get(incident);
    if (!inc) return;
    inc.revision += 1;
    if (phase === 'resolved') inc.open = false;
    this.command(Cmd.SOS_UPDATE, { incident_id: uuidToBytes(incident), phase, revision: inc.revision, by }, true);
  }

  /** Family member taps "I'm on it". */
  ack(incident: string) {
    const inc = this.incidents.get(incident);
    if (!inc?.open) return;
    this.log({ who: 'family', title: `${GUARDIAN} acknowledged` });
    this.sosUpdate(incident, 'human_ack', GUARDIAN);
    this.family = this.family.map((c) => (c.incidentId === incident ? { ...c, actions: c.actions?.filter((a) => a !== 'ack') } : c));
    this.card('green', `${GUARDIAN} is on it`, 'The pendant shows green and tells Amma help is coming.', incident);
    this.touch();
  }

  resolve(incident: string) {
    const inc = this.incidents.get(incident);
    if (!inc?.open) return;
    this.log({ who: 'family', title: 'incident resolved' });
    this.sosUpdate(incident, 'resolved');
    this.family = this.family.map((c) => (c.incidentId === incident ? { ...c, actions: [] } : c));
    this.card('info', 'Incident resolved', undefined, incident);
    this.touch();
  }

  startDrill() {
    this.log({ who: 'family', title: 'started a practice SOS (drill)' });
    this.command(Cmd.DRILL_START, { drill_id: uuidToBytes(uuid4()) }, true);
  }

  findPendant() {
    this.command(Cmd.FIND_PENDANT, {});
  }

  /** Family app: storage mode (switch off). Signed by the backend, relayed by the phone. */
  switchOff() {
    this.log({ who: 'family', title: `${GUARDIAN} switched the pendant off (storage mode)` });
    this.command(Cmd.POWER_OFF, { by: GUARDIAN }, true);
  }

  /** Family adds a reminder (Svaraa API → schedule + spoken clip → phone → pendant). */
  addReminder(text: string, inMs: number, repeat = true) {
    const due = this.utc() + inMs;
    const clip_id = `clip-${hash32(text).toString(16)}`;
    this.schedule.push({ reminder_id: uuid4(), text, due_at: due, repeat_until_confirmed: repeat, clip_id });
    this.schedule.sort((a, b) => a.due_at - b.due_at);
    this.log({ who: 'family', title: `added reminder “${text}” for ${new Date(due).toLocaleTimeString('en-IN')}` });
    this.pushSchedule();
  }

  private pushSchedule() {
    const horizon = this.utc() + 48 * 3600_000;
    const upcoming = this.schedule.filter((s) => s.due_at > this.utc() - 30 * 60_000 && s.due_at <= horizon);
    // The backend renders each reminder's speech once; the phone copies clips the pendant lacks.
    for (const s of upcoming) {
      if (!this.inventory.some((i) => i.content_id === s.clip_id && i.complete)) {
        this.copyContent(s.clip_id, 'reminder_clip', `Reminder clip: ${s.text.slice(0, 32)}`, clipBytes(s.text), clipMs(s.text));
      }
    }
    const items = upcoming.map((s) => ({ reminder_id: uuidToBytes(s.reminder_id), due_at: s.due_at, text: s.text, repeat_until_confirmed: s.repeat_until_confirmed, clip_id: s.clip_id }));
    this.command(Cmd.REMINDER_SCHEDULE, { version: `v${this.schedule.length}`, items });
  }

  // ================================================================ scenario helpers

  async hold(ms = 4300) {
    this.button(true);
    await this.wait(ms);
    this.button(false);
  }
  async tap() {
    this.button(true);
    await this.wait(120);
    this.button(false);
    await this.wait(500);
  }
  async doubleTap() {
    this.button(true);
    await this.wait(100);
    this.button(false);
    await this.wait(150);
    this.button(true);
    await this.wait(100);
    this.button(false);
    await this.wait(500);
  }
  /** Tap to talk, then say a phrase once the pendant is listening. */
  async say(phraseId: string) {
    await this.tap();
    for (let i = 0; i < 20 && this.stateNow().voice !== 'listening'; i++) await this.wait(100);
    await this.wait(700);
    this.speak(phraseId);
    await this.wait(300);
  }
  /** Answer while the pendant is already listening (e.g. the voice window a reminder opens). */
  async answer(phraseId: string) {
    for (let i = 0; i < 100 && this.stateNow().voice !== 'listening'; i++) await this.wait(100);
    await this.wait(1500);
    this.speak(phraseId);
    await this.wait(300);
  }
  /** Waits until nothing is being spoken (speech runs in real time, so this polls). */
  async waitQuiet(maxMs = 30_000) {
    let quiet = 0;
    const started = performance.now();
    while (performance.now() - started < maxMs) {
      await new Promise((r) => window.setTimeout(r, 150));
      const busy = this.caption.text !== '' || this.stateNow().voice !== 'idle' || this.pendingPhrase !== null || this.scripted.length > 0;
      quiet = busy ? 0 : quiet + 150;
      if (quiet >= 700) return;
    }
  }
  /** Waits (sim time) until a predicate holds. */
  async until(pred: () => boolean, maxMs = 120_000) {
    for (let t = 0; t < maxMs && !pred(); t += 250) await this.wait(250);
  }
  openIncident(): string | undefined {
    for (const [id, inc] of this.incidents) if (inc.open) return id;
    return undefined;
  }
  hasOnPendant(contentId: string) {
    return this.onPendant(contentId);
  }
  playAudio(audioId: number) {
    const pcm = this.audioStore.get(audioId);
    if (pcm) this.audio.playPcm(pcm);
  }
  playLastUtterance() {
    if (this.lastUtterance) this.audio.playPcm(this.lastUtterance.pcm);
  }

  // ================================================================ timeline

  note(text: string) {
    this.log({ who: 'note', title: text });
  }
  narrate(text: string) {
    this.narration = text;
    this.note(`▶ ${text}`);
  }
  setHeard(text: string) {
    this.heard = text;
    this.dirty = true;
  }

  private card(tone: FamilyCard['tone'], title: string, body?: string, incidentId?: string, actions?: FamilyCard['actions'], audioId?: number) {
    this.family.unshift({ id: ++this.seq, t: this.now, tone, title, body, incidentId, actions, audioId });
    this.family = this.family.slice(0, 40);
  }

  private log(item: Omit<TimelineItem, 'id' | 't'>) {
    this.timeline.push({ ...item, id: ++this.seq, t: this.now });
    if (this.timeline.length > 600) this.timeline.splice(0, this.timeline.length - 600);
    this.dirty = true;
  }

  snapshot(): SimSnapshot {
    if (!this.dirty && this.snapshotCache) return this.snapshotCache;
    this.dirty = false;
    this.snapshotCache = {
      now: this.now,
      utcMs: this.utc(),
      speed: this.speed,
      paused: this.paused,
      state: this.stateNow(),
      caption: this.caption,
      haptic: this.haptic,
      timeline: this.timeline.slice(),
      backend: this.backend.slice(),
      family: this.family.slice(),
      notes: this.notes.slice(),
      phone: {
        inRange: this.inRange,
        listening: this.listening,
        status: this.status,
        autoAck: this.autoAck,
        micLive: this.micLive,
        heard: this.heard,
        downloads: this.downloads.map((d) => ({ contentId: d.contentId, title: d.title, kind: d.kind, offset: d.offset, size: d.data.length })),
        inventory: this.inventory.slice(),
        mode: this.phoneMode,
        bridge: this.bridge
          ? { url: this.bridge.url, state: this.bridge.state, info: this.bridge.info, radioOn: this.bridge.radioOn, error: this.bridge.error }
          : null,
        real: { ...this.real },
      },
      lastUtterance: this.lastUtterance,
      motion: this.motion ? { id: this.motion.trace.id, label: this.motion.trace.label } : null,
      narration: this.narration,
      schedule: this.schedule,
      flashMb: this.flashMb,
    };
    return this.snapshotCache;
  }
}

/**
 * A timer that keeps its pace in a background tab. Browsers slow page timers down to once a second (or once a minute)
 * when the tab is hidden; a timer in a worker is not slowed that way, so it drives the pendant instead. Falls back to a
 * normal interval where there are no workers (tests in Node).
 */
function steadyInterval(fn: () => void, ms: number): { stop(): void } {
  if (typeof Worker !== 'undefined' && typeof Blob !== 'undefined' && typeof URL?.createObjectURL === 'function') {
    try {
      const url = URL.createObjectURL(new Blob([`setInterval(() => postMessage(0), ${ms});`], { type: 'text/javascript' }));
      const worker = new Worker(url);
      worker.onmessage = () => fn();
      return {
        stop: () => {
          worker.terminate();
          URL.revokeObjectURL(url);
        },
      };
    } catch {
      // Workers not allowed here (page policy): use a normal interval.
    }
  }
  const id = setInterval(fn, ms);
  return { stop: () => clearInterval(id) };
}

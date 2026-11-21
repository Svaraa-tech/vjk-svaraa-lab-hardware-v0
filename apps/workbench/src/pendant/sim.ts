/**
 * Browser pendant simulation: the WebAssembly firmware core + a virtual phone + a mock backend/family app.
 *
 * Honest boundaries:
 * - Pendant behaviour, LEDs, events and BLE bytes come from the C++ core (firmware/pendant).
 * - The virtual phone speaks protocol v2 byte for byte, but stands in for the React Native app.
 * - The mock backend stands in for the Svaraa API; signatures are a SIM marker, not Ed25519.
 * - Speech audio is not streamed: the chosen phrase is handed to the phone (audio frames not modelled).
 */
import { PendantAudio } from './audio';
import { PendantCore, type Effect, type PendantState } from './core';
import {
  CHANNEL_NAME,
  CMD_NAME,
  Channel,
  Cmd,
  FrameKind,
  Op,
  Reassembler,
  decodeStatus,
  describeControl,
  encodeCommand,
  eventToJson,
  fragment,
  uuidToBytes,
  type DeviceEvent,
  type PendantStatusV2,
} from './protocol';
import { REST, TRACES, type MotionTrace, type Sample } from './traces';

export const STEP_MS = 20;
export const DEVICE_ID = 'svp-sim-2041';
const SIM_SIG = 'sim-ed25519:lab-only-not-a-real-signature';
const WEARER = 'Amma';
const GUARDIAN = 'Anu (daughter)';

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
};
export type Note = { id: number; text: string; status: 'pending_review' | 'kept' };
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

const TRACKS = [
  { track_id: 'sim-morning-bhajan', title: 'Morning bhajan (placeholder drone)' },
  { track_id: 'sim-hanuman-chalisa', title: 'Hanuman Chalisa (placeholder drone)' },
];

type ScheduleItem = { reminder_id: string; text: string; due_at: number; repeat_until_confirmed: boolean };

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
  phone: { inRange: boolean; listening: boolean; status: PendantStatusV2 | null; autoAck: boolean };
  motion: { id: string; label: string } | null;
  narration: string;
  schedule: ScheduleItem[];
};

function uuid4(): string {
  const b = new Uint8Array(16);
  crypto.getRandomValues(b);
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

export class PendantSim {
  readonly audio = new PendantAudio();
  private core!: PendantCore;
  private now = 0;
  private utcBase = Date.now();
  speed = 1;
  paused = false;
  private loop?: number;
  private lastReal = 0;
  private listeners = new Set<() => void>();
  private snapshotCache?: SimSnapshot;
  private dirty = true;

  // pendant inputs
  private motion: { trace: MotionTrace; start: number } | null = null;
  private pose: Sample = REST;
  private batteryPct = 82;
  private charging = false;

  // phone
  private inRange = false;
  private listening = false;
  private pendingPhrase: Phrase | null = null;
  private status: PendantStatusV2 | null = null;
  private events = new Reassembler();
  private msgId = 0;
  private mtu = 185;
  private askedRiddle = false;
  autoAck = false;

  // backend + family
  private backend: DeviceEvent[] = [];
  private seen = new Set<string>();
  private incidents = new Map<string, { revision: number; drill: boolean; open: boolean }>();
  private family: FamilyCard[] = [];
  private notes: Note[] = [];
  private schedule: ScheduleItem[] = [];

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
    this.inRange = false;
    this.listening = false;
    this.pendingPhrase = null;
    this.status = null;
    this.events = new Reassembler();
    this.backend = [];
    this.seen.clear();
    this.incidents.clear();
    this.family = [];
    this.notes = [];
    this.schedule = [];
    this.timeline = [];
    this.tasks = [];
    for (const w of this.waiters) w.resolve();
    this.waiters = [];
    this.caption = { text: '', source: '' };
    this.narration = '';
    this.askedRiddle = false;
    const seed = crypto.getRandomValues(new Uint32Array(2));
    this.core.init(seed[0] * 4294967296 + seed[1], DEVICE_ID, 0, false);
    this.core.battery(this.batteryPct, this.charging, 0);
    this.core.altitude(10);
    this.audio.onCaption = (text, source) => {
      this.caption = { text, source };
      this.touch();
    };
    this.drain();
    this.note('Pendant booted (firmware core running as WebAssembly). Phone not connected yet.');
    this.setInRange(true);
    this.touch();
  }

  start() {
    if (this.loop) return;
    this.lastReal = performance.now();
    this.loop = window.setInterval(() => {
      const real = performance.now();
      const dt = Math.min(250, real - this.lastReal);
      this.lastReal = real;
      if (!this.paused) this.advance(dt * this.speed);
    }, STEP_MS);
  }

  stop() {
    if (this.loop) window.clearInterval(this.loop);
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
    this.core.tick(this.now);
    this.drain();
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
    // Phone forgets "listening" once the pendant stops listening (timeout, tap, privacy).
    if (this.listening && this.stateNow().voice !== 'listening') this.listening = false;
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

  // ================================================================ phone: link

  setInRange(on: boolean) {
    if (on === this.inRange) return;
    this.inRange = on;
    this.core.link(on, this.now);
    if (on) {
      this.note('📱 Phone in range: connecting over BLE.');
      this.write(Channel.CONTROL, Uint8Array.of(Op.LINK_READY, this.mtu >> 8, this.mtu & 0xff), 'LINK_READY mtu 185');
    } else {
      this.listening = false;
      this.note('📵 Phone out of range: the pendant keeps working and queues its events.');
    }
    this.drain();
    this.touch();
  }

  private write(ch: number, data: Uint8Array, title: string) {
    if (!this.inRange) return;
    this.log({ who: 'phone', dir: 'down', channel: CHANNEL_NAME[ch], title, bytes: data.length });
    this.core.write(ch, data, this.now);
  }

  private command(code: number, body: Record<string, unknown>, signed = false) {
    if (!this.inRange) return;
    const payload = encodeCommand(code, body, signed ? SIM_SIG : undefined);
    const frags = fragment(signed ? FrameKind.SIGNED_COMMAND : FrameKind.COMMAND, ++this.msgId & 0xffff, payload, this.mtu);
    this.log({
      who: 'phone',
      dir: 'down',
      channel: 'COMMAND',
      title: `${CMD_NAME[code]}${signed ? ' (signed)' : ''}`,
      bytes: payload.length,
      json: body,
      detail: frags.length > 1 ? `${frags.length} fragments` : undefined,
    });
    for (const f of frags) this.core.write(Channel.COMMAND, f, this.now);
    this.drain();
  }

  private syncPendant() {
    this.command(Cmd.TIME_SYNC, { utc_ms: this.utc() });
    this.command(Cmd.SETTINGS, { volume_max: 80, library: TRACKS });
    this.pushSchedule();
  }

  private utc() {
    return Math.round(this.utcBase + this.now);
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
      case 'buzzer':
        this.audio.setBuzzer(e.id === 'on');
        break;
      case 'tone':
        this.audio.tone('find');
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
    if (!this.inRange) return;
    if (ch === Channel.CONTROL) {
      this.log({ who: 'pendant', dir: 'up', channel: 'CONTROL', title: describeControl(data), bytes: data.length });
      this.onControl(data);
    } else if (ch === Channel.STATUS) {
      try {
        this.status = decodeStatus(data);
        this.log({ who: 'pendant', dir: 'up', channel: 'STATUS', title: `status: ${this.status.phase}, battery ${this.status.battery ?? '?'}%`, bytes: data.length, json: this.status });
      } catch (err) {
        this.log({ who: 'phone', title: `bad STATUS: ${String(err)}` });
      }
    } else if (ch === Channel.EVENT) {
      try {
        const msg = this.events.accept(data);
        if (!msg) return;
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
        this.note('🎙️ Pendant is listening. Pick what the wearer says.');
        break;
      case Op.UTTERANCE_END: {
        this.listening = false;
        const p = this.pendingPhrase;
        this.pendingPhrase = null;
        if (p) this.later(400, () => this.understand(p));
        break;
      }
      case Op.PLAYBACK_INTERRUPT:
        this.audio.stopSpeech();
        break;
    }
  }

  // ================================================================ voice (phone + cloud side)

  /** The wearer says one of the phrases while the pendant is listening. */
  speak(phraseId: string) {
    const p = PHRASES.find((x) => x.id === phraseId);
    if (!p || this.stateNow().voice !== 'listening') return;
    this.pendingPhrase = p;
    this.log({ who: 'note', title: `🗣️ Wearer: “${p.text}”`, detail: 'Simulated speech: audio frames are not modelled here; the phrase is handed to the phone.' });
    this.core.voiceEnd(Math.max(10, Math.round(p.text.length * 2.5)), this.now);
    this.drain();
    this.touch();
  }

  /** Phone reply played on the pendant: AUDIO_RX frames, then PLAYBACK_END. */
  private reply(text: string, then?: () => void) {
    this.write(Channel.AUDIO_RX, Uint8Array.of(0, 0, 0, 0), 'reply audio (frames start)');
    this.drain();
    this.audio.say(text, 'phone', () => {
      if (!this.inRange) return;
      this.write(Channel.CONTROL, Uint8Array.of(Op.PLAYBACK_END), 'PLAYBACK_END');
      this.drain();
      then?.();
    });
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
      case 'bhajan':
        this.reply('Playing Hanuman Chalisa.', () => this.command(Cmd.RECITE_PLAY, TRACKS[1]));
        break;
      case 'riddle':
        this.askedRiddle = true;
        this.reply("Here's a riddle. I speak without a mouth and hear without ears. I have no body, but I come alive with the wind. What am I?");
        break;
      case 'riddle_answer':
        this.reply(this.askedRiddle ? "Yes! It's an echo. Well done!" : 'Shall I tell you a riddle first? Just ask.');
        this.askedRiddle = false;
        break;
      case 'remember':
        this.notes.push({ id: ++this.seq, text: 'Doctor said: walk 20 minutes every evening.', status: 'pending_review' });
        this.reply("I've noted that: walk twenty minutes every evening. It's waiting for your review before I keep it.");
        this.card('info', 'New note from Amma (pending review)', '“Doctor said: walk 20 minutes every evening.”');
        break;
      case 'tell_daughter':
        this.reply("I've sent Anu: I am fine.");
        this.card('green', 'Message from Amma', '“I am fine.” (sent by voice from the pendant)');
        break;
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
        if (typeof p.battery_percent === 'number' && p.battery_percent <= 15) this.card('amber', 'Pendant battery low', `${Math.round(p.battery_percent)}% — please remind Amma to charge it.`);
        break;
    }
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

  /** Family adds a reminder (Svaraa API → schedule → phone → pendant). */
  addReminder(text: string, inMs: number, repeat = true) {
    const due = this.utc() + inMs;
    this.schedule.push({ reminder_id: uuid4(), text, due_at: due, repeat_until_confirmed: repeat });
    this.schedule.sort((a, b) => a.due_at - b.due_at);
    this.log({ who: 'family', title: `added reminder “${text}” for ${new Date(due).toLocaleTimeString('en-IN')}` });
    this.pushSchedule();
  }

  private pushSchedule() {
    const horizon = this.utc() + 48 * 3600_000;
    const items = this.schedule
      .filter((s) => s.due_at > this.utc() - 30 * 60_000 && s.due_at <= horizon)
      .map((s) => ({ reminder_id: uuidToBytes(s.reminder_id), due_at: s.due_at, text: s.text, repeat_until_confirmed: s.repeat_until_confirmed }));
    this.command(Cmd.REMINDER_SCHEDULE, { version: `v${this.schedule.length}`, items });
  }

  // ================================================================ scenario helpers

  async hold(ms = 3300) {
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
    for (let i = 0; i < 50 && this.stateNow().voice !== 'listening'; i++) await this.wait(100);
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
      const busy = this.caption.text !== '' || this.stateNow().voice !== 'idle' || this.pendingPhrase !== null;
      quiet = busy ? 0 : quiet + 150;
      if (quiet >= 700) return;
    }
  }
  openIncident(): string | undefined {
    for (const [id, inc] of this.incidents) if (inc.open) return id;
    return undefined;
  }

  // ================================================================ timeline

  note(text: string) {
    this.log({ who: 'note', title: text });
  }
  narrate(text: string) {
    this.narration = text;
    this.note(`▶ ${text}`);
  }

  private card(tone: FamilyCard['tone'], title: string, body?: string, incidentId?: string, actions?: FamilyCard['actions']) {
    this.family.unshift({ id: ++this.seq, t: this.now, tone, title, body, incidentId, actions });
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
      phone: { inRange: this.inRange, listening: this.listening, status: this.status, autoAck: this.autoAck },
      motion: this.motion ? { id: this.motion.trace.id, label: this.motion.trace.label } : null,
      narration: this.narration,
      schedule: this.schedule,
    };
    return this.snapshotCache;
  }
}

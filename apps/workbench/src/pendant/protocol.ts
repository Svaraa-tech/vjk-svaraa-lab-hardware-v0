/**
 * Pendant BLE protocol v2 — phone side. Spec: contracts/pendant_ble_v2.md.
 * Extends the app's existing service (Svaraa_v0_general services/pendant/protocol.ts):
 * AUDIO_TX/AUDIO_RX/CONTROL are unchanged; EVENT, COMMAND, STATUS and CONTENT are new.
 * This file is written to be copied into the React Native app.
 */
import { CborWriter, decodeCbor, type CborValue } from './cbor';

export const SERVICE_UUID = '96b07100-79ac-407f-88a5-23fae7871e06';
export const CHAR_UUID = (n: number) => `96b0710${n}-79ac-407f-88a5-23fae7871e06`;

export const Channel = { AUDIO_TX: 1, AUDIO_RX: 2, CONTROL: 3, EVENT: 4, COMMAND: 5, STATUS: 6, CONTENT: 7 } as const;
export type ChannelId = (typeof Channel)[keyof typeof Channel];
export const CHANNEL_NAME: Record<number, string> = {
  1: 'AUDIO_TX',
  2: 'AUDIO_RX',
  3: 'CONTROL',
  4: 'EVENT',
  5: 'COMMAND',
  6: 'STATUS',
  7: 'CONTENT',
};

export const Op = {
  HELLO: 0x01,
  WAKE_DETECTED: 0x02,
  UTTERANCE_END: 0x03,
  PLAYBACK_INTERRUPT: 0x04,
  LINK_READY: 0x80,
  HELLO_ACK: 0x81,
  PLAYBACK_END: 0x82,
  ERROR: 0x83,
} as const;
const OP_NAME: Record<number, string> = Object.fromEntries(Object.entries(Op).map(([k, v]) => [v, k]));

export const KIND: Record<number, string> = {
  1: 'sos.created',
  2: 'sos.cancel_requested',
  3: 'device.heartbeat',
  4: 'location.updated',
  5: 'location.tagged',
  6: 'drill.step',
  10: 'fall.detected',
  11: 'fall.dismissed',
  20: 'reminder.fired',
  21: 'reminder.responded',
  30: 'privacy.changed',
  40: 'recite.session',
  50: 'device.fault',
  51: 'device.power_off',
  52: 'device.power_on',
  60: 'voice_note.recorded',
};

export const Cmd = {
  TIME_SYNC: 1,
  EVENT_RECEIPT: 2,
  SOS_UPDATE: 3,
  REMINDER_SCHEDULE: 4,
  RECITE_PLAY: 5,
  RECITE_STOP: 6,
  SETTINGS: 7,
  FIND_PENDANT: 8,
  DRILL_START: 9,
  VOICE_SOS: 10,
  REMINDER_RESPOND: 11,
  CONTENT_BEGIN: 12,
  CONTENT_COMMIT: 13,
  CONTENT_DELETE: 14,
  NOTE_FETCH: 15,
  NOTE_DELETE: 16,
  POWER_OFF: 17,
  CONTENT_LIST: 18,
  SPEAKER_MODE: 19,
} as const;
export const CMD_NAME: Record<number, string> = {
  1: 'time.sync',
  2: 'event.receipt',
  3: 'sos.update',
  4: 'reminder.schedule',
  5: 'recite.play',
  6: 'recite.stop',
  7: 'settings',
  8: 'find_pendant',
  9: 'drill.start',
  10: 'voice.sos',
  11: 'reminder.respond',
  12: 'content.begin',
  13: 'content.commit',
  14: 'content.delete',
  15: 'note.fetch',
  16: 'note.delete',
  17: 'power.off',
  18: 'content.list',
  19: 'speaker.mode',
};

// ---------------------------------------------------------------- framing (EVENT / COMMAND)

export const FRAME_VERSION = 2;
/** REPLY (3): pendant -> phone answer to a command, on the EVENT characteristic. Never forwarded to the backend. */
export const FrameKind = { EVENT: 1, SIGNED_COMMAND: 2, REPLY: 3, COMMAND: 4 } as const;
const HEADER = 10;

export function crc16(b: Uint8Array): number {
  let crc = 0xffff;
  for (const x of b) {
    crc ^= x << 8;
    for (let k = 0; k < 8; k++) crc = crc & 0x8000 ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff;
  }
  return crc;
}

export function fragment(kind: number, msgId: number, payload: Uint8Array, mtu: number): Uint8Array[] {
  const per = Math.max(1, mtu - 3 - HEADER);
  const count = Math.max(1, Math.ceil(payload.length / per));
  const crc = crc16(payload);
  const out: Uint8Array[] = [];
  for (let i = 0; i < count; i++) {
    const body = payload.subarray(i * per, Math.min(payload.length, (i + 1) * per));
    const f = new Uint8Array(HEADER + body.length);
    f.set([FRAME_VERSION, kind, msgId & 0xff, (msgId >> 8) & 0xff, i, count]);
    f.set([payload.length & 0xff, (payload.length >> 8) & 0xff, crc & 0xff, (crc >> 8) & 0xff], 6);
    f.set(body, HEADER);
    out.push(f);
  }
  return out;
}

export class Reassembler {
  private parts: Uint8Array[] = [];
  private id = -1;
  private next = 0;

  /** Returns the complete payload when the last valid fragment arrives; throws on corruption. */
  accept(f: Uint8Array): { kind: number; msgId: number; payload: Uint8Array } | null {
    if (f.length < HEADER || f[0] !== FRAME_VERSION) throw new Error('frame: bad header');
    const kind = f[1];
    const msgId = f[2] | (f[3] << 8);
    const index = f[4];
    const count = f[5];
    const total = f[6] | (f[7] << 8);
    const crc = f[8] | (f[9] << 8);
    if (index === 0) {
      this.parts = [];
      this.id = msgId;
      this.next = 0;
    } else if (msgId !== this.id || index !== this.next) {
      this.parts = [];
      throw new Error('frame: out of order');
    }
    this.parts.push(f.subarray(HEADER));
    this.next = index + 1;
    if (this.next < count) return null;
    const payload = new Uint8Array(this.parts.reduce((n, p) => n + p.length, 0));
    let o = 0;
    for (const p of this.parts) {
      payload.set(p, o);
      o += p.length;
    }
    this.parts = [];
    if (payload.length !== total || crc16(payload) !== crc) throw new Error('frame: crc/length mismatch');
    return { kind, msgId, payload };
  }
}

// ---------------------------------------------------------------- events -> backend JSON

export function uuidFromBytes(b: Uint8Array): string {
  const h = Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}
export function uuidToBytes(u: string): Uint8Array {
  const h = u.replace(/-/g, '');
  return Uint8Array.from({ length: 16 }, (_, i) => parseInt(h.slice(i * 2, i * 2 + 2), 16));
}

/** Converts payload values: 16-byte strings become UUID text, maps become objects. */
function plain(v: CborValue): unknown {
  if (v instanceof Uint8Array) return v.length === 16 ? uuidFromBytes(v) : Array.from(v);
  if (v instanceof Map) {
    const o: Record<string, unknown> = {};
    for (const [k, x] of v) o[String(k)] = plain(x);
    return o;
  }
  if (Array.isArray(v)) return v.map(plain);
  return v;
}

const TIME_KEYS = new Set(['due_at']);

export type DeviceEvent = {
  schema_version: string;
  event_id: string;
  device_id: string;
  boot_id: string;
  seq: number;
  mode: 'live' | 'drill';
  kind: string;
  occurred_at: string | null;
  uptime_ms: number;
  incident_id: string | null;
  drill_id: string | null;
  payload: Record<string, unknown>;
};

/** EVENT payload (CBOR, integer envelope keys) -> the JSON DeviceEvent the backend receives. */
export function eventToJson(cbor: Uint8Array): DeviceEvent {
  const m = decodeCbor(cbor);
  if (!(m instanceof Map)) throw new Error('event: not a map');
  const g = (k: number) => m.get(k);
  const id = (k: number) => {
    const v = g(k);
    return v instanceof Uint8Array ? uuidFromBytes(v) : null;
  };
  const payload = (plain(g(12) ?? new Map()) ?? {}) as Record<string, unknown>;
  for (const k of Object.keys(payload)) {
    if (TIME_KEYS.has(k) && typeof payload[k] === 'number') payload[k] = new Date(payload[k] as number).toISOString();
  }
  const occurred = g(8);
  return {
    schema_version: String(g(1)),
    event_id: id(2)!,
    device_id: String(g(3)),
    boot_id: id(4)!,
    seq: Number(g(5)),
    mode: g(6) === 1 ? 'drill' : 'live',
    kind: KIND[Number(g(7))] ?? `unknown.${String(g(7))}`,
    occurred_at: typeof occurred === 'number' ? new Date(occurred).toISOString() : null,
    uptime_ms: Number(g(9)),
    incident_id: id(10),
    drill_id: id(11),
    payload,
  };
}

// ---------------------------------------------------------------- commands

/** COMMAND payload = CBOR {1: code, 2: body, 3?: signature}. Signed commands use frame kind 2. */
export function encodeCommand(code: number, body: Record<string, unknown>, signature?: string): Uint8Array {
  const w = new CborWriter().map(signature ? 3 : 2).uint(1).uint(code).uint(2).value(body);
  if (signature) w.uint(3).text(signature);
  return w.done();
}

// ---------------------------------------------------------------- replies + CONTENT

/** REPLY payload = CBOR {1: code, 2: body}. 1 = content.result, 2 = content.inventory, 3 = speaker.state. */
export type ReplyMsg = { code: number; name: string; body: Record<string, unknown> };
export function decodeReply(cbor: Uint8Array): ReplyMsg {
  const m = decodeCbor(cbor);
  if (!(m instanceof Map)) throw new Error('reply: not a map');
  const code = Number(m.get(1));
  const body = (plain(m.get(2) ?? new Map()) ?? {}) as Record<string, unknown>;
  const name = code === 1 ? 'content.result' : code === 2 ? 'content.inventory' : code === 3 ? 'speaker.state' : `reply.${code}`;
  return { code, name, body };
}

/** CONTENT packet: [transfer_id u16 LE][offset u32 LE][bytes]. Phone writes (downloads) and pendant notifies (uploads). */
export const CONTENT_HEADER = 6;
export function contentPacket(transferId: number, offset: number, data: Uint8Array): Uint8Array {
  const p = new Uint8Array(CONTENT_HEADER + data.length);
  p[0] = transferId & 0xff;
  p[1] = (transferId >> 8) & 0xff;
  p[2] = offset & 0xff;
  p[3] = (offset >>> 8) & 0xff;
  p[4] = (offset >>> 16) & 0xff;
  p[5] = (offset >>> 24) & 0xff;
  p.set(data, CONTENT_HEADER);
  return p;
}
export function parseContentPacket(b: Uint8Array): { transferId: number; offset: number; data: Uint8Array } {
  if (b.length < CONTENT_HEADER) throw new Error('content: short packet');
  return {
    transferId: b[0] | (b[1] << 8),
    offset: (b[2] | (b[3] << 8) | (b[4] << 16) | (b[5] << 24)) >>> 0,
    data: b.subarray(CONTENT_HEADER),
  };
}

// ---------------------------------------------------------------- STATUS / CONTROL

const PHASES = ['ready', 'prealert', 'pending', 'server_accepted', 'human_ack', 'resolved'];
const VOICE = ['idle', 'listening', 'speaking', 'recording'];
const POWER = ['active', 'resting', 'powering_off'];

export type PendantStatusV2 = {
  battery: number | null;
  charging: boolean;
  privacy: boolean;
  lowBattery: boolean;
  timeKnown: boolean;
  playing: boolean;
  transferring: boolean;
  /** Speaker mode: the phone may stream music to the pendant (LE Audio, media only). */
  speaker: boolean;
  phase: string;
  mode: 'live' | 'drill';
  outboxPending: number;
  voice: string;
  power: string;
};

export function decodeStatus(b: Uint8Array): PendantStatusV2 {
  if (b.length !== 8 || b[0] !== 1) throw new Error('status: unknown format');
  return {
    battery: b[1] === 255 ? null : b[1],
    charging: !!(b[2] & 1),
    privacy: !!(b[2] & 2),
    lowBattery: !!(b[2] & 4),
    timeKnown: !!(b[2] & 8),
    playing: !!(b[2] & 16),
    transferring: !!(b[2] & 32),
    speaker: !!(b[2] & 64),
    phase: PHASES[b[3]] ?? `phase_${b[3]}`,
    mode: b[4] === 1 ? 'drill' : 'live',
    outboxPending: b[5],
    voice: VOICE[b[6]] ?? 'idle',
    power: POWER[b[7]] ?? 'active',
  };
}

export function describeControl(b: Uint8Array): string {
  const name = OP_NAME[b[0]] ?? `op 0x${b[0]?.toString(16)}`;
  if (b[0] === Op.HELLO && b.length === 8) {
    const codec = ['pcm16', 'opus', 'adpcm', 'lc3'][b[1]] ?? b[1];
    return `HELLO ${codec} ${(b[2] << 8) | b[3]} Hz ${b[4]} ch ${b[5]} ms`;
  }
  if (b[0] === Op.LINK_READY && b.length === 3) return `LINK_READY mtu ${(b[1] << 8) | b[2]}`;
  if (b[0] === Op.UTTERANCE_END && b.length === 3) return `UTTERANCE_END ${(b[1] << 8) | b[2]} frames`;
  return name;
}

export const hex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join(' ');
export const fromHex = (h: string) => Uint8Array.from(h.match(/../g) ?? [], (x) => parseInt(x, 16));

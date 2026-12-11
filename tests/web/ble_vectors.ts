/**
 * Generates byte-exact BLE v2 test vectors from the firmware core (WebAssembly build of firmware/pendant).
 * Output: contracts/pendant_ble_v2_vectors.json — the phone app's parser must turn each `packets` list into
 * the `expect` value. Deterministic: fixed seed, fixed clock, fixed UTC.
 *
 *   node tests/web/run_ble_vectors.mjs          # regenerate
 *   node tests/web/run_ble_vectors.mjs --check  # fail if the committed file differs (protocol drift)
 */
import { decodeAdpcmFrame } from '../../apps/workbench/src/pendant/adpcm';
import { PendantCore } from '../../apps/workbench/src/pendant/core';
import { sha256 } from '../../apps/workbench/src/pendant/sha256';
import {
  Channel,
  Cmd,
  CMD_NAME,
  FrameKind,
  Op,
  Reassembler,
  contentPacket,
  decodeReply,
  decodeStatus,
  encodeCommand,
  eventToJson,
  fragment,
  uuidToBytes,
} from '../../apps/workbench/src/pendant/protocol';

const MTU = 185;
const UTC0 = Date.UTC(2026, 10, 21, 8, 0, 0); // 2026-11-21T08:00:00Z at pendant uptime 0
const SIG = 'sim-ed25519:lab-only-not-a-real-signature';
const toHex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');

type Vector = Record<string, unknown> & { name: string; direction: 'pendant_to_phone' | 'phone_to_pendant' };

export async function generate(): Promise<unknown> {
  const core = await PendantCore.load();
  const vectors: Vector[] = [];
  let now = 0;
  let msgId = 0;
  const asm = new Reassembler();

  const collect = (label: string) => {
    for (const p of core.drain().packets) {
      if (p.ch === Channel.CONTROL) {
        vectors.push({ name: `${label}: CONTROL`, direction: 'pendant_to_phone', characteristic: 'CONTROL', packets: [toHex(p.data)],
          expect: { opcode: p.data[0], fields_hex: toHex(p.data.subarray(1)) } });
      } else if (p.ch === Channel.STATUS) {
        vectors.push({ name: `${label}: STATUS`, direction: 'pendant_to_phone', characteristic: 'STATUS', packets: [toHex(p.data)],
          expect: decodeStatus(p.data) });
      } else if (p.ch === Channel.AUDIO_TX) {
        audio.push(p.data);
      } else if (p.ch === Channel.EVENT) {
        pending.push(p.data);
        const done = asm.accept(p.data);
        if (done && done.kind === FrameKind.REPLY) {
          const r = decodeReply(done.payload);
          vectors.push({ name: `${label}: REPLY ${r.name} ${String(r.body.result ?? '')}`.trim(), direction: 'pendant_to_phone', characteristic: 'EVENT',
            frame_kind: 3, packets: pending.map(toHex), cbor_hex: toHex(done.payload), expect: r });
          pending = [];
        } else if (done) {
          const ev = eventToJson(done.payload);
          vectors.push({ name: `${label}: EVENT ${ev.kind}`, direction: 'pendant_to_phone', characteristic: 'EVENT',
            packets: pending.map(toHex), cbor_hex: toHex(done.payload), cbor_bytes: done.payload.length, expect: ev });
          pending = [];
          lastEvents.push(ev);
        }
      }
    }
  };
  let pending: Uint8Array[] = [];
  const audio: Uint8Array[] = [];
  const lastEvents: Array<{ event_id: string; kind: string; incident_id: string | null }> = [];

  const command = (code: number, body: Record<string, unknown>, shown: Record<string, unknown>, signed = false) => {
    const payload = encodeCommand(code, body, signed ? SIG : undefined);
    const frags = fragment(signed ? FrameKind.SIGNED_COMMAND : FrameKind.COMMAND, ++msgId, payload, MTU);
    vectors.push({ name: `phone sends ${CMD_NAME[code]}${signed ? ' (signed)' : ''}`, direction: 'phone_to_pendant',
      characteristic: 'COMMAND', input: { code, body: shown, ...(signed ? { signature: SIG } : {}) },
      cbor_hex: toHex(payload), packets: frags.map(toHex) });
    for (const f of frags) core.write(Channel.COMMAND, f, now);
  };
  const control = (label: string, bytes: Uint8Array) => {
    vectors.push({ name: `phone sends ${label}`, direction: 'phone_to_pendant', characteristic: 'CONTROL', packets: [toHex(bytes)] });
    core.write(Channel.CONTROL, bytes, now);
  };
  const runTo = (t: number) => {
    for (; now < t; now += 20) core.tick(now);
  };

  core.init(7, 'svp-vector-0001', now, false);
  core.drain();
  now = 100;
  core.link(true, now);
  control('LINK_READY (mtu 185)', Uint8Array.of(Op.LINK_READY, MTU >> 8, MTU & 0xff));
  collect('after LINK_READY');
  now = 200;
  control('HELLO_ACK', Uint8Array.of(Op.HELLO_ACK));
  now = 300;
  command(Cmd.TIME_SYNC, { utc_ms: UTC0 + now }, { utc_ms: UTC0 + now });
  collect('after time.sync');
  for (const ev of lastEvents.splice(0)) {
    command(Cmd.EVENT_RECEIPT, { ids: [uuidToBytes(ev.event_id)], level: 'server' }, { ids: [ev.event_id], level: 'server' });
  }
  collect('after receipt');

  // Wearer taps and speaks: microphone PCM -> ADPCM frames on AUDIO_TX -> UTTERANCE_END.
  runTo(600);
  core.button(true, now);
  runTo(700);
  core.button(false, now);
  runTo(1300);  // tap is confirmed once the double-tap window has passed
  collect('tap to talk');
  const tone = (n: number) => Int16Array.from({ length: n }, (_, i) => Math.trunc(12000 * Math.sin((2 * Math.PI * 440 * i) / 16000)));
  for (let k = 0; k < 3; k++) {
    now += 20;
    core.audio(tone(320), now);
  }
  collect('microphone');
  vectors.push({
    name: 'microphone: AUDIO_TX (3 frames of a 440 Hz tone, same 20 ms each time)',
    direction: 'pendant_to_phone',
    characteristic: 'AUDIO_TX',
    input: 'PCM: Math.trunc(12000 * sin(2π·440·i/16000)), i = 0..319, fed three times',
    packets: audio.map(toHex),
    expect: audio.map((a) => ({ seq: (a[0] << 8) | a[1], adpcm_bytes: a.length - 2, first_samples: Array.from(decodeAdpcmFrame(a.subarray(2)).slice(0, 4)) })),
  });
  core.voiceEnd(0, now);
  collect('utterance end');

  // Phone copies a small reminder clip: content.begin -> CONTENT writes -> content.commit.
  const clip = Uint8Array.from({ length: 3 * 164 }, (_, i) => (i * 31 + 7) & 0xff);  // 3 ADPCM frames = 60 ms
  command(Cmd.CONTENT_BEGIN,
    { transfer_id: 5, content_id: 'clip-demo', kind: 'reminder_clip', title: 'Reminder clip', size: clip.length, sha256: sha256(clip), codec: 'ima-adpcm-16k', duration_ms: 60 },
    { transfer_id: 5, content_id: 'clip-demo', kind: 'reminder_clip', title: 'Reminder clip', size: clip.length, sha256_hex: toHex(sha256(clip)), codec: 'ima-adpcm-16k', duration_ms: 60 });
  collect('after content.begin');
  const writes: string[] = [];
  for (let off = 0; off < clip.length; off += 176) {
    const pk = contentPacket(5, off, clip.subarray(off, Math.min(clip.length, off + 176)));
    writes.push(toHex(pk));
    core.write(Channel.CONTENT, pk, now);
  }
  vectors.push({ name: 'phone sends CONTENT (492-byte ADPCM clip in 3 writes)', direction: 'phone_to_pendant', characteristic: 'CONTENT',
    input: 'bytes[i] = (i*31 + 7) & 0xff, i = 0..491 (3 ADPCM frames)', packets: writes });
  command(Cmd.CONTENT_COMMIT, { transfer_id: 5 }, { transfer_id: 5 });
  collect('after content.commit');

  // Music: the phone asks to use the pendant as its speaker (LE Audio media), then gives it back.
  command(Cmd.SPEAKER_MODE, { on: true }, { on: true });
  collect('after speaker.mode on');
  command(Cmd.SPEAKER_MODE, { on: false }, { on: false });
  collect('after speaker.mode off');

  // Wearer holds the button 4 s -> SOS.
  runTo(now + 400);
  core.button(true, now);
  runTo(now + 4200);
  core.button(false, now);
  collect('hold 4 s');
  const sos = lastEvents.find((e) => e.kind === 'sos.created');
  if (!sos?.incident_id) throw new Error('vector run: no sos.created');
  command(Cmd.EVENT_RECEIPT, { ids: [uuidToBytes(sos.event_id)], level: 'server' }, { ids: [sos.event_id], level: 'server' });
  now += 1200;
  const upd = { incident_id: sos.incident_id, phase: 'server_accepted', revision: 1, by: 'Svaraa server' };
  command(Cmd.SOS_UPDATE, { ...upd, incident_id: uuidToBytes(sos.incident_id) }, upd, true);
  collect('after sos.update');

  // Negative vector: one byte of the SOS event flipped in transit -> the CRC must reject the message.
  const sosVec = vectors.find((v) => v.name.endsWith('EVENT sos.created'))!;
  const bad = (sosVec.packets as string[]).map((h) => h);
  const flip = bad[bad.length - 1];
  bad[bad.length - 1] = flip.slice(0, 40) + ((parseInt(flip.slice(40, 42), 16) ^ 0x01).toString(16).padStart(2, '0')) + flip.slice(42);
  vectors.push({ name: 'corrupted sos.created (1 bit flipped in last fragment)', direction: 'pendant_to_phone',
    characteristic: 'EVENT', packets: bad, expect: { error: 'crc/length mismatch — drop it; the pendant re-sends in 20 s' } });

  return {
    about: 'Svaraa pendant BLE v2 test vectors, generated by tests/web/ble_vectors.ts from the firmware core (WebAssembly). ' +
      'Feed each `packets` list (hex, one entry per GATT write/notification/indication) to your parser and compare with `expect`. ' +
      'Spec: contracts/pendant_ble_v2.md. Signatures are SIM markers, not real Ed25519.',
    protocol: 'pendant_ble_v2',
    schema_version: '1.1',
    mtu: MTU,
    service_uuid: '96b07100-79ac-407f-88a5-23fae7871e06',
    vectors,
  };
}

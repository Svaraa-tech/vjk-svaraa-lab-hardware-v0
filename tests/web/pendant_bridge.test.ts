/**
 * Real-phone mode without a phone: a fake bridge socket plays the phone app (as the BLE bridge would relay it)
 * and checks the bytes that cross the air in both directions. Run: node tests/web/run_pendant_bridge.mjs
 */
import type { SocketLike } from '../../apps/workbench/src/pendant/bridge';
import { Channel, Cmd, FrameKind, Op, Reassembler, contentPacket, decodeReply, encodeCommand, eventToJson, fragment, uuidToBytes } from '../../apps/workbench/src/pendant/protocol';
import { sha256 } from '../../apps/workbench/src/pendant/sha256';
import { PendantSim } from '../../apps/workbench/src/pendant/sim';
import { SpeechToText } from '../../apps/workbench/src/pendant/speech';

type Msg = { type: string; ch?: number; data?: string; on?: boolean; reason?: string };
const b64 = (b: Uint8Array) => btoa(String.fromCharCode(...b));
const unb64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

class FakeBridge implements SocketLike {
  onopen: ((ev: unknown) => void) | null = null;
  onclose: ((ev: unknown) => void) | null = null;
  onerror: ((ev: unknown) => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  sent: Msg[] = [];
  closed = false;
  send(data: string) {
    this.sent.push(JSON.parse(data));
  }
  close() {
    this.closed = true;
  }
  /** The bridge accepted the tab (a Windows bridge that can be the phone's speaker). */
  open() {
    this.onopen?.({});
    this.deliver({ type: 'bridge', protocol: 1, name: 'Svaraa-SIM', platform: 'test', pair: false, speaker: 'a2dp' });
    this.deliver({ type: 'radio', on: true });
  }
  deliver(msg: unknown) {
    this.onmessage?.({ data: JSON.stringify(msg) });
  }
  /** The phone app wrote a characteristic. */
  phoneWrites(ch: number, bytes: Uint8Array) {
    this.deliver({ type: 'write', ch, data: b64(bytes) });
  }
  notifies(ch: number) {
    return this.sent.filter((m) => m.type === 'notify' && m.ch === ch).map((m) => unb64(m.data!));
  }
}

type Check = { name: string; ok: boolean; detail?: string };

export async function bridgeChecks(): Promise<Check[]> {
  const checks: Check[] = [];
  const check = (name: string, ok: boolean, detail?: string) => checks.push({ name, ok, detail });
  const sim = await PendantSim.create();
  sim.audio.setMuted(true);
  const run = (ms: number) => { for (let t = 0; t < ms; t += 1000) sim.advance(Math.min(1000, ms - t)); }; // advance() caps one call at 5 s
  let sock: FakeBridge | null = null;
  sim.useRealPhone('ws://test', () => (sock = new FakeBridge()));
  let bridge = sock as unknown as FakeBridge;
  bridge.open();
  check('virtual phone is off in real-phone mode', sim.snapshot().phone.mode === 'ble' && !sim.snapshot().phone.inRange);

  // Phone connects: LINK_READY -> pendant notifies HELLO (adpcm) on CONTROL.
  bridge.phoneWrites(Channel.CONTROL, Uint8Array.of(Op.LINK_READY, 0, 185));
  run(200);
  const hello = bridge.notifies(Channel.CONTROL).find((b) => b[0] === Op.HELLO);
  check('HELLO notified after LINK_READY', !!hello && hello[1] === 2, hello ? Array.from(hello).join(',') : 'none');
  check('snapshot shows the phone linked at MTU 185', sim.snapshot().phone.real.linked && sim.snapshot().phone.real.mtu === 185);

  bridge.phoneWrites(Channel.CONTROL, Uint8Array.of(Op.HELLO_ACK));
  let msgId = 0;
  const command = (code: number, body: Record<string, unknown>) => {
    for (const f of fragment(FrameKind.COMMAND, ++msgId, encodeCommand(code, body), 185)) bridge.phoneWrites(Channel.COMMAND, f);
  };
  command(Cmd.TIME_SYNC, { utc_ms: Date.UTC(2026, 11, 4, 9, 0, 0) });
  run(500);
  check('STATUS notified to the phone', bridge.notifies(Channel.STATUS).length > 0);

  // WB-046: speaker mode from the real app makes the bridge open this computer as the phone's speaker; the pendant
  // taking the speaker back (a tap) closes it, with the reason.
  const speakerMsgs = () => bridge.sent.filter((m) => m.type === 'speaker');
  check('bridge info says this computer can be the speaker', sim.snapshot().phone.bridge?.info?.speaker === 'a2dp');
  command(Cmd.SPEAKER_MODE, { on: true });
  run(200);
  check('speaker.mode on asks the bridge to open the speaker', speakerMsgs().length === 1 && speakerMsgs()[0].on === true,
    JSON.stringify(speakerMsgs()));
  bridge.deliver({ type: 'speaker', on: true, state: 'open', detail: 'Test Phone' });
  check('the bridge\'s answer is logged', sim.snapshot().timeline.some((t) => t.title.includes('Test Phone\'s Bluetooth speaker')));
  sim.button(true);
  run(150);
  sim.button(false);
  run(1500);
  const back = speakerMsgs()[1];
  check('a tap takes the speaker back and closes it on the bridge (wearer_stopped)',
    back?.on === false && back.reason === 'wearer_stopped', JSON.stringify(speakerMsgs()));
  command(Cmd.SPEAKER_MODE, { on: false });
  run(200);
  check('speaker.mode off while already off asks nothing more of the bridge', speakerMsgs().length === 2, JSON.stringify(speakerMsgs()));
  bridge.deliver({ type: 'speaker', on: false, state: 'error', detail: 'no paired phone' });
  check('a bridge error is shown, not hidden', sim.snapshot().timeline.some((t) => t.title.includes('Could not make this computer') && t.title.includes('no paired phone')));

  const events = () => {
    const asm = new Reassembler();
    const out: ReturnType<typeof eventToJson>[] = [];
    for (const f of bridge.notifies(Channel.EVENT)) {
      const m = asm.accept(f);
      if (m && m.kind === FrameKind.EVENT) out.push(eventToJson(m.payload));
    }
    return out;
  };
  // Offline reminder from the real app: copy an ADPCM clip, send the schedule, the pendant plays it from flash at due time.
  const clip = Uint8Array.from({ length: 50 * 164 }, (_, i) => (i % 164 < 4 ? 0 : (i * 13 + 1) & 0xff)); // 1 s, audible
  command(Cmd.CONTENT_BEGIN, {
    transfer_id: 9, content_id: 'rc-test', kind: 'reminder_clip', title: 'BP tablet', size: clip.length,
    sha256: sha256(clip), codec: 'ima-adpcm-16k', duration_ms: 0,
  });
  run(200);
  for (let off = 0; off < clip.length; off += 176) bridge.phoneWrites(Channel.CONTENT, contentPacket(9, off, clip.subarray(off, off + 176)));
  command(Cmd.CONTENT_COMMIT, { transfer_id: 9 });
  run(300);
  const replies = () => {
    const asm = new Reassembler();
    const out: Record<string, unknown>[] = [];
    for (const f of bridge.notifies(Channel.EVENT)) {
      const m = asm.accept(f);
      if (m && m.kind === FrameKind.REPLY) out.push(decodeReply(m.payload).body as Record<string, unknown>);
    }
    return out;
  };
  check('real app\'s ADPCM clip stored on flash', replies().some((r) => r.content_id === 'rc-test' && r.result === 'stored'));
  const utcNow = sim.snapshot().state.utc_ms ?? 0;
  command(Cmd.REMINDER_SCHEDULE, {
    version: 'v1',
    items: [{ reminder_id: uuidToBytes('b4c1c6a2-5f00-4d6e-9f43-0f2b9e0a1c11'), due_at: utcNow + 3000, text: 'BP tablet', repeat_until_confirmed: true, clip_id: 'rc-test' }],
  });
  run(4000);
  check('reminder rang from the pendant clock and played the app\'s clip', sim.snapshot().timeline.some((t) => t.title.startsWith('🔊 reminder clip from flash: 1.0 s')));
  check('reminder.fired went to the phone', events().some((e) => e.kind === 'reminder.fired'));
  sim.button(true);
  run(150);
  sim.button(false);
  run(1500);
  const answered = events().find((e) => e.kind === 'reminder.responded');
  check('a tap answers "taken" and the phone gets reminder.responded', answered?.payload.response === 'taken', JSON.stringify(answered?.payload));

  // Wearer holds the gold button 4 s -> sos.created goes out as EVENT indications.
  sim.button(true);
  run(4300);
  sim.button(false);
  run(500);
  const sos = events().find((e) => e.kind === 'sos.created');
  check('sos.created reached the phone over EVENT', !!sos && sos.payload.trigger === 'manual_button', JSON.stringify(sos?.payload));

  // Without a receipt the pendant resends; after event.receipt it stops.
  run(21_000);
  const before = events().filter((e) => e.kind === 'sos.created').length;
  check('unconfirmed sos.created is resent after 20 s', before >= 2, `${before} copies`);
  command(Cmd.EVENT_RECEIPT, { ids: [uuidToBytes(sos!.event_id)], level: 'server' });
  run(25_000);
  const after = events().filter((e) => e.kind === 'sos.created').length;
  check('event.receipt stops the resends', after === before, `${before} → ${after}`);

  // The page loses the bridge (bridge restarted, page throttled) while the phone stays connected: the page
  // reconnects by itself and the bridge hands the phone's link back (it replays the phone's LINK_READY).
  const lost = bridge;
  lost.onclose?.({});
  check('bridge connection lost: the link is down meanwhile', !sim.snapshot().phone.real.linked);
  await new Promise((r) => setTimeout(r, 700));
  check('the page reconnected to the bridge by itself', (sock as unknown as FakeBridge) !== lost);
  bridge = sock as unknown as FakeBridge;
  bridge.open();
  bridge.phoneWrites(Channel.CONTROL, Uint8Array.of(Op.LINK_READY, 0, 185)); // what the bridge replays
  run(300);
  const hellos = () => bridge.notifies(Channel.CONTROL).filter((b) => b[0] === Op.HELLO).length;
  check('linked again without the phone reconnecting', sim.snapshot().phone.real.linked && hellos() === 1);

  // Reset in real-phone mode: the phone is still connected, so the new pendant links straight away and says HELLO.
  sim.reset();
  run(300);
  check('reset keeps the phone linked and sends a fresh HELLO', sim.snapshot().phone.real.linked && hellos() === 2, `${hellos()} HELLOs`);

  // Battery empty -> the pendant switches off -> the bridge is told to stop advertising (phone sees a disconnect).
  sim.setBattery(2);
  run(6000);
  check('switch-off stops the radio', bridge.sent.some((m) => m.type === 'radio' && m.on === false) && !sim.snapshot().phone.real.linked);
  check('device.power_off went out before the radio stopped', events().some((e) => e.kind === 'device.power_off'));

  sim.useVirtualPhone();
  check('back to the virtual phone closes the bridge socket', bridge.closed && sim.snapshot().phone.mode === 'virtual');
  sim.stop();
  return checks;
}

/** A stand-in for Chrome's SpeechRecognition: the test pushes results the way Chrome does (one result, growing). */
class FakeRecognition {
  static last: FakeRecognition | null = null;
  lang = '';
  continuous = false;
  interimResults = false;
  onresult: ((e: { resultIndex: number; results: ArrayLike<{ isFinal: boolean; 0: { transcript: string }; length: number }> }) => void) | null = null;
  onend: (() => void) | null = null;
  onerror: ((e: { error: string }) => void) | null = null;
  private results: { isFinal: boolean; 0: { transcript: string }; length: number }[] = [];
  start() {
    FakeRecognition.last = this;
  }
  stop() {}
  abort() {}
  say(index: number, transcript: string, isFinal = false) {
    this.results[index] = { isFinal, 0: { transcript }, length: 1 };
    this.onresult?.({ resultIndex: index, results: this.results });
  }
}

/** The browser stand-in for the wake-word detector: one wake per "Hey Svaraa", however often Chrome repeats it. */
export function detectorChecks(): Check[] {
  const checks: Check[] = [];
  const check = (name: string, ok: boolean, detail?: string) => checks.push({ name, ok, detail });
  (globalThis as unknown as { webkitSpeechRecognition: unknown }).webkitSpeechRecognition = FakeRecognition;
  let clock = 1_000_000;
  const realNow = Date.now;
  Date.now = () => clock;
  try {
    const s = new SpeechToText();
    let wakes = 0;
    s.onWake = () => wakes++;
    s.setWake(true);
    const rec = FakeRecognition.last!;
    // One request, spoken over 4 s: Chrome resends the growing result, then the final one.
    rec.say(0, 'hey');
    rec.say(0, 'hey svaraa');
    clock += 1500;
    rec.say(0, 'hey svaraa what is');
    clock += 1500;
    rec.say(0, 'hey svaraa what is the weather');
    clock += 1000;
    rec.say(0, 'hey svaraa what is the weather today', true);
    check('one "Hey Svaraa" wakes the pendant once, however long the request', wakes === 1, `${wakes} wakes`);
    // A new request later is a new result: it wakes again.
    clock += 5000;
    rec.say(1, 'hey svaraa play a bhajan', true);
    check('a second request later wakes it again', wakes === 2, `${wakes} wakes`);
    // While a request is in progress the words belong to it, not to the detector.
    s.beginUtterance();
    clock += 5000;
    rec.say(2, 'hey svaraa remind me', true);
    check('no wake inside a request that is already being heard', wakes === 2, `${wakes} wakes`);
    s.stop();
  } finally {
    Date.now = realNow;
  }
  return checks;
}

export async function main() {
  const checks = [...(await bridgeChecks()), ...detectorChecks()];
  let failed = 0;
  for (const c of checks) {
    if (!c.ok) failed++;
    console.log(`${c.ok ? 'PASS' : 'FAIL'}  bridge  ${c.name}${!c.ok && c.detail ? ` — ${c.detail}` : ''}`);
  }
  console.log(failed ? `${failed} bridge check(s) failed` : 'All real-phone (bridge) checks passed (fake phone, no radio).');
  process.exit(failed ? 1 : 0);
}

/**
 * Headless end-to-end run of every browser-pendant scenario: WebAssembly firmware core + virtual phone
 * (BLE protocol v2 bytes) + mock backend. Checks what the backend and family app end up with.
 * Run: node tests/web/run_pendant_scenarios.mjs
 */
import { SCENARIOS } from '../../apps/workbench/src/pendant/scenarios';
import { PendantSim } from '../../apps/workbench/src/pendant/sim';

type Check = { name: string; ok: boolean; detail?: string };

const expectations: Record<string, (sim: PendantSim) => Check[]> = {
  morning: (s) => [has(s, 'reply spoken', () => s.snapshot().timeline.some((t) => t.title === 'PLAYBACK_END'))],
  recite: (s) => [kind(s, 'recite.session', 1)],
  recite_offline: (s) => [kind(s, 'recite.session', 1)],
  remind_taken: (s) => [kind(s, 'reminder.fired', 1), resp(s, 'taken', 'button')],
  remind_voice: (s) => [resp(s, 'taken', 'voice')],
  remind_missed: (s) => [kind(s, 'reminder.fired', 3), resp(s, 'no_response', 'none')],
  sos_manual: (s) => [trigger(s, 'manual_button'), card(s, 'is on it')],
  fall_sos: (s) => [kind(s, 'fall.detected', 1), trigger(s, 'fall_candidate_confirmed'), card(s, 'is on it')],
  fall_ok: (s) => [kind(s, 'fall.detected', 1), kind(s, 'fall.dismissed', 1), kind(s, 'sos.created', 0)],
  false_alarms: (s) => [kind(s, 'fall.detected', 1), kind(s, 'fall.dismissed', 1), kind(s, 'sos.created', 0)],
  sos_over_bhajan: (s) => [
    trigger(s, 'manual_button'),
    has(s, 'bhajan ended because of SOS', () => s.snapshot().backend.some((e) => e.kind === 'recite.session' && e.payload.end_reason === 'sos')),
  ],
  offline: (s) => [
    resp(s, 'taken', 'button'),
    trigger(s, 'manual_button'),
    has(s, 'events arrive in seq order', () => {
      const seqs = s.snapshot().backend.slice().reverse().map((e) => e.seq);
      return seqs.every((v, i) => i === 0 || v > seqs[i - 1]);
    }),
    has(s, 'outbox empty after receipts', () => s.snapshot().state.outbox.length === 0),
  ],
  repository: (s) => [kind(s, 'privacy.changed', 2), has(s, 'note saved for review', () => s.snapshot().notes.length === 1)],
  riddle: (s) => [has(s, 'two replies', () => s.snapshot().timeline.filter((t) => t.title === 'PLAYBACK_END').length >= 2)],
  respond: (s) => [card(s, 'Message from Amma')],
  drill: (s) => [
    has(s, 'drill event', () => s.snapshot().backend.some((e) => e.kind === 'sos.created' && e.mode === 'drill' && !!e.drill_id)),
    has(s, 'pendant reached human_ack', () => s.snapshot().timeline.some((t) => t.title.includes('human_ack'))),
  ],
  battery: (s) => [card(s, 'battery low')],
};

function has(_s: PendantSim, name: string, f: () => boolean): Check {
  return { name, ok: f() };
}
function kind(s: PendantSim, k: string, n: number): Check {
  const c = s.snapshot().backend.filter((e) => e.kind === k).length;
  return { name: `${n}× ${k}`, ok: c === n, detail: `got ${c}` };
}
function resp(s: PendantSim, response: string, via: string): Check {
  const e = s.snapshot().backend.find((x) => x.kind === 'reminder.responded' && x.payload.response === response);
  return { name: `reminder.responded ${response} via ${via}`, ok: !!e && e.payload.via === via, detail: JSON.stringify(e?.payload) };
}
function trigger(s: PendantSim, t: string): Check {
  const e = s.snapshot().backend.find((x) => x.kind === 'sos.created' && x.payload.trigger === t);
  return { name: `sos.created trigger=${t}`, ok: !!e && !!e.incident_id };
}
function card(s: PendantSim, text: string): Check {
  return { name: `family card “${text}”`, ok: s.snapshot().family.some((c) => c.title.toLowerCase().includes(text.toLowerCase())) };
}

export async function main() {
  const sim = await PendantSim.create();
  sim.audio.setMuted(true);
  sim.speed = 25;
  sim.start();
  let failed = 0;
  const allEvents: unknown[] = [];
  const sizes: Record<string, number> = {};
  const jsonSizes: Record<string, number> = {};
  const only = process.argv[2];
  for (const sc of SCENARIOS) {
    if (only && sc.id !== only) continue;
    sim.reset();
    sim.audio.setMuted(true);
    const t0 = Date.now();
    await sc.run(sim, () => true);
    await sim.wait(2000);
    const checks = expectations[sc.id]?.(sim) ?? [{ name: 'no expectations defined', ok: false }];
    allEvents.push(...sim.snapshot().backend);
    if (process.env.SIZES) {
      for (const t of sim.snapshot().timeline) {
        if (t.channel === 'EVENT' && t.bytes) sizes[t.title] = Math.max(sizes[t.title] ?? 0, t.bytes);
        if (t.channel === 'EVENT' && t.json) jsonSizes[t.title] = Math.max(jsonSizes[t.title] ?? 0, JSON.stringify(t.json).length);
      }
    }
    const bad = checks.filter((c) => !c.ok);
    failed += bad.length;
    console.log(`${bad.length ? 'FAIL' : 'PASS'}  ${sc.pillar.padEnd(10)} ${sc.id.padEnd(16)} (${((Date.now() - t0) / 1000).toFixed(1)} s)`);
    for (const c of checks) if (!c.ok) console.log(`        ✗ ${c.name}${c.detail ? ` — ${c.detail}` : ''}`);
  }
  sim.stop();
  if (process.env.SIZES) {
    for (const k of Object.keys(sizes)) console.log(`size ${k.padEnd(20)} CBOR ${sizes[k]} B  vs JSON ${jsonSizes[k]} B`);
  }
  if (process.env.DUMP_EVENTS) {
    const { writeFileSync } = await import('node:fs');
    writeFileSync(process.env.DUMP_EVENTS, JSON.stringify(allEvents, null, 1));
    console.log(`wrote ${allEvents.length} backend events to ${process.env.DUMP_EVENTS}`);
  }
  console.log(failed ? `${failed} check(s) failed` : 'All scenario checks passed (software simulation only).');
  process.exit(failed ? 1 : 0);
}

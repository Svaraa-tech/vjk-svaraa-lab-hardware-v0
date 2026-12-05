/**
 * Synthetic 50 Hz accelerometer traces (mg, pendant frame: y = along the cord, -1000 when hanging upright).
 * Shapes follow published fall studies (free fall → impact spike → lying still). They are illustrative,
 * NOT recorded data: the next step is replaying real datasets (e.g. SisFall) through the same detector.
 */
export type Sample = { t: number; x: number; y: number; z: number; alt?: number };
export type MotionTrace = { id: string; label: string; note: string; samples: Sample[] };

const DT = 20;

function noise(seed: { s: number }, amp: number) {
  seed.s = (seed.s * 1103515245 + 12345) & 0x7fffffff;
  return ((seed.s / 0x7fffffff) * 2 - 1) * amp;
}

function build(
  id: string,
  label: string,
  note: string,
  segments: Array<{ ms: number; x: number; y: number; z: number; jitter?: number; alt?: number }>,
): MotionTrace {
  const seed = { s: id.length * 7919 };
  const samples: Sample[] = [];
  let t = 0;
  for (const seg of segments) {
    for (let k = 0; k < seg.ms; k += DT) {
      const j = seg.jitter ?? 15;
      samples.push({ t, x: seg.x + noise(seed, j), y: seg.y + noise(seed, j), z: seg.z + noise(seed, j), alt: seg.alt });
      t += DT;
    }
  }
  return { id, label, note, samples };
}

/** Walking: ~1.8 Hz step bounce around 1 g. */
function walking(ms: number): MotionTrace {
  const seed = { s: 42 };
  const samples: Sample[] = [];
  for (let t = 0; t < ms; t += DT) {
    const step = Math.sin((t / 1000) * 2 * Math.PI * 1.8);
    samples.push({
      t,
      x: 80 * Math.sin((t / 1000) * 2 * Math.PI * 0.9) + noise(seed, 30),
      y: -1000 - 220 * step + noise(seed, 30),
      z: 60 * step + noise(seed, 30),
      alt: 10,
    });
  }
  return { id: 'walk', label: 'Walking', note: 'Normal walking — must never trigger.', samples };
}

export const TRACES: Record<string, MotionTrace> = {
  fall_forward: build('fall_forward', 'Fall forward, stays down', 'Free fall ~300 ms, 4.5 g impact, lies on the side. Should trigger the "Are you OK?" check.', [
    { ms: 1000, x: 0, y: -1000, z: 0, alt: 10 },
    { ms: 300, x: 50, y: -120, z: 80, jitter: 40, alt: 9.6 },
    { ms: 40, x: 600, y: -4400, z: 900, jitter: 200, alt: 9.1 },
    { ms: 160, x: 900, y: -900, z: 400, jitter: 300, alt: 9.1 },
    { ms: 5000, x: 1000, y: 0, z: 0, jitter: 10, alt: 9.1 },
  ]),
  fall_get_up: build('fall_get_up', 'Fall, then gets up', 'Same fall, but the wearer is moving again within 2 s. The detector should stay quiet (no stillness).', [
    { ms: 1000, x: 0, y: -1000, z: 0, alt: 10 },
    { ms: 300, x: 50, y: -120, z: 80, jitter: 40, alt: 9.6 },
    { ms: 40, x: 600, y: -4400, z: 900, jitter: 200, alt: 9.1 },
    { ms: 1500, x: 700, y: -600, z: 300, jitter: 350, alt: 9.3 },
    { ms: 3500, x: 0, y: -1000, z: 0, jitter: 250, alt: 10 },
  ]),
  sit_hard: build('sit_hard', 'Sit down hard on a chair', 'Short drop, ~1.8 g bump, stays upright. Must not trigger.', [
    { ms: 1000, x: 0, y: -1000, z: 0, alt: 10 },
    { ms: 200, x: 0, y: -600, z: 0, jitter: 40, alt: 9.8 },
    { ms: 60, x: 100, y: -1800, z: 150, jitter: 80, alt: 9.6 },
    { ms: 5000, x: 0, y: -1000, z: 60, jitter: 15, alt: 9.6 },
  ]),
  lie_down: build('lie_down', 'Lie down on the bed', 'Slow orientation change, no impact. Must not trigger.', [
    { ms: 1000, x: 0, y: -1000, z: 0, alt: 10 },
    { ms: 1500, x: 600, y: -800, z: 0, jitter: 60, alt: 9.6 },
    { ms: 5000, x: 1000, y: 0, z: 0, jitter: 10, alt: 9.5 },
  ]),
  pendant_dropped: build('pendant_dropped', 'Pendant dropped on the floor (not worn)', 'Free fall, hard hit, lies flat — looks exactly like a fall. Shows why wear detection (RX-14) matters.', [
    { ms: 1000, x: 0, y: -1000, z: 0, alt: 10 },
    { ms: 380, x: 0, y: -40, z: 0, jitter: 20, alt: 9.2 },
    { ms: 40, x: 300, y: -6000, z: 2500, jitter: 400, alt: 8.9 },
    { ms: 5000, x: 0, y: 0, z: 1000, jitter: 3, alt: 8.9 },
  ]),
  walk: walking(6000),
};

export const REST: Sample = { t: 0, x: 0, y: -1000, z: 0, alt: 10 };

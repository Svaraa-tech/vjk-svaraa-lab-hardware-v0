/**
 * Guided scenarios: one real moment per Svaraa, driven only through the inputs a wearer or family
 * member has (button, voice, motion, phone range, family app). The pendant's reactions come from the
 * firmware core; nothing here decides what the pendant does.
 */
import type { PendantSim } from './sim';

export type Scenario = {
  id: string;
  pillar: string;
  title: string;
  summary: string;
  run: (sim: PendantSim, alive: () => boolean) => Promise<void>;
};

const MIN = 60_000;

export const SCENARIOS: Scenario[] = [
  {
    id: 'morning',
    pillar: 'Recall',
    title: 'Morning briefing',
    summary: 'Amma taps and asks about her day; the briefing includes her reminders and a note from Anu.',
    async run(sim, alive) {
      sim.addReminder('Time for your BP medicine, one Amlodipine tablet.', 45 * MIN);
      sim.narrate('Amma taps the gold dot and asks about her day.');
      await sim.say('briefing');
      if (!alive()) return;
      await sim.waitQuiet();
      sim.narrate('Done. The briefing was composed by the phone/cloud and played on the pendant speaker.');
    },
  },
  {
    id: 'recite',
    pillar: 'Recite',
    title: 'Bhajan by voice, stop with a tap',
    summary: 'Asks for Hanuman Chalisa; the phone tells the pendant to play the copy stored on its flash.',
    async run(sim, alive) {
      sim.narrate('Amma asks for Hanuman Chalisa.');
      await sim.say('bhajan');
      await sim.waitQuiet();
      if (!alive()) return;
      sim.narrate('Playing from the pendant’s own storage (placeholder drone). A tap stops it.');
      await sim.wait(8000);
      if (!alive()) return;
      await sim.tap();
      sim.narrate('Stopped. A recite.session event tells the family how long she listened.');
    },
  },
  {
    id: 'recite_offline',
    pillar: 'Recite',
    title: 'Double-tap bhajan with no phone',
    summary: 'Phone is in another room; a double tap still plays the morning bhajan from flash.',
    async run(sim, alive) {
      sim.setInRange(false);
      sim.narrate('The phone is out of range. Amma double-taps.');
      await sim.wait(800);
      await sim.doubleTap();
      if (!alive()) return;
      await sim.wait(7000);
      await sim.tap();
      sim.narrate('Played offline. The session event waits in the outbox until the phone is back.');
      await sim.wait(1500);
      sim.setInRange(true);
    },
  },
  {
    id: 'remind_taken',
    pillar: 'Remind',
    title: 'Medicine reminder → tap = taken',
    summary: 'Anu adds a reminder in the app; it fires on the pendant; one tap confirms; Anu sees “Done”.',
    async run(sim, alive) {
      sim.narrate('Anu adds a BP medicine reminder in the family app (due in 5 s).');
      sim.addReminder('Time for your BP medicine, one Amlodipine tablet.', 5000);
      await sim.wait(7500);
      if (!alive()) return;
      sim.narrate('Pendant speaks it, buzzes and pulses amber. Amma taps once.');
      await sim.tap();
      await sim.waitQuiet();
      sim.narrate('Green flash on the pendant; the family app shows “Done”.');
    },
  },
  {
    id: 'remind_voice',
    pillar: 'Remind',
    title: 'Medicine reminder → “I have taken it”',
    summary: 'Confirms by voice instead of the button (needs the phone for speech).',
    async run(sim, alive) {
      sim.addReminder('Time for your evening sugar tablet.', 4000);
      await sim.wait(4500);
      if (!alive()) return;
      sim.narrate('The pendant opens its microphone after the reminder. Amma answers by voice.');
      await sim.answer('taken');
      await sim.waitQuiet();
    },
  },
  {
    id: 'remind_missed',
    pillar: 'Remind',
    title: 'Reminder not answered → family alerted',
    summary: 'Three tries, five minutes apart (your backend’s rule), then the family is told.',
    async run(sim, alive) {
      sim.addReminder('Please drink a glass of water.', 3000);
      sim.narrate('Reminder fires. Amma is in the garden and does not answer.');
      await sim.wait(5000);
      for (let i = 0; i < 3 && alive(); i++) {
        await sim.wait(2000);
        sim.fastForward(6 * MIN);
      }
      sim.narrate('After the third try the pendant reports no_response; the family app shows a red card.');
    },
  },
  {
    id: 'sos_manual',
    pillar: 'Rescue',
    title: 'Hold for SOS → daughter acknowledges',
    summary: 'Hold 3 s: red face + alarm; server accepts; Anu taps “I’m on it”; pendant turns green.',
    async run(sim, alive) {
      sim.narrate('Amma holds the gold dot. The face fills red over 3 seconds.');
      await sim.hold(3300);
      await sim.wait(4000);
      if (!alive()) return;
      const inc = sim.openIncident();
      sim.narrate('Anu sees the alert and taps “I’m on it”.');
      if (inc) sim.ack(inc);
      await sim.waitQuiet();
      await sim.wait(3000);
      if (inc) sim.resolve(inc);
    },
  },
  {
    id: 'fall_sos',
    pillar: 'Rescue',
    title: 'Fall, no answer → automatic SOS',
    summary: 'Fall detected → “Are you okay?” for 20 s → no answer → SOS with the fall details.',
    async run(sim, alive) {
      sim.narrate('Amma falls and does not get up.');
      sim.playMotion('fall_forward');
      await sim.wait(28_000);
      if (!alive()) return;
      const inc = sim.openIncident();
      sim.narrate('SOS sent with the fall features. Anu acknowledges.');
      if (inc) sim.ack(inc);
      await sim.waitQuiet();
      sim.standUp();
      await sim.wait(2000);
      if (inc) sim.resolve(inc);
    },
  },
  {
    id: 'fall_ok',
    pillar: 'Rescue',
    title: 'Fall, “I’m okay” → no SOS',
    summary: 'The countdown is cancelled with one tap; family sees a near-miss, not an emergency.',
    async run(sim, alive) {
      sim.playMotion('fall_forward');
      await sim.wait(9000);
      if (!alive()) return;
      sim.narrate('Amma taps: she is fine.');
      await sim.tap();
      await sim.waitQuiet();
      sim.standUp();
    },
  },
  {
    id: 'false_alarms',
    pillar: 'Rescue',
    title: 'Look-alikes: sit, lie down, walk, dropped pendant',
    summary: 'Normal movements stay quiet. A dropped pendant does trigger — why wear detection matters.',
    async run(sim, alive) {
      for (const id of ['sit_hard', 'lie_down', 'walk'] as const) {
        if (!alive()) return;
        sim.playMotion(id);
        await sim.wait(7000);
        sim.standUp();
        await sim.wait(1000);
      }
      sim.narrate('No alerts so far. Now the pendant slips off and hits the floor.');
      sim.playMotion('pendant_dropped');
      await sim.wait(9000);
      if (!alive()) return;
      sim.narrate('It looks exactly like a fall to the sensor. Amma taps to cancel.');
      await sim.tap();
      await sim.waitQuiet();
      sim.standUp();
    },
  },
  {
    id: 'sos_over_bhajan',
    pillar: 'Rescue',
    title: 'SOS interrupts a bhajan',
    summary: 'Safety always owns the speaker: music stops the moment SOS starts.',
    async run(sim, alive) {
      await sim.doubleTap();
      await sim.wait(5000);
      if (!alive()) return;
      sim.narrate('While the bhajan plays, Amma holds for SOS.');
      await sim.hold(3300);
      await sim.wait(5000);
      const inc = sim.openIncident();
      if (inc) sim.ack(inc);
      await sim.waitQuiet();
      if (inc) sim.resolve(inc);
    },
  },
  {
    id: 'offline',
    pillar: 'Platform',
    title: 'Phone out of range: SOS and reminder still work',
    summary: 'Events queue on the pendant and are delivered in order when the phone comes back.',
    async run(sim, alive) {
      sim.addReminder('Time for your BP medicine.', 6000);
      await sim.wait(1500);
      sim.setInRange(false);
      sim.narrate('Phone left in the other room. The reminder still fires on time from the pendant’s clock.');
      await sim.wait(6500);
      await sim.tap();
      await sim.wait(1500);
      if (!alive()) return;
      sim.narrate('Now Amma needs help. The local alarm sounds even though the phone is away.');
      await sim.hold(3300);
      await sim.wait(5000);
      sim.narrate('Phone comes back into range: the queued events go out in order.');
      sim.setInRange(true);
      await sim.wait(4000);
      const inc = sim.openIncident();
      if (inc) sim.ack(inc);
      await sim.waitQuiet();
      if (inc) sim.resolve(inc);
    },
  },
  {
    id: 'repository',
    pillar: 'Repository',
    title: 'Privacy switch, then save a note',
    summary: 'With the mic switch off the pendant refuses to listen; switched on, it saves a doctor’s advice for review.',
    async run(sim, alive) {
      sim.privacy(true);
      sim.narrate('Microphone switched off. Amma taps to talk.');
      await sim.wait(1500);
      await sim.tap();
      await sim.waitQuiet();
      if (!alive()) return;
      sim.privacy(false);
      await sim.wait(1500);
      sim.narrate('Switched back on. Amma asks Svaraa to remember the doctor’s advice.');
      await sim.say('remember');
      await sim.waitQuiet();
    },
  },
  {
    id: 'riddle',
    pillar: 'Riddle',
    title: 'A riddle and an answer',
    summary: 'Gentle cognitive play by voice, no screen.',
    async run(sim, alive) {
      await sim.say('riddle');
      await sim.waitQuiet();
      if (!alive()) return;
      await sim.wait(1500);
      await sim.say('riddle_answer');
      await sim.waitQuiet();
    },
  },
  {
    id: 'respond',
    pillar: 'Respond',
    title: '“Tell my daughter I am fine”',
    summary: 'A spoken request becomes a message in the family app.',
    async run(sim, alive) {
      await sim.say('tell_daughter');
      await sim.waitQuiet();
      if (!alive()) return;
      await sim.say('weather');
      await sim.waitQuiet();
    },
  },
  {
    id: 'drill',
    pillar: 'Rescue',
    title: 'Practice SOS (drill)',
    summary: 'Family starts a drill; pendant shows a distinct magenta pattern and says it is practice.',
    async run(sim, alive) {
      sim.startDrill();
      await sim.wait(4000);
      if (!alive()) return;
      const inc = sim.openIncident();
      if (inc) sim.ack(inc);
      await sim.waitQuiet();
    },
  },
  {
    id: 'battery',
    pillar: 'Platform',
    title: 'Battery low',
    summary: 'Spoken warning, red status light, and the family is told.',
    async run(sim) {
      sim.setBattery(14);
      await sim.waitQuiet();
    },
  },
];

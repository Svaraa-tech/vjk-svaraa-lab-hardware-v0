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
  /** External flash size for this scenario (default 16 MB pendant; 8 = nRF5340 DK). */
  flashMb?: number;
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
    title: 'Bhajan by voice: copied to flash, then played',
    summary: 'Asks for Hanuman Chalisa. It is not on the pendant yet, so the phone copies it (1.4 MB over BLE), then plays it from flash.',
    async run(sim, alive) {
      sim.narrate('Amma asks for Hanuman Chalisa.');
      await sim.say('bhajan');
      await sim.waitQuiet();
      if (!alive()) return;
      sim.narrate('Not on the pendant yet: the phone copies 8 minutes of ADPCM audio (≈3.9 MB) into the bhajan area of the flash.');
      await sim.until(() => sim.snapshot().state.playing !== null, 240_000);
      if (!alive()) return;
      sim.narrate('Copied and checked (SHA-256). Playing from the pendant’s own storage (placeholder drone). A tap stops it.');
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
    summary: 'Hold 4 s: red face + alarm; server accepts; Anu taps “I’m on it”; pendant turns green.',
    async run(sim, alive) {
      sim.narrate('Amma holds the gold dot. The face fills red over 4 seconds.');
      await sim.hold(4300);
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
      await sim.hold(4300);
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
      await sim.hold(4300);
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
    title: 'Battery: 20 %, 10 %, empty, charger',
    summary: 'Two spoken warnings, then a clean shutdown that tells the family; the charger turns it back on.',
    async run(sim, alive) {
      sim.narrate('Battery at 19 %: a gentle reminder to charge today.');
      sim.setBattery(19);
      await sim.waitQuiet();
      if (!alive()) return;
      sim.narrate('Battery at 9 %: a firmer warning and a red status light.');
      sim.setBattery(9);
      await sim.waitQuiet();
      if (!alive()) return;
      sim.narrate('Battery at 3 %: the pendant tells the family, then switches itself off cleanly.');
      sim.setBattery(3);
      await sim.waitQuiet();
      await sim.wait(5000);
      if (!alive()) return;
      sim.narrate('Off. The button does nothing now. Amma puts it on the charger.');
      await sim.hold(4300);
      sim.setBattery(5, true);
      await sim.wait(4000);
      await sim.waitQuiet();
      sim.narrate('On again: new boot, reconnected, time re-synced from the phone.');
    },
  },
  {
    id: 'power_off',
    pillar: 'Platform',
    title: 'Switch off for storage (family app)',
    summary: 'There is no off gesture. Anu switches it off from the app; the charger wakes it.',
    async run(sim, alive) {
      sim.narrate('A long press means SOS, so the wearer has no off gesture. Anu uses the family app.');
      sim.switchOff();
      await sim.waitQuiet();
      await sim.wait(5000);
      if (!alive()) return;
      sim.narrate('Off: no lights, no radio. A press of the button does nothing.');
      await sim.tap();
      await sim.wait(2000);
      sim.narrate('Placed on the charger: it powers on and reconnects.');
      sim.setBattery(60, true);
      await sim.wait(4000);
      await sim.waitQuiet();
      sim.setBattery(60, false);
    },
  },
  {
    id: 'offline_note',
    pillar: 'Repository',
    title: 'Phone away: voice message saved, sent later',
    summary: 'Tap with no phone nearby: the pendant records to flash, then hands the audio to the phone when it returns.',
    async run(sim, alive) {
      sim.setInRange(false);
      sim.narrate('The phone is in another room. Amma taps to talk.');
      await sim.wait(800);
      await sim.tap();
      await sim.until(() => sim.snapshot().state.mic.open, 15_000);
      if (!alive()) return;
      sim.narrate('After the beep she speaks. The audio is compressed (ADPCM) into the notes area of the flash.');
      sim.recordNoteAudio('Tell Anu to bring my reading glasses on Sunday');
      await sim.until(() => sim.snapshot().state.voice === 'idle', 15_000);
      await sim.waitQuiet();
      if (!alive()) return;
      sim.narrate('The phone comes back: the pendant reports the note, sends the audio over BLE, and deletes it once the phone has it.');
      sim.setInRange(true);
      await sim.until(() => sim.snapshot().notes.length > 0, 30_000);
      await sim.wait(1500);
    },
  },
  {
    id: 'voice_audio',
    pillar: 'Respond',
    title: 'Real audio path: speak → ADPCM frames → phone',
    summary: 'Same as talking into the pendant: microphone frames go out on AUDIO_TX and the phone decodes them.',
    async run(sim, alive) {
      sim.narrate('Amma taps and speaks. (Headless: synthetic voice; use the microphone switch to speak yourself.)');
      await sim.tap();
      sim.speakAudio('Tell my daughter I will call her tonight');
      await sim.until(() => sim.snapshot().state.voice === 'idle', 10_000);
      await sim.waitQuiet();
      if (!alive()) return;
      sim.narrate('The phone received 166-byte packets every 20 ms, decoded them, and the “backend” understood the request.');
    },
  },
  {
    id: 'wake_word',
    pillar: 'Respond',
    title: '“Hey Svaraa” instead of a tap',
    summary: 'The wake word opens the microphone like a tap. (Detector hardware still to be chosen.)',
    async run(sim, alive) {
      sim.narrate('Amma says “Hey Svaraa, what is the weather today?”');
      sim.wakeWord();
      sim.speakAudio('What is the weather today?');
      await sim.until(() => sim.snapshot().state.voice === 'idle', 10_000);
      await sim.waitQuiet();
      if (!alive()) return;
      sim.narrate('Same path as a tap after the wake word. On hardware the detector costs battery: see the notes.');
    },
  },
  {
    id: 'storage',
    pillar: 'Recite',
    title: 'Flash full: no space for a 20-minute mantra',
    summary: 'Copies an aarti (fits), then a 20-minute Gayatri mantra (does not fit): the pendant refuses before any data is sent.',
    flashMb: 16,
    async run(sim, alive) {
      sim.narrate('Pendant: 16 MB flash, about 10.6 MB of it for bhajans (≈ 21 min of ADPCM). One 5-minute bhajan is there from the factory.');
      await sim.wait(1500);
      sim.copyTrack('sim-om-jai-jagdish');
      await sim.until(() => sim.hasOnPendant('sim-om-jai-jagdish'), 150_000);
      if (!alive()) return;
      sim.narrate('Now the 20-minute Gayatri mantra (9.8 MB of ADPCM). Not enough space left.');
      sim.copyTrack('sim-gayatri-108');
      await sim.wait(3000);
      sim.narrate('Refused up front (no_space): the phone must delete something first, or the pendant needs a bigger chip.');
    },
  },
];

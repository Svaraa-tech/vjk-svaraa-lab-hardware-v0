/**
 * Priority + pendant-hardware assessment for every feature in featureList.ts.
 *
 * P0  Must-have — the pendant does not solve the real use case without it.
 * P1  Should-have — strong value; first release after the P0 set.
 * P2  Nice-to-have — later, if usage data asks for it.
 * P3  Exploratory — research, gated hardware, or regulatory work first.
 * CUT Flagged as not needed — duplicate, lab/dev tooling rather than a
 *     product feature, or low value against its cost/risk.
 *
 * `needs` = pendant hardware the feature cannot work without.
 * `optional` = hardware that improves it but is not required.
 * Empty `needs` = phone app / cloud only; nothing new on the pendant.
 */
import type { HwCap } from "./hwCapabilities";

export type Priority = "P0" | "P1" | "P2" | "P3" | "CUT";

export type FeatureAssessment = {
  priority: Priority;
  why: string;
  needs: HwCap[];
  optional?: HwCap[];
  /** Priorities for sub-features, keyed by sub-feature id. */
  subs?: Record<string, Priority>;
};

export const PRIORITY_ORDER: Priority[] = ["P0", "P1", "P2", "P3", "CUT"];

export const PRIORITY_LABEL: Record<Priority, string> = {
  P0: "P0 · Must-have",
  P1: "P1 · Should-have",
  P2: "P2 · Nice-to-have",
  P3: "P3 · Exploratory",
  CUT: "Flagged · not needed",
};

export const FEATURE_PRIORITY: Record<string, FeatureAssessment> = {
  // ─── RECITE ───
  "RC-01": {
    priority: "P0",
    why: "Core of Recite: start bhajans by voice or button without a phone.",
    needs: ["mcu_ble", "mic", "speaker_amp", "storage"],
    optional: ["wake_word"],
    subs: { "RC-01a": "P1", "RC-01b": "P1" },
  },
  "RC-02": {
    priority: "P1",
    why: "Family sets language once; RC-09 curation covers launch content.",
    needs: [],
  },
  "RC-03": {
    priority: "P1",
    why: "Scheduled prayer anchors the day; builds on RC-01 + offline clock.",
    needs: ["speaker_amp", "haptic", "rtc", "storage"],
  },
  "RC-04": {
    priority: "P2",
    why: "Pleasant, but not the core devotional use case.",
    needs: ["speaker_amp", "storage"],
    optional: ["leds"],
  },
  "RC-05": {
    priority: "P0",
    why: "Basic control; elders must be able to make audio softer/louder.",
    needs: ["speaker_amp", "leds"],
    optional: ["mic"],
  },
  "RC-06": {
    priority: "P2",
    why: "Fine-grained seeking is rarely used with a single-button device.",
    needs: ["speaker_amp", "haptic"],
    optional: ["mic"],
  },
  "RC-07": {
    priority: "P0",
    why: "Bhajans must play when the phone is in another room. Sizes flash.",
    needs: ["mcu_ble", "storage", "speaker_amp"],
  },
  "RC-08": {
    priority: "P2",
    why: "Content-ops nicety; cloud only.",
    needs: [],
  },
  "RC-09": {
    priority: "P0",
    why: "This is how bhajans get onto the pendant — the content pipeline.",
    needs: ["mcu_ble", "storage"],
  },
  "RC-10": {
    priority: "P0",
    why: "Safety rule: SOS must always own the speaker over prayer audio.",
    needs: ["speaker_amp", "buzzer", "leds"],
  },
  "RC-11": {
    priority: "P2",
    why: "Polish on top of playback.",
    needs: ["speaker_amp", "leds", "rtc"],
  },
  "RC-12": {
    priority: "P2",
    why: "Interesting but needs reliable on-device VAD; validate demand first.",
    needs: ["mic", "speaker_amp"],
  },

  // ─── RESPOND ───
  "RS-01": {
    priority: "P0",
    why: "Core of Respond: speech is the only interface.",
    needs: ["mcu_ble", "mic", "speaker_amp"],
    optional: ["wake_word"],
  },
  "RS-02": {
    priority: "P1",
    why: "Makes replies feel personal; cloud-side only.",
    needs: [],
  },
  "RS-03": {
    priority: "P1",
    why: "Bridges Respond into Remind with consent.",
    needs: ["mic", "speaker_amp"],
    optional: ["sos_button"],
  },
  "RS-04": {
    priority: "P1",
    why: "Launch with press-to-talk on the button; wake word adds a DSP and power — decide after the power study.",
    needs: ["mic", "wake_word"],
    optional: ["imu"],
  },
  "RS-05": {
    priority: "P2",
    why: "Needs echo cancellation on a tiny speaker/mic pair; hard for little gain.",
    needs: ["mic", "speaker_amp"],
  },
  "RS-06": {
    priority: "P1",
    why: "Low-effort reassurance to family; high emotional value.",
    needs: ["mic", "speaker_amp"],
  },
  "RS-07": {
    priority: "P2",
    why: "Niche LLM flow; can come after Recall/Repository basics.",
    needs: ["mic", "speaker_amp"],
  },
  "RS-08": {
    priority: "P1",
    why: "Hearing loss is common in the target group.",
    needs: ["speaker_amp"],
    optional: ["haptic"],
  },
  "RS-09": {
    priority: "P2",
    why: "Overlaps RL-11 / PL-22 — fold into one ‘Quiet mode’.",
    needs: ["speaker_amp", "haptic"],
    optional: ["leds"],
  },
  "RS-10": {
    priority: "P1",
    why: "Something must answer (time, battery, SOS help) when offline.",
    needs: ["storage", "speaker_amp", "rtc"],
  },
  "RS-11": {
    priority: "P1",
    why: "Real Indian household speech is code-switched; cloud ASR choice.",
    needs: ["mic"],
  },
  "RS-12": {
    priority: "P2",
    why: "Onboarding aid; PL-25 covers day-zero.",
    needs: ["speaker_amp"],
  },
  "RS-13": {
    priority: "P3",
    why: "Hard to do well; risk of implied mood diagnosis.",
    needs: ["mic"],
  },
  "RS-14": {
    priority: "CUT",
    why: "The pendant is personal and bound by device_id (PL-23). Voice prints on elderly voices are unreliable and add biometric-data liability.",
    needs: ["mic"],
  },

  // ─── REMIND ───
  "RM-01": {
    priority: "P0",
    why: "Core of Remind: spoken medicine reminders.",
    needs: ["speaker_amp", "haptic", "rtc", "storage"],
    optional: ["buzzer"],
  },
  "RM-02": {
    priority: "P0",
    why: "Closes the loop: without ‘taken’ there is no adherence data.",
    needs: ["mic", "speaker_amp", "haptic"],
    optional: ["sos_button"],
  },
  "RM-03": {
    priority: "P0",
    why: "Missed critical doses must reach family — main value for guardians.",
    needs: ["mcu_ble", "buzzer", "haptic", "leds"],
  },
  "RM-04": {
    priority: "P1",
    why: "Useful routine nudge; same engine as RM-01.",
    needs: ["haptic", "speaker_amp"],
  },
  "RM-05": {
    priority: "P1",
    why: "Same engine as RM-01 plus calendar sync.",
    needs: ["speaker_amp", "haptic"],
  },
  "RM-06": {
    priority: "P0",
    why: "Reminders must fire without the phone; drives RTC + flash needs.",
    needs: ["rtc", "storage", "speaker_amp", "haptic"],
  },
  "RM-07": {
    priority: "P0",
    why: "Family app is how reminders are created at all.",
    needs: ["mcu_ble"],
  },
  "RM-08": {
    priority: "P1",
    why: "Nice bridge between Remind and Recite.",
    needs: ["speaker_amp"],
    optional: ["mic"],
  },
  "RM-09": {
    priority: "P2",
    why: "Self-report logging; low pendant cost, modest value.",
    needs: ["mic"],
  },
  "RM-10": {
    priority: "P1",
    why: "Silent confirmation in shared rooms; trivial on existing LEDs.",
    needs: ["leds"],
  },
  "RM-11": {
    priority: "P2",
    why: "Travel is occasional; cloud reschedule.",
    needs: ["rtc"],
  },
  "RM-12": {
    priority: "P1",
    why: "Prevents a known medication error at low cost.",
    needs: ["speaker_amp"],
  },
  "RM-13": {
    priority: "P2",
    why: "App-side inventory feature.",
    needs: [],
  },
  "RM-14": {
    priority: "P2",
    why: "A policy knob of RM-03 escalation — fold into it.",
    needs: [],
  },

  // ─── RESCUE ───
  "RX-01": {
    priority: "P0",
    why: "Manual SOS is the single most important pendant function.",
    needs: ["sos_button", "mcu_ble", "leds", "buzzer", "haptic"],
  },
  "RX-02": {
    priority: "P0",
    why: "Nearby people must notice distress even if the phone is silent.",
    needs: ["leds", "buzzer", "haptic"],
  },
  "RX-03": {
    priority: "P0",
    why: "An SOS nobody receives is useless; ordered escalation is the delivery.",
    needs: ["mcu_ble"],
  },
  "RX-04": {
    priority: "P0",
    why: "Silent falls are the core risk for elders living alone.",
    needs: ["imu", "speaker_amp", "sos_button", "leds"],
    optional: ["barometer", "mic"],
  },
  "RX-05": {
    priority: "P0",
    why: "Families need ‘where’. Phone location over BLE is enough for launch; onboard GNSS is a size/power trade-off.",
    needs: ["mcu_ble"],
    optional: ["gnss"],
  },
  "RX-06": {
    priority: "P0",
    why: "The wearer must feel that help is coming.",
    needs: ["leds", "speaker_amp", "haptic"],
  },
  "RX-07": {
    priority: "P0",
    why: "False alarms happen; cancel/resolve must be explicit and auditable.",
    needs: ["sos_button", "mcu_ble"],
  },
  "RX-08": {
    priority: "P1",
    why: "Practice builds confidence; needs drill/live isolation.",
    needs: ["leds", "buzzer", "speaker_amp"],
  },
  "RX-09": {
    priority: "P2",
    why: "High value for walks without a phone, but big size/power/certification cost.",
    needs: ["cellular"],
  },
  "RX-10": {
    priority: "P2",
    why: "Business/backend tier; pendant behaviour unchanged.",
    needs: [],
  },
  "RX-11": {
    priority: "P2",
    why: "Keep the barometer only if it measurably cuts RX-04 false positives in simulation.",
    needs: ["barometer"],
  },
  "RX-12": {
    priority: "P3",
    why: "Privacy-sensitive; requires a consent framework first.",
    needs: ["mic", "storage"],
  },
  "RX-13": {
    priority: "P0",
    why: "Part of correct escalation — prevents duplicate responders.",
    needs: [],
  },
  "RX-14": {
    priority: "P1",
    why: "Cuts drawer false alarms; IMU stillness may be enough without new HW.",
    needs: ["imu"],
    optional: ["wear_sensor"],
  },
  "RX-15": {
    priority: "P3",
    why: "Licensing + separate radio; PL-05 covers in-home locating.",
    needs: ["findmy"],
  },

  // ─── RECALL ───
  "RL-01": {
    priority: "P0",
    why: "Core of Recall: calm spoken start to the day.",
    needs: ["speaker_amp"],
  },
  "RL-02": {
    priority: "P1",
    why: "Natural extension of the morning briefing.",
    needs: ["speaker_amp"],
    optional: ["mic"],
  },
  "RL-03": {
    priority: "P2",
    why: "Content curation work; not a care need.",
    needs: ["speaker_amp"],
  },
  "RL-04": {
    priority: "P2",
    why: "Per-pillar locale is a settings detail.",
    needs: [],
  },
  "RL-05": {
    priority: "P1",
    why: "Catch up on missed family notes and reminders.",
    needs: ["speaker_amp"],
    optional: ["mic"],
  },
  "RL-06": {
    priority: "P2",
    why: "Family already sees adherence in the app.",
    needs: ["speaker_amp"],
  },
  "RL-07": {
    priority: "P1",
    why: "Distant guardians get signal without daily calls.",
    needs: [],
  },
  "RL-08": {
    priority: "CUT",
    why: "Soft clinic ETA duplicates the phone’s maps and would need onboard GNSS power for little value.",
    needs: ["gnss"],
  },
  "RL-09": {
    priority: "P2",
    why: "Warm social cue; easy once calendars exist.",
    needs: ["speaker_amp"],
    optional: ["mic"],
  },
  "RL-10": {
    priority: "CUT",
    why: "Weather comes from an API; a barometer ‘joints may hurt’ tip is not actionable and edges into health claims.",
    needs: ["barometer"],
  },
  "RL-11": {
    priority: "P1",
    why: "Notification policy that protects sleep; SOS always breaks through.",
    needs: [],
  },
  "RL-12": {
    priority: "P1",
    why: "Family voice notes are high-warmth and cheap to build.",
    needs: ["mcu_ble", "speaker_amp", "storage"],
  },

  // ─── REPOSITORY ───
  "RP-01": {
    priority: "P0",
    why: "Core of Repository: consented capture of a note or doctor’s advice.",
    needs: ["mic", "sos_button", "privacy_switch", "storage", "leds"],
  },
  "RP-02": {
    priority: "P1",
    why: "Makes captured doctor visits useful.",
    needs: ["speaker_amp"],
  },
  "RP-03": {
    priority: "P0",
    why: "Consent gate — required for DPDP-style compliance before saving anything.",
    needs: [],
  },
  "RP-04": {
    priority: "P1",
    why: "Signature Repository experience; after capture basics work.",
    needs: ["mic", "speaker_amp"],
  },
  "RP-05": {
    priority: "P2",
    why: "Useful for higher tiers; RP-01 covers ad-hoc notes.",
    needs: ["mic"],
  },
  "RP-06": {
    priority: "P2",
    why: "Clinician sharing needs access controls and audit first.",
    needs: [],
  },
  "RP-07": {
    priority: "P0",
    why: "Trust is the product. Product version should cut mic power, not just ask firmware.",
    needs: ["privacy_switch", "leds"],
  },
  "RP-08": {
    priority: "P1",
    why: "Data-minimisation policy; retention jobs + local wipe.",
    needs: ["storage"],
  },
  "RP-09": {
    priority: "P1",
    why: "Phone-only feature that feeds Remind well.",
    needs: [],
  },
  "RP-10": {
    priority: "CUT",
    why: "The pendant is not on the grandchild’s calls; recording them adds third-party consent burden. RP-04 covers storytelling.",
    needs: ["mic"],
  },
  "RP-11": {
    priority: "P1",
    why: "Capture must survive no-signal clinics.",
    needs: ["mic", "storage"],
  },
  "RP-12": {
    priority: "P2",
    why: "Needs a populated Repository before it is useful.",
    needs: ["mic", "speaker_amp"],
  },

  // ─── RIDDLE ───
  "RD-01": {
    priority: "P1",
    why: "Valuable movement routine; ship together with RD-07 safety rules.",
    needs: ["speaker_amp", "haptic"],
    optional: ["imu"],
  },
  "RD-02": {
    priority: "P0",
    why: "Core of Riddle: voice-only cognitive play, no extra hardware.",
    needs: ["mic", "speaker_amp"],
  },
  "RD-03": {
    priority: "P1",
    why: "Content rule for all Riddle sessions rather than a separate build.",
    needs: [],
  },
  "RD-04": {
    priority: "P1",
    why: "Private, screen-free calm tool on existing LEDs + speaker.",
    needs: ["leds", "speaker_amp"],
  },
  "RD-05": {
    priority: "P2",
    why: "Audio mixing polish on top of RD-01.",
    needs: ["speaker_amp"],
  },
  "RD-06": {
    priority: "P2",
    why: "Needs live session sync between app and pendant.",
    needs: ["mic", "speaker_amp"],
  },
  "RD-07": {
    priority: "P1",
    why: "Mandatory companion to RD-01 — do no harm during exercise.",
    needs: ["imu"],
  },
  "RD-08": {
    priority: "P2",
    why: "Small hook in the briefing.",
    needs: ["speaker_amp"],
  },
  "RD-09": {
    priority: "P1",
    why: "Accessibility for hard-of-hearing players.",
    needs: ["speaker_amp", "mic"],
  },
  "RD-10": {
    priority: "P3",
    why: "Gamification is optional for this audience.",
    needs: [],
  },

  // ─── PLATFORM ───
  "PL-01": {
    priority: "P0",
    why: "The whole device UX rests on one button.",
    needs: ["sos_button", "leds", "haptic"],
  },
  "PL-02": {
    priority: "P0",
    why: "Feedback that works when hearing or noise fails.",
    needs: ["haptic"],
  },
  "PL-03": {
    priority: "P0",
    why: "State must be readable at a glance by wearer and bystanders.",
    needs: ["leds"],
  },
  "PL-04": {
    priority: "CUT",
    why: "Duplicate of RP-07 (privacy latch). Keep one.",
    needs: ["privacy_switch", "leds"],
  },
  "PL-05": {
    priority: "P1",
    why: "Lost-under-cushion is common; cheap over BLE.",
    needs: ["mcu_ble", "leds", "haptic", "buzzer"],
  },
  "PL-06": {
    priority: "P0",
    why: "Every SOS, reminder and command depends on this link.",
    needs: ["mcu_ble"],
  },
  "PL-07": {
    priority: "P0",
    why: "Flaky links must not lose or duplicate SOS events.",
    needs: ["mcu_ble", "storage"],
  },
  "PL-08": {
    priority: "CUT",
    why: "Bench wiring practice, not a product feature — belongs in the hardware catalog.",
    needs: [],
  },
  "PL-09": {
    priority: "P1",
    why: "Daily charging must be easy for older hands; decide with industrial design.",
    needs: ["battery", "charging"],
  },
  "PL-10": {
    priority: "P0",
    why: "Guardians’ main view of the wearer’s day.",
    needs: ["mcu_ble"],
  },
  "PL-11": {
    priority: "P0",
    why: "Brand promise: Hindi/Tamil/English voices.",
    needs: ["speaker_amp"],
  },
  "PL-12": {
    priority: "P0",
    why: "A device that can summon help must not be hijacked by drive-by pairing.",
    needs: ["sos_button", "mcu_ble"],
  },
  "PL-13": {
    priority: "P0",
    why: "A dead pendant is a silent SOS failure. Battery + gauge are NOT in the V0 BOM — a gap.",
    needs: ["battery", "speaker_amp", "haptic"],
  },
  "PL-14": {
    priority: "CUT",
    why: "Bench I2C wiring detail, not a feature. Bus health checks live in firmware self-test.",
    needs: [],
  },
  "PL-15": {
    priority: "CUT",
    why: "Bench-only Nicla wiring detail; disappears on a pendant PCB.",
    needs: [],
  },
  "PL-16": {
    priority: "P2",
    why: "Commercial packaging; not needed to prove the device.",
    needs: [],
  },
  "PL-17": {
    priority: "P0",
    why: "Encrypted link + secure boot/flash encryption on the MCU.",
    needs: ["mcu_ble"],
  },
  "PL-18": {
    priority: "CUT",
    why: "Lab tooling (multimeter, logic analyser), not a product feature.",
    needs: [],
  },
  "PL-19": {
    priority: "CUT",
    why: "Developer tool — lives in the Device Simulator tab, not the product.",
    needs: [],
  },
  "PL-20": {
    priority: "P1",
    why: "Different ACK powers per role once circles grow.",
    needs: [],
  },
  "PL-21": {
    priority: "P2",
    why: "Wandering support; phone geofence first, consent-heavy.",
    needs: [],
    optional: ["gnss"],
  },
  "PL-22": {
    priority: "P2",
    why: "Overlaps RS-09 / RL-11 — merge into a single Quiet mode.",
    needs: ["leds", "haptic", "speaker_amp"],
  },
  "PL-23": {
    priority: "P1",
    why: "Couples are common; mostly cloud isolation by device_id.",
    needs: [],
  },
  "PL-24": {
    priority: "P1",
    why: "Useful for neighbours/responders; small build.",
    needs: ["speaker_amp"],
  },
  "PL-25": {
    priority: "P0",
    why: "Activation is where elder products fail.",
    needs: ["sos_button", "privacy_switch", "speaker_amp", "leds"],
  },
  "PL-26": {
    priority: "P1",
    why: "Family app design quality; no pendant impact.",
    needs: [],
  },
  "PL-27": {
    priority: "P1",
    why: "Graceful degradation; mostly falls out of the offline P0s.",
    needs: ["mcu_ble", "storage", "speaker_amp"],
    optional: ["cellular"],
  },
  "PL-28": {
    priority: "P0",
    why: "Policy, not a build item — but it bounds every claim we make.",
    needs: [],
  },

  // ─── M:N CARE GRAPH ───
  "MN-01": {
    priority: "P0",
    why: "Linking guardians to a wearer is required for SOS and reminders to reach anyone.",
    needs: [],
    subs: { "MN-01a": "P0", "MN-01b": "P0", "MN-01c": "P1", "MN-01d": "P2" },
  },
  "MN-02": {
    priority: "P1",
    why: "Per-edge routing refines RX-03 escalation.",
    needs: [],
    subs: { "MN-02a": "P1", "MN-02b": "P1", "MN-02c": "P2" },
  },
  "MN-03": {
    priority: "P0",
    why: "Wrong medicine for the wrong parent is catastrophic.",
    needs: [],
    subs: { "MN-03a": "P2", "MN-03b": "P2", "MN-03c": "P0" },
  },
  "MN-04": {
    priority: "P2",
    why: "Digest personalisation for large families.",
    needs: [],
    subs: { "MN-04a": "P2", "MN-04b": "P1" },
  },
  "MN-05": {
    priority: "P1",
    why: "Per-guardian consent scopes once Repository has content.",
    needs: [],
    subs: { "MN-05a": "P2", "MN-05b": "P1", "MN-05c": "P2" },
  },
  "MN-06": {
    priority: "P2",
    why: "Content-sharing convenience.",
    needs: ["storage"],
    subs: { "MN-06a": "P2", "MN-06b": "P2" },
  },
  "MN-07": {
    priority: "P2",
    why: "Extends RS-06 to many recipients.",
    needs: ["mic", "speaker_amp"],
    subs: { "MN-07a": "P2", "MN-07b": "P3" },
  },
  "MN-08": {
    priority: "P3",
    why: "Edge case of RD-06 co-play.",
    needs: [],
    subs: { "MN-08a": "P3" },
  },
  "MN-09": {
    priority: "P2",
    why: "Coverage handover; useful once circles are large.",
    needs: [],
    subs: { "MN-09a": "P2" },
  },
  "MN-10": {
    priority: "P2",
    why: "Billing model; not needed to prove the device.",
    needs: [],
    subs: { "MN-10a": "P2", "MN-10b": "P1" },
  },
};

/** Product feature backlog for Svaraa elder-care — mapped to pendant hardware capabilities. */
import { FEATURE_PRIORITY, PRIORITY_ORDER, type Priority } from "./featurePriority";
import type { HwCap } from "./hwCapabilities";

export type SvaraaPillar =
  | "Recite"
  | "Respond"
  | "Remind"
  | "Rescue"
  | "Recall"
  | "Repository"
  | "Riddle"
  | "Platform";

export type FeatureMaturity =
  | "v0_bench"
  | "product_path"
  | "needs_phone"
  | "needs_cloud"
  | "later_gated";

/** Team roadmap priority (from the feature/priority spreadsheet). */
export type TeamPriority = "P1" | "P2" | "P3";

/** Who the feature serves in a many-to-many care graph. */
export type CareActor =
  | "wearer"
  | "guardian"
  | "care_circle"
  | "both_ends";

export type FeatureSub = {
  id: string;
  name: string;
  summary: string;
  actors?: CareActor[];
  priority?: Priority;
};

type RawFeature = Omit<
  FeatureItem,
  "priority" | "priorityWhy" | "needs" | "optionalNeeds"
>;

export type FeatureItem = {
  id: string;
  /** Primary Svaraa this feature ships under (card grouping). */
  pillar: SvaraaPillar;
  /** Extra Svaraas this feature also touches (cross-links). */
  alsoSvaraas?: SvaraaPillar[];
  name: string;
  summary: string;
  elderWhy: string;
  how: string;
  maturity: FeatureMaturity;
  /** P0–P3 or CUT — engineering assessment, see featurePriority.ts. */
  priority: Priority;
  priorityWhy: string;
  /** Team roadmap priority (P1 Must · P2 Need · P3 Good to have) — Svaraa_Feature_Priority_Hardware.xlsx. */
  teamPriority: TeamPriority;
  /** Pendant hardware capabilities required (empty = phone/cloud only). */
  needs: HwCap[];
  /** Hardware that improves the feature but is not required. */
  optionalNeeds: HwCap[];
  /**
   * Custom PCB / Svaraa Pendant microcontroller + production parts mapping.
   * Sourced from Svaraa_Feature_Priority_Hardware.xlsx (see mcuEquivalents.ts).
   */
  mcuEquivalent?: string;
  /** Many-to-many: who acts / who receives. Defaults to wearer if omitted. */
  actors?: CareActor[];
  subFeatures?: FeatureSub[];
  tags?: string[];
};

export const ACTOR_LABEL: Record<CareActor, string> = {
  wearer: "Elder wearer",
  guardian: "Caretaker / guardian",
  care_circle: "Whole care circle",
  both_ends: "Wearer ↔ guardians (M:N)",
};

const SVARAA_SORT: SvaraaPillar[] = [
  "Recite",
  "Respond",
  "Remind",
  "Rescue",
  "Recall",
  "Repository",
  "Riddle",
  "Platform",
];

/** All Svaraas a feature is associated with (primary + also). */
export function featureSvaraas(f: FeatureItem): SvaraaPillar[] {
  const set = new Set<SvaraaPillar>([f.pillar, ...(f.alsoSvaraas ?? [])]);
  return SVARAA_SORT.filter((p) => set.has(p));
}

export function featureActors(f: FeatureItem): CareActor[] {
  return f.actors?.length ? f.actors : ["wearer"];
}

export const PILLAR_META: Record<
  SvaraaPillar,
  { num: string; tagline: string; color: string }
> = {
  Recite: {
    num: "01",
    tagline: "Prayer, recitation & ambient sound — guided by voice",
    color: "recite",
  },
  Respond: {
    num: "02",
    tagline: "Natural conversation that turns everyday asks into support",
    color: "respond",
  },
  Remind: {
    num: "03",
    tagline: "Medicine, water & routines — without another screen",
    color: "remind",
  },
  Rescue: {
    num: "04",
    tagline: "SOS that reaches the trusted circle of care",
    color: "rescue",
  },
  Recall: {
    num: "05",
    tagline: "Calm briefing, today’s plans & gentle follow-through",
    color: "recall",
  },
  Repository: {
    num: "06",
    tagline: "Stories & notes, organised with permission",
    color: "repository",
  },
  Riddle: {
    num: "07",
    tagline: "Gentle movement & cognitive play, at a comfortable pace",
    color: "riddle",
  },
  Platform: {
    num: "··",
    tagline: "Pendant UX, privacy, family app & hardware foundations",
    color: "platform",
  },
};

export const MATURITY_LABEL: Record<FeatureMaturity, string> = {
  v0_bench: "V0 Lab / Wokwi now",
  product_path: "Product path on this BOM",
  needs_phone: "Needs paired phone / BLE",
  needs_cloud: "Needs cloud + family app",
  later_gated: "Later / gated HW",
};

/** Short badge copy — avoids clipped maturity chips in the card grid. */
export const MATURITY_BADGE: Record<FeatureMaturity, string> = {
  v0_bench: "V0 Lab",
  product_path: "Product path",
  needs_phone: "Needs phone / BLE",
  needs_cloud: "Needs cloud + app",
  later_gated: "Later / gated",
};

export const TEAM_PRIORITY_LABEL: Record<TeamPriority, string> = {
  P1: "P1 · Must have",
  P2: "P2 · Need to have",
  P3: "P3 · Good to have",
};

export const TEAM_PRIORITY_BADGE: Record<TeamPriority, string> = {
  P1: "Team P1",
  P2: "Team P2",
  P3: "Team P3",
};

export const TEAM_PRIORITY_ORDER: TeamPriority[] = ["P1", "P2", "P3"];

/** Sort key: assessment priority (P0→CUT), then team priority (P1→P3), then id. */
export function compareFeaturePriority(a: FeatureItem, b: FeatureItem): number {
  const pa = PRIORITY_ORDER.indexOf(a.priority);
  const pb = PRIORITY_ORDER.indexOf(b.priority);
  if (pa !== pb) return pa - pb;
  const ta = TEAM_PRIORITY_ORDER.indexOf(a.teamPriority);
  const tb = TEAM_PRIORITY_ORDER.indexOf(b.teamPriority);
  if (ta !== tb) return ta - tb;
  return a.id.localeCompare(b.id);
}

function actors(...a: CareActor[]): CareActor[] {
  return a;
}

const RAW_FEATURES: RawFeature[] = [
  // ─── RECITE ─────────────────────────────────────────────
  {
    id: "RC-01",
    pillar: "Recite",
    name: "Voice-triggered morning prayer",
    summary:
      "Wearer says a wake phrase or short command; pendant plays the preferred prayer playlist.",
    elderWhy: "Dawn ritual without finding a phone or remembering an app path.",
    how: "INMP441 capture → BLE/phone ASR or on-device keyword → MAX98357 playback of cached audio.",
    maturity: "needs_phone",
    teamPriority: "P1",
    actors: actors("wearer"),
    subFeatures: [
      {
        id: "RC-01a",
        name: "Guardian-curated default playlist",
        summary: "Any linked guardian can propose the default; wearer or primary guardian confirms.",
        actors: ["guardian", "wearer"],
      },
      {
        id: "RC-01b",
        name: "Per-wearer playlist isolation",
        summary: "In M:N homes, Amma’s Recite pack never leaks onto Appa’s pendant.",
        actors: ["both_ends"],
      },
    ],
    tags: ["voice", "audio", "offline-cache", "m2m"],
  },
  {
    id: "RC-02",
    pillar: "Recite",
    name: "Language & tradition preferences",
    summary:
      "Hindi, Tamil, English (and more) prayer packs selected by family once; wearer never configures.",
    elderWhy: "Familiar language and cadence reduce friction and anxiety.",
    how: "Preferences stored on phone/cloud; pendant only receives playlist IDs + cached clips.",
    maturity: "needs_cloud",
    teamPriority: "P1",
    actors: actors("wearer"),
    tags: ["i18n"],
  },
  {
    id: "RC-03",
    pillar: "Recite",
    name: "Daily listening routine",
    summary:
      "Scheduled soft start of prayer/ambient at set times with optional haptic nudge.",
    elderWhy: "Anchors the day when memory for clocks is unreliable.",
    how: "Phone schedules offline reminder; buzzer/haptic + speaker at fire time.",
    maturity: "needs_phone",
    teamPriority: "P2",
    actors: actors("wearer"),
    tags: ["schedule"],
  },
  {
    id: "RC-04",
    pillar: "Recite",
    name: "Ambient calm beds",
    summary:
      "Rain, tanpura drone, soft instrumentals — looped at low volume for restlessness.",
    elderWhy: "Non-verbal comfort for evenings and hospital waiting.",
    how: "Cached loops on phone; pendant plays via I2S amp; px0 soft warm status.",
    maturity: "needs_phone",
    teamPriority: "P3",
    actors: actors("wearer"),
    tags: ["audio"],
  },
  {
    id: "RC-05",
    pillar: "Recite",
    name: "Pendant volume by voice or family",
    summary:
      "Wearer says ‘softer’ / ‘louder’; family can cap max volume remotely.",
    elderWhy: "Avoids startling elders with sudden loud playback.",
    how: "Command over BLE; amp gain table; status LED confirms change.",
    maturity: "needs_phone",
    teamPriority: "P2",
    actors: actors("wearer"),
  },
  {
    id: "RC-06",
    pillar: "Recite",
    name: "Skip / replay 15 seconds",
    summary: "Voice or single-tap gestures skip or rewind within a track.",
    elderWhy: "Missed a line of mantra without restarting the whole track.",
    how: "Phone seeks in stream; pendant confirms with short haptic.",
    maturity: "needs_phone",
    teamPriority: "P3",
    actors: actors("wearer"),
  },
  {
    id: "RC-07",
    pillar: "Recite",
    name: "Offline prayer pack",
    summary:
      "Last N hours of selected prayers cached so Recite works when the phone is in another room.",
    elderWhy: "Ritual must not depend on Wi-Fi quality at 5 a.m.",
    how: "BLE push of audio blobs when docked/charging; local playlist on phone or future SPI flash.",
    maturity: "product_path",
    teamPriority: "P1",
    actors: actors("wearer"),
    tags: ["offline"],
  },
  {
    id: "RC-08",
    pillar: "Recite",
    name: "Festival & tithi packs",
    summary:
      "Seasonal content (Diwali, Navaratri, Ramadan, Christmas) auto-surfaced by calendar.",
    elderWhy: "Keeps cultural rhythm without family having to queue tracks daily.",
    how: "Cloud calendar → phone packs → Recite playlist swap.",
    maturity: "needs_cloud",
    teamPriority: "P3",
    actors: actors("wearer"),
  },
  {
    id: "RC-09",
    pillar: "Recite",
    name: "Family-curated playlist",
    summary:
      "Adult children upload Amma’s favourite bhajan once; pendant only plays that set.",
    elderWhy: "Trust: no algorithm surprise, only known voices and songs.",
    how: "Family app upload + review; device receives signed playlist.",
    maturity: "needs_cloud",
    teamPriority: "P2",
    actors: actors("wearer"),
  },
  {
    id: "RC-10",
    pillar: "Recite",
    alsoSvaraas: ["Rescue"],
    name: "Recite-while-SOS mute hierarchy",
    summary:
      "SOS always overrides prayer audio; prayer resumes only after resolve.",
    elderWhy: "Safety must never compete with devotion for the speaker.",
    how: "Firmware audio mux: alarm path owns amp; Recite paused in Pending+.",
    maturity: "v0_bench",
    teamPriority: "P1",
    actors: actors("wearer"),
    tags: ["safety"],
  },
  {
    id: "RC-11",
    pillar: "Recite",
    name: "Bedtime wind-down fade",
    summary: "Gradual volume fade and warmer pixel hue before sleep.",
    elderWhy: "Signals night without a screen clock.",
    how: "Timed fade curve on amp + px bank.",
    maturity: "product_path",
    teamPriority: "P3",
    actors: actors("wearer"),
  },
  {
    id: "RC-12",
    pillar: "Recite",
    name: "Companion chant mode",
    summary:
      "Pendant plays a line, pauses for wearer to recite along, then continues.",
    elderWhy: "Active participation for cognition and devotion.",
    how: "VAD on mic to detect pause end; playback resume.",
    maturity: "needs_phone",
    teamPriority: "P3",
    actors: actors("wearer"),
  },

  // ─── RESPOND ────────────────────────────────────────────
  {
    id: "RS-01",
    pillar: "Respond",
    name: "Natural voice conversation",
    summary:
      "Ask for weather, a story, or ‘call beta’ in conversational speech.",
    elderWhy: "No menus — speech is the interface.",
    how: "I2S mic → phone ASR/LLM → TTS → amp; Nicla wake optional.",
    maturity: "needs_phone",
    teamPriority: "P1",
    actors: actors("wearer", "guardian"),
    tags: ["voice", "llm"],
  },
  {
    id: "RS-02",
    pillar: "Respond",
    name: "Context-aware replies",
    summary:
      "Knows name, language, recent reminders, and open SOS state when answering.",
    elderWhy: "Avoids cold, generic chatbot tone that elders abandon.",
    how: "Phone/cloud session context; pendant streams short turns only.",
    maturity: "needs_cloud",
    teamPriority: "P1",
    actors: actors("wearer", "guardian"),
  },
  {
    id: "RS-03",
    pillar: "Respond",
    name: "Proposed actions with confirm",
    summary:
      "‘Shall I remind you at 8 for BP medicine?’ — wearer says yes/no.",
    elderWhy: "Agency: Svaraa suggests, never silently schedules critical care.",
    how: "LLM proposes; local confirm via voice or button; then Remind create.",
    maturity: "needs_cloud",
    teamPriority: "P1",
    actors: actors("wearer", "guardian"),
  },
  {
    id: "RS-04",
    pillar: "Respond",
    name: "Wake-word / motion-assisted listen",
    summary:
      "Nicla Voice + NDP-class wake so Nano isn’t always streaming ambient audio.",
    elderWhy: "Privacy and battery while remaining responsive.",
    how: "Nicla private I2C wake event → Nano opens conversational mic window.",
    maturity: "product_path",
    teamPriority: "P2",
    actors: actors("wearer", "guardian"),
    tags: ["privacy", "wake"],
  },
  {
    id: "RS-05",
    pillar: "Respond",
    name: "Barge-in",
    summary: "Wearer can interrupt TTS mid-sentence with a new ask.",
    elderWhy: "Natural dialogue; elders don’t wait politely for robots.",
    how: "Full-duplex-ish: mic VAD cancels playback path.",
    maturity: "needs_phone",
    teamPriority: "P2",
    actors: actors("wearer", "guardian"),
  },
  {
    id: "RS-06",
    pillar: "Respond",
    alsoSvaraas: ["Rescue", "Platform"],
    name: "Care-circle handoff phrases",
    summary:
      "‘Tell my daughter I’m fine’ drafts a family-app message for confirmation.",
    elderWhy: "Reduces ‘I’m bothering them’ friction for simple check-ins.",
    how: "Intent → family notification draft → wearer confirm.",
    maturity: "needs_cloud",
    teamPriority: "P2",
    actors: actors("wearer", "guardian"),
  },
  {
    id: "RS-07",
    pillar: "Respond",
    name: "Doctor-visit prep Q&A",
    summary:
      "Night before appointment: practice questions and symptom summary aloud.",
    elderWhy: "Anxiety drops when they’ve rehearsed what to say.",
    how: "Recall pulls appointment; Respond coaches; Repository can save notes.",
    maturity: "needs_cloud",
    teamPriority: "P3",
    actors: actors("wearer", "guardian"),
  },
  {
    id: "RS-08",
    pillar: "Respond",
    name: "Low-hearing speech mode",
    summary: "Slower TTS, higher clarity EQ, optional haptic word boundaries.",
    elderWhy: "Hearing loss is common; speed is a accessibility feature.",
    how: "TTS profile + amp EQ; haptic ticks optional.",
    maturity: "needs_phone",
    teamPriority: "P1",
    actors: actors("wearer", "guardian"),
    tags: ["a11y"],
  },
  {
    id: "RS-09",
    pillar: "Respond",
    name: "Quiet-hours whisper",
    summary:
      "After bedtime, responses are shorter, quieter, and haptic-first.",
    elderWhy: "Doesn’t wake a spouse or night ward.",
    how: "Schedule gate on Respond volume + length policy.",
    maturity: "product_path",
    teamPriority: "P2",
    actors: actors("wearer", "guardian"),
  },
  {
    id: "RS-10",
    pillar: "Respond",
    name: "Offline canned replies",
    summary:
      "When phone unreachable: local phrases for time, battery, ‘call family via SOS’. ",
    elderWhy: "Something useful still answers when cloud is gone.",
    how: "On-device intent table + canned TTS clips.",
    maturity: "product_path",
    teamPriority: "P2",
    actors: actors("wearer", "guardian"),
    tags: ["offline"],
  },
  {
    id: "RS-11",
    pillar: "Respond",
    name: "Multilingual code-switch",
    summary: "Mix Hindi/English/Tamil in one utterance; reply in preferred mix.",
    elderWhy: "Real family speech is code-switched — product must match.",
    how: "ASR multilingual model; language preference bias.",
    maturity: "needs_cloud",
    teamPriority: "P1",
    actors: actors("wearer", "guardian"),
    tags: ["i18n"],
  },
  {
    id: "RS-12",
    pillar: "Respond",
    name: "‘What can you do?’ guided tour",
    summary: "Spoken catalogue of the 7 Svaraas at a gentle pace.",
    elderWhy: "Onboarding without a manual.",
    how: "Scripted Respond flow with examples that launch other pillars.",
    maturity: "needs_phone",
    teamPriority: "P2",
    actors: actors("wearer", "guardian"),
  },
  {
    id: "RS-13",
    pillar: "Respond",
    name: "Emotion-aware tone (non-clinical)",
    summary:
      "Detect frustration/confusion cues and slow down; never diagnose mood disorders.",
    elderWhy: "Warmth without medical overclaim.",
    how: "Prosody features on phone; response policy — not a clinical label.",
    maturity: "needs_cloud",
    teamPriority: "P3",
    actors: actors("wearer", "guardian"),
    tags: ["ethics"],
  },
  {
    id: "RS-14",
    pillar: "Respond",
    name: "Speaker-only household mode",
    summary:
      "When multiple elders share a home, Respond binds to enrolled voice prints.",
    elderWhy: "Wrong person’s meds reminder is dangerous.",
    how: "Voice enrollment on phone; reject unknown speakers for care actions.",
    maturity: "needs_cloud",
    teamPriority: "P2",
    actors: actors("wearer", "guardian"),
    tags: ["safety"],
  },

  // ─── REMIND ─────────────────────────────────────────────
  {
    id: "RM-01",
    pillar: "Remind",
    name: "Spoken medicine reminders",
    summary:
      "At dose time: name, strength, and instruction spoken on the pendant.",
    elderWhy: "Pill boxes alone don’t speak when attention drifts.",
    how: "Scheduler on phone; offline fire via BLE/local clock; amp + haptic.",
    maturity: "needs_phone",
    teamPriority: "P1",
    actors: actors("both_ends"),
    tags: ["meds"],
  },
  {
    id: "RM-02",
    pillar: "Remind",
    name: "Taken / snooze / skip by voice",
    summary: "‘Taken’, ‘remind in 10’, or ‘skip today’ with confirmation tone.",
    elderWhy: "Closes the loop without opening an app.",
    how: "Short ASR window after prompt; logs to family app.",
    maturity: "needs_phone",
    teamPriority: "P1",
    actors: actors("both_ends"),
    tags: ["meds"],
  },
  {
    id: "RM-03",
    pillar: "Remind",
    name: "Important reminder follow-up",
    summary:
      "If no ack, escalate: louder prompt → family nudge → optional care note.",
    elderWhy: "Critical doses can’t be a single soft chime.",
    how: "Escalation policy engine; never auto-SOS for missed pill alone.",
    maturity: "needs_cloud",
    teamPriority: "P1",
    actors: actors("both_ends"),
    tags: ["meds", "safety"],
  },
  {
    id: "RM-04",
    pillar: "Remind",
    name: "Water & meal hydration nudges",
    summary: "Gentle ‘have some water’ prompts spaced through the day.",
    elderWhy: "Dehydration is common and under-noticed.",
    how: "Soft haptic + short spoken line; family can tune frequency.",
    maturity: "needs_phone",
    teamPriority: "P3",
    actors: actors("both_ends"),
  },
  {
    id: "RM-05",
    pillar: "Remind",
    name: "Appointment reminders",
    summary: "Day-before and hour-before spoken prep for clinic visits.",
    elderWhy: "Missed appointments cascade into health risk and family stress.",
    how: "Calendar sync → Remind instances with travel buffer.",
    maturity: "needs_cloud",
    teamPriority: "P2",
    actors: actors("both_ends"),
  },
  {
    id: "RM-06",
    pillar: "Remind",
    name: "Offline reminder engine",
    summary:
      "Reminders continue when phone is out of BLE range (cached schedule).",
    elderWhy: "Core promise on svaraa.ai — works without another screen.",
    how: "Push next 24–72h schedule to device RTC; local fire + deferred sync.",
    maturity: "product_path",
    teamPriority: "P1",
    actors: actors("both_ends"),
    tags: ["offline"],
  },
  {
    id: "RM-07",
    pillar: "Remind",
    name: "Caregiver-authored custom reminders",
    summary: "Family creates ‘call the bank’, ‘water plants’, ‘physiotherapy’.",
    elderWhy: "Life isn’t only pills — routines keep independence.",
    how: "Family app CRUD; device receives signed reminder objects.",
    maturity: "needs_cloud",
    teamPriority: "P2",
    actors: actors("both_ends"),
  },
  {
    id: "RM-08",
    pillar: "Remind",
    alsoSvaraas: ["Recite"],
    name: "Prayer-time reminders (linked to Recite)",
    summary: "At namaz/puja time, offer Recite start with one-word confirm.",
    elderWhy: "Devotion and routine reinforce each other.",
    how: "Remind fires → optional Recite launch.",
    maturity: "needs_phone",
    teamPriority: "P3",
    actors: actors("both_ends"),
  },
  {
    id: "RM-09",
    pillar: "Remind",
    name: "BP / sugar log prompt (non-device)",
    summary:
      "Ask wearer to speak today’s reading; store as self-report — not a medical sensor claim.",
    elderWhy: "Encourages logging without buying a clinical meter into the pendant.",
    how: "Voice capture → structured note in Repository; family sees trend.",
    maturity: "needs_cloud",
    teamPriority: "P3",
    actors: actors("both_ends"),
    tags: ["ethics", "non-clinical"],
  },
  {
    id: "RM-10",
    pillar: "Remind",
    name: "Quiet confirm LED",
    summary: "Green flicker when a reminder is acknowledged — no sound needed.",
    elderWhy: "Works in temples, libraries, shared rooms.",
    how: "px bank short green pulse on ack.",
    maturity: "v0_bench",
    teamPriority: "P2",
    actors: actors("both_ends"),
  },
  {
    id: "RM-11",
    pillar: "Remind",
    name: "Timezone & travel mode",
    summary: "Family flips travel mode; reminders shift with destination TZ.",
    elderWhy: "Pilgrimage and visiting kids abroad break fixed clocks.",
    how: "Cloud TZ update; device reschedules local queue.",
    maturity: "needs_cloud",
    teamPriority: "P3",
    actors: actors("both_ends"),
  },
  {
    id: "RM-12",
    pillar: "Remind",
    name: "Duplicate-dose guard",
    summary:
      "If ‘taken’ logged twice in window, warn gently instead of silent accept.",
    elderWhy: "Double dosing is a top medication error.",
    how: "Local + cloud dose window policy.",
    maturity: "needs_cloud",
    teamPriority: "P1",
    actors: actors("both_ends"),
    tags: ["meds", "safety"],
  },
  {
    id: "RM-13",
    pillar: "Remind",
    name: "Refill / pharmacy nudge",
    summary: "When days-of-supply runs low, remind wearer and ping family.",
    elderWhy: "Running out mid-week is a common failure mode.",
    how: "Inventory field on med object; Remind + family notification.",
    maturity: "needs_cloud",
    teamPriority: "P2",
    actors: actors("both_ends"),
    tags: ["meds"],
  },
  {
    id: "RM-14",
    pillar: "Remind",
    name: "Snooze budget",
    summary: "Limit consecutive snoozes; then require voice confirm or family note.",
    elderWhy: "Endless snooze ≈ missed care.",
    how: "Policy counter on reminder instance.",
    maturity: "needs_cloud",
    teamPriority: "P2",
    actors: actors("both_ends"),
  },

  // ─── RESCUE ─────────────────────────────────────────────
  {
    id: "RX-01",
    pillar: "Rescue",
    name: "Hold-for-SOS (gold button)",
    summary:
      "Hold S1 ≥2 s to enter SOS; held-at-boot must release before arming.",
    elderWhy: "One intentional gesture — no app gymnastics in crisis.",
    how: "Debounce ~20 ms; qualify; phase machine Pending → server → ACK.",
    maturity: "v0_bench",
    teamPriority: "P1",
    actors: actors("care_circle", "wearer"),
    tags: ["sos", "safety"],
  },
  {
    id: "RX-02",
    pillar: "Rescue",
    name: "All-red SOS face + local alarm",
    summary:
      "During alarm, all five logical pixels solid red with independent buzzer/haptic.",
    elderWhy: "Nearby people see/hear distress even if phone is silent.",
    how: "Firmware SOS palette; buzzer path survives assistant failure.",
    maturity: "v0_bench",
    teamPriority: "P1",
    actors: actors("care_circle", "wearer"),
    tags: ["sos"],
  },
  {
    id: "RX-03",
    pillar: "Rescue",
    alsoSvaraas: ["Platform"],
    name: "Care-circle escalation",
    summary:
      "Alert contacts in turn until someone responds ‘I’m on it’.",
    elderWhy: "Nobody is left hoping a single busy child saw one push.",
    how: "Cloud incident + ordered contact graph; ACK is human not ATT.",
    maturity: "needs_cloud",
    teamPriority: "P1",
    actors: actors("care_circle", "wearer"),
    tags: ["sos", "family"],
  },
  {
    id: "RX-04",
    pillar: "Rescue",
    name: "Fall check-in & countdown",
    summary:
      "Motion anomaly → spoken ‘Are you OK?’ with cancel window before SOS.",
    elderWhy: "Reduces false alarms while catching silent falls.",
    how: "Nicla IMU heuristics → prealert amber → escalate or cancel.",
    maturity: "product_path",
    teamPriority: "P1",
    actors: actors("care_circle", "wearer"),
    tags: ["fall", "sos"],
  },
  {
    id: "RX-05",
    pillar: "Rescue",
    name: "SOS location enrichment",
    summary:
      "Attach GNSS fix when available; never block SOS waiting for a fix.",
    elderWhy: "Families need ‘where’ but delay kills.",
    how: "MAX-M10S best-effort; payload location.source may be none.",
    maturity: "product_path",
    teamPriority: "P2",
    actors: actors("care_circle", "wearer"),
    tags: ["gnss", "sos"],
  },
  {
    id: "RX-06",
    pillar: "Rescue",
    name: "Contact acknowledgement UX",
    summary:
      "Pendant goes all-green on HumanAck; spoken ‘Help is coming’.",
    elderWhy: "Wearer needs felt proof that someone knows.",
    how: "authenticated_return → pixel/buzzer state machine.",
    maturity: "needs_phone",
    teamPriority: "P1",
    actors: actors("care_circle", "wearer"),
    tags: ["sos"],
  },
  {
    id: "RX-07",
    pillar: "Rescue",
    name: "Cancel / resolve with authority",
    summary:
      "False alarm cancel never deletes a delivered incident; resolve is explicit.",
    elderWhy: "Auditability for families and future care teams.",
    how: "BLE/cloud incident APIs per integration guide.",
    maturity: "needs_cloud",
    teamPriority: "P1",
    actors: actors("care_circle", "wearer"),
    tags: ["sos"],
  },
  {
    id: "RX-08",
    pillar: "Rescue",
    name: "Drill / practice SOS",
    summary: "Family-initiated drill mode with clear ‘this is practice’ audio.",
    elderWhy: "Muscle memory without terrifying neighbours.",
    how: "drill_id in DeviceEvent; distinct pixel pattern.",
    maturity: "needs_cloud",
    teamPriority: "P2",
    actors: actors("care_circle", "wearer"),
  },
  {
    id: "RX-09",
    pillar: "Rescue",
    name: "Cellular data-SOS (later)",
    summary:
      "nRF9151 path for SOS when phone BLE is unavailable — no voice-call promise.",
    elderWhy: "Walks without the phone still need a lifeline.",
    how: "UART/power-qualified modem; data incident uplink + SIM.",
    maturity: "later_gated",
    teamPriority: "P3",
    actors: actors("care_circle", "wearer"),
    tags: ["cellular", "sos"],
  },
  {
    id: "RX-10",
    pillar: "Rescue",
    name: "Live care team tier (Diamond)",
    summary:
      "24/7 human response layer on top of family circle for subscribed plans.",
    elderWhy: "When family is unreachable across time zones.",
    how: "Cloud routing policy; pendant UX identical — backend differs.",
    maturity: "needs_cloud",
    teamPriority: "P3",
    actors: actors("care_circle", "wearer"),
    tags: ["family"],
  },
  {
    id: "RX-11",
    pillar: "Rescue",
    name: "Barometric floor-change hint",
    summary:
      "BMP390 trend as weak signal for stairs/elevator context around falls.",
    elderWhy: "Extra context for caregivers reviewing an incident.",
    how: "Pressure samples attached to incident extras — not a fall detector alone.",
    maturity: "product_path",
    teamPriority: "P3",
    actors: actors("care_circle", "wearer"),
    tags: ["sensors"],
  },
  {
    id: "RX-12",
    pillar: "Rescue",
    name: "SOS audio dump (opt-in)",
    summary:
      "Short post-trigger ambient buffer for caregivers — only with prior consent.",
    elderWhy: "Helps understand ‘I fell in the bathroom’ vs false press.",
    how: "Ring buffer on phone; consent flag; encrypted upload.",
    maturity: "needs_cloud",
    teamPriority: "P3",
    actors: actors("care_circle", "wearer"),
    tags: ["privacy", "ethics"],
  },
  {
    id: "RX-13",
    pillar: "Rescue",
    name: "Multi-contact ack race",
    summary: "First valid ACK wins; others see ‘already handled by…’.",
    elderWhy: "Stops duplicate ambulance calls and family confusion.",
    how: "Incident revision + ack authority rules.",
    maturity: "needs_cloud",
    teamPriority: "P1",
    actors: actors("care_circle", "wearer"),
  },
  {
    id: "RX-14",
    pillar: "Rescue",
    name: "Wear-detection gated SOS (V1)",
    summary: "Don’t escalate fall logic if pendant isn’t worn (gated PCB).",
    elderWhy: "Drawer false alarms destroy trust.",
    how: "Supervisor / wear sensor on manufacturer PCB.",
    maturity: "later_gated",
    teamPriority: "P3",
    actors: actors("care_circle", "wearer"),
  },
  {
    id: "RX-15",
    pillar: "Rescue",
    name: "Find My–class locating (later)",
    summary:
      "Licensed accessory path on nRF52840 — purchase ≠ certification.",
    elderWhy: "Lost pendant under a cushion is a real failure mode.",
    how: "Independent DK bring-up; legal Find My program separately.",
    maturity: "later_gated",
    teamPriority: "P3",
    actors: actors("care_circle", "wearer"),
    tags: ["find-my"],
  },

  // ─── RECALL ─────────────────────────────────────────────
  {
    id: "RL-01",
    pillar: "Recall",
    name: "Voice-led morning briefing",
    summary:
      "Weather, first reminder, and one family note — spoken, calm, short.",
    elderWhy: "Orients the day without a news crawl of anxiety.",
    how: "Cloud assemble → TTS → pendant; calm-mode length caps.",
    maturity: "needs_cloud",
    teamPriority: "P1",
    actors: actors("both_ends"),
  },
  {
    id: "RL-02",
    pillar: "Recall",
    name: "Today’s plan at a glance (spoken)",
    summary: "‘You have physiotherapy at 4 and a call with Anu at 7.’",
    elderWhy: "Working memory support without a calendar UI.",
    how: "Calendar + Remind merge; spoken list with confirm.",
    maturity: "needs_cloud",
    teamPriority: "P1",
    actors: actors("both_ends"),
  },
  {
    id: "RL-03",
    pillar: "Recall",
    name: "Calm news / no doomscroll",
    summary:
      "Curated positive/local brief; family can block topics (crime, markets).",
    elderWhy: "Doomscrolling harms older adults with anxiety.",
    how: "Editorial filter + preference; TTS only.",
    maturity: "needs_cloud",
    teamPriority: "P3",
    actors: actors("both_ends"),
    tags: ["ethics"],
  },
  {
    id: "RL-04",
    pillar: "Recall",
    name: "Language preference for briefing",
    summary: "Briefing language independent of Recite language if needed.",
    elderWhy: "Prayer in Sanskrit/Tamil; news in Hindi — common pattern.",
    how: "Per-pillar locale settings.",
    maturity: "needs_cloud",
    teamPriority: "P1",
    actors: actors("both_ends"),
    tags: ["i18n"],
  },
  {
    id: "RL-05",
    pillar: "Recall",
    name: "‘What did I miss?’ catch-up",
    summary: "After a nap or outing, replay unread family notes and reminders.",
    elderWhy: "Reduces FOMO and missed care instructions.",
    how: "Unread queue on phone; spoken digest.",
    maturity: "needs_cloud",
    teamPriority: "P2",
    actors: actors("both_ends"),
  },
  {
    id: "RL-06",
    pillar: "Recall",
    name: "Medication day summary",
    summary: "Evening: taken / missed / snoozed spoken summary for the wearer.",
    elderWhy: "Self-awareness before family weekly report.",
    how: "Aggregate Remind logs → TTS.",
    maturity: "needs_cloud",
    teamPriority: "P2",
    actors: actors("both_ends"),
    tags: ["meds"],
  },
  {
    id: "RL-07",
    pillar: "Recall",
    name: "Weekly wellbeing summary (family)",
    summary:
      "Gold-tier style digest: reminders adherence, SOS drills, mood notes — not vitals claims.",
    elderWhy: "Distant kids get signal without interrogating Amma daily.",
    how: "Cloud analytics → family app; optional spoken teaser on pendant.",
    maturity: "needs_cloud",
    teamPriority: "P2",
    actors: actors("both_ends"),
    tags: ["family"],
  },
  {
    id: "RL-08",
    pillar: "Recall",
    name: "Location of next appointment (opt-in)",
    summary: "If GNSS warm, ‘clinic is about X minutes by usual route’ — soft ETA.",
    elderWhy: "Travel anxiety before visits.",
    how: "GNSS + maps on phone; spoken ETA only with consent.",
    maturity: "needs_phone",
    teamPriority: "P3",
    actors: actors("both_ends"),
    tags: ["gnss"],
  },
  {
    id: "RL-09",
    pillar: "Recall",
    name: "Festival & family anniversary cues",
    summary: "‘Today is Priya’s birthday — shall I call?’",
    elderWhy: "Preserves social bonds that loneliness erodes.",
    how: "Family calendar events → Recall prompt → Respond dial intent.",
    maturity: "needs_cloud",
    teamPriority: "P3",
    actors: actors("both_ends"),
  },
  {
    id: "RL-10",
    pillar: "Recall",
    name: "Pressure / weather comfort tip",
    summary:
      "Local weather + optional barometer trend as ‘joints may feel the weather’ — non-diagnostic.",
    elderWhy: "Validates felt experience without medicalising.",
    how: "BMP390 + weather API → careful copy.",
    maturity: "needs_cloud",
    teamPriority: "P3",
    actors: actors("both_ends"),
    tags: ["non-clinical"],
  },
  {
    id: "RL-11",
    pillar: "Recall",
    name: "Quiet hours digest",
    summary: "Hold non-urgent Recall until morning; urgent Rescue always breaks through.",
    elderWhy: "Sleep is care.",
    how: "Priority lanes in notification policy.",
    maturity: "needs_cloud",
    teamPriority: "P1",
    actors: actors("both_ends"),
  },
  {
    id: "RL-12",
    pillar: "Recall",
    alsoSvaraas: ["Respond", "Platform"],
    name: "Caregiver message drop",
    summary: "Family leaves a 20-second voice note; pendant plays at next idle.",
    elderWhy: "Warmth that isn’t a phone call demand.",
    how: "Family app upload → BLE audio → amp.",
    maturity: "needs_phone",
    teamPriority: "P2",
    actors: actors("both_ends"),
    tags: ["family"],
  },

  // ─── REPOSITORY ─────────────────────────────────────────
  {
    id: "RP-01",
    pillar: "Repository",
    alsoSvaraas: ["Platform"],
    name: "One-press capture with consent",
    summary:
      "Press to capture a thought, symptom, or doctor’s advice — asks consent first.",
    elderWhy: "Memory support without always-on recording.",
    how: "Privacy latch + explicit consent prompt; mic window; encrypt upload.",
    maturity: "needs_phone",
    teamPriority: "P1",
    actors: actors("both_ends"),
    tags: ["privacy"],
  },
  {
    id: "RP-02",
    pillar: "Repository",
    name: "Session summaries & takeaways",
    summary: "After a doctor visit recording, get spoken bullet takeaways.",
    elderWhy: "Elders leave clinics unsure what was said.",
    how: "ASR + summariser; wearer reviews before save.",
    maturity: "needs_cloud",
    teamPriority: "P2",
    actors: actors("both_ends"),
  },
  {
    id: "RP-03",
    pillar: "Repository",
    name: "Review before saving",
    summary: "Nothing lands in long-term memory without wearer/family review gate.",
    elderWhy: "Dignity and GDPR/DPDP-shaped consent.",
    how: "Pending inbox in family app + pendant confirm.",
    maturity: "needs_cloud",
    teamPriority: "P1",
    actors: actors("both_ends"),
    tags: ["privacy", "ethics"],
  },
  {
    id: "RP-04",
    pillar: "Repository",
    name: "Life-story keeper",
    summary:
      "Prompted storytelling sessions (‘Tell me about your wedding’) saved as Memory.",
    elderWhy: "Legacy for grandchildren; cognitive engagement.",
    how: "Respond interview → Repository asset; Gold ‘memory keeper’.",
    maturity: "needs_cloud",
    teamPriority: "P3",
    actors: actors("both_ends"),
  },
  {
    id: "RP-05",
    pillar: "Repository",
    name: "Symptom journal (self-report)",
    summary: "Voice log of pain, sleep, appetite — explicitly not a diagnosis.",
    elderWhy: "Trends for family/doctor sharing on higher tiers.",
    how: "Structured prompts; tags; export PDF for visit.",
    maturity: "needs_cloud",
    teamPriority: "P2",
    actors: actors("both_ends"),
    tags: ["non-clinical"],
  },
  {
    id: "RP-06",
    pillar: "Repository",
    name: "Doctor & caregiver sharing",
    summary: "Diamond-style share packs of consented notes with clinicians.",
    elderWhy: "Care continuity across providers.",
    how: "Access-controlled share links; audit log.",
    maturity: "needs_cloud",
    teamPriority: "P3",
    actors: actors("both_ends"),
    tags: ["family"],
  },
  {
    id: "RP-07",
    pillar: "Repository",
    name: "Privacy latch hard stop",
    summary:
      "Physical privacy switch stops capture/upload; remote unmute cannot override.",
    elderWhy: "Trust is the product — hardware-enforced.",
    how: "S2 latch → firmware mic path off; status LED.",
    maturity: "v0_bench",
    teamPriority: "P1",
    actors: actors("both_ends"),
    tags: ["privacy"],
  },
  {
    id: "RP-08",
    pillar: "Repository",
    name: "Auto-delete timers",
    summary: "Raw audio expires; summaries retained per policy wearer chose.",
    elderWhy: "Minimise sensitive speech lingering in the cloud.",
    how: "Retention jobs; pendant can wipe local buffers on privacy-on.",
    maturity: "needs_cloud",
    teamPriority: "P2",
    actors: actors("both_ends"),
    tags: ["privacy"],
  },
  {
    id: "RP-09",
    pillar: "Repository",
    name: "Photo of prescription (phone)",
    summary: "Family snaps Rx; Repository links meds to Remind objects.",
    elderWhy: "Bridges paper prescriptions into spoken care.",
    how: "Phone OCR → med entities → Remind create with review.",
    maturity: "needs_cloud",
    teamPriority: "P2",
    actors: actors("both_ends"),
    tags: ["meds"],
  },
  {
    id: "RP-10",
    pillar: "Repository",
    name: "Conversation with grandchild archive",
    summary: "Opt-in save of joyful calls as stories — never by default.",
    elderWhy: "Positive memories, not surveillance.",
    how: "Explicit session flag; review gate.",
    maturity: "needs_cloud",
    teamPriority: "P3",
    actors: actors("both_ends"),
    tags: ["ethics"],
  },
  {
    id: "RP-11",
    pillar: "Repository",
    name: "Offline capture queue",
    summary: "Record locally when offline; sync when phone returns.",
    elderWhy: "Clinic basements kill radios.",
    how: "Phone/device buffer + encrypted sync.",
    maturity: "product_path",
    teamPriority: "P2",
    actors: actors("both_ends"),
    tags: ["offline"],
  },
  {
    id: "RP-12",
    pillar: "Repository",
    name: "Search by voice (‘find BP notes’)",
    summary: "Wearer asks; spoken hits from Repository.",
    elderWhy: "Retrieval without typing.",
    how: "Cloud search → TTS results with confirm to open.",
    maturity: "needs_cloud",
    teamPriority: "P3",
    actors: actors("both_ends"),
  },

  // ─── RIDDLE ─────────────────────────────────────────────
  {
    id: "RD-01",
    pillar: "Riddle",
    name: "Guided gentle movement",
    summary: "Seated yoga / stretch with voice cues and optional haptic pace.",
    elderWhy: "Movement without a YouTube UI or balance risk from screens.",
    how: "Scripted audio; IMU can detect gross participation — not form scoring.",
    maturity: "needs_phone",
    teamPriority: "P2",
    actors: actors("wearer", "guardian"),
    tags: ["movement"],
  },
  {
    id: "RD-02",
    pillar: "Riddle",
    name: "Simple cognitive riddles",
    summary: "Word play, memory games, number games at adjustable difficulty.",
    elderWhy: "Mental engagement that doesn’t feel like a test.",
    how: "Respond-style turns; scoring optional and private.",
    maturity: "needs_cloud",
    teamPriority: "P2",
    actors: actors("wearer", "guardian"),
  },
  {
    id: "RD-03",
    pillar: "Riddle",
    name: "Encouragement without pressure",
    summary: "No streak-shame; celebrate showing up; allow pause anytime.",
    elderWhy: "Pressure backfires for older adults.",
    how: "Copy & policy: never punish misses in UI or voice.",
    maturity: "needs_cloud",
    teamPriority: "P1",
    actors: actors("wearer", "guardian"),
    tags: ["ethics"],
  },
  {
    id: "RD-04",
    pillar: "Riddle",
    name: "Breathing / calm pacing",
    summary: "Inhale/exhale cues with soft pixel breathe animation.",
    elderWhy: "Anxiety tool that’s private and screen-free.",
    how: "px bank breathe pattern + spoken pace.",
    maturity: "product_path",
    teamPriority: "P2",
    actors: actors("wearer", "guardian"),
  },
  {
    id: "RD-05",
    pillar: "Riddle",
    name: "Music + movement combo",
    summary: "Recite ambient bed under gentle stretch cues.",
    elderWhy: "Joyful movement > clinical exercise tone.",
    how: "Audio mix of bed + coach voice.",
    maturity: "needs_phone",
    teamPriority: "P3",
    actors: actors("wearer", "guardian"),
  },
  {
    id: "RD-06",
    pillar: "Riddle",
    name: "Family co-play mode",
    summary: "Grandchild starts a riddle session from the app; pendant plays along.",
    elderWhy: "Connection is the real cognitive benefit.",
    how: "Family app session; dual-presence prompts.",
    maturity: "needs_cloud",
    teamPriority: "P3",
    actors: actors("wearer", "guardian"),
    tags: ["family"],
  },
  {
    id: "RD-07",
    pillar: "Riddle",
    name: "Fall-safe session rules",
    summary: "Standing sequences require explicit confirm; default is seated.",
    elderWhy: "Do no harm during ‘exercise’.",
    how: "Content tags + confirm gate; IMU abort if hard impact.",
    maturity: "needs_phone",
    teamPriority: "P1",
    actors: actors("wearer", "guardian"),
    tags: ["safety"],
  },
  {
    id: "RD-08",
    pillar: "Riddle",
    name: "Daily play suggestion",
    summary: "Recall morning brief offers optional 5-minute Riddle.",
    elderWhy: "Habit stacking with existing briefing.",
    how: "Recall → optional Riddle launch.",
    maturity: "needs_cloud",
    teamPriority: "P3",
    actors: actors("wearer", "guardian"),
  },
  {
    id: "RD-09",
    pillar: "Riddle",
    name: "Hearing-friendly quiz pacing",
    summary: "Extra pause after each question; repeat-on-demand.",
    elderWhy: "Cognitive load ≠ hearing load.",
    how: "TTS timing profiles; ‘again’ intent.",
    maturity: "needs_phone",
    teamPriority: "P2",
    actors: actors("wearer", "guardian"),
    tags: ["a11y"],
  },
  {
    id: "RD-10",
    pillar: "Riddle",
    name: "Progress soft stats (private)",
    summary: "Optional ‘you played 3 days this week’ — never public leaderboards.",
    elderWhy: "Motivation without humiliation.",
    how: "Local counters; family sees only if shared.",
    maturity: "needs_cloud",
    teamPriority: "P3",
    actors: actors("wearer", "guardian"),
  },

  // ─── PLATFORM / CROSS-CUTTING ───────────────────────────
  {
    id: "PL-01",
    pillar: "Platform",
    name: "One gold button UX",
    summary: "Primary physical control for SOS; secondary via voice.",
    elderWhy: "No screens, no apps to learn for the wearer.",
    how: "S1 qualified hold; pixels/haptic confirm.",
    maturity: "v0_bench",
    teamPriority: "P1",
    actors: actors("both_ends"),
  },
  {
    id: "PL-02",
    pillar: "Platform",
    name: "Vibration feedback vocabulary",
    summary:
      "Distinct buzz patterns for press ack, reminder, SOS, privacy-on.",
    elderWhy: "Works when hearing or ambient noise fails.",
    how: "Grove motor patterns; never bare motor on GPIO.",
    maturity: "v0_bench",
    teamPriority: "P1",
    actors: actors("both_ends"),
    tags: ["a11y"],
  },
  {
    id: "PL-03",
    pillar: "Platform",
    name: "Pixel phase language",
    summary:
      "Status / recording / SOS / ACK / resolved colours readable at a glance.",
    elderWhy: "Family nearby can see state; wearer gets confirmation.",
    how: "5 logical pixels via AHCT125 level shift; indices 5–19 off.",
    maturity: "v0_bench",
    teamPriority: "P1",
    actors: actors("both_ends"),
  },
  {
    id: "PL-04",
    pillar: "Platform",
    name: "Mic privacy hardware switch",
    summary: "Latching privacy request stops capture; LED shows privacy-on.",
    elderWhy: "Trust: listening only when chosen.",
    how: "S2 → firmware policy; remote unmute blocked.",
    maturity: "v0_bench",
    teamPriority: "P1",
    actors: actors("both_ends"),
    tags: ["privacy"],
  },
  {
    id: "PL-05",
    pillar: "Platform",
    name: "Find my pendant (phone buzz/light)",
    summary: "From paired phone, make pendant light and buzz to locate it.",
    elderWhy: "Misplaced under a cushion is common.",
    how: "BLE command → pixels + haptic; Find My network is later/gated.",
    maturity: "needs_phone",
    teamPriority: "P2",
    actors: actors("both_ends"),
    tags: ["find-my"],
  },
  {
    id: "PL-06",
    pillar: "Platform",
    name: "BLE event uplink & command downlink",
    summary: "Reliable fragmented GATT for SOS and authenticated returns.",
    elderWhy: "Safety features are only as good as the link.",
    how: "Service/characteristics per BLE integration guide.",
    maturity: "needs_phone",
    teamPriority: "P1",
    actors: actors("both_ends"),
  },
  {
    id: "PL-07",
    pillar: "Platform",
    name: "Offline queue & idempotent sync",
    summary: "Events queue when offline; replay without duplicate incidents.",
    elderWhy: "Flaky networks must not create SOS storms.",
    how: "Phone queue + Idempotency-Key = event_id.",
    maturity: "needs_phone",
    teamPriority: "P1",
    actors: actors("both_ends"),
    tags: ["offline"],
  },
  {
    id: "PL-08",
    pillar: "Platform",
    name: "Segregated power domains",
    summary:
      "Nano USB / Nicla USB / EXT 5 V positives isolated; grounds common.",
    elderWhy: "Bench safety → wearable power-path discipline later.",
    how: "B24–B26 practice; LiPo path gated with engineer.",
    maturity: "v0_bench",
    teamPriority: "P1",
    actors: actors("both_ends"),
  },
  {
    id: "PL-09",
    pillar: "Platform",
    name: "Magnetic / simple charging UX (product)",
    summary: "Puck charge without fiddly ports — product industrial design.",
    elderWhy: "Older hands struggle with tiny USB-C daily.",
    how: "V0 uses USB data cables; product puck is industrial design + B31.",
    maturity: "later_gated",
    teamPriority: "P3",
    actors: actors("both_ends"),
  },
  {
    id: "PL-10",
    pillar: "Platform",
    name: "Family app daily check-ins",
    summary: "Kids see ‘morning OK’ / open reminders / SOS status.",
    elderWhy: "Peace of mind without hovering calls.",
    how: "Cloud presence + Reminder/SOS projections.",
    maturity: "needs_cloud",
    teamPriority: "P2",
    actors: actors("both_ends"),
    tags: ["family"],
  },
  {
    id: "PL-11",
    pillar: "Platform",
    name: "Multi-language pendant voice",
    summary: "Hindi, English, Tamil warm TTS voices (expand over time).",
    elderWhy: "Core brand promise for Indian-origin families.",
    how: "TTS packs on phone; device plays audio.",
    maturity: "needs_phone",
    teamPriority: "P1",
    actors: actors("both_ends"),
    tags: ["i18n"],
  },
  {
    id: "PL-12",
    pillar: "Platform",
    name: "Pairing with physical presence",
    summary: "Ownership pairing requires presence — not drive-by bond.",
    elderWhy: "Security for a device that can summon help.",
    how: "Pairing-session API + button confirm.",
    maturity: "needs_phone",
    teamPriority: "P1",
    actors: actors("both_ends"),
    tags: ["security"],
  },
  {
    id: "PL-13",
    pillar: "Platform",
    name: "Battery & charge spoken status",
    summary: "‘Battery low, please set me on the charger’ with haptic.",
    elderWhy: "Dead pendant = silent SOS failure.",
    how: "Fuel gauge later; V0 USB presence proxies; product B31.",
    maturity: "later_gated",
    teamPriority: "P1",
    actors: actors("both_ends"),
  },
  {
    id: "PL-14",
    pillar: "Platform",
    name: "I2C sensor health bus",
    summary: "BMP390 + GNSS on main QT hub with pull-ups and short stubs.",
    elderWhy: "Reliable sensing underpins Rescue/Recall features.",
    how: "JH1 hub, QT cables, passives per BOM.",
    maturity: "v0_bench",
    teamPriority: "P3",
    actors: actors("both_ends"),
  },
  {
    id: "PL-15",
    pillar: "Platform",
    name: "Nicla signal-only bridge",
    summary: "ESLOV→QT with V+ unused so Nicla positives stay isolated.",
    elderWhy: "Correct power architecture prevents field failures.",
    how: "B17 + JH2 segregated hub.",
    maturity: "v0_bench",
    teamPriority: "P3",
    actors: actors("both_ends"),
  },
  {
    id: "PL-16",
    pillar: "Platform",
    name: "Subscription tier feature gates",
    summary:
      "Free/Go/Gold/Diamond unlock pillars honestly (SOS+Remind free; 7 Svaraas on Gold).",
    elderWhy: "Matches svaraa.ai commercial model families already see.",
    how: "Cloud entitlements; pendant degrades gracefully offline.",
    maturity: "needs_cloud",
    teamPriority: "P2",
    actors: actors("both_ends"),
  },
  {
    id: "PL-17",
    pillar: "Platform",
    name: "Encryption & ‘never sold’ data stance",
    summary: "Encrypt in transit/at rest; no ad resale — product policy.",
    elderWhy: "Elder data is sensitive family data.",
    how: "TLS + device identity; privacy latch as hardware complement.",
    maturity: "needs_cloud",
    teamPriority: "P1",
    actors: actors("both_ends"),
    tags: ["privacy", "ethics"],
  },
  {
    id: "PL-18",
    pillar: "Platform",
    name: "Bring-up safety instrumentation",
    summary: "Multimeter + optional logic analyser for I2C/I2S debug.",
    elderWhy: "Safe labs → safer wearables.",
    how: "B27/B28 on the bench before powering assemblies.",
    maturity: "v0_bench",
    teamPriority: "P3",
    actors: actors("both_ends"),
  },
  {
    id: "PL-19",
    pillar: "Platform",
    name: "Wokwi SOS rehearsal",
    summary: "Simulate SOS phases and serial flow without hardware risk.",
    elderWhy: "Team can iterate Rescue UX before PCB spins.",
    how: "Wokwi Live tab + Lab authority honesty.",
    maturity: "v0_bench",
    teamPriority: "P3",
    actors: actors("both_ends"),
  },
  {
    id: "PL-20",
    pillar: "Platform",
    name: "Care-circle roles (guardian / neighbour / clinician)",
    summary: "Different ACK powers and notification intensity per role.",
    elderWhy: "Not every contact should resolve clinical incidents.",
    how: "RBAC on incidents in cloud.",
    maturity: "needs_cloud",
    teamPriority: "P1",
    actors: actors("both_ends"),
    tags: ["family"],
  },
  {
    id: "PL-21",
    pillar: "Platform",
    name: "Geofence soft alerts (non-carceral)",
    summary:
      "Optional ‘left home area’ check-in ask — never punitive tracking UI.",
    elderWhy: "Wandering risk vs dignity; opt-in only.",
    how: "Phone/GNSS geofence → Recall/Respond check-in; consent required.",
    maturity: "needs_phone",
    teamPriority: "P3",
    actors: actors("both_ends"),
    tags: ["ethics", "gnss"],
  },
  {
    id: "PL-22",
    pillar: "Platform",
    name: "Hospital / clinic quiet profile",
    summary: "Auto haptic-first, dim pixels, suppress non-SOS audio.",
    elderWhy: "Ward etiquette and roommate sleep.",
    how: "Profile flag from family app or voice.",
    maturity: "needs_phone",
    teamPriority: "P2",
    actors: actors("both_ends"),
  },
  {
    id: "PL-23",
    pillar: "Platform",
    name: "Two-elder household profiles",
    summary: "Two pendants, shared family tree, distinct med schedules.",
    elderWhy: "Couples ageing together are the default, not the edge case.",
    how: "Device_id isolation; shared care circle.",
    maturity: "needs_cloud",
    teamPriority: "P2",
    actors: actors("both_ends"),
    tags: ["family"],
  },
  {
    id: "PL-24",
    pillar: "Platform",
    name: "Emergency ICE card (spoken)",
    summary: "On demand: name, blood group self-report, emergency contacts.",
    elderWhy: "First responders / neighbours need quick facts.",
    how: "Repository ICE fields → Respond/Recall read-out; SOS can attach.",
    maturity: "needs_cloud",
    teamPriority: "P2",
    actors: actors("both_ends"),
    tags: ["sos"],
  },
  {
    id: "PL-25",
    pillar: "Platform",
    name: "Onboarding day-zero script",
    summary:
      "First boot: language → privacy → SOS test drill → first reminder.",
    elderWhy: "Activation is where products die for elders.",
    how: "Guided Respond/Recite/Rescue flow; family co-pilot on phone.",
    maturity: "needs_phone",
    teamPriority: "P1",
    actors: actors("both_ends"),
  },
  {
    id: "PL-26",
    pillar: "Platform",
    name: "Accessibility: large-type family app",
    summary: "Companion app designed for 45–70 caregiver eyes too.",
    elderWhy: "Sandwich-generation caregivers also struggle with tiny UI.",
    how: "App design system; pendant stays screen-free.",
    maturity: "needs_cloud",
    teamPriority: "P2",
    actors: actors("both_ends"),
    tags: ["a11y", "family"],
  },
  {
    id: "PL-27",
    pillar: "Platform",
    name: "Disaster / outage mode",
    summary:
      "When cellular+Wi-Fi bad: local Recite/Remind/Respond canned + SOS via any link left.",
    elderWhy: "Monsoon and blackouts are real in target markets.",
    how: "Degraded feature matrix; honest voice status.",
    maturity: "product_path",
    teamPriority: "P2",
    actors: actors("both_ends"),
    tags: ["offline"],
  },
  {
    id: "PL-28",
    pillar: "Platform",
    name: "Ethics wall: non-claims",
    summary:
      "No vital-sign medical device claims; no always-on eavesdropping; SOS ≠ Find My certified by purchase.",
    elderWhy: "Trust and regulatory honesty for elder care.",
    how: "Product copy + Lab SIM honesty mirrored in Feature List maturity tags.",
    maturity: "v0_bench",
    teamPriority: "P1",
    actors: actors("both_ends"),
    tags: ["ethics"],
  },

  // ─── MANY-TO-MANY CARE GRAPH (wearers ↔ guardians) ─────
  {
    id: "MN-01",
    pillar: "Platform",
    alsoSvaraas: ["Rescue", "Remind", "Recall"],
    name: "Many-to-many care graph",
    summary:
      "One elder links many guardians; one guardian links many elders — first-class, not bolted-on.",
    elderWhy:
      "Real families: Amma has three kids abroad; a daughter cares for both parents plus an aunt.",
    how: "wearer_id ↔ membership ↔ guardian_id with roles, scopes, and per-link consent.",
    maturity: "needs_cloud",
    teamPriority: "P1",
    actors: actors("both_ends", "care_circle"),
    subFeatures: [
      {
        id: "MN-01a",
        name: "Invite / accept / revoke link",
        summary:
          "Either side can propose; both must accept; either can revoke with audit.",
        actors: ["both_ends"],
      },
      {
        id: "MN-01b",
        name: "Primary vs secondary guardian",
        summary:
          "Primary gets SOS first; secondaries on cascade — configurable per wearer.",
        actors: ["care_circle"],
      },
      {
        id: "MN-01c",
        name: "Guardian multi-elder home screen",
        summary:
          "Switch Amma / Appa / Athai without re-login; unread badges per elder.",
        actors: ["guardian"],
      },
      {
        id: "MN-01d",
        name: "Wearer multi-guardian roster (spoken)",
        summary: "‘Who is looking after me?’ lists linked guardians by role.",
        actors: ["wearer"],
      },
    ],
    tags: ["m2m", "family"],
  },
  {
    id: "MN-02",
    pillar: "Rescue",
    alsoSvaraas: ["Platform"],
    name: "Per-link SOS routing matrix",
    summary:
      "Each wearer→guardian edge has order, quiet hours, and channel (push/SMS/call).",
    elderWhy: "Night SOS should not blast every cousin equally.",
    how: "Incident fan-out walks ordered edges; first ACK wins across the circle.",
    maturity: "needs_cloud",
    teamPriority: "P1",
    actors: actors("care_circle", "wearer"),
    subFeatures: [
      {
        id: "MN-02a",
        name: "Guardian on-call windows",
        summary: "Beta covers 10pm–6am IST; US sibling covers evenings ET.",
        actors: ["guardian"],
      },
      {
        id: "MN-02b",
        name: "Cross-elder SOS triage for one guardian",
        summary:
          "If two elders SOS, UI stacks incidents with clear wearer labels.",
        actors: ["guardian"],
      },
      {
        id: "MN-02c",
        name: "Neighbour / building-watch edge",
        summary:
          "Local edge for physical response; limited data scope (location + ACK only).",
        actors: ["care_circle"],
      },
    ],
    tags: ["m2m", "sos", "family"],
  },
  {
    id: "MN-03",
    pillar: "Remind",
    alsoSvaraas: ["Platform"],
    name: "Scoped reminder authorship (M:N)",
    summary:
      "Guardians edit only the elders they are linked to; med schedules never cross-wearer.",
    elderWhy: "Wrong meds for the wrong parent is catastrophic.",
    how: "RBAC on reminder objects scoped by membership; device_id binding.",
    maturity: "needs_cloud",
    teamPriority: "P1",
    actors: actors("both_ends"),
    subFeatures: [
      {
        id: "MN-03a",
        name: "Co-author with conflict review",
        summary:
          "Two kids edit Amma’s schedule; conflicts surface before device push.",
        actors: ["guardian"],
      },
      {
        id: "MN-03b",
        name: "Wearer veto on new reminders",
        summary:
          "Optional: spoken confirm before a guardian-added reminder arms.",
        actors: ["wearer"],
      },
      {
        id: "MN-03c",
        name: "Adherence visible per elder only",
        summary:
          "Guardian sees Amma’s taken/missed — never another elder they aren’t linked to.",
        actors: ["guardian"],
      },
    ],
    tags: ["m2m", "meds", "family"],
  },
  {
    id: "MN-04",
    pillar: "Recall",
    alsoSvaraas: ["Respond", "Platform"],
    name: "Per-elder digests for multi-guardian families",
    summary:
      "Each guardian chooses which elders appear in morning digest and at what detail.",
    elderWhy: "Sandwich caregivers drown in noise; signal must be selectable.",
    how: "Subscription prefs on membership edges; aggregate jobs fan-in per guardian.",
    maturity: "needs_cloud",
    teamPriority: "P2",
    actors: actors("guardian", "both_ends"),
    subFeatures: [
      {
        id: "MN-04a",
        name: "Household vs individual digest",
        summary: "One email for ‘both parents’ or separate Amma/Appa cards.",
        actors: ["guardian"],
      },
      {
        id: "MN-04b",
        name: "Wearer-facing ‘messages from kids’ queue",
        summary: "Recall plays notes tagged to this wearer only.",
        actors: ["wearer"],
      },
    ],
    tags: ["m2m", "family"],
  },
  {
    id: "MN-05",
    pillar: "Repository",
    alsoSvaraas: ["Platform"],
    name: "Consent scopes per guardian link",
    summary:
      "Story archive visible to daughter; only SOS+Remind to neighbour — per edge.",
    elderWhy: "Dignity: not every helper needs life-story access.",
    how: "Capability bits on membership: sos, remind, recall, repository, riddle, location.",
    maturity: "needs_cloud",
    teamPriority: "P1",
    actors: actors("both_ends"),
    subFeatures: [
      {
        id: "MN-05a",
        name: "Wearer spoken privacy review",
        summary: "‘Who can hear my stories?’ lists guardians and scopes.",
        actors: ["wearer"],
      },
      {
        id: "MN-05b",
        name: "Guardian request-access flow",
        summary: "Ask for Repository; wearer or primary must approve.",
        actors: ["guardian", "wearer"],
      },
      {
        id: "MN-05c",
        name: "Clinician time-boxed share",
        summary: "Temporary edge for a doctor visit pack; auto-expires.",
        actors: ["care_circle"],
      },
    ],
    tags: ["m2m", "privacy", "family"],
  },
  {
    id: "MN-06",
    pillar: "Recite",
    alsoSvaraas: ["Platform"],
    name: "Shared vs personal Recite libraries",
    summary:
      "Family can gift a festival pack to many elders; each wearer keeps personal favourites.",
    elderWhy: "Culture is shared; taste is personal.",
    how: "Catalog assets (shared) + wearer library (private); guardians propose, wearer accepts.",
    maturity: "needs_cloud",
    teamPriority: "P2",
    actors: actors("both_ends"),
    subFeatures: [
      {
        id: "MN-06a",
        name: "Gift pack to multiple wearers",
        summary: "One upload → attach to Amma and Athai memberships.",
        actors: ["guardian"],
      },
      {
        id: "MN-06b",
        name: "Wearer reject / archive gift",
        summary: "No forced playlist changes from well-meaning kids.",
        actors: ["wearer"],
      },
    ],
    tags: ["m2m", "family"],
  },
  {
    id: "MN-07",
    pillar: "Respond",
    alsoSvaraas: ["Platform"],
    name: "Addressed messaging across the graph",
    summary:
      "Wearer: ‘Tell Anu I’m fine’ targets one guardian; guardian: ‘Tell both parents dinner is at 8’.",
    elderWhy: "M:N without name addressing creates wrong-person chaos.",
    how: "Intent resolution against membership directory; confirm before send.",
    maturity: "needs_cloud",
    teamPriority: "P1",
    actors: actors("both_ends"),
    subFeatures: [
      {
        id: "MN-07a",
        name: "Disambiguation when names collide",
        summary: "Two ‘Anu’ links → pendant asks which elder/guardian.",
        actors: ["both_ends"],
      },
      {
        id: "MN-07b",
        name: "Broadcast to care circle (opt-in)",
        summary: "Rare: ‘tell everyone I’m resting’ with confirm.",
        actors: ["wearer", "care_circle"],
      },
    ],
    tags: ["m2m", "family"],
  },
  {
    id: "MN-08",
    pillar: "Riddle",
    alsoSvaraas: ["Platform"],
    name: "Cross-household co-play invites",
    summary:
      "A guardian co-plays riddles with one elder at a time; can switch elders mid-evening.",
    elderWhy: "Attention is scarce; sessions must bind to the right pendant.",
    how: "Session object carries wearer_id; BLE/audio routes to that device only.",
    maturity: "needs_cloud",
    teamPriority: "P3",
    actors: actors("guardian", "wearer"),
    subFeatures: [
      {
        id: "MN-08a",
        name: "Sibling co-host",
        summary: "Two guardians join one elder’s session with consent.",
        actors: ["care_circle", "wearer"],
      },
    ],
    tags: ["m2m", "family"],
  },
  {
    id: "MN-09",
    pillar: "Platform",
    alsoSvaraas: ["Rescue"],
    name: "Delegation & vacation cover",
    summary:
      "Primary guardian temporarily elevates another link’s SOS priority without unlinking.",
    elderWhy: "Kids travel; coverage must move without rebuilding the circle.",
    how: "Time-boxed role overlay on membership; auto-revert with notice.",
    maturity: "needs_cloud",
    teamPriority: "P2",
    actors: actors("guardian", "care_circle"),
    subFeatures: [
      {
        id: "MN-09a",
        name: "Wearer notification of cover change",
        summary: "Spoken: ‘Tonight Anu is your first call if you need help.’",
        actors: ["wearer"],
      },
    ],
    tags: ["m2m", "sos", "family"],
  },
  {
    id: "MN-10",
    pillar: "Platform",
    name: "Billing & entitlement per wearer (shared guardians)",
    summary:
      "Subscription attaches to wearer/pendant; guardians inherit access via links — not per-login seats alone.",
    elderWhy: "One daughter paying for both parents must stay simple.",
    how: "Entitlements on wearer; guardian UI lists entitled elders only.",
    maturity: "needs_cloud",
    teamPriority: "P2",
    actors: actors("both_ends"),
    subFeatures: [
      {
        id: "MN-10a",
        name: "Guardian pays for multiple wearers",
        summary: "Cart of Amma+Appa plans; invoices still per wearer for clarity.",
        actors: ["guardian"],
      },
      {
        id: "MN-10b",
        name: "Unlinked guardian loses elder data",
        summary: "Revoke removes Repository/Recall access immediately.",
        actors: ["both_ends"],
      },
    ],
    tags: ["m2m", "family"],
  },
];

/** Joins each feature with its priority + hardware assessment. Throws on gaps. */
function withAssessment(raw: RawFeature[]): FeatureItem[] {
  const missing = raw.filter((f) => !FEATURE_PRIORITY[f.id]).map((f) => f.id);
  const ids = new Set(raw.map((f) => f.id));
  const orphan = Object.keys(FEATURE_PRIORITY).filter((id) => !ids.has(id));
  if (missing.length || orphan.length) {
    throw new Error(
      `featurePriority.ts out of sync — missing: ${missing.join(", ") || "none"}; unknown: ${orphan.join(", ") || "none"}`,
    );
  }
  return raw.map((f) => {
    const a = FEATURE_PRIORITY[f.id];
    return {
      ...f,
      priority: a.priority,
      priorityWhy: a.why,
      needs: a.needs,
      optionalNeeds: a.optional ?? [],
      subFeatures: f.subFeatures?.map((s) => ({
        ...s,
        priority: a.subs?.[s.id] ?? a.priority,
      })),
    };
  });
}

export const FEATURE_LIST: FeatureItem[] = withAssessment(RAW_FEATURES);

export const PILLAR_ORDER: SvaraaPillar[] = [
  "Recite",
  "Respond",
  "Remind",
  "Rescue",
  "Recall",
  "Repository",
  "Riddle",
  "Platform",
];

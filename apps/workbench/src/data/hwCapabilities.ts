/**
 * Pendant hardware capabilities — the stable vocabulary features depend on.
 *
 * Features declare which *capability* they need (e.g. "imu"), never a specific
 * breadboard part. Each capability lists the current V0 candidate part(s) from
 * the BOM (B-ids in hardwareParts.ts) plus alternatives worth evaluating for a
 * normal pendant-sized product. The BOM is not fixed: swapping a candidate here
 * must not require touching the feature list.
 */

export type HwCap =
  | "mcu_ble"
  | "sos_button"
  | "privacy_switch"
  | "imu"
  | "barometer"
  | "mic"
  | "wake_word"
  | "speaker_amp"
  | "leds"
  | "haptic"
  | "buzzer"
  | "storage"
  | "rtc"
  | "battery"
  | "charging"
  | "gnss"
  | "cellular"
  | "findmy"
  | "wear_sensor";

export type HwCapInfo = {
  label: string;
  /** What the capability is for, in one line. */
  purpose: string;
  /** Current V0 candidate part IDs from the BOM (hardwareParts.ts). */
  v0Parts: string[];
  /** Pendant-size alternatives to explore in the compatibility study. */
  alternatives: string;
  /** Present in the current V0 bench BOM? false = gap to close. */
  inV0Bom: boolean;
};

export const HW_CAP: Record<HwCap, HwCapInfo> = {
  mcu_ble: {
    label: "MCU + BLE",
    purpose: "Runs firmware, SOS state machine and the BLE link to the phone.",
    v0Parts: ["nRF5340 DK"],
    alternatives:
      "nRF5340 chosen 2026-11-21 (bench: nRF5340 DK, has 8 MB QSPI flash) · was Nano ESP32 B01 · nRF52840 if one core is enough",
    inV0Bom: false,
  },
  sos_button: {
    label: "SOS button",
    purpose: "Single physical control: hold for SOS, tap for talk/confirm.",
    v0Parts: ["B13"],
    alternatives: "Sealed tactile dome · capacitive button with haptic confirm",
    inV0Bom: true,
  },
  privacy_switch: {
    label: "Privacy switch",
    purpose: "Latching switch that stops microphone capture.",
    v0Parts: ["B14"],
    alternatives:
      "Switch that cuts mic power (hard isolation) — V0 S2 is software-only",
    inV0Bom: true,
  },
  imu: {
    label: "IMU (accel/gyro)",
    purpose: "Fall detection, motion/activity, not-worn stillness.",
    v0Parts: ["B02"],
    alternatives:
      "Standalone BMI270 · LSM6DSO · LIS2DW12 (ultra-low-power free-fall IRQ) — Nicla board is too large for a pendant",
    inV0Bom: true,
  },
  barometer: {
    label: "Barometer",
    purpose: "Height-change signal that can confirm a fall (≈0.5–1 m drop).",
    v0Parts: ["B03"],
    alternatives: "BMP390 (current) · BMP581 · LPS22HH",
    inV0Bom: true,
  },
  mic: {
    label: "Microphone",
    purpose: "Voice commands, conversation, capture.",
    v0Parts: ["B06"],
    alternatives: "INMP441 I2S (current) · PDM MEMS mic (smaller) · T5838 (built-in wake)",
    inV0Bom: true,
  },
  wake_word: {
    label: "Wake-word DSP",
    purpose: "Hands-free listening without streaming audio all the time.",
    v0Parts: ["B02"],
    alternatives:
      "Press-to-talk only (current default, no cost) · keyword model on the nRF5340 with an always-on mic (est. a few mA, to measure) · low-power detector chip such as NDP120 · mic with acoustic-activity wake. Needs \"Hey Svaraa\" recordings from elderly speakers",
    inV0Bom: true,
  },
  speaker_amp: {
    label: "Speaker + amp",
    purpose: "Bhajans, spoken reminders, TTS replies, SOS voice prompts.",
    v0Parts: ["B07", "B08"],
    alternatives:
      "MAX98357 + 15–20 mm micro speaker (pendant) · current 8 Ω bench speaker is too large",
    inV0Bom: true,
  },
  leds: {
    label: "Status LEDs",
    purpose: "Five-pixel face: status, SOS red, ACK green, recording.",
    v0Parts: ["B09", "B10"],
    alternatives: "5× SK6805-EC15 / 2020 RGB LEDs on the PCB",
    inV0Bom: true,
  },
  haptic: {
    label: "Haptic",
    purpose: "Vibration feedback when hearing or noise makes audio unreliable.",
    v0Parts: ["B11"],
    alternatives: "LRA + DRV2605L (crisper patterns) · coin ERM motor",
    inV0Bom: true,
  },
  buzzer: {
    label: "Alarm buzzer",
    purpose: "Loud local alarm independent of the speaker/assistant path.",
    v0Parts: ["B12"],
    alternatives: "SMD piezo transducer (~85 dB) · or reuse speaker if failure analysis allows",
    inV0Bom: true,
  },
  storage: {
    label: "Flash storage",
    purpose: "Offline bhajans, cached reminders/TTS clips, offline event queue.",
    v0Parts: ["nRF5340 DK"],
    alternatives:
      "nRF5340 DK's 8 MB MX25R64 QSPI flash for the bench (≈23 min of bhajans) · 128 Mbit (16 MB) QSPI NOR proposed for the pendant (≈68 min) · layout in contracts/pendant_ble_v2.md §6.2",
    inV0Bom: true,
  },
  rtc: {
    label: "Real-time clock",
    purpose: "Fire reminders on time when the phone is out of range.",
    v0Parts: ["nRF5340 DK"],
    alternatives: "MCU internal RTC + 32 kHz crystal · external RTC only if deep-sleep drift is poor",
    inV0Bom: true,
  },
  battery: {
    label: "Battery + gauge",
    purpose: "LiPo, protection, charger and fuel gauge for battery status.",
    v0Parts: ["B31"],
    alternatives: "300–500 mAh LiPo + BQ25180 charger + MAX17048 gauge (to be sized)",
    inV0Bom: false,
  },
  charging: {
    label: "Charging dock",
    purpose: "Easy charging for older hands (magnetic/pogo or wireless).",
    v0Parts: ["B31"],
    alternatives: "Magnetic pogo-pin dock · Qi receiver coil",
    inV0Bom: false,
  },
  gnss: {
    label: "Onboard GNSS",
    purpose: "Location without the phone nearby.",
    v0Parts: ["B04", "B05"],
    alternatives:
      "Phone location over BLE (no pendant HW) · MAX-M10S with chip antenna — large power cost",
    inV0Bom: true,
  },
  cellular: {
    label: "Cellular modem",
    purpose: "Data-SOS when the phone is not in BLE range.",
    v0Parts: ["B29"],
    alternatives: "nRF9151 LTE-M/NB-IoT · major size/power/certification cost",
    inV0Bom: false,
  },
  findmy: {
    label: "Find My radio",
    purpose: "Licensed crowd-sourced locating of a lost pendant.",
    v0Parts: ["B30"],
    alternatives: "nRF52840 with Apple MFi Find My / Google FMDN",
    inV0Bom: false,
  },
  wear_sensor: {
    label: "Wear sensor",
    purpose: "Detect whether the pendant is actually being worn.",
    v0Parts: ["B32"],
    alternatives: "Capacitive skin-proximity pad · IMU stillness heuristic (no extra HW)",
    inV0Bom: false,
  },
};

export const HW_CAP_ORDER: HwCap[] = [
  "mcu_ble",
  "sos_button",
  "privacy_switch",
  "imu",
  "barometer",
  "mic",
  "wake_word",
  "speaker_amp",
  "leds",
  "haptic",
  "buzzer",
  "storage",
  "rtc",
  "battery",
  "charging",
  "gnss",
  "cellular",
  "findmy",
  "wear_sensor",
];

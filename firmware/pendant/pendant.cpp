#include "pendant.hpp"

#include <algorithm>
#include <cmath>
#include <cstdio>
#include <utility>

#include "cbor.hpp"

namespace svaraa::pendant {

namespace {

constexpr uint64_t kReminderWindowMs = 60'000;     // time to answer a ringing reminder
constexpr int64_t kReminderRepeatMs = 5 * 60'000;  // server contract: 3 tries, 5 min apart
constexpr int64_t kSnoozeMs = 10 * 60'000;
constexpr uint8_t kReminderMaxAttempts = 3;
constexpr uint64_t kListenTimeoutMs = 10'000;     // hard cap on one spoken request
constexpr uint64_t kNoteMaxMs = 30'000;           // offline voice note
constexpr uint64_t kResendMs = 20'000;
// V0: accept sos.update without the backend's signature (it does not sign yet). power.off and drill.start stay
// signed-only. Set false once the backend signs (contracts/authenticated_relay.yaml).
constexpr bool kAcceptUnsignedSosUpdate = true;
constexpr uint64_t kHeartbeatMs = 15 * 60'000;
constexpr uint64_t kRestHeartbeatMs = 60 * 60'000;
constexpr uint64_t kBuzzerMs = 30'000;
constexpr size_t kOutboxCapacity = 64;
constexpr float kBatteryWarnPct = 20.f;           // "please charge me today"
constexpr float kLowBatteryPct = 10.f;            // "battery low" + red status dot
constexpr float kEmptyBatteryPct = 3.f;           // tell the family, then switch off cleanly
constexpr uint64_t kRestAfterMs = 30 * 60'000;    // no movement for 30 min -> resting (low power)
constexpr float kMotionMg = 80.f;                 // movement that counts as "picked up / moving"
constexpr uint64_t kPowerOffDelayMs = 4000;
constexpr uint32_t kFrame = static_cast<uint32_t>(audio::kFrameMs);  // 20 ms mic frames
constexpr uint32_t kPreRollMs = 2500;              // rolling mic buffer while the mic is closed (never sent on its own)
constexpr uint32_t kOnsetPreRollMs = 500;          // hands-free follow-up: audio from just before the speech onset
constexpr uint32_t kOnsetMs = 200;                 // follow-up: this much (mostly unbroken) voice counts as speech
constexpr uint64_t kEchoGuardMs = 600;             // after a reply or utterance, ignore the speaker's tail       // time to say goodbye and send device.power_off
constexpr size_t kUploadPacketsPerTick = 6;       // ≈ 50 KB/s at MTU 185 with 20 ms ticks
constexpr uint32_t kNoteBytesPerSec = 8200;       // IMA ADPCM 16 kHz (Opus 16 kbit/s would be 2000)

uint64_t clip_ms_for(const std::string& text) { return 1200 + 65 * static_cast<uint64_t>(text.size()); }

constexpr Rgb kOff{0, 0, 0}, kRed{255, 0, 0}, kGreen{0, 200, 70}, kAmber{255, 140, 0},
    kBlue{40, 110, 255}, kSaffron{255, 120, 20}, kWhite{210, 210, 210}, kMagenta{220, 0, 200},
    kOrange{255, 80, 0}, kDimGreen{0, 70, 25}, kDimAmber{90, 50, 0};

uint64_t splitmix(uint64_t& s) {
  uint64_t z = (s += 0x9E3779B97F4A7C15ULL);
  z = (z ^ (z >> 30)) * 0xBF58476D1CE4E5B9ULL;
  z = (z ^ (z >> 27)) * 0x94D049BB133111EBULL;
  return z ^ (z >> 31);
}

const char* phase_name(Phase p) {
  switch (p) {
    case Phase::Ready: return "ready";
    case Phase::Prealert: return "prealert";
    case Phase::Pending: return "pending";
    case Phase::ServerAccepted: return "server_accepted";
    case Phase::HumanAck: return "human_ack";
    default: return "resolved";
  }
}

void json_str(std::string& o, const std::string& s) {
  o += '"';
  for (char c : s) {
    switch (c) {
      case '"': o += "\\\""; break;
      case '\\': o += "\\\\"; break;
      case '\n': o += "\\n"; break;
      default:
        if (static_cast<unsigned char>(c) < 0x20) {
          char b[8];
          std::snprintf(b, sizeof b, "\\u%04x", c);
          o += b;
        } else {
          o += c;
        }
    }
  }
  o += '"';
}

void write_location_none(cbor::Writer& w) {
  w.map(7);
  w.key("source"); w.text("none");
  w.key("valid"); w.boolean(false);
  w.key("latitude"); w.null();
  w.key("longitude"); w.null();
  w.key("accuracy_m"); w.null();
  w.key("fix_at"); w.null();
  w.key("age_ms"); w.null();
}

bool read_uuid(cbor::Reader& r, Uuid& out) {
  auto b = r.bytes();
  if (!r.ok || b.size() != 16) return false;
  for (size_t i = 0; i < 16; ++i) out[i] = b[i];
  return true;
}

}  // namespace

const char* kind_name(Kind k) {
  switch (k) {
    case Kind::SosCreated: return "sos.created";
    case Kind::SosCancelRequested: return "sos.cancel_requested";
    case Kind::Heartbeat: return "device.heartbeat";
    case Kind::LocationUpdated: return "location.updated";
    case Kind::LocationTagged: return "location.tagged";
    case Kind::DrillStep: return "drill.step";
    case Kind::FallDetected: return "fall.detected";
    case Kind::FallDismissed: return "fall.dismissed";
    case Kind::ReminderFired: return "reminder.fired";
    case Kind::ReminderResponded: return "reminder.responded";
    case Kind::PrivacyChanged: return "privacy.changed";
    case Kind::ReciteSession: return "recite.session";
    case Kind::DeviceFault: return "device.fault";
    case Kind::PowerOff: return "device.power_off";
    case Kind::PowerOn: return "device.power_on";
    case Kind::VoiceNoteRecorded: return "voice_note.recorded";
  }
  return "unknown";
}

std::string Pendant::uuid_str(const Uuid& u) {
  static const char* hex = "0123456789abcdef";
  std::string s;
  for (size_t i = 0; i < 16; ++i) {
    if (i == 4 || i == 6 || i == 8 || i == 10) s += '-';
    s += hex[u[i] >> 4];
    s += hex[u[i] & 15];
  }
  return s;
}

Pendant::Pendant(uint64_t seed, std::string device_id, uint32_t flash_mb)
    : rng_(seed), device_id_(std::move(device_id)), flash_(flash_mb) {
  // Factory image: one bhajan (5 min of IMA ADPCM 16 kHz ≈ 2.4 MB) and the fixed voice prompts.
  StoredItem t;
  t.id = "sim-morning-bhajan";
  t.part = Part::Library;
  t.title = "Morning bhajan (placeholder drone)";
  t.codec = kAudioCodec;
  t.size = t.received = 300'000 / kAdpcmFrameMs * kAdpcmFrameBytes;
  t.duration_ms = 300'000;
  t.complete = t.factory = true;
  flash_.allocate(std::move(t));
  flash_.set_fixed_used(Part::Prompts, 1230 * KB);  // ~50 prompts × 3 s, ADPCM 16 kHz
  flash_.set_fixed_used(Part::Settings, 8 * KB);
  flash_.set_fixed_used(Part::Logs, 16 * KB);
}

bool Pendant::sos_busy() const {
  const Phase p = core_.state().phase;
  return active(p) || p == Phase::Prealert;
}

Uuid Pendant::new_uuid() {
  Uuid u{};
  uint64_t a = splitmix(rng_), b = splitmix(rng_);
  for (int i = 0; i < 8; ++i) { u[i] = static_cast<uint8_t>(a >> (56 - 8 * i)); u[8 + i] = static_cast<uint8_t>(b >> (56 - 8 * i)); }
  u[6] = static_cast<uint8_t>((u[6] & 0x0f) | 0x40);  // version 4
  u[8] = static_cast<uint8_t>((u[8] & 0x3f) | 0x80);  // RFC 4122 variant
  return u;
}

// ------------------------------------------------------------------ inputs

void Pendant::boot(uint64_t now, bool button_down) {
  boot_id_ = new_uuid();
  button_.on_boot(button_down);
  log("boot " + uuid_str(boot_id_) + " fw " + kFirmwareVersion + (button_down ? " (button held at boot: ignored until released)" : ""));
  last_heartbeat_ = now;
  last_motion_ = now;
}

void Pendant::button(bool down, uint64_t now) {
  if (power_ == Power::Off) return;  // fully off: only the charger wakes it
  if (power_ == Power::Resting) wake_from_rest("button", now);
  const Gesture g = button_.set(down, now);
  if (down) hold_tick_mark_ = 0;
  if (g != Gesture::None) on_gesture(g, now);
}

void Pendant::privacy(bool on, uint64_t now) {
  if (on == privacy_) return;
  privacy_ = on;
  if (power_ == Power::Off) return;  // the switch is physical; the state is read again at power-on
  // The switch cuts the microphone: whatever was being captured stops now and is not sent or kept.
  if (on) { preroll_.clear(); ambient_.reset(); end_session("privacy switch"); }
  if (on && voice_ == Voice::Listening) end_utterance("privacy switch", now, true);
  if (on && voice_ == Voice::Recording) finish_note(false, now);
  say(on ? "privacy_on" : "privacy_off", on ? "Microphone is off." : "Microphone is on.");
  haptic("tick");
  cbor::Writer w;
  w.map(2);
  w.key("state"); w.text(on ? "on" : "off");
  w.key("source"); w.text("physical_switch");
  emit(Kind::PrivacyChanged, w.out, now, false);
  notify_status(false);
}

void Pendant::accel(float ax, float ay, float az, uint64_t now) {
  if (power_ == Power::Off) return;
  ax_ = ax; ay_ = ay; az_ = az;
  // Movement tracking for resting mode (on hardware: the IMU's wake-on-motion interrupt).
  const float d = std::fabs(ax - rest_ax_) + std::fabs(ay - rest_ay_) + std::fabs(az - rest_az_);
  if (d > kMotionMg) {
    rest_ax_ = ax; rest_ay_ = ay; rest_az_ = az;
    last_motion_ = now;
    if (power_ == Power::Resting) wake_from_rest("movement", now);
  }
  if (fall_.on_accel(now, ax, ay, az)) on_fall(now);
}

void Pendant::altitude(float m) { fall_.on_altitude(m); }

void Pendant::battery(float percent, bool charging, uint64_t now) {
  const bool was_charging = charging_;
  battery_ = percent;
  charging_ = charging;
  if (power_ == Power::Off) {
    if (charging && !was_charging) power_on("charger", now);
    return;
  }
  if (charging && power_ == Power::Resting) wake_from_rest("charger", now);
  if (charging || percent > kBatteryWarnPct + 5.f) battery_warn_level_ = 0;
  if (!charging && power_ != Power::PoweringOff) {
    if (percent <= kEmptyBatteryPct) {
      begin_power_off("battery_empty", "", now);
      return;
    }
    if (percent <= kLowBatteryPct && battery_warn_level_ < 2) {
      battery_warn_level_ = 2;
      say("battery_low", "Battery is low. Please put me on the charger now.");
      haptic("double");
      heartbeat(now);
    } else if (percent <= kBatteryWarnPct && battery_warn_level_ < 1) {
      battery_warn_level_ = 1;
      say("battery_20", "Battery is at twenty percent. Please charge me today.");
      haptic("tick");
      heartbeat(now);
    }
  }
  low_battery_warned_ = battery_warn_level_ >= 2;
  notify_status(false);
}

void Pendant::link(bool connected, uint64_t now) {
  if (power_ == Power::Off) return;  // not advertising
  if (connected == connected_) return;
  connected_ = connected;
  if (!connected) {
    link_ready_ = false;
    mtu_ = 23;
    set_speaker(false, "link_lost");  // never stays a speaker for a phone that is gone
    if (voice_ == Voice::Listening || voice_ == Voice::Speaking) cancel_voice(now);
    end_session("phone disconnected");
    for (auto& it : outbox_) it.sent = false;  // resend everything unconfirmed on the next link
    downloads_.clear();                         // the phone restarts (or resumes) transfers after reconnecting
    uploads_.clear();
    log("link down: " + std::to_string(outbox_.size()) + " event(s) held in the outbox");
  } else {
    log("link up (waiting for LINK_READY)");
  }
}

void Pendant::ble_write(uint8_t channel, const uint8_t* p, size_t n, uint64_t now) {
  if (!connected_) return;
  if (channel == Control) {
    on_control(p, n, now);
  } else if (channel == AudioRx) {
    if (voice_ != Voice::Speaking) {
      if (core_.state().phase != Phase::Ready && core_.state().phase != Phase::Resolved) {
        log("reply audio dropped: SOS owns the speaker");
        return;
      }
      if (voice_ == Voice::Recording) return;
      voice_ = Voice::Speaking;
      log("reply audio started (AUDIO_RX)");
    }
  } else if (channel == CommandCh) {
    ble::Reassembler::Message m;
    const char* err = nullptr;
    if (rx_.accept(p, n, m, err)) on_command(m, now);
    else if (err) log(std::string("command frame rejected: ") + err);
  } else if (channel == ContentCh) {
    on_content(p, n, now);
  }
}

// ------------------------------------------------------------------ microphone

void Pendant::audio(const int16_t* pcm, size_t n, uint64_t now) {
  if (power_ == Power::Off || privacy_) return;  // privacy: the mic is unpowered, nothing is captured
  if (voice_ == Voice::Idle) {
    // Always-on listening: keep only the last 2.5 s (older audio is overwritten). Nothing is encoded or sent.
    ambient_.frame(pcm, n);  // room noise level, so detectors do not mistake the first loud frame for silence
    preroll_.emplace_back(pcm, pcm + n);
    while (preroll_.size() > kPreRollMs / kFrame) preroll_.pop_front();
    follow_up_listen(pcm, n, now);
    return;
  }
  if (voice_ != Voice::Listening && voice_ != Voice::Recording) return;
  if (now < mic_open_at_) return;                // a prompt is still playing (half duplex: no echo capture)
  capture(pcm, n, now);
}

/** One open-mic frame: encode, send on AUDIO_TX (or store in an offline note), run end-of-speech detection. */
void Pendant::capture(const int16_t* pcm, size_t n, uint64_t now) {
  if (voice_ == Voice::Recording && !beeped_) { beeped_ = true; effects_.push_back({"tone", "beep", ""}); }
  audio_seen_ = true;
  const auto frame = enc_.encode(pcm, n);
  ++utt_frames_;
  if (voice_ == Voice::Listening) {
    if (linked()) {
      std::vector<uint8_t> pkt;
      pkt.reserve(frame.size() + 2);
      pkt.push_back(static_cast<uint8_t>(audio_seq_ >> 8));
      pkt.push_back(static_cast<uint8_t>(audio_seq_));
      pkt.insert(pkt.end(), frame.begin(), frame.end());
      packets_.push_back({AudioTx, std::move(pkt)});
      ++audio_seq_;
    }
  } else {
    StoredItem* note = flash_.find(note_id_);
    if (!note || note->data.size() + frame.size() > note->size) { finish_note(true, now); return; }
    note->data.insert(note->data.end(), frame.begin(), frame.end());
    note->received = static_cast<uint32_t>(note->data.size());
  }
  switch (vad_.frame(pcm, n)) {
    case audio::VoiceActivity::Result::Ended:
      if (voice_ == Voice::Recording) finish_note(true, now);
      else end_utterance("silence", now);
      break;
    case audio::VoiceActivity::Result::NothingHeard:
      if (voice_ == Voice::Recording) finish_note(false, now);
      else end_utterance("nothing heard", now);
      break;
    default: break;
  }
}

void Pendant::wake_word(uint64_t now, uint32_t preroll_ms) {
  if (power_ == Power::Off) return;
  if (privacy_) { log("wake word: ignored, microphone switched off"); return; }
  if (power_ == Power::Resting) wake_from_rest("wake word", now);
  if (sos_busy()) { log("wake word: ignored during SOS / fall check"); return; }
  if (voice_ == Voice::Listening || voice_ == Voice::Recording) return;
  log("wake word \"Hey Svaraa\" detected");
  if (voice_ == Voice::Speaking) {
    send_control({PlaybackInterrupt});
    voice_ = Voice::Idle;
    effects_.push_back({"stop_speech", "", ""});
  }
  for (const auto& r : reminders_) {
    if (r.st == Reminder::St::Ringing) {
      open_mic(now, 0, "wake word during reminder");
      replay_preroll(preroll_ms, now);
      return;
    }
  }
  if (playing_) stop_recite("wake_word", now);
  revoke_speaker("wake_word");
  talk(now);
  if (voice_ != Voice::Listening) { preroll_.clear(); return; }  // privacy prompt or offline note instead
  if (follow_up_ms_ && !session_) {
    session_ = true;
    log("hands-free session: follow-ups need no wake word until " + std::to_string(follow_up_ms_ / 1000) +
        " s pass without speech");
  }
  replay_preroll(preroll_ms, now);
}

/** Sends the last `ms` of buffered audio through the open mic (detector latency), then empties the buffer. */
void Pendant::replay_preroll(uint32_t ms, uint64_t now) {
  std::deque<std::vector<int16_t>> frames;
  frames.swap(preroll_);
  if (!ms || frames.empty() || voice_ != Voice::Listening || now < mic_open_at_) return;
  const size_t want = std::min(frames.size(), static_cast<size_t>(ms / kFrame));
  size_t sent = 0;
  for (size_t i = frames.size() - want; i < frames.size() && voice_ == Voice::Listening; ++i, ++sent) {
    capture(frames[i].data(), frames[i].size(), now);
  }
  log("pre-roll: " + std::to_string(sent * kFrame) + " ms of audio from before the trigger sent first");
}

/** Hands-free window after a wake-word request: speech re-opens the mic without the wake word. */
void Pendant::follow_up_listen(const int16_t* pcm, size_t n, uint64_t now) {
  if (!session_) return;
  if (!linked()) { end_session("phone disconnected"); return; }
  if (playing_) { end_session("bhajan playing"); return; }
  if (speaker_) { end_session("speaker mode"); return; }  // the phone's music on our speaker is not the wearer
  if (sos_busy()) { end_session("SOS / fall check"); return; }
  if (power_ != Power::Active) { end_session("pendant resting / switching off"); return; }
  if (now < quiet_until_) return;
  onset_.frame(pcm, n);
  // Mostly unbroken voice: grows on voiced frames, shrinks on quiet ones, so scattered noise never adds up.
  onset_run_ms_ = onset_.voiced() ? onset_run_ms_ + kFrame : (onset_run_ms_ > kFrame ? onset_run_ms_ - kFrame : 0);
  if (onset_run_ms_ < kOnsetMs) return;
  open_mic(now, 0, "hands-free follow-up (no wake word needed)");
  replay_preroll(kOnsetPreRollMs, now);
}

void Pendant::arm_follow_up(uint64_t now) {
  if (!session_) return;
  session_until_ = now + follow_up_ms_;
  quiet_until_ = now + kEchoGuardMs;
  onset_.reset();
  if (ambient_.value() > 0) onset_.seed(ambient_.value());
  onset_run_ms_ = 0;
}

void Pendant::end_session(const char* why) {
  if (!session_) return;
  session_ = false;
  log(std::string("hands-free session over (") + why + "): listening for \"Hey Svaraa\" only");
}

void Pendant::open_mic(uint64_t now, uint64_t delay_ms, const char* why) {
  voice_ = Voice::Listening;
  voice_started_ = now;
  mic_open_at_ = now + delay_ms;
  enc_.reset();
  vad_.reset();
  if (ambient_.value() > 0) vad_.seed(ambient_.value());
  utt_frames_ = 0;
  audio_seen_ = false;
  send_control({WakeDetected});
  log(std::string("listening (WAKE_DETECTED): ") + why);
}

void Pendant::end_utterance(const char* why, uint64_t now, bool cancelled) {
  if (voice_ != Voice::Listening) return;
  // frames = 0 tells the phone the request was cancelled (privacy switch, reminder answered): drop it.
  const uint16_t f = cancelled ? 0 : utt_frames_;
  send_control({UtteranceEnd, static_cast<uint8_t>(f >> 8), static_cast<uint8_t>(f)});
  voice_ = Voice::Idle;
  if (session_) {
    if (cancelled) end_session("request cancelled");
    else if (audio_seen_ && !vad_.heard_speech()) end_session("nothing heard");
    else arm_follow_up(now);
  }
  log(std::string("utterance end: ") + why + " (" + std::to_string(utt_frames_) + " audio frames, " +
      std::to_string(utt_frames_ * 20) + " ms)");
}

void Pendant::cancel_voice(uint64_t now) {
  if (voice_ == Voice::Recording) { finish_note(true, now); return; }  // keep what was said
  if (voice_ != Voice::Idle) { voice_ = Voice::Idle; effects_.push_back({"stop_speech", "", ""}); }
}

void Pendant::voice_end(uint16_t frames, uint64_t now) {
  if (voice_ != Voice::Listening) return;
  if (!audio_seen_) utt_frames_ = frames;  // with real audio the frame count is what was actually sent
  end_utterance("speech ended (simulated)", now);
}

// Offline voice note: the phone is away, so the request is recorded to flash and handed over later.
void Pendant::start_note(uint64_t now) {
  const uint32_t want = static_cast<uint32_t>(kNoteMaxMs / 1000) * kNoteBytesPerSec;
  if (flash_.free_bytes(Part::Notes) < sectors(want)) {
    say("notes_full", "Your phone is away and my message memory is full. Hold the button if you need help.");
    haptic("no");
    return;
  }
  StoredItem n;
  note_uuid_ = new_uuid();
  n.id = uuid_str(note_uuid_);
  n.part = Part::Notes;
  n.title = "Voice note";
  n.codec = "ima-adpcm-16k";
  n.size = want;
  StoredItem* it = flash_.allocate(std::move(n));
  if (!it) return;
  note_id_ = it->id;
  voice_ = Voice::Recording;
  voice_started_ = now;
  beeped_ = false;
  enc_.reset();
  vad_.reset();
  utt_frames_ = 0;
  audio_seen_ = false;
  const std::string prompt = "Your phone is away. I will record a message. Speak after the beep.";
  say("note_prompt", prompt);
  mic_open_at_ = now + clip_ms_for(prompt);
  log("phone away: recording a voice note to flash (" + note_id_.substr(0, 8) + ")");
}

void Pendant::finish_note(bool keep, uint64_t now) {
  if (voice_ != Voice::Recording) return;
  voice_ = Voice::Idle;
  StoredItem* it = flash_.find(note_id_);
  if (!it) return;
  if (!keep || !vad_.heard_speech() || it->data.empty()) {
    flash_.remove(note_id_);
    if (!privacy_) say("note_empty", "I didn't hear anything, so I didn't save a message.");
    log("voice note discarded");
    note_id_.clear();
    return;
  }
  // Shrink the reservation to what was recorded and seal it with its hash.
  it->size = it->received = static_cast<uint32_t>(it->data.size());
  it->duration_ms = static_cast<uint32_t>(utt_frames_) * 20;
  it->running.reset();
  it->running.update(it->data.data(), it->data.size());
  it->sha = it->running.finish();
  it->complete = true;
  say("note_saved", "Saved. I'll send your message when the phone is back.");
  haptic("double");
  static const char* hex = "0123456789abcdef";
  std::string sha;
  for (uint8_t b : it->sha) { sha += hex[b >> 4]; sha += hex[b & 15]; }
  cbor::Writer w;
  w.map(5);
  w.key("note_id"); w.bytes(note_uuid_.data(), 16);
  w.key("duration_ms"); w.uint(it->duration_ms);
  w.key("bytes"); w.uint(it->size);
  w.key("codec"); w.text(it->codec);
  w.key("sha256"); w.text(sha);
  log("voice note saved: " + std::to_string(it->duration_ms) + " ms, " + std::to_string(it->size) + " B");
  emit(Kind::VoiceNoteRecorded, w.out, now, false);
  note_id_.clear();
}

// ------------------------------------------------------------------ power

void Pendant::wake_from_rest(const char* why, uint64_t now) {
  if (power_ != Power::Resting) return;
  power_ = Power::Active;
  last_motion_ = now;
  log(std::string("awake (") + why + ")");
  notify_status(false);
}

void Pendant::begin_power_off(const char* reason, const std::string& by, uint64_t now) {
  if (power_ == Power::PoweringOff || power_ == Power::Off) return;
  off_reason_ = reason;
  if (playing_) stop_recite("power_off", now);
  revoke_speaker("power_off");
  cancel_voice(now);
  set_buzzer(false);
  power_ = Power::PoweringOff;
  power_off_at_ = now + kPowerOffDelayMs;
  const bool empty = off_reason_ == "battery_empty";
  say("power_off", empty ? "My battery is empty. I'm switching off now. Please put me on the charger."
                         : "Switching off. Put me on the charger to turn me on again.");
  haptic("long");
  cbor::Writer w;
  w.map(3);
  w.key("reason"); w.text(reason);
  w.key("by");
  if (by.empty()) w.null(); else w.text(by);
  w.key("battery_percent");
  if (battery_ >= 0) w.f32(battery_); else w.null();
  // Critical: the family must see "switched off", never a silent disappearance.
  emit(Kind::PowerOff, w.out, now, true);
  notify_status(false);
}

void Pendant::power_on(const char* reason, uint64_t now) {
  // A real power cycle: new boot, RAM state gone. Flash survives: outbox, reminders, content, notes.
  power_ = Power::Active;
  boot_id_ = new_uuid();
  core_ = Core{};
  button_.on_boot(false);
  utc_known_ = false;  // ship mode stops the RTC; reminders wait for the next time.sync
  voice_ = Voice::Idle;
  battery_warn_level_ = 0;
  low_battery_warned_ = false;
  last_heartbeat_ = now;
  last_motion_ = now;
  find_until_ = 0;
  for (auto& r : reminders_) if (r.st == Reminder::St::Ringing) r.st = Reminder::St::Waiting;
  log("power on (" + std::string(reason) + "), boot " + uuid_str(boot_id_));
  say("power_on", "Hello. I'm on.");
  haptic("double");
  cbor::Writer w;
  w.map(3);
  w.key("reason"); w.text(reason);
  w.key("previous_off_reason");
  if (off_reason_.empty()) w.null(); else w.text(off_reason_);
  w.key("battery_percent");
  if (battery_ >= 0) w.f32(battery_); else w.null();
  emit(Kind::PowerOn, w.out, now, false);
  off_reason_.clear();
}

void Pendant::tick(uint64_t now) {
  if (power_ == Power::Off) return;
  if (power_ == Power::PoweringOff && now >= power_off_at_) {
    power_ = Power::Off;
    if (connected_) {
      connected_ = link_ready_ = false;
      for (auto& it : outbox_) it.sent = false;
      downloads_.clear();
      uploads_.clear();
    }
    log("off (" + off_reason_ + "): radio, sensors and LEDs off; " + std::to_string(outbox_.size()) +
        " event(s) kept in flash. Put on the charger to wake.");
    return;
  }
  const Gesture g = button_.tick(now);
  if (g != Gesture::None) on_gesture(g, now);

  // Hold feedback: a tick each second so the wearer feels the SOS building.
  const float hp = button_.hold_progress(now);
  if (hp > 0.f) {
    const uint64_t mark = static_cast<uint64_t>(hp * 3.f);
    if (mark > hold_tick_mark_) { hold_tick_mark_ = mark; haptic("tick"); }
  }

  const State& s = core_.state();
  // Fall countdown: no answer before the deadline -> live SOS.
  if (s.phase == Phase::Prealert) {
    if (now >= s.deadline_ms) {
      const Uuid inc = new_uuid();
      after_sos_start(core_.tick(now, id(uuid_str(inc).c_str())), inc, "fall_candidate_confirmed", now);
    } else if (now >= fall_prompt_at_) {
      fall_prompt_at_ = now + 7000;
      say("fall_check", "Are you okay? Press the button if you are fine.");
      haptic("long");
    }
  }
  if (buzzer_ && now - sos_started_ > kBuzzerMs) set_buzzer(false);

  // Reminders (need trusted time from the phone).
  if (utc_known_ && power_ != Power::PoweringOff) {
    const int64_t utc = utc_now(now);
    const bool busy = s.phase != Phase::Ready && s.phase != Phase::Resolved;
    bool ringing = false;
    for (auto& r : reminders_) {
      if (r.st != Reminder::St::Ringing) continue;
      ringing = true;
      if (now - r.ring_started >= kReminderWindowMs) {
        if (r.repeat && r.attempts < kReminderMaxAttempts) {
          r.st = Reminder::St::Waiting;
          r.next_utc = utc + kReminderRepeatMs;
          log("reminder unanswered, will repeat in 5 min (try " + std::to_string(r.attempts) + "/3)");
        } else {
          respond_reminder(r, "no_response", "none", now);
        }
        ringing = false;
      }
    }
    if (!ringing && !busy && voice_ == Voice::Idle) {
      for (auto& r : reminders_) {
        if (r.st == Reminder::St::Waiting && r.next_utc <= utc) { ring(r, now); break; }
      }
    }
  }

  // Reminder voice answer window: opens once the spoken reminder has finished (no echo capture).
  if (reminder_window_at_ && now >= reminder_window_at_) {
    reminder_window_at_ = 0;
    bool still = false;
    for (const auto& r : reminders_) if (r.st == Reminder::St::Ringing) still = true;
    if (still && !privacy_ && linked() && voice_ == Voice::Idle) open_mic(now, 0, "reminder answer window");
  }

  if (voice_ == Voice::Listening && now - voice_started_ > kListenTimeoutMs) end_utterance("10 s limit", now);
  if (session_ && voice_ == Voice::Idle && now >= session_until_) {
    end_session((std::to_string(follow_up_ms_ / 1000) + " s without speech").c_str());
  }
  if (voice_ == Voice::Recording && now - voice_started_ > kNoteMaxMs + 4000) finish_note(true, now);

  // Resting: nobody has moved the pendant for 30 min (on a table, or a very still sleeper). Fall
  // detection, the button and reminders keep working; LEDs stay dark and heartbeats slow down.
  if (power_ == Power::Active && !charging_ && now - last_motion_ >= kRestAfterMs && voice_ == Voice::Idle &&
      !playing_ && !speaker_ && !sos_busy() && uploads_.empty() && downloads_.empty()) {
    power_ = Power::Resting;
    log("resting: no movement for 30 min (low-power mode)");
  }
  const uint64_t hb = power_ == Power::Resting ? kRestHeartbeatMs : kHeartbeatMs;
  if (connected_ && link_ready_ && now - last_heartbeat_ >= hb) heartbeat(now);
  pump_uploads();
  flush_outbox(now);
  notify_status(false);
}

// ------------------------------------------------------------------ behaviour

void Pendant::on_gesture(Gesture g, uint64_t now) {
  const State& s = core_.state();
  const bool sos_active = active(s.phase);
  Reminder* ringing = nullptr;
  for (auto& r : reminders_) if (r.st == Reminder::St::Ringing) ringing = &r;

  if (g == Gesture::Hold) {
    log("gesture: hold 4 s");
    const Uuid inc = new_uuid();
    after_sos_start(core_.manual_sos(id(uuid_str(inc).c_str())), inc, "manual_button", now);
    return;
  }
  if (g == Gesture::Tap) {
    log("gesture: tap");
    if (s.phase == Phase::Prealert) {
      core_.cancel();
      fall_pending_ = false;
      cbor::Writer w;
      w.map(2);
      w.key("fall_id"); w.bytes(fall_id_.data(), 16);
      w.key("reason"); w.text("wearer_ok");
      emit(Kind::FallDismissed, w.out, now, true);
      say("fall_ok", "Okay. I'm glad you're fine.");
      haptic("double");
      return;
    }
    if (now < find_until_) { find_until_ = 0; set_buzzer(false); return; }
    if (sos_active) { haptic("tick"); return; }
    if (ringing) { respond_reminder(*ringing, "taken", "button", now); return; }
    if (voice_ == Voice::Recording) { finish_note(true, now); return; }
    if (voice_ == Voice::Listening) {
      if (audio_seen_) end_utterance("second tap", now); else voice_end(40, now);
      return;
    }
    if (voice_ == Voice::Speaking) {
      send_control({PlaybackInterrupt});
      voice_ = Voice::Idle;
      effects_.push_back({"stop_speech", "", ""});
      return;
    }
    if (playing_) { stop_recite("wearer_stopped", now); return; }
    if (speaker_) { revoke_speaker("wearer_stopped"); return; }  // a tap stops the phone's music first
    talk(now);
    return;
  }
  if (g == Gesture::DoubleTap) {
    log("gesture: double tap");
    if (sos_active && s.mode == Mode::Live) {
      if (core_.cancel() & CancelRequest) {
        cbor::Writer w;
        w.map(1);
        w.key("reason"); w.text("wearer_double_tap");
        emit(Kind::SosCancelRequested, w.out, now, true, &incident_);
        set_buzzer(false);
        say("sos_cancel", "I've told your family it may be a false alarm.");
      }
      return;
    }
    if (ringing) {
      ringing->st = Reminder::St::Waiting;
      ringing->next_utc = utc_now(now) + kSnoozeMs;
      respond_reminder(*ringing, "snoozed", "button", now);
      ringing->st = Reminder::St::Waiting;  // snooze keeps it alive
      return;
    }
    if (playing_) { stop_recite("wearer_stopped", now); return; }
    if (speaker_) { revoke_speaker("wearer_stopped"); return; }
    for (const auto& it : flash_.items()) {
      if (it.part == Part::Library && it.complete) { play_track({it.id, it.title}, now); return; }
    }
    say("no_bhajan", "There are no bhajans on me yet.");
  }
}

void Pendant::after_sos_start(uint32_t actions, const Uuid& inc, const char* trigger, uint64_t now) {
  if (actions & DrillInterrupted) log("drill interrupted by a live SOS");
  if (!(actions & CreateEvent)) {
    if (actions & Feedback) haptic("tick");
    return;
  }
  const bool drill = core_.state().mode == Mode::Drill;
  incident_ = inc;
  sos_started_ = now;
  ack_by_.clear();
  if (playing_) stop_recite("sos", now);
  revoke_speaker("sos");  // SOS owns the speaker
  cancel_voice(now);
  reminder_window_at_ = 0;
  if (power_ == Power::PoweringOff && off_reason_ != "battery_empty") { power_ = Power::Active; log("power-off cancelled: SOS"); }
  for (auto& r : reminders_) {
    if (r.st == Reminder::St::Ringing) { r.st = Reminder::St::Waiting; r.next_utc = utc_now(now) + kReminderRepeatMs; }
  }
  const bool from_fall = std::string(trigger) == "fall_candidate_confirmed" && fall_pending_;
  cbor::Writer w;
  w.map(from_fall ? 5 : 4);
  w.key("trigger"); w.text(trigger);
  w.key("location"); write_location_none(w);
  w.key("battery_percent");
  if (battery_ >= 0) w.f32(battery_); else w.null();
  w.key("model_version");
  if (from_fall) w.text(FallDetector::kAlgorithm); else w.null();
  if (from_fall) { w.key("fall_id"); w.bytes(fall_id_.data(), 16); }
  fall_pending_ = false;
  emit(Kind::SosCreated, w.out, now, true, &incident_, drill ? &drill_ : nullptr);
  if (drill) {
    say("drill", "This is a practice alert.");
  } else {
    set_buzzer(true);
    say("sos_calling", linked() ? "Calling your family for help." :
        "Your phone is not nearby. The alarm is on and I will keep trying to reach your family.");
  }
  haptic("sos");
}

void Pendant::on_fall(uint64_t now) {
  const uint32_t a = core_.fall_candidate(now);
  last_fall_ = fall_.features();
  if (!(a & Feedback)) { log("fall candidate ignored: SOS already active"); return; }
  if (a & DrillInterrupted) log("drill interrupted by a fall check");
  fall_pending_ = true;
  fall_id_ = new_uuid();
  fall_prompt_at_ = now;  // tick() speaks the prompt now and every 7 s
  if (playing_) stop_recite("fall_check", now);
  revoke_speaker("fall_check");
  cancel_voice(now);
  reminder_window_at_ = 0;
  const FallFeatures& f = last_fall_;
  cbor::Writer w;
  w.map(5);
  w.key("fall_id"); w.bytes(fall_id_.data(), 16);
  w.key("algorithm"); w.text(FallDetector::kAlgorithm);
  w.key("confidence"); w.f32(f.confidence);
  w.key("countdown_s"); w.uint(20);
  w.key("features");
  w.map(5);
  w.key("freefall_ms"); w.uint(f.freefall_ms);
  w.key("impact_peak_g"); w.f32(f.impact_peak_g);
  w.key("post_impact_still_s"); w.f32(f.post_impact_still_s);
  w.key("orientation_change_deg"); w.f32(f.orientation_change_deg);
  w.key("baro_drop_m");
  if (std::isnan(f.baro_drop_m)) w.null(); else w.f32(f.baro_drop_m);
  emit(Kind::FallDetected, w.out, now, true);
}

void Pendant::ring(Reminder& r, uint64_t now) {
  r.st = Reminder::St::Ringing;
  r.ring_started = now;
  ++r.attempts;
  revoke_speaker("reminder");  // the clip needs the speaker; the phone resumes when the person wants
  if (playing_ && !paused_for_reminder_) {
    paused_for_reminder_ = true;
    effects_.push_back({"pause", track_.id, ""});
  }
  haptic("reminder");
  // The pendant cannot synthesise speech: it plays the clip the phone pre-rendered for this reminder.
  // Without one (clip not copied yet) it falls back to a stored generic prompt.
  uint64_t spoken_ms;
  const StoredItem* clip = r.clip_id.empty() ? nullptr : flash_.find(r.clip_id);
  if (clip && clip->complete) {
    effects_.push_back({"clip", r.clip_id, r.text});
    spoken_ms = clip->duration_ms ? clip->duration_ms : clip_ms_for(r.text);
  } else {
    const std::string generic = "You have a reminder. Your phone has the details.";
    say("reminder_generic", generic);
    spoken_ms = clip_ms_for(generic);
    log("reminder clip missing on flash: generic prompt played");
  }
  // Then a short voice window so the wearer can answer "taken" / "later" without tapping first
  // (a tap during a ringing reminder already means "taken"). It opens only after the reminder has
  // been spoken, so the microphone does not record the pendant's own speaker.
  reminder_window_at_ = now + spoken_ms;
  cbor::Writer w;
  w.map(3);
  w.key("reminder_id"); w.bytes(r.id.data(), 16);
  w.key("due_at"); w.uint(static_cast<uint64_t>(r.due_utc));
  w.key("attempt"); w.uint(r.attempts);
  emit(Kind::ReminderFired, w.out, now, false);
}

void Pendant::respond_reminder(Reminder& r, const char* response, const char* via, uint64_t now) {
  const std::string resp(response);
  reminder_window_at_ = 0;
  if (voice_ == Voice::Listening) end_utterance("reminder answered", now, true);  // close the voice window
  if (resp != "snoozed") r.st = Reminder::St::Done;
  if (resp == "taken") {
    confirm_until_ = now + 2500;
    say("reminder_taken", "Thank you. Marked as done.");
    haptic("double");
  } else if (resp == "snoozed") {
    say("reminder_snoozed", "I'll remind you again in ten minutes.");
    haptic("tick");
  }
  cbor::Writer w;
  w.map(5);
  w.key("reminder_id"); w.bytes(r.id.data(), 16);
  w.key("due_at"); w.uint(static_cast<uint64_t>(r.due_utc));
  w.key("response"); w.text(resp);
  w.key("via"); w.text(via);
  w.key("attempt"); w.uint(r.attempts);
  emit(Kind::ReminderResponded, w.out, now, resp == "no_response");
  if (paused_for_reminder_) {
    paused_for_reminder_ = false;
    if (playing_) effects_.push_back({"resume", track_.id, ""});
  }
}

void Pendant::play_track(const Track& t, uint64_t now) {
  if (active(core_.state().phase) || core_.state().phase == Phase::Prealert) return;
  const StoredItem* item = flash_.find(t.id);
  if (!item || !item->complete || item->part != Part::Library) {
    say("track_missing", "That bhajan is not on me yet.");
    log("recite: " + t.id + " is not on flash");
    return;
  }
  if (playing_) stop_recite("replaced", now);
  revoke_speaker("replaced");
  playing_ = true;
  track_ = {item->id, item->title};
  track_started_ = now;
  effects_.push_back({"play", t.id, t.title});
  log("recite: playing " + t.title);
}

void Pendant::stop_recite(const char* reason, uint64_t now) {
  if (!playing_) return;
  playing_ = false;
  paused_for_reminder_ = false;
  effects_.push_back({"stop", track_.id, reason});
  cbor::Writer w;
  w.map(4);
  w.key("track_id"); w.text(track_.id);
  w.key("title"); w.text(track_.title);
  w.key("duration_ms"); w.uint(now - track_started_);
  w.key("end_reason"); w.text(reason);
  emit(Kind::ReciteSession, w.out, now, false);
}

void Pendant::set_speaker(bool on, const char* reason) {
  if (on == speaker_) return;
  speaker_ = on;
  effects_.push_back({"speaker", on ? "on" : "off", reason});
  log(std::string("speaker mode ") + (on ? "on: the phone may stream music here" : "off") + " (" + reason + ")");
  notify_status(false);
}

void Pendant::speaker_reply(const char* reason) {
  cbor::Writer w;
  w.map(2);
  w.key("on"); w.boolean(speaker_);
  w.key("reason"); w.text(reason);
  send_reply(Reply::SpeakerState, w.out);
}

void Pendant::revoke_speaker(const char* reason) {
  if (!speaker_) return;
  set_speaker(false, reason);
  speaker_reply(reason);
}

void Pendant::talk(uint64_t now) {
  if (privacy_) {
    say("mic_off", "Microphone is off. Slide the switch to talk.");
    haptic("no");
    return;
  }
  if (!linked()) {
    start_note(now);  // no phone: record a message instead of refusing
    return;
  }
  haptic("tick");
  open_mic(now, 0, "press-to-talk");
}

void Pendant::set_buzzer(bool on) {
  if (on == buzzer_) return;
  buzzer_ = on;
  effects_.push_back({"buzzer", on ? "on" : "off", ""});
}

// ------------------------------------------------------------------ BLE

void Pendant::send_control(std::vector<uint8_t> bytes) {
  if (!connected_ || !link_ready_) return;
  packets_.push_back({Control, std::move(bytes)});
}

void Pendant::on_control(const uint8_t* p, size_t n, uint64_t now) {
  if (n == 0) return;
  switch (p[0]) {
    case LinkReady:
      if (n != 3) { log("LINK_READY: bad length"); return; }
      mtu_ = static_cast<uint16_t>((p[1] << 8) | p[2]);
      link_ready_ = true;
      log("LINK_READY mtu " + std::to_string(mtu_));
      // HELLO: adpcm, 16 kHz, mono, 20 ms frames, 64 kbit/s — same encoding as the app expects.
      send_control({Hello, 2, 0x3e, 0x80, 1, 20, 0x02, 0x80});
      notify_status(true);
      heartbeat(now);
      send_inventory();  // what is on flash, so the phone knows what to copy, play or fetch
      flush_outbox(now);
      break;
    case HelloAck: log("HELLO_ACK"); break;
    case PlaybackEnd:
      if (voice_ == Voice::Speaking) { voice_ = Voice::Idle; arm_follow_up(now); }
      log("PLAYBACK_END");
      break;
    case OpError: log("phone error: " + std::string(reinterpret_cast<const char*>(p + 1), n - 1)); break;
    default: log("unknown control opcode " + std::to_string(p[0]));
  }
}

void Pendant::on_command(const ble::Reassembler::Message& m, uint64_t now) {
  // Command = CBOR map {1: code, 2: body map (text keys), 3: signature text (signed commands)}.
  // First pass: code and signature. Second pass (below): the body.
  cbor::Reader r(m.payload.data(), m.payload.size());
  const size_t top = r.map();
  uint64_t code = 0;
  std::string sig;
  for (size_t i = 0; i < top && r.ok; ++i) {
    const uint64_t k = r.uint();
    if (k == 1) code = r.uint();
    else if (k == 3) sig = r.text();
    else r.skip();
  }
  if (!r.ok) { log("command: malformed CBOR"); return; }

  // Signed commands: SIM accepts the published simulator key marker only. Real Ed25519
  // verification (contracts/authenticated_relay.yaml) replaces this on hardware.
  const bool verified = m.kind == ble::SignedCommand && sig.rfind("sim-ed25519:", 0) == 0;

  // Walk to the body map again.
  cbor::Reader b(m.payload.data(), m.payload.size());
  const size_t n2 = b.map();
  bool found = false;
  for (size_t i = 0; i < n2 && b.ok; ++i) {
    if (b.uint() == 2) { found = true; break; }
    b.skip();
  }
  const size_t fields = found ? b.map() : 0;
  if (found && !b.ok) { log("command: body is not a map"); return; }

  const Cmd cmd = static_cast<Cmd>(code);
  std::string by, phase, title, track_id, response, content_id, ckind, codec;
  Uuid u{};
  bool have_uuid = false;
  uint64_t num = 0, revision = 0, due = 0, tid = 0, size = 0, duration = 0;
  int64_t follow_up = -1;
  bool on = false, have_on = false;
  std::array<uint8_t, 32> sha{};
  bool have_sha = false;
  std::vector<Reminder> items;
  std::vector<Uuid> ids;

  for (size_t i = 0; i < fields && b.ok; ++i) {
    const std::string key = b.text();
    if (key == "utc_ms" || key == "volume_max") num = b.uint();
    else if (key == "follow_up_ms") follow_up = static_cast<int64_t>(b.uint());
    else if (key == "on") {  // not a bool: skipped, so speaker.mode still gets its "bad_request" answer
      if (b.peek() == cbor::Type::Bool) { on = b.boolean(); have_on = true; } else b.skip();
    }
    else if (key == "revision") revision = b.uint();
    else if (key == "due_at") due = b.uint();
    else if (key == "by") by = b.text();
    else if (key == "phase") phase = b.text();
    else if (key == "title") title = b.text();
    else if (key == "track_id") track_id = b.text();
    else if (key == "response") response = b.text();
    else if (key == "version") schedule_version_ = b.text();
    else if (key == "incident_id" || key == "drill_id" || key == "reminder_id" || key == "note_id") have_uuid = read_uuid(b, u);
    else if (key == "transfer_id") tid = b.uint();
    else if (key == "content_id") content_id = b.text();
    else if (key == "kind") ckind = b.text();
    else if (key == "codec") codec = b.text();
    else if (key == "size") size = b.uint();
    else if (key == "duration_ms") duration = b.uint();
    else if (key == "sha256") {
      auto s = b.bytes();
      have_sha = b.ok && s.size() == 32;
      for (size_t j = 0; have_sha && j < 32; ++j) sha[j] = s[j];
    } else if (key == "ids") {
      const size_t c = b.array();
      for (size_t j = 0; j < c && b.ok; ++j) { Uuid x{}; if (read_uuid(b, x)) ids.push_back(x); }
    } else if (key == "items") {
      const size_t c = b.array();
      for (size_t j = 0; j < c && b.ok; ++j) {
        Reminder rem;
        const size_t f = b.map();
        for (size_t q = 0; q < f && b.ok; ++q) {
          const std::string ik = b.text();
          if (ik == "reminder_id") read_uuid(b, rem.id);
          else if (ik == "due_at") rem.due_utc = static_cast<int64_t>(b.uint());
          else if (ik == "text") rem.text = b.text();
          else if (ik == "repeat_until_confirmed") rem.repeat = b.boolean();
          else if (ik == "clip_id") rem.clip_id = b.text();
          else b.skip();
        }
        rem.next_utc = rem.due_utc;
        items.push_back(rem);
      }
    } else {
      b.skip();
    }
  }
  if (!b.ok) { log("command: malformed body"); return; }

  switch (cmd) {
    case Cmd::TimeSync:
      utc_offset_ = static_cast<int64_t>(num) - static_cast<int64_t>(now);
      utc_known_ = true;
      log("time.sync: trusted UTC set");
      break;
    case Cmd::EventReceipt: {
      size_t before = outbox_.size();
      for (const auto& x : ids) {
        for (size_t j = 0; j < outbox_.size(); ++j) {
          if (outbox_[j].event_id == x) { outbox_.erase(outbox_.begin() + static_cast<long>(j)); break; }
        }
      }
      log("event.receipt: " + std::to_string(before - outbox_.size()) + " event(s) confirmed by the server");
      break;
    }
    case Cmd::SosUpdate: {
      if (!have_uuid) { log("sos.update: missing incident_id"); break; }
      Phase p = phase == "server_accepted" ? Phase::ServerAccepted
                : phase == "human_ack"     ? Phase::HumanAck
                : phase == "resolved"      ? Phase::Resolved
                                           : Phase::Ready;
      // V0 decision (2026-12-06): the backend does not sign yet, so sos.update from the linked phone is accepted
      // signed or not. The reducer still requires the current incident, a higher revision and no going back.
      const uint32_t a = core_.update(id(uuid_str(u).c_str()), core_.state().mode, p,
                                      static_cast<uint32_t>(revision), kAcceptUnsignedSosUpdate || verified);
      if (!(a & Feedback)) {
        log("sos.update ignored (stale, wrong incident or regression)");
        break;
      }
      log("sos.update -> " + phase + " rev " + std::to_string(revision));
      const bool drill = core_.state().mode == Mode::Drill;
      if (p == Phase::HumanAck) {
        ack_by_ = by;
        ack_until_ = now + 15000;
        set_buzzer(false);
        haptic("double");
        if (drill) say("drill_done", "Practice complete. " + (by.empty() ? std::string("Your family") : by) + " saw it. Well done.");
        else say("sos_ack", "Help is coming. " + (by.empty() ? std::string("Your family") : by) + " has seen your alert.");
      } else if (p == Phase::Resolved) {
        set_buzzer(false);
      }
      break;
    }
    case Cmd::ReminderSchedule: {
      // Keep the state of occurrences we already rang or answered.
      for (auto& it : items) {
        for (const auto& old : reminders_) {
          if (old.id == it.id && old.due_utc == it.due_utc) { it = old; break; }
        }
      }
      reminders_ = std::move(items);
      log("reminder.schedule " + schedule_version_ + ": " + std::to_string(reminders_.size()) + " upcoming");
      collect_clips();
      break;
    }
    case Cmd::RecitePlay: play_track({track_id, title.empty() ? track_id : title}, now); break;
    case Cmd::ReciteStop: stop_recite("phone_stopped", now); break;
    case Cmd::Settings:
      if (num) volume_max_ = static_cast<uint8_t>(num > 100 ? 100 : num);
      log("settings: max volume " + std::to_string(volume_max_));
      if (follow_up >= 0) {
        // 0 turns hands-free follow-ups off; otherwise 3–20 s.
        follow_up_ms_ = follow_up == 0 ? 0 : static_cast<uint32_t>(follow_up < 3000 ? 3000 : follow_up > 20000 ? 20000 : follow_up);
        if (!follow_up_ms_) end_session("turned off in settings");
        log("settings: hands-free follow-up " + std::to_string(follow_up_ms_) + " ms");
      }
      break;
    case Cmd::ContentBegin: {
      const uint16_t t = static_cast<uint16_t>(tid);
      const Part part = ckind == "reminder_clip" ? Part::ReminderClips : Part::Library;
      if (content_id.empty() || !have_sha || size == 0 || (ckind != "track" && ckind != "reminder_clip")) {
        content_result(t, content_id, "bad_request", 0);
        break;
      }
      // One decoder on the pendant: everything stored is ADPCM in whole 164-byte frames.
      if (codec != kAudioCodec || size % kAdpcmFrameBytes != 0) {
        content_result(t, content_id, "bad_request", 0, "codec must be ima-adpcm-16k in whole 164-byte frames");
        log("content.begin " + content_id + ": refused (codec " + (codec.empty() ? "?" : codec) + ", " + std::to_string(size) + " B)");
        break;
      }
      if (StoredItem* old = flash_.find(content_id)) {
        if (old->complete && old->sha == sha) { content_result(t, content_id, "already_stored", old->size); break; }
        const bool same = !old->complete && old->sha == sha && old->size == size;
        if (same) {  // resume an interrupted copy where it stopped
          for (auto& d : downloads_) if (d.id == content_id) d.tid = t;
          bool tracked = false;
          for (const auto& d : downloads_) if (d.id == content_id) tracked = true;
          if (!tracked) downloads_.push_back({t, content_id});
          content_result(t, content_id, "ready", old->received, "resume");
          break;
        }
        if (old->factory) { content_result(t, content_id, "protected", 0); break; }
        if (playing_ && track_.id == content_id) stop_recite("replaced", now);
        flash_.remove(content_id);
      }
      StoredItem item;
      item.id = content_id;
      item.part = part;
      item.title = title;
      item.codec = codec;
      item.size = static_cast<uint32_t>(size);
      item.duration_ms = static_cast<uint32_t>(duration ? duration : size / kAdpcmFrameBytes * kAdpcmFrameMs);
      if (part == Part::ReminderClips) item.data.reserve(size);
      item.sha = sha;
      if (!flash_.allocate(std::move(item))) {
        content_result(t, content_id, "no_space", flash_.free_bytes(part));
        log("content.begin " + content_id + ": not enough space in " + part_name(part));
        break;
      }
      downloads_.push_back({t, content_id});
      content_result(t, content_id, "ready", 0);
      log("content.begin " + content_id + " (" + std::to_string(size) + " B → " + part_name(part) + ")");
      break;
    }
    case Cmd::ContentCommit: {
      const uint16_t t = static_cast<uint16_t>(tid);
      std::string cid;
      for (size_t j = 0; j < downloads_.size(); ++j) {
        if (downloads_[j].tid == t) { cid = downloads_[j].id; downloads_.erase(downloads_.begin() + static_cast<long>(j)); break; }
      }
      StoredItem* it = cid.empty() ? nullptr : flash_.find(cid);
      if (!it) { content_result(t, cid, "unknown_transfer", 0); break; }
      const bool size_ok = it->received == it->size;
      const auto got = it->running.finish();
      if (!size_ok || got != it->sha) {
        const uint32_t rec = it->received;
        flash_.remove(cid);
        content_result(t, cid, size_ok ? "hash_mismatch" : "incomplete", rec);
        log("content.commit " + cid + ": rejected (" + (size_ok ? "SHA-256 mismatch" : "size mismatch") + ")");
        break;
      }
      it->complete = true;
      content_result(t, cid, "stored", it->size);
      log("content stored: " + cid + " (" + std::to_string(it->size) + " B)");
      send_inventory();
      break;
    }
    case Cmd::ContentDelete: {
      const StoredItem* it = flash_.find(content_id);
      if (!it) { content_result(0, content_id, "not_found", 0); break; }
      if (it->factory) { content_result(0, content_id, "protected", 0); break; }
      if (playing_ && track_.id == content_id) stop_recite("deleted", now);
      flash_.remove(content_id);
      content_result(0, content_id, "deleted", 0);
      send_inventory();
      break;
    }
    case Cmd::ContentList: send_inventory(); break;
    case Cmd::SpeakerMode: {
      // The phone asks to stream music to the pendant (on) or is done (off). Always answered with speaker.state.
      if (!have_on) { log("speaker.mode: no 'on'"); speaker_reply("bad_request"); break; }
      if (!on) { set_speaker(false, "phone"); speaker_reply("phone"); break; }
      bool ringing = false;
      for (const auto& r : reminders_) ringing = ringing || r.st == Reminder::St::Ringing;
      const char* refused = !le_audio_ ? "unsupported"
                          : sos_busy() ? "sos"
                          : ringing ? "reminder"
                          : voice_ != Voice::Idle ? "voice"
                          : power_ == Power::PoweringOff ? "power_off"
                          : nullptr;
      if (refused) { log(std::string("speaker.mode on refused: ") + refused); speaker_reply(refused); break; }
      if (playing_) stop_recite("replaced", now);  // the phone's music replaces a bhajan from flash
      set_speaker(true, "phone");
      speaker_reply("phone");
      break;
    }
    case Cmd::NoteFetch: {
      const std::string nid = have_uuid ? uuid_str(u) : "";
      const StoredItem* it = nid.empty() ? nullptr : flash_.find(nid);
      if (!it || !it->complete || it->part != Part::Notes) { content_result(static_cast<uint16_t>(tid), nid, "not_found", 0); break; }
      uploads_.push_back({static_cast<uint16_t>(tid), nid, 0});
      content_result(static_cast<uint16_t>(tid), nid, "sending", it->size);
      break;
    }
    case Cmd::NoteDelete: {
      const std::string nid = have_uuid ? uuid_str(u) : "";
      const StoredItem* it = nid.empty() ? nullptr : flash_.find(nid);
      if (it && it->part == Part::Notes) {
        flash_.remove(nid);
        content_result(0, nid, "deleted", 0);
        log("voice note " + nid.substr(0, 8) + " deleted: the backend has it");
        send_inventory();
      }
      break;
    }
    case Cmd::PowerOffCmd:
      // Storage/shipping mode. Signed: only the backend (caregiver app → server) can switch it off.
      if (!verified) { log("power.off ignored (not signed)"); break; }
      if (sos_busy()) { log("power.off refused: SOS or fall check active"); break; }
      begin_power_off("ship_mode", by, now);
      break;
    case Cmd::FindPendant:
      find_until_ = now + 10000;
      effects_.push_back({"tone", "find", ""});
      haptic("long");
      break;
    case Cmd::DrillStart: {
      if (!verified || !have_uuid) { log("drill.start ignored (not signed)"); break; }
      drill_ = u;
      const Uuid inc = new_uuid();
      after_sos_start(core_.start_drill(id(uuid_str(inc).c_str())), inc, "drill", now);
      break;
    }
    case Cmd::VoiceSos: {
      const Uuid inc = new_uuid();
      after_sos_start(core_.manual_sos(id(uuid_str(inc).c_str())), inc, "local_voice_intent", now);
      break;
    }
    case Cmd::ReminderRespond:
      for (auto& rem : reminders_) {
        if (have_uuid && rem.id == u && rem.due_utc == static_cast<int64_t>(due) && rem.st == Reminder::St::Ringing) {
          respond_reminder(rem, response.c_str(), "voice", now);
        }
      }
      break;
    default:
      log("unknown command " + std::to_string(code));
  }
  notify_status(false);
}

void Pendant::flush_outbox(uint64_t now) {
  if (!linked()) return;
  for (auto& it : outbox_) {
    if (it.sent && now - it.sent_at < kResendMs) continue;
    for (auto& f : ble::fragment(ble::Event, it.msg_id, it.cbor, mtu_)) packets_.push_back({EventCh, std::move(f)});
    it.sent = true;
    it.sent_at = now;
  }
}

// ------------------------------------------------------------------ content (CONTENT characteristic)

// Phone -> pendant data: [transfer_id u16 LE][offset u32 LE][bytes…], written without response.
void Pendant::on_content(const uint8_t* p, size_t n, uint64_t now) {
  (void)now;
  if (n < 6) return;
  const uint16_t t = static_cast<uint16_t>(p[0] | (p[1] << 8));
  const uint32_t off = static_cast<uint32_t>(p[2]) | (static_cast<uint32_t>(p[3]) << 8) |
                       (static_cast<uint32_t>(p[4]) << 16) | (static_cast<uint32_t>(p[5]) << 24);
  std::string cid;
  for (const auto& d : downloads_) if (d.tid == t) cid = d.id;
  StoredItem* it = cid.empty() ? nullptr : flash_.find(cid);
  if (!it) return;  // unknown or finished transfer: ignore (the phone learns from content.result)
  if (off != it->received) {
    // A packet was lost (or the phone resent): tell it where to continue. Sent once per gap.
    if (off > it->received) content_result(t, cid, "bad_offset", it->received);
    return;
  }
  const size_t len = n - 6;
  if (it->received + len > it->size) {
    content_result(t, cid, "too_long", it->received);
    return;
  }
  it->running.update(p + 6, len);
  if (it->part == Part::ReminderClips) it->data.insert(it->data.end(), p + 6, p + 6 + len);  // played when it rings
  it->received += static_cast<uint32_t>(len);
}

void Pendant::send_reply(Reply code, const std::vector<uint8_t>& body) {
  if (!linked()) return;
  cbor::Writer w;
  w.map(2);
  w.uint(1); w.uint(static_cast<uint8_t>(code));
  w.uint(2);
  w.out.insert(w.out.end(), body.begin(), body.end());
  for (auto& f : ble::fragment(ble::Reply, ++msg_id_, w.out, mtu_)) packets_.push_back({EventCh, std::move(f)});
}

void Pendant::content_result(uint16_t tid, const std::string& id, const char* result, uint32_t bytes, const char* detail) {
  cbor::Writer w;
  w.map(detail && *detail ? 5 : 4);
  w.key("transfer_id"); w.uint(tid);
  w.key("content_id"); w.text(id);
  w.key("result"); w.text(result);
  w.key("bytes"); w.uint(bytes);
  if (detail && *detail) { w.key("detail"); w.text(detail); }
  send_reply(Reply::ContentResult, w.out);
}

namespace {
const char* item_kind(Part p) {
  return p == Part::Library ? "track" : p == Part::ReminderClips ? "reminder_clip" : p == Part::Notes ? "voice_note" : "other";
}
}  // namespace

void Pendant::send_inventory() {
  uint32_t ob = 0;
  for (const auto& it : outbox_) ob += static_cast<uint32_t>(it.cbor.size());
  flash_.set_fixed_used(Part::Outbox, ob);
  const auto& items = flash_.items();
  cbor::Writer w;
  w.map(3);
  w.key("flash_bytes"); w.uint(flash_.layout().total);
  w.key("partitions");
  w.array(static_cast<size_t>(Part::Count));
  for (size_t i = 0; i < static_cast<size_t>(Part::Count); ++i) {
    const Part p = static_cast<Part>(i);
    w.map(3);
    w.key("name"); w.text(part_name(p));
    w.key("size"); w.uint(flash_.capacity(p));
    w.key("used"); w.uint(flash_.used(p));
  }
  w.key("items");
  w.array(items.size());
  for (const auto& it : items) {
    w.map(7);
    w.key("content_id"); w.text(it.id);
    w.key("kind"); w.text(item_kind(it.part));
    w.key("title"); w.text(it.title);
    w.key("bytes"); w.uint(it.size);
    w.key("duration_ms"); w.uint(it.duration_ms);
    w.key("complete"); w.boolean(it.complete);
    w.key("factory"); w.boolean(it.factory);
  }
  send_reply(Reply::Inventory, w.out);
}

// Pendant -> phone voice-note upload on CONTENT notifications, paced per tick like a real radio.
void Pendant::pump_uploads() {
  if (!linked() || uploads_.empty()) return;
  Upload& up = uploads_.front();
  const StoredItem* it = flash_.find(up.id);
  if (!it) { uploads_.erase(uploads_.begin()); return; }
  const size_t chunk = mtu_ > 3 + 6 ? mtu_ - 3 - 6 : 1;
  for (size_t k = 0; k < kUploadPacketsPerTick && up.offset < it->data.size(); ++k) {
    const size_t len = std::min(chunk, it->data.size() - up.offset);
    std::vector<uint8_t> pkt = {static_cast<uint8_t>(up.tid), static_cast<uint8_t>(up.tid >> 8),
                                static_cast<uint8_t>(up.offset), static_cast<uint8_t>(up.offset >> 8),
                                static_cast<uint8_t>(up.offset >> 16), static_cast<uint8_t>(up.offset >> 24)};
    pkt.insert(pkt.end(), it->data.begin() + static_cast<long>(up.offset), it->data.begin() + static_cast<long>(up.offset + len));
    packets_.push_back({ContentCh, std::move(pkt)});
    up.offset += static_cast<uint32_t>(len);
  }
  if (up.offset >= it->data.size()) {
    static const char* hex = "0123456789abcdef";
    std::string sha;
    for (uint8_t b : it->sha) { sha += hex[b >> 4]; sha += hex[b & 15]; }
    const uint16_t t = up.tid;
    const std::string id = up.id;
    const uint32_t size = it->size;
    uploads_.erase(uploads_.begin());
    content_result(t, id, "sent", size, sha.c_str());
  }
}

// Reminder clips no longer referenced by the 48 h schedule are deleted to free space.
void Pendant::collect_clips() {
  std::vector<std::string> drop;
  for (const auto& it : flash_.items()) {
    if (it.part != Part::ReminderClips) continue;
    bool used = false;
    for (const auto& r : reminders_) if (r.clip_id == it.id && r.st != Reminder::St::Done) used = true;
    for (const auto& d : downloads_) if (d.id == it.id) used = true;
    if (!used) drop.push_back(it.id);
  }
  for (const auto& id : drop) flash_.remove(id);
  if (!drop.empty()) log("freed " + std::to_string(drop.size()) + " old reminder clip(s)");
}

void Pendant::notify_status(bool force) {
  if (!linked()) return;
  const State& s = core_.state();
  std::vector<uint8_t> st = {
      1,
      static_cast<uint8_t>(battery_ < 0 ? 255 : static_cast<int>(std::lround(battery_))),
      static_cast<uint8_t>((charging_ ? 1 : 0) | (privacy_ ? 2 : 0) | (low_battery_warned_ ? 4 : 0) |
                           (utc_known_ ? 8 : 0) | (playing_ ? 16 : 0) |
                           (!downloads_.empty() || !uploads_.empty() ? 32 : 0) | (speaker_ ? 64 : 0)),
      static_cast<uint8_t>(s.phase),
      static_cast<uint8_t>(s.mode),
      static_cast<uint8_t>(outbox_.size() > 255 ? 255 : outbox_.size()),
      static_cast<uint8_t>(voice_),
      static_cast<uint8_t>(power_)};
  if (!force && st == last_status_) return;
  last_status_ = st;
  packets_.push_back({StatusCh, st});
}

// ------------------------------------------------------------------ events

void Pendant::emit(Kind k, const std::vector<uint8_t>& payload, uint64_t now, bool critical, const Uuid* incident,
                   const Uuid* drill) {
  OutboxItem it;
  it.event_id = new_uuid();
  it.kind = k;
  it.critical = critical;
  it.msg_id = ++msg_id_;
  cbor::Writer w;
  w.map(12);
  w.uint(1); w.text(kSchemaVersion);
  w.uint(2); w.bytes(it.event_id.data(), 16);
  w.uint(3); w.text(device_id_);
  w.uint(4); w.bytes(boot_id_.data(), 16);
  w.uint(5); w.uint(++seq_);
  w.uint(6); w.uint(drill ? 1 : 0);
  w.uint(7); w.uint(static_cast<uint8_t>(k));
  w.uint(8);
  if (utc_known_) w.uint(static_cast<uint64_t>(utc_now(now))); else w.null();
  w.uint(9); w.uint(now);
  w.uint(10);
  if (incident) w.bytes(incident->data(), 16); else w.null();
  w.uint(11);
  if (drill) w.bytes(drill->data(), 16); else w.null();
  w.uint(12);
  w.out.insert(w.out.end(), payload.begin(), payload.end());
  it.cbor = std::move(w.out);

  if (outbox_.size() >= kOutboxCapacity) {
    bool dropped = false;
    for (size_t j = 0; j < outbox_.size(); ++j) {
      if (!outbox_[j].critical) {
        log(std::string("outbox full: dropped oldest non-critical ") + kind_name(outbox_[j].kind));
        outbox_.erase(outbox_.begin() + static_cast<long>(j));
        dropped = true;
        break;
      }
    }
    if (!dropped && !critical) { log(std::string("outbox full of critical events: ") + kind_name(k) + " not stored"); return; }
  }
  log(std::string("event ") + kind_name(k) + " #" + std::to_string(seq_) + " (" + std::to_string(it.cbor.size()) +
      " B CBOR)" + (linked() ? "" : " queued: phone not connected"));
  outbox_.push_back(std::move(it));
  flush_outbox(now);
}

void Pendant::heartbeat(uint64_t now) {
  last_heartbeat_ = now;
  cbor::Writer w;
  w.map(8);
  w.key("battery_percent");
  if (battery_ >= 0) w.f32(battery_); else w.null();
  w.key("charging"); w.boolean(charging_);
  w.key("worn"); w.text("unknown");
  w.key("privacy_on"); w.boolean(privacy_);
  w.key("fw_version"); w.text(kFirmwareVersion);
  w.key("outbox_pending"); w.uint(outbox_.size());
  w.key("fall_detector"); w.text(fall_.state_name());
  w.key("sensors");
  w.map(3);
  w.key("imu"); w.text("ok");
  w.key("baro"); w.text("ok");
  w.key("mic"); w.text(privacy_ ? "off" : "ok");
  emit(Kind::Heartbeat, w.out, now, false);
}

// ------------------------------------------------------------------ outputs

std::vector<Packet> Pendant::take_packets() { return std::exchange(packets_, {}); }
std::vector<Effect> Pendant::take_effects() { return std::exchange(effects_, {}); }
std::vector<std::string> Pendant::take_log() { return std::exchange(log_, {}); }

const char* Pendant::voice_state() const {
  return voice_ == Voice::Listening ? "listening" : voice_ == Voice::Speaking ? "speaking" : voice_ == Voice::Recording ? "recording" : "idle";
}

Face Pendant::face(uint64_t now) const {
  Face f;
  const State& s = core_.state();
  auto bank = [&](Rgb c) { for (int i = 1; i < 5; ++i) f.px[i] = c; };
  bool own_px0 = false;

  if (power_ == Power::Off) return f;  // everything dark
  if (power_ == Power::PoweringOff) { f.px[0] = kWhite; f.anim = Anim::Breathe; return f; }
  if (active(s.phase) && s.mode == Mode::Drill) {
    for (auto& p : f.px) p = kMagenta;
    f.anim = s.phase == Phase::HumanAck ? Anim::Solid : Anim::Pulse;
    if (s.phase == Phase::HumanAck) for (auto& p : f.px) p = kGreen;
    return f;
  }
  if (s.phase == Phase::HumanAck) { for (auto& p : f.px) p = kGreen; return f; }
  if (s.phase == Phase::Pending || s.phase == Phase::ServerAccepted) {
    for (auto& p : f.px) p = kRed;
    f.anim = s.phase == Phase::Pending ? Anim::Pulse : Anim::Solid;
    return f;
  }
  if (s.phase == Phase::Prealert) {
    const uint64_t left = s.deadline_ms > now ? s.deadline_ms - now : 0;
    const int lit = static_cast<int>((left * 4 + 19999) / 20000);
    for (int i = 1; i < 5; ++i) f.px[i] = i <= lit ? kAmber : kOff;
    f.px[0] = kAmber;
    f.anim = Anim::Countdown;
    return f;
  }
  const float hp = button_.hold_progress(now);
  if (hp > 0.f) {
    const int lit = static_cast<int>(hp * 4.f);
    for (int i = 1; i < 5; ++i) f.px[i] = i <= lit ? kRed : kOff;
  } else if (now < find_until_) {
    for (auto& p : f.px) p = kWhite;
    f.anim = Anim::Blink;
    own_px0 = true;
  } else if (now < confirm_until_) {
    bank(kGreen);
  } else if ([&] { for (const auto& r : reminders_) if (r.st == Reminder::St::Ringing) return true; return false; }()) {
    bank(kAmber);
    f.anim = Anim::Pulse;
  } else if (voice_ == Voice::Recording) {
    bank(kBlue);
    f.px[0] = kRed;  // px0 red = recording a note to flash
    own_px0 = true;
    f.anim = Anim::Breathe;
  } else if (voice_ == Voice::Listening) {
    bank(kBlue);
    f.px[0] = kBlue;  // px0 = microphone open
    own_px0 = true;
    f.anim = Anim::Breathe;
  } else if (voice_ == Voice::Speaking) {
    bank(kWhite);
    f.anim = Anim::Breathe;
  } else if (playing_ && !paused_for_reminder_) {
    bank(kSaffron);
    f.anim = Anim::Breathe;
  }
  if (!own_px0) {
    if (privacy_) f.px[0] = kOrange;
    else if (low_battery_warned_) { f.px[0] = kRed; if (f.anim == Anim::Solid) f.anim = Anim::Blink; }
    else if (power_ == Power::Resting) f.px[0] = kOff;  // resting: dark to save power
    else f.px[0] = linked() ? kDimGreen : kDimAmber;
  }
  return f;
}

std::string Pendant::state_json(uint64_t now) const {
  const State& s = core_.state();
  const Face f = face(now);
  std::string o = "{";
  o += "\"now_ms\":" + std::to_string(now);
  o += ",\"fw\":"; json_str(o, kFirmwareVersion);
  o += ",\"phase\":\""; o += phase_name(s.phase); o += "\"";
  o += ",\"mode\":\""; o += s.mode == Mode::Drill ? "drill" : "live"; o += "\"";
  if (s.phase == Phase::Prealert) o += ",\"countdown_ms\":" + std::to_string(s.deadline_ms > now ? s.deadline_ms - now : 0);
  o += ",\"ack_by\":"; json_str(o, ack_by_);
  o += ",\"face\":{\"anim\":" + std::to_string(static_cast<int>(f.anim)) + ",\"px\":[";
  for (int i = 0; i < 5; ++i) {
    if (i) o += ',';
    o += "[" + std::to_string(f.px[i].r) + "," + std::to_string(f.px[i].g) + "," + std::to_string(f.px[i].b) + "]";
  }
  o += "]}";
  o += ",\"buzzer\":"; o += buzzer_ ? "true" : "false";
  o += ",\"speaker\":"; o += speaker_ ? "true" : "false";
  o += ",\"hold_progress\":" + std::to_string(button_.hold_progress(now));
  o += ",\"privacy\":"; o += privacy_ ? "true" : "false";
  o += ",\"battery\":" + (battery_ < 0 ? std::string("null") : std::to_string(battery_));
  o += ",\"charging\":"; o += charging_ ? "true" : "false";
  o += ",\"link\":{\"connected\":"; o += connected_ ? "true" : "false";
  o += ",\"ready\":"; o += link_ready_ ? "true" : "false";
  o += ",\"mtu\":" + std::to_string(mtu_) + "}";
  o += ",\"utc_known\":"; o += utc_known_ ? "true" : "false";
  if (utc_known_) o += ",\"utc_ms\":" + std::to_string(utc_now(now));
  o += ",\"voice\":\""; o += voice_state(); o += "\"";
  o += ",\"fall_detector\":\""; o += fall_.state_name(); o += "\"";
  o += ",\"playing\":";
  if (playing_) { o += "{\"track_id\":"; json_str(o, track_.id); o += ",\"title\":"; json_str(o, track_.title);
    o += ",\"paused\":"; o += paused_for_reminder_ ? "true" : "false"; o += "}"; }
  else o += "null";
  o += ",\"reminders\":[";
  for (size_t i = 0; i < reminders_.size(); ++i) {
    const auto& r = reminders_[i];
    if (i) o += ',';
    o += "{\"reminder_id\":"; json_str(o, uuid_str(r.id));
    o += ",\"text\":"; json_str(o, r.text);
    o += ",\"due_at\":" + std::to_string(r.due_utc);
    o += ",\"next_at\":" + std::to_string(r.next_utc);
    o += ",\"attempts\":" + std::to_string(r.attempts);
    o += ",\"repeat\":"; o += r.repeat ? "true" : "false";
    o += ",\"clip\":"; o += !r.clip_id.empty() && flash_.has_complete(r.clip_id) ? "true" : "false";
    o += ",\"state\":\""; o += r.st == Reminder::St::Waiting ? "waiting" : r.st == Reminder::St::Ringing ? "ringing" : "done"; o += "\"}";
  }
  o += "],\"outbox\":[";
  for (size_t i = 0; i < outbox_.size(); ++i) {
    if (i) o += ',';
    o += "{\"kind\":\""; o += kind_name(outbox_[i].kind); o += "\",\"event_id\":"; json_str(o, uuid_str(outbox_[i].event_id));
    o += ",\"sent\":"; o += outbox_[i].sent ? "true" : "false";
    o += ",\"bytes\":" + std::to_string(outbox_[i].cbor.size()) + "}";
  }
  o += "],\"library\":[";
  bool first = true;
  for (const auto& it : flash_.items()) {
    if (it.part != Part::Library || !it.complete) continue;
    if (!first) o += ',';
    first = false;
    o += "{\"track_id\":"; json_str(o, it.id); o += ",\"title\":"; json_str(o, it.title); o += "}";
  }
  o += "]";
  const char* pw[] = {"active", "resting", "powering_off", "off"};
  o += ",\"power\":\""; o += pw[static_cast<int>(power_)]; o += "\"";
  o += ",\"mic\":{\"open\":"; o += (voice_ == Voice::Listening || voice_ == Voice::Recording) && now >= mic_open_at_ && !privacy_ ? "true" : "false";
  o += ",\"frames\":" + std::to_string(utt_frames_);
  const float lvl = vad_.level();
  o += ",\"level_db\":" + std::to_string(lvl > 1.f ? 10.0 * std::log10(lvl / (32768.0 * 32768.0)) : -90.0);
  o += ",\"preroll_ms\":" + std::to_string(preroll_.size() * kFrame);
  o += ",\"hands_free\":{\"session\":"; o += session_ ? "true" : "false";
  o += ",\"ms_left\":" + std::to_string(session_ && voice_ == Voice::Idle && session_until_ > now ? session_until_ - now : 0);
  o += ",\"follow_up_ms\":" + std::to_string(follow_up_ms_) + "}}";
  // Flash: partitions and items (sizes rounded to 4 KB sectors).
  uint32_t ob = 0;
  for (const auto& it : outbox_) ob += static_cast<uint32_t>(it.cbor.size());
  o += ",\"flash\":{\"total\":" + std::to_string(flash_.layout().total) + ",\"partitions\":[";
  for (size_t i = 0; i < static_cast<size_t>(Part::Count); ++i) {
    const Part p = static_cast<Part>(i);
    const uint32_t used = p == Part::Outbox ? sectors(ob) : flash_.used(p);
    if (i) o += ',';
    o += "{\"name\":\""; o += part_name(p); o += "\",\"size\":" + std::to_string(flash_.capacity(p)) +
         ",\"used\":" + std::to_string(used) + "}";
  }
  o += "],\"items\":[";
  first = true;
  for (const auto& it : flash_.items()) {
    if (!first) o += ',';
    first = false;
    o += "{\"id\":"; json_str(o, it.id);
    o += ",\"kind\":\""; o += item_kind(it.part); o += "\"";
    o += ",\"title\":"; json_str(o, it.title);
    o += ",\"bytes\":" + std::to_string(it.size) + ",\"received\":" + std::to_string(it.received);
    o += ",\"duration_ms\":" + std::to_string(it.duration_ms);
    o += ",\"complete\":"; o += it.complete ? "true" : "false";
    o += ",\"factory\":"; o += it.factory ? "true" : "false";
    o += "}";
  }
  o += "],\"transfers\":" + std::to_string(downloads_.size() + uploads_.size()) + "}";
  o += "}";
  return o;
}

}  // namespace svaraa::pendant

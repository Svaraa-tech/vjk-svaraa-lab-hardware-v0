#include "pendant.hpp"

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
constexpr uint64_t kListenTimeoutMs = 10'000;
constexpr uint64_t kResendMs = 20'000;
constexpr uint64_t kHeartbeatMs = 15 * 60'000;
constexpr uint64_t kBuzzerMs = 30'000;
constexpr size_t kOutboxCapacity = 64;
constexpr float kLowBatteryPct = 15.f;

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

Pendant::Pendant(uint64_t seed, std::string device_id) : rng_(seed), device_id_(std::move(device_id)) {
  library_.push_back({"sim-morning-bhajan", "Morning bhajan (placeholder drone)"});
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
}

void Pendant::button(bool down, uint64_t now) {
  const Gesture g = button_.set(down, now);
  if (down) hold_tick_mark_ = 0;
  if (g != Gesture::None) on_gesture(g, now);
}

void Pendant::privacy(bool on, uint64_t now) {
  if (on == privacy_) return;
  privacy_ = on;
  if (on && voice_ == Voice::Listening) {
    send_control({UtteranceEnd, 0, 0});
    voice_ = Voice::Idle;
  }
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
  ax_ = ax; ay_ = ay; az_ = az;
  if (fall_.on_accel(now, ax, ay, az)) on_fall(now);
}

void Pendant::altitude(float m) { fall_.on_altitude(m); }

void Pendant::battery(float percent, bool charging, uint64_t now) {
  battery_ = percent;
  charging_ = charging;
  if (charging || percent > kLowBatteryPct + 5.f) low_battery_warned_ = false;
  if (!charging && percent <= kLowBatteryPct && !low_battery_warned_) {
    low_battery_warned_ = true;
    say("battery_low", "Battery is low. Please put me on the charger.");
    haptic("double");
    heartbeat(now);
  }
  notify_status(false);
}

void Pendant::link(bool connected, uint64_t now) {
  if (connected == connected_) return;
  connected_ = connected;
  if (!connected) {
    link_ready_ = false;
    mtu_ = 23;
    if (voice_ != Voice::Idle) { voice_ = Voice::Idle; effects_.push_back({"stop_speech", "", ""}); }
    for (auto& it : outbox_) it.sent = false;  // resend everything unconfirmed on the next link
    log("link down: " + std::to_string(outbox_.size()) + " event(s) held in the outbox");
  } else {
    log("link up (waiting for LINK_READY)");
  }
  (void)now;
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
      voice_ = Voice::Speaking;
      log("reply audio started (AUDIO_RX)");
    }
  } else if (channel == CommandCh) {
    ble::Reassembler::Message m;
    const char* err = nullptr;
    if (rx_.accept(p, n, m, err)) on_command(m, now);
    else if (err) log(std::string("command frame rejected: ") + err);
  }
}

void Pendant::voice_end(uint16_t frames, uint64_t now) {
  if (voice_ != Voice::Listening) return;
  send_control({UtteranceEnd, static_cast<uint8_t>(frames >> 8), static_cast<uint8_t>(frames)});
  voice_ = Voice::Idle;
  log("utterance end (" + std::to_string(frames) + " frames)");
  (void)now;
}

void Pendant::tick(uint64_t now) {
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
  if (utc_known_) {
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

  if (voice_ == Voice::Listening && now - voice_started_ > kListenTimeoutMs) voice_end(0, now);
  if (connected_ && link_ready_ && now - last_heartbeat_ >= kHeartbeatMs) heartbeat(now);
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
    log("gesture: hold 3 s");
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
    if (voice_ == Voice::Listening) { voice_end(40, now); return; }
    if (voice_ == Voice::Speaking) {
      send_control({PlaybackInterrupt});
      voice_ = Voice::Idle;
      effects_.push_back({"stop_speech", "", ""});
      return;
    }
    if (playing_) { stop_recite("wearer_stopped", now); return; }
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
    if (!library_.empty()) play_track(library_.front(), now);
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
  if (voice_ != Voice::Idle) { voice_ = Voice::Idle; effects_.push_back({"stop_speech", "", ""}); }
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
  if (voice_ != Voice::Idle) { voice_ = Voice::Idle; effects_.push_back({"stop_speech", "", ""}); }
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
  if (playing_ && !paused_for_reminder_) {
    paused_for_reminder_ = true;
    effects_.push_back({"pause", track_.id, ""});
  }
  haptic("reminder");
  say("reminder", r.text);
  // Open a short voice window so the wearer can answer "taken" / "later" without tapping first
  // (a tap during a ringing reminder already means "taken"). Not when the mic switch is off.
  if (!privacy_ && linked() && voice_ == Voice::Idle) {
    voice_ = Voice::Listening;
    voice_started_ = now;
    send_control({WakeDetected});
    log("reminder: voice answer window open (WAKE_DETECTED)");
  }
  cbor::Writer w;
  w.map(3);
  w.key("reminder_id"); w.bytes(r.id.data(), 16);
  w.key("due_at"); w.uint(static_cast<uint64_t>(r.due_utc));
  w.key("attempt"); w.uint(r.attempts);
  emit(Kind::ReminderFired, w.out, now, false);
}

void Pendant::respond_reminder(Reminder& r, const char* response, const char* via, uint64_t now) {
  const std::string resp(response);
  if (voice_ == Voice::Listening) {  // answered: close the voice window
    send_control({UtteranceEnd, 0, 0});
    voice_ = Voice::Idle;
  }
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
  if (playing_) stop_recite("replaced", now);
  playing_ = true;
  track_ = t;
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

void Pendant::talk(uint64_t now) {
  if (privacy_) {
    say("mic_off", "Microphone is off. Slide the switch to talk.");
    haptic("no");
    return;
  }
  if (!linked()) {
    say("no_phone", "Your phone is not nearby, so I can't talk right now. Hold the button for help.");
    haptic("no");
    return;
  }
  voice_ = Voice::Listening;
  voice_started_ = now;
  haptic("tick");
  send_control({WakeDetected});
  log("press-to-talk: listening (WAKE_DETECTED)");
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
      flush_outbox(now);
      break;
    case HelloAck: log("HELLO_ACK"); break;
    case PlaybackEnd:
      if (voice_ == Voice::Speaking) voice_ = Voice::Idle;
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
  std::string by, phase, title, track_id, response;
  Uuid u{};
  bool have_uuid = false;
  uint64_t num = 0, revision = 0, due = 0;
  std::vector<Reminder> items;
  std::vector<Uuid> ids;
  std::vector<Track> library;
  bool lib_given = false;

  for (size_t i = 0; i < fields && b.ok; ++i) {
    const std::string key = b.text();
    if (key == "utc_ms" || key == "volume_max") num = b.uint();
    else if (key == "revision") revision = b.uint();
    else if (key == "due_at") due = b.uint();
    else if (key == "by") by = b.text();
    else if (key == "phase") phase = b.text();
    else if (key == "title") title = b.text();
    else if (key == "track_id") track_id = b.text();
    else if (key == "response") response = b.text();
    else if (key == "version") schedule_version_ = b.text();
    else if (key == "incident_id" || key == "drill_id" || key == "reminder_id") have_uuid = read_uuid(b, u);
    else if (key == "ids") {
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
          else b.skip();
        }
        rem.next_utc = rem.due_utc;
        items.push_back(rem);
      }
    } else if (key == "library") {
      lib_given = true;
      const size_t c = b.array();
      for (size_t j = 0; j < c && b.ok; ++j) {
        Track t;
        const size_t f = b.map();
        for (size_t q = 0; q < f && b.ok; ++q) {
          const std::string ik = b.text();
          if (ik == "track_id") t.id = b.text();
          else if (ik == "title") t.title = b.text();
          else b.skip();
        }
        library.push_back(t);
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
      const uint32_t a = core_.update(id(uuid_str(u).c_str()), core_.state().mode, p,
                                      static_cast<uint32_t>(revision), verified);
      if (!(a & Feedback)) {
        log(std::string("sos.update ignored (") + (verified ? "stale, wrong incident or regression" : "not signed") + ")");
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
      log("reminder.schedule v" + schedule_version_ + ": " + std::to_string(reminders_.size()) + " upcoming");
      break;
    }
    case Cmd::RecitePlay: play_track({track_id, title.empty() ? track_id : title}, now); break;
    case Cmd::ReciteStop: stop_recite("phone_stopped", now); break;
    case Cmd::Settings:
      if (num) volume_max_ = static_cast<uint8_t>(num > 100 ? 100 : num);
      if (lib_given) library_ = library;
      log("settings: " + std::to_string(library_.size()) + " track(s) on flash, max volume " + std::to_string(volume_max_));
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

void Pendant::notify_status(bool force) {
  if (!linked()) return;
  const State& s = core_.state();
  std::vector<uint8_t> st = {
      1,
      static_cast<uint8_t>(battery_ < 0 ? 255 : static_cast<int>(std::lround(battery_))),
      static_cast<uint8_t>((charging_ ? 1 : 0) | (privacy_ ? 2 : 0) | (low_battery_warned_ ? 4 : 0) |
                           (utc_known_ ? 8 : 0) | (playing_ ? 16 : 0)),
      static_cast<uint8_t>(s.phase),
      static_cast<uint8_t>(s.mode),
      static_cast<uint8_t>(outbox_.size() > 255 ? 255 : outbox_.size()),
      static_cast<uint8_t>(voice_),
      0};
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
  return voice_ == Voice::Listening ? "listening" : voice_ == Voice::Speaking ? "speaking" : "idle";
}

Face Pendant::face(uint64_t now) const {
  Face f;
  const State& s = core_.state();
  auto bank = [&](Rgb c) { for (int i = 1; i < 5; ++i) f.px[i] = c; };
  bool own_px0 = false;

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
  for (size_t i = 0; i < library_.size(); ++i) {
    if (i) o += ',';
    o += "{\"track_id\":"; json_str(o, library_[i].id); o += ",\"title\":"; json_str(o, library_[i].title); o += "}";
  }
  o += "]}";
  return o;
}

}  // namespace svaraa::pendant

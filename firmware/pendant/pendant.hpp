#pragma once
// Svaraa pendant application core. Platform-free: time, randomness, sensors, microphone and the radio
// are passed in; LEDs, sounds, haptics and BLE packets come out. The same code runs in the browser
// (WebAssembly), on the Zephyr simulators and on the nRF5340.
//
// Safety state (SOS phases) is owned by the reviewed reducer in firmware/core/sos_core.hpp.
// Wire formats: contracts/pendant_ble_v2.md and contracts/device_event.schema.json (v1.1).
#include <array>
#include <cstdint>
#include <deque>
#include <string>
#include <vector>

#include "../core/sos_core.hpp"
#include "adpcm.hpp"
#include "ble_frame.hpp"
#include "button.hpp"
#include "fall_detector.hpp"
#include "storage.hpp"

namespace svaraa::pendant {

constexpr const char* kFirmwareVersion = "0.2.0-sim";
constexpr const char* kSchemaVersion = "1.1";

using Uuid = std::array<uint8_t, 16>;

// Characteristic numbers = last digit of the UUID (96b0710X-79ac-407f-88a5-23fae7871e06).
enum Channel : uint8_t {
  AudioTx = 1, AudioRx = 2, Control = 3, EventCh = 4, CommandCh = 5, StatusCh = 6, ContentCh = 7,
};

// CONTROL opcodes shared with the app (services/pendant/protocol.ts). Append only.
enum Op : uint8_t {
  Hello = 0x01, WakeDetected = 0x02, UtteranceEnd = 0x03, PlaybackInterrupt = 0x04,
  LinkReady = 0x80, HelloAck = 0x81, PlaybackEnd = 0x82, OpError = 0x83,
};

enum class Kind : uint8_t {
  SosCreated = 1, SosCancelRequested = 2, Heartbeat = 3, LocationUpdated = 4, LocationTagged = 5,
  DrillStep = 6, FallDetected = 10, FallDismissed = 11, ReminderFired = 20, ReminderResponded = 21,
  PrivacyChanged = 30, ReciteSession = 40, DeviceFault = 50, PowerOff = 51, PowerOn = 52,
  VoiceNoteRecorded = 60,
};
const char* kind_name(Kind k);

enum class Cmd : uint8_t {
  TimeSync = 1, EventReceipt = 2, SosUpdate = 3, ReminderSchedule = 4, RecitePlay = 5,
  ReciteStop = 6, Settings = 7, FindPendant = 8, DrillStart = 9, VoiceSos = 10, ReminderRespond = 11,
  ContentBegin = 12, ContentCommit = 13, ContentDelete = 14, NoteFetch = 15, NoteDelete = 16,
  PowerOffCmd = 17, ContentList = 18, SpeakerMode = 19,
};

// Replies (frame kind 3 on EVENT): CBOR {1: code, 2: body}.
enum class Reply : uint8_t { ContentResult = 1, Inventory = 2, SpeakerState = 3 };

struct Packet { uint8_t channel; std::vector<uint8_t> data; };
struct Rgb { uint8_t r, g, b; };
enum class Anim : uint8_t { Solid, Pulse, Blink, Breathe, Countdown };
struct Face { std::array<Rgb, 5> px{}; Anim anim = Anim::Solid; };
// Things the hardware does once: speak a stored prompt, play a clip/track, buzz the motor.
struct Effect { std::string type, id, text; };

struct Track { std::string id, title; };

struct Reminder {
  enum class St : uint8_t { Waiting, Ringing, Done };
  Uuid id{};
  int64_t due_utc = 0;     // ms since epoch, UTC (server's due_at)
  std::string text;
  std::string clip_id;     // pre-rendered spoken clip in flash (reminder_clips), if the phone sent one
  bool repeat = false;     // repeat_until_confirmed: up to 3 tries, 5 min apart
  uint8_t attempts = 0;
  St st = St::Waiting;
  int64_t next_utc = 0;
  uint64_t ring_started = 0;
};

struct OutboxItem {
  Uuid event_id{};
  Kind kind{};
  bool critical = false;
  uint16_t msg_id = 0;
  std::vector<uint8_t> cbor;
  bool sent = false;
  uint64_t sent_at = 0;
};

enum class Power : uint8_t { Active = 0, Resting = 1, PoweringOff = 2, Off = 3 };

class Pendant {
 public:
  Pendant(uint64_t seed, std::string device_id, uint32_t flash_mb = 16);

  // ---- inputs ----
  void boot(uint64_t now, bool button_down);
  void button(bool down, uint64_t now);
  void privacy(bool on, uint64_t now);
  void accel(float ax_mg, float ay_mg, float az_mg, uint64_t now);
  void altitude(float metres);
  void battery(float percent, bool charging, uint64_t now);
  void link(bool connected, uint64_t now);
  void ble_write(uint8_t channel, const uint8_t* p, size_t n, uint64_t now);
  // Microphone: 16 kHz mono PCM, one 20 ms frame (320 samples) per call. While the mic is closed, frames only go
  // into a rolling pre-roll buffer (last 2.5 s, overwritten continuously, never sent) and the hands-free
  // follow-up detector; nothing leaves the pendant until the wake word (or a tap) opens the mic.
  void audio(const int16_t* pcm, size_t n, uint64_t now);
  // On-device wake-word detector fired ("Hey Svaraa"). Hardware TBD; see docs. `preroll_ms`: how much of the
  // buffered audio before the detection to send first (covers the detector's latency, so words said straight
  // after "Hey Svaraa" are not lost). Opens a hands-free session: follow-ups need no wake word until the
  // wearer has been quiet for follow_up_ms (default 8 s).
  void wake_word(uint64_t now, uint32_t preroll_ms = 0);
  // Simulator only (no audio fed): the wearer finished speaking.
  void voice_end(uint16_t frames, uint64_t now);
  void tick(uint64_t now);
  // The platform can act as a Bluetooth LE Audio speaker (nRF5340 with the LE Audio stack). Without it,
  // speaker.mode is answered "unsupported" and the phone keeps music on its own speaker.
  void set_le_audio(bool capable) { le_audio_ = capable; }

  // ---- outputs ----
  std::vector<Packet> take_packets();
  std::vector<Effect> take_effects();
  std::vector<std::string> take_log();
  std::string state_json(uint64_t now) const;
  Face face(uint64_t now) const;

  // ---- for tests ----
  const Core& sos() const { return core_; }
  const std::vector<OutboxItem>& outbox() const { return outbox_; }
  const std::vector<Reminder>& reminders() const { return reminders_; }
  const Flash& flash() const { return flash_; }
  /** Audio of a stored reminder clip (ADPCM frames), or nullptr. The speaker plays it when the reminder rings. */
  const std::vector<uint8_t>* clip_audio(const std::string& id) const {
    const StoredItem* it = flash_.find(id);
    return it && it->complete && it->part == Part::ReminderClips ? &it->data : nullptr;
  }
  Power power() const { return power_; }
  /** Speaker mode: the phone may stream music (LE Audio, media only) to the pendant's speaker. */
  bool speaker_on() const { return speaker_; }
  bool linked() const { return connected_ && link_ready_; }
  const char* voice_state() const;
  static std::string uuid_str(const Uuid& u);

 private:
  enum class Voice : uint8_t { Idle, Listening, Speaking, Recording };

  // gestures and features
  void on_gesture(Gesture g, uint64_t now);
  void start_sos(const char* trigger, uint64_t now);
  void on_fall(uint64_t now);
  void ring(Reminder& r, uint64_t now);
  void respond_reminder(Reminder& r, const char* response, const char* via, uint64_t now);
  void stop_recite(const char* reason, uint64_t now);
  void set_speaker(bool on, const char* reason);
  void speaker_reply(const char* reason);
  void revoke_speaker(const char* reason);  // the pendant needs its speaker back: tell the phone
  void play_track(const Track& t, uint64_t now);
  void talk(uint64_t now);
  void open_mic(uint64_t now, uint64_t delay_ms, const char* why);
  void end_utterance(const char* why, uint64_t now, bool cancelled = false);
  void start_note(uint64_t now);
  void finish_note(bool keep, uint64_t now);
  void cancel_voice(uint64_t now);

  // power
  void begin_power_off(const char* reason, const std::string& by, uint64_t now);
  void power_on(const char* reason, uint64_t now);
  void wake_from_rest(const char* why, uint64_t now);

  // BLE
  void on_control(const uint8_t* p, size_t n, uint64_t now);
  void on_command(const ble::Reassembler::Message& m, uint64_t now);
  void on_content(const uint8_t* p, size_t n, uint64_t now);
  void send_control(std::vector<uint8_t> bytes);
  void send_reply(Reply code, const std::vector<uint8_t>& body_map);
  void content_result(uint16_t tid, const std::string& id, const char* result, uint32_t bytes, const char* detail = "");
  void send_inventory();
  void pump_uploads();
  void flush_outbox(uint64_t now);
  void notify_status(bool force);
  void collect_clips();

  // events
  void emit(Kind k, const std::vector<uint8_t>& payload_map, uint64_t now, bool critical,
            const Uuid* incident = nullptr, const Uuid* drill = nullptr);
  void heartbeat(uint64_t now);
  Uuid new_uuid();
  bool utc_known() const { return utc_known_; }
  int64_t utc_now(uint64_t now) const { return static_cast<int64_t>(now) + utc_offset_; }
  bool sos_busy() const;

  void say(const char* id, const std::string& text) { effects_.push_back({"say", id, text}); }
  void haptic(const char* pattern) { effects_.push_back({"haptic", pattern, ""}); }
  void log(const std::string& line) { log_.push_back(line); }

  uint64_t rng_;
  std::string device_id_;
  Uuid boot_id_{};
  uint64_t seq_ = 0;
  uint16_t msg_id_ = 0;

  Core core_;
  Uuid incident_{};
  Uuid drill_{};
  Uuid fall_id_{};
  bool fall_pending_ = false;
  FallFeatures last_fall_{};
  std::string ack_by_;
  uint64_t sos_started_ = 0;
  uint64_t ack_until_ = 0;
  bool buzzer_ = false;
  uint64_t fall_prompt_at_ = 0;
  uint8_t volume_max_ = 80;
  void set_buzzer(bool on);
  void after_sos_start(uint32_t actions, const Uuid& inc, const char* trigger, uint64_t now);

  Button button_;
  FallDetector fall_;
  float ax_ = 0, ay_ = -1000.f, az_ = 0;

  bool privacy_ = false;
  float battery_ = -1.f;
  bool charging_ = false;
  bool low_battery_warned_ = false;
  uint8_t battery_warn_level_ = 0;  // 0 none, 1 = 20 % told, 2 = 10 % told

  // power
  Power power_ = Power::Active;
  uint64_t power_off_at_ = 0;
  std::string off_reason_;
  uint64_t last_motion_ = 0;
  float rest_ax_ = 0, rest_ay_ = -1000.f, rest_az_ = 0;

  bool connected_ = false;
  bool link_ready_ = false;
  uint16_t mtu_ = 23;
  ble::Reassembler rx_;
  std::vector<OutboxItem> outbox_;
  std::vector<uint8_t> last_status_;
  uint64_t last_heartbeat_ = 0;

  bool utc_known_ = false;
  int64_t utc_offset_ = 0;

  std::vector<Reminder> reminders_;
  std::string schedule_version_;
  uint64_t confirm_until_ = 0;
  uint64_t reminder_window_at_ = 0;  // voice answer window opens when the spoken reminder has finished

  Flash flash_;
  struct Download { uint16_t tid; std::string id; };
  struct Upload { uint16_t tid; std::string id; uint32_t offset; };
  std::vector<Download> downloads_;
  std::vector<Upload> uploads_;

  // Speaker mode (contract §5 speaker.mode): the phone's music may use the pendant's speaker. Off by default and
  // after every link loss; the pendant takes the speaker back for SOS, a fall check, a reminder, voice and gestures.
  bool le_audio_ = false;
  bool speaker_ = false;

  bool playing_ = false;
  bool paused_for_reminder_ = false;
  Track track_{};
  uint64_t track_started_ = 0;

  Voice voice_ = Voice::Idle;
  uint64_t voice_started_ = 0;
  uint64_t mic_open_at_ = 0;       // mic starts listening here (after a prompt has been spoken)
  bool beeped_ = false;
  audio::AdpcmEncoder enc_;
  audio::VoiceActivity vad_;
  uint16_t audio_seq_ = 0;
  uint16_t utt_frames_ = 0;
  bool audio_seen_ = false;        // real microphone frames arrived during this utterance
  // Always-on listening (stands in for the keyword DSP's audio buffer) and the hands-free session.
  std::deque<std::vector<int16_t>> preroll_;  // last kPreRollMs of mic audio while the mic is closed
  bool session_ = false;           // hands-free: a wake word opened it; follow-ups need no wake word
  uint64_t session_until_ = 0;     // session ends here if nobody speaks
  uint64_t quiet_until_ = 0;       // ignore the speaker's tail right after a reply (echo guard)
  uint32_t follow_up_ms_ = 8000;   // Settings `follow_up_ms`; 0 = no hands-free follow-ups
  audio::VoiceActivity onset_;     // speech onset during the follow-up window
  audio::NoiseFloor ambient_;      // room noise level, tracked while the mic is closed (seeds the detectors)
  uint32_t onset_run_ms_ = 0;      // follow-up: recent voiced time (grows on voice, shrinks on quiet)
  void capture(const int16_t* pcm, size_t n, uint64_t now);
  void replay_preroll(uint32_t ms, uint64_t now);
  void follow_up_listen(const int16_t* pcm, size_t n, uint64_t now);
  void end_session(const char* why);
  void arm_follow_up(uint64_t now);
  std::string note_id_;
  Uuid note_uuid_{};
  uint64_t find_until_ = 0;
  uint64_t hold_tick_mark_ = 0;

  std::vector<Packet> packets_;
  std::vector<Effect> effects_;
  std::vector<std::string> log_;
};

}  // namespace svaraa::pendant

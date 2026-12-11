// Host tests for the pendant application core (firmware/pendant). Pure software:
// no radio, sensor or timing hardware is exercised.
#include <cmath>
#include <cstdio>
#include <iostream>
#include <string>
#include <vector>

#include "../../firmware/pendant/cbor.hpp"
#include "../../firmware/pendant/sha256.hpp"
#include "../../firmware/pendant/pendant.hpp"

using namespace svaraa;
using namespace svaraa::pendant;

static int checks = 0, failures = 0;
#define CHECK(cond)                                                              \
  do {                                                                           \
    ++checks;                                                                    \
    if (!(cond)) { ++failures; std::printf("FAIL %s:%d  %s\n", __FILE__, __LINE__, #cond); } \
  } while (0)

struct Phone {
  explicit Phone(Pendant& pendant) : p(pendant) {}
  Pendant& p;
  uint64_t now = 0;
  uint16_t msg = 0;
  ble::Reassembler events;
  std::vector<std::vector<uint8_t>> received;  // complete, unique event payloads (CBOR)
  std::vector<std::vector<uint8_t>> seen;
  std::vector<uint8_t> status;
  std::vector<std::vector<uint8_t>> control;
  std::vector<std::vector<uint8_t>> replies;   // frame kind 3 payloads
  std::vector<std::vector<uint8_t>> audio_tx;  // AUDIO_TX packets
  std::vector<uint8_t> content_rx;             // CONTENT bytes reassembled by offset
  std::vector<Effect> effects;

  void pump() {
    for (auto& e : p.take_effects()) effects.push_back(e);
    for (auto& pk : p.take_packets()) {
      if (pk.channel == AudioTx) {
        audio_tx.push_back(pk.data);
      } else if (pk.channel == ContentCh) {
        const uint32_t off = pk.data[2] | (pk.data[3] << 8) | (pk.data[4] << 16) | (static_cast<uint32_t>(pk.data[5]) << 24);
        if (content_rx.size() < off + pk.data.size() - 6) content_rx.resize(off + pk.data.size() - 6);
        std::copy(pk.data.begin() + 6, pk.data.end(), content_rx.begin() + off);
      } else if (pk.channel == EventCh) {
        ble::Reassembler::Message m{0, 0, {}};
        const char* err = nullptr;
        if (!events.accept(pk.data.data(), pk.data.size(), m, err)) continue;
        if (m.kind == ble::Reply) { replies.push_back(m.payload); continue; }
        // De-duplicate by event_id (key 2), as the app must: unconfirmed events are re-sent.
        {
          cbor::Reader r(m.payload.data(), m.payload.size());
          std::vector<uint8_t> eid;
          const size_t n = r.map();
          for (size_t i = 0; i < n && r.ok; ++i) { if (r.uint() == 2) { eid = r.bytes(); break; } r.skip(); }
          bool dup = false;
          for (auto& s : seen) if (s == eid) dup = true;
          if (!dup) { seen.push_back(eid); received.push_back(m.payload); }
        }
      } else if (pk.channel == StatusCh) {
        status = pk.data;
      } else if (pk.channel == Control) {
        control.push_back(pk.data);
      }
    }
  }
  void advance(uint64_t ms, uint64_t step = 20) {
    for (uint64_t t = 0; t < ms; t += step) { now += step; p.tick(now); pump(); }
  }
  void connect() {
    p.link(true, now);
    const uint8_t lr[3] = {LinkReady, 0, 185};
    p.ble_write(Control, lr, 3, now);
    pump();
  }
  void command(Cmd c, const cbor::Writer& body, bool signed_cmd = false, const char* sig = "sim-ed25519:test") {
    cbor::Writer w;
    w.map(signed_cmd ? 3 : 2);
    w.uint(1); w.uint(static_cast<uint8_t>(c));
    w.uint(2); w.out.insert(w.out.end(), body.out.begin(), body.out.end());
    if (signed_cmd) { w.uint(3); w.text(sig); }
    for (auto& f : ble::fragment(signed_cmd ? ble::SignedCommand : ble::Command, ++msg, w.out, 185))
      p.ble_write(CommandCh, f.data(), f.size(), now);
    pump();
  }
  void press(uint64_t ms) {
    p.button(true, now);
    advance(ms);
    p.button(false, now);
    pump();
  }
  void tap() { press(100); advance(500); }
};

// Decodes the envelope's kind (key 7) and incident (key 10) from one event.
struct Ev { int kind = -1; std::vector<uint8_t> incident; std::string payload_text_keys; bool ok = false; };
static Ev decode(const std::vector<uint8_t>& b) {
  Ev e;
  cbor::Reader r(b.data(), b.size());
  const size_t n = r.map();
  for (size_t i = 0; i < n && r.ok; ++i) {
    const uint64_t k = r.uint();
    if (k == 7) e.kind = static_cast<int>(r.uint());
    else if (k == 10 && r.peek() == cbor::Type::Bytes) e.incident = r.bytes();
    else if (k == 12) {
      const size_t m = r.map();
      for (size_t j = 0; j < m && r.ok; ++j) { e.payload_text_keys += r.text() + ","; r.skip(); }
    } else r.skip();
  }
  e.ok = r.ok;
  return e;
}
static int count_kind(const Phone& ph, Kind k) {
  int c = 0;
  for (auto& b : ph.received) if (decode(b).kind == static_cast<int>(k)) ++c;
  return c;
}

static void feed(Phone& ph, float x, float y, float z, uint64_t ms) {
  for (uint64_t t = 0; t < ms; t += 20) {
    ph.now += 20;
    ph.p.accel(x, y, z, ph.now);
    ph.p.tick(ph.now);
    ph.pump();
  }
}

// ---- audio helpers: 20 ms frames at 16 kHz ----
static std::vector<int16_t> tone_frame(size_t offset, double amp = 12000) {
  std::vector<int16_t> f(audio::kFrameSamples);
  for (size_t i = 0; i < f.size(); ++i)
    f[i] = static_cast<int16_t>(std::trunc(amp * std::sin(2 * 3.14159265358979323846 * 440 * static_cast<double>(i + offset) / 16000)));
  return f;
}
static void mic(Phone& ph, uint64_t ms, double amp) {
  for (uint64_t t = 0; t < ms; t += 20) {
    ph.now += 20;
    auto f = tone_frame(static_cast<size_t>(ph.now / 20) * audio::kFrameSamples, amp);
    ph.p.audio(f.data(), f.size(), ph.now);
    ph.p.tick(ph.now);
    ph.pump();
  }
}
static std::string hexs(const uint8_t* p, size_t n) {
  static const char* h = "0123456789abcdef";
  std::string s;
  for (size_t i = 0; i < n; ++i) { s += h[p[i] >> 4]; s += h[p[i] & 15]; }
  return s;
}
// Reply body: string values of text keys ("result", "content_id", "detail") and "bytes".
struct ReplyMsg { int code = -1; std::string result, content_id, detail; uint64_t bytes = 0; };
static std::vector<ReplyMsg> replies_of(const Phone& ph, int code) {
  std::vector<ReplyMsg> out;
  for (auto& b : ph.replies) {
    cbor::Reader r(b.data(), b.size());
    ReplyMsg m;
    const size_t n = r.map();
    for (size_t i = 0; i < n && r.ok; ++i) {
      const uint64_t k = r.uint();
      if (k == 1) m.code = static_cast<int>(r.uint());
      else if (k == 2) {
        const size_t f = r.map();
        for (size_t j = 0; j < f && r.ok; ++j) {
          const std::string key = r.text();
          if (key == "result") m.result = r.text();
          else if (key == "content_id") m.content_id = r.text();
          else if (key == "detail") m.detail = r.text();
          else if (key == "bytes") m.bytes = r.uint();
          else r.skip();
        }
      } else r.skip();
    }
    if (m.code == code) out.push_back(m);
  }
  return out;
}
static std::string last_result(const Phone& ph) {
  auto r = replies_of(ph, 1);
  return r.empty() ? "" : r.back().result;
}
// Copies `data` to the pendant as content `id` over COMMAND + CONTENT, like the app will.
static std::string copy_content(Phone& ph, uint16_t tid, const std::string& id, const char* kind,
                                const std::vector<uint8_t>& data, bool corrupt_hash = false) {
  crypto::Sha256 h;
  h.update(data.data(), data.size());
  auto sha = h.finish();
  if (corrupt_hash) sha[0] ^= 1;
  cbor::Writer b;
  b.map(8);
  b.key("transfer_id"); b.uint(tid);
  b.key("content_id"); b.text(id);
  b.key("kind"); b.text(kind);
  b.key("title"); b.text(id);
  b.key("size"); b.uint(data.size());
  b.key("sha256"); b.bytes(sha.data(), 32);
  b.key("codec"); b.text("ima-adpcm-16k");
  b.key("duration_ms"); b.uint(4000);
  ph.command(Cmd::ContentBegin, b);
  if (last_result(ph) != "ready") return last_result(ph);
  for (size_t off = 0; off < data.size(); off += 176) {
    const size_t len = std::min<size_t>(176, data.size() - off);
    std::vector<uint8_t> pk = {static_cast<uint8_t>(tid), static_cast<uint8_t>(tid >> 8), static_cast<uint8_t>(off),
                               static_cast<uint8_t>(off >> 8), static_cast<uint8_t>(off >> 16), static_cast<uint8_t>(off >> 24)};
    pk.insert(pk.end(), data.begin() + static_cast<long>(off), data.begin() + static_cast<long>(off + len));
    ph.p.ble_write(ContentCh, pk.data(), pk.size(), ph.now);
  }
  cbor::Writer c; c.map(1); c.key("transfer_id"); c.uint(tid);
  ph.command(Cmd::ContentCommit, c);
  return last_result(ph);
}
static std::string state(const Pendant& p, uint64_t now) { return p.state_json(now); }

// speaker.state replies (code 3): {on, reason}.
struct SpeakerMsg { bool on = false; std::string reason; };
static std::vector<SpeakerMsg> speaker_replies(const Phone& ph) {
  std::vector<SpeakerMsg> out;
  for (auto& b : ph.replies) {
    cbor::Reader r(b.data(), b.size());
    const size_t n = r.map();
    int code = -1;
    SpeakerMsg m;
    for (size_t i = 0; i < n && r.ok; ++i) {
      const uint64_t k = r.uint();
      if (k == 1) code = static_cast<int>(r.uint());
      else if (k == 2) {
        const size_t f = r.map();
        for (size_t j = 0; j < f && r.ok; ++j) {
          const std::string key = r.text();
          if (key == "on") m.on = r.boolean();
          else if (key == "reason") m.reason = r.text();
          else r.skip();
        }
      } else r.skip();
    }
    if (code == 3) out.push_back(m);
  }
  return out;
}
static void speaker_mode(Phone& ph, bool on) {
  cbor::Writer b; b.map(1); b.key("on"); b.boolean(on);
  ph.command(Cmd::SpeakerMode, b);
}
static bool speaker_effect(const Phone& ph, const char* onoff, const char* reason) {
  for (auto& e : ph.effects) if (e.type == "speaker" && e.id == onoff && e.text == reason) return true;
  return false;
}

int main() {
  // 1. Link + HELLO in the app's format.
  {
    Pendant p(1, "svp-test");
    p.boot(0, false);
    Phone ph{p};
    ph.connect();
    bool hello = false;
    for (auto& c : ph.control) if (c.size() == 8 && c[0] == Hello && c[1] == 2) hello = true;
    CHECK(hello);
    CHECK(p.linked());
    CHECK(count_kind(ph, Kind::Heartbeat) == 1);
    CHECK(ph.status.size() == 8);
  }
  // 2. Manual SOS: hold 4 s -> one sos.created with the pendant's incident; ACK flow.
  {
    Pendant p(2, "svp-test");
    p.boot(0, false);
    Phone ph{p};
    ph.connect();
    ph.press(2000);
    CHECK(count_kind(ph, Kind::SosCreated) == 0);  // abandoned hold: nothing
    ph.press(4200);
    CHECK(count_kind(ph, Kind::SosCreated) == 1);
    CHECK(p.sos().state().phase == Phase::Pending);
    Ev sos;
    for (auto& b : ph.received) if (decode(b).kind == static_cast<int>(Kind::SosCreated)) sos = decode(b);
    CHECK(sos.ok && sos.incident.size() == 16);
    CHECK(sos.payload_text_keys.find("trigger") != std::string::npos);
    // V0: an unsigned update from the linked phone applies (the backend does not sign yet).
    cbor::Writer u;
    u.map(4);
    u.key("incident_id"); u.bytes(sos.incident.data(), 16);
    u.key("phase"); u.text("server_accepted");
    u.key("revision"); u.uint(1);
    u.key("by"); u.text("");
    ph.command(Cmd::SosUpdate, u, false);
    CHECK(p.sos().state().phase == Phase::ServerAccepted);
    // The same revision again (signed or not) is stale: ignored.
    ph.command(Cmd::SosUpdate, u, true);
    CHECK(p.sos().state().phase == Phase::ServerAccepted);
    // Another incident's update never applies.
    cbor::Writer other;
    other.map(4);
    const uint8_t wrong[16] = {1};
    other.key("incident_id"); other.bytes(wrong, 16);
    other.key("phase"); other.text("resolved");
    other.key("revision"); other.uint(9);
    other.key("by"); other.text("");
    ph.command(Cmd::SosUpdate, other, false);
    CHECK(p.sos().state().phase == Phase::ServerAccepted);
    cbor::Writer a;
    a.map(4);
    a.key("incident_id"); a.bytes(sos.incident.data(), 16);
    a.key("phase"); a.text("human_ack");
    a.key("revision"); a.uint(2);
    a.key("by"); a.text("Anu (daughter)");
    ph.command(Cmd::SosUpdate, a, true);
    CHECK(p.sos().state().phase == Phase::HumanAck);
    CHECK(p.face(ph.now).px[0].g > 0 && p.face(ph.now).px[0].r == 0);  // all green
  }
  // 3. Fall -> countdown -> SOS with trigger fall_candidate_confirmed.
  {
    Pendant p(3, "svp-test");
    p.boot(0, false);
    Phone ph{p};
    ph.connect();
    p.altitude(10.f);
    feed(ph, 0, -1000, 0, 1500);           // upright, at rest
    feed(ph, 0, -100, 0, 300);             // free fall
    feed(ph, 300, -4500, 200, 40);         // impact
    p.altitude(9.1f);
    feed(ph, 1000, 0, 0, 4200);            // lying still on the side
    CHECK(count_kind(ph, Kind::FallDetected) == 1);
    CHECK(p.sos().state().phase == Phase::Prealert);
    ph.advance(21000, 100);
    CHECK(count_kind(ph, Kind::SosCreated) == 1);
    CHECK(p.sos().state().phase == Phase::Pending);
  }
  // 4. Fall -> "I'm OK" tap -> fall.dismissed, no SOS.
  {
    Pendant p(4, "svp-test");
    p.boot(0, false);
    Phone ph{p};
    ph.connect();
    feed(ph, 0, -1000, 0, 1500);
    feed(ph, 0, -100, 0, 300);
    feed(ph, 300, -4500, 200, 40);
    feed(ph, 1000, 0, 0, 4200);
    CHECK(p.sos().state().phase == Phase::Prealert);
    ph.tap();
    CHECK(count_kind(ph, Kind::FallDismissed) == 1);
    ph.advance(25000, 100);
    CHECK(count_kind(ph, Kind::SosCreated) == 0);
  }
  // 5. Sitting down hard (upright, ~1.8 g) is not a fall.
  {
    Pendant p(5, "svp-test");
    p.boot(0, false);
    Phone ph{p};
    ph.connect();
    feed(ph, 0, -1000, 0, 1500);
    feed(ph, 0, -600, 0, 200);
    feed(ph, 0, -1800, 100, 60);
    feed(ph, 0, -1000, 0, 5000);
    CHECK(count_kind(ph, Kind::FallDetected) == 0);
  }
  // 6. Reminders: time sync + schedule -> rings at due -> tap = taken.
  {
    Pendant p(6, "svp-test");
    p.boot(0, false);
    Phone ph{p};
    ph.connect();
    const uint64_t utc0 = 1'790'000'000'000ULL;
    cbor::Writer t; t.map(1); t.key("utc_ms"); t.uint(utc0 + ph.now);
    ph.command(Cmd::TimeSync, t);
    cbor::Writer s;
    s.map(2);
    s.key("version"); s.text("v1");
    s.key("items"); s.array(1);
    s.map(4);
    uint8_t rid[16] = {1, 2, 3, 4, 5, 6, 0x47, 8, 0x89, 10, 11, 12, 13, 14, 15, 16};
    s.key("reminder_id"); s.bytes(rid, 16);
    s.key("due_at"); s.uint(utc0 + ph.now + 5000);
    s.key("text"); s.text("Time for your BP medicine.");
    s.key("repeat_until_confirmed"); s.boolean(true);
    ph.command(Cmd::ReminderSchedule, s);
    CHECK(p.reminders().size() == 1);
    ph.advance(6000);
    CHECK(count_kind(ph, Kind::ReminderFired) == 1);
    CHECK(std::string(p.voice_state()) == "idle");  // still speaking the reminder: mic stays closed (no echo)
    ph.advance(4500);
    CHECK(std::string(p.voice_state()) == "listening");  // then the voice answer window opens
    ph.tap();
    CHECK(count_kind(ph, Kind::ReminderResponded) == 1);
    CHECK(p.reminders()[0].st == Reminder::St::Done);
    CHECK(std::string(p.voice_state()) == "idle");  // tap still means "taken" and closes it
  }
  // 7. Unanswered repeating reminder: 3 tries 5 min apart, then no_response.
  {
    Pendant p(7, "svp-test");
    p.boot(0, false);
    Phone ph{p};
    ph.connect();
    const uint64_t utc0 = 1'790'000'000'000ULL;
    cbor::Writer t; t.map(1); t.key("utc_ms"); t.uint(utc0);
    ph.command(Cmd::TimeSync, t);
    cbor::Writer s;
    s.map(1);
    s.key("items"); s.array(1);
    s.map(4);
    uint8_t rid[16] = {9};
    s.key("reminder_id"); s.bytes(rid, 16);
    s.key("due_at"); s.uint(utc0 + 1000);
    s.key("text"); s.text("Drink some water.");
    s.key("repeat_until_confirmed"); s.boolean(true);
    ph.command(Cmd::ReminderSchedule, s);
    ph.advance(16 * 60'000, 500);
    CHECK(count_kind(ph, Kind::ReminderFired) == 3);
    CHECK(count_kind(ph, Kind::ReminderResponded) == 1);
  }
  // 8. Offline: SOS while the phone is away is queued; delivered on reconnect; receipt clears it.
  {
    Pendant p(8, "svp-test");
    p.boot(0, false);
    Phone ph{p};
    ph.press(4200);
    CHECK(p.outbox().size() == 1);
    CHECK(ph.received.empty());
    ph.connect();
    CHECK(count_kind(ph, Kind::SosCreated) == 1);
    cbor::Writer rcpt;
    rcpt.map(1);
    rcpt.key("ids"); rcpt.array(p.outbox().size());
    std::vector<Uuid> ids;
    for (auto& it : p.outbox()) ids.push_back(it.event_id);
    for (auto& id16 : ids) rcpt.bytes(id16.data(), 16);
    ph.command(Cmd::EventReceipt, rcpt);
    CHECK(p.outbox().empty());
  }
  // 9. Privacy: tap-to-talk refused while the mic switch is off; allowed after.
  {
    Pendant p(9, "svp-test");
    p.boot(0, false);
    Phone ph{p};
    ph.connect();
    p.privacy(true, ph.now);
    ph.tap();
    CHECK(std::string(p.voice_state()) == "idle");
    p.privacy(false, ph.now);
    ph.tap();
    CHECK(std::string(p.voice_state()) == "listening");
    CHECK(count_kind(ph, Kind::PrivacyChanged) == 2);
  }
  // 10. Button held at boot never triggers SOS.
  {
    Pendant p(10, "svp-test");
    p.boot(0, true);
    Phone ph{p};
    ph.connect();
    ph.advance(5000);
    p.button(false, ph.now);
    ph.advance(100);
    CHECK(count_kind(ph, Kind::SosCreated) == 0);
  }
  // 11. Corrupted command fragment is rejected.
  {
    Pendant p(11, "svp-test");
    p.boot(0, false);
    Phone ph{p};
    ph.connect();
    cbor::Writer t; t.map(1); t.key("utc_ms"); t.uint(123);
    cbor::Writer w; w.map(2); w.uint(1); w.uint(1); w.uint(2);
    w.out.insert(w.out.end(), t.out.begin(), t.out.end());
    auto frags = ble::fragment(ble::Command, 1, w.out, 185);
    frags[0].back() ^= 0xff;
    p.ble_write(CommandCh, frags[0].data(), frags[0].size(), ph.now);
    CHECK(p.state_json(ph.now).find("\"utc_known\":false") != std::string::npos);
  }

  // 12. ADPCM is byte-identical to the app and the Python simulator (their shared test frame:
  //     a 440 Hz frame encoded twice, as in pendant-simulator tests/test_adpcm.py and the app's audio-codecs.test.ts).
  {
    audio::AdpcmEncoder enc;
    auto f0 = tone_frame(0), f1 = tone_frame(0);  // same 20 ms twice; the 2nd carries state from the 1st
    enc.encode(f0.data(), f0.size());
    const auto frame = enc.encode(f1.data(), f1.size());
    CHECK(frame.size() == audio::kAdpcmFrameBytes);
    CHECK(hexs(frame.data(), frame.size()) ==
          "e4d1360077050110809098a9bbcbbbbbab8a28534434342433220190caccbcbcacbbaa9918323635342433221290c9ebcbcbcbbaaa8a08"
          "314435344333321280b9cddbcbcbbaab9a08304444434332321281a9ebdbcbcbbaabaa0920343634342423120198dbbcbdcbbbbbab9911"
          "635334433343120190bbcdbcbcacbbaa9910424434344323231190caccdbbbbcbbbb9908424444333433331280babecdbbbccbaa9908");
    const auto pcm = audio::adpcm_decode(frame.data(), frame.size());
    CHECK(pcm.size() == 320 && pcm[0] == -9401 && pcm[1] == -4248);  // first samples the app decodes
  }
  // 13. Real microphone: tap, speak, pause -> AUDIO_TX frames, then UTTERANCE_END from the silence detector.
  {
    Pendant p(13, "svp-test");
    p.boot(0, false);
    Phone ph{p};
    ph.connect();
    ph.tap();
    CHECK(std::string(p.voice_state()) == "listening");
    ph.control.clear();
    mic(ph, 400, 30);      // room noise
    mic(ph, 1500, 9000);   // speech
    mic(ph, 1400, 30);     // pause -> end of utterance
    CHECK(std::string(p.voice_state()) == "idle");
    bool ended = false;
    uint16_t frames = 0;
    for (auto& c : ph.control) if (c[0] == UtteranceEnd) { ended = true; frames = static_cast<uint16_t>((c[1] << 8) | c[2]); }
    CHECK(ended);
    CHECK(frames == ph.audio_tx.size() && frames > 100);
    bool sizes = true, seq = true;
    for (size_t i = 0; i < ph.audio_tx.size(); ++i) {
      sizes = sizes && ph.audio_tx[i].size() == 166;
      seq = seq && ((ph.audio_tx[i][0] << 8) | ph.audio_tx[i][1]) == static_cast<int>(i);
    }
    CHECK(sizes && seq);   // [seq u16 BE][164-byte ADPCM frame], fits MTU 185
    mic(ph, 1000, 9000);   // speaking after the utterance ended: nothing is sent
    CHECK(frames == ph.audio_tx.size());
  }
  // 14. Nobody speaks: the mic closes after 5 s and nothing more is captured. Privacy: nothing at all.
  {
    Pendant p(14, "svp-test");
    p.boot(0, false);
    Phone ph{p};
    ph.connect();
    ph.tap();
    mic(ph, 5200, 30);
    CHECK(std::string(p.voice_state()) == "idle");
    p.privacy(true, ph.now);
    ph.audio_tx.clear();
    ph.tap();
    mic(ph, 1000, 9000);
    CHECK(ph.audio_tx.empty());
  }
  // 15. Offline voice note: phone away -> recorded to flash -> event on reconnect -> phone fetches it,
  //     checks SHA-256, deletes it from the pendant.
  {
    Pendant p(15, "svp-test");
    p.boot(0, false);
    Phone ph{p};
    ph.tap();
    CHECK(std::string(p.voice_state()) == "recording");
    mic(ph, 2000, 9000);   // wearer starts talking during the prompt: not recorded (half duplex)
    mic(ph, 6000, 30);     // prompt ends, quiet while the wearer waits for the beep
    CHECK(std::string(p.voice_state()) == "recording");
    // The VAD must not have given up during the prompt; speak now.
    mic(ph, 2000, 9000);
    mic(ph, 1400, 30);
    CHECK(std::string(p.voice_state()) == "idle");
    CHECK(p.outbox().size() == 1 && p.outbox()[0].kind == Kind::VoiceNoteRecorded);
    const StoredItem* note = nullptr;
    for (auto& it : p.flash().items()) if (it.part == Part::Notes) note = &it;
    CHECK(note && note->complete && note->size > 20'000);
    ph.connect();
    CHECK(count_kind(ph, Kind::VoiceNoteRecorded) == 1);
    const std::string nid = note ? note->id : "";
    Uuid u{};
    for (size_t i = 0, j = 0; i < nid.size() && j < 16; ++i) {
      if (nid[i] == '-') continue;
      auto v = [](char c) { return static_cast<uint8_t>(c <= '9' ? c - '0' : c - 'a' + 10); };
      u[j++] = static_cast<uint8_t>((v(nid[i]) << 4) | v(nid[i + 1]));
      ++i;
    }
    cbor::Writer f; f.map(2); f.key("note_id"); f.bytes(u.data(), 16); f.key("transfer_id"); f.uint(77);
    ph.command(Cmd::NoteFetch, f);
    CHECK(last_result(ph) == "sending");
    ph.advance(2000);
    auto r = replies_of(ph, 1);
    CHECK(!r.empty() && r.back().result == "sent");
    crypto::Sha256 h;
    h.update(ph.content_rx.data(), ph.content_rx.size());
    const auto got = h.finish();
    CHECK(!r.empty() && r.back().detail == hexs(got.data(), 32));
    CHECK(note && ph.content_rx.size() == note->size);
    cbor::Writer d; d.map(1); d.key("note_id"); d.bytes(u.data(), 16);
    ph.command(Cmd::NoteDelete, d);
    bool gone = true;
    for (auto& it : p.flash().items()) if (it.part == Part::Notes) gone = false;
    CHECK(gone);
  }
  // 16. Content transfer: copy a bhajan, play it; bad hash rejected; full flash refused; factory track protected.
  {
    Pendant p(16, "svp-test", 8);
    p.boot(0, false);
    Phone ph{p};
    ph.connect();
    std::vector<uint8_t> track(366 * 164);  // whole ADPCM frames
    for (size_t i = 0; i < track.size(); ++i) track[i] = static_cast<uint8_t>(i * 7 + 3);
    CHECK(copy_content(ph, 1, "chalisa", "track", track) == "stored");
    CHECK(state(p, ph.now).find("\"track_id\":\"chalisa\"") != std::string::npos);
    cbor::Writer pl; pl.map(1); pl.key("track_id"); pl.text("chalisa");
    ph.command(Cmd::RecitePlay, pl);
    CHECK(state(p, ph.now).find("\"playing\":{\"track_id\":\"chalisa\"") != std::string::npos);
    CHECK(copy_content(ph, 2, "chalisa", "track", track) == "already_stored");
    CHECK(copy_content(ph, 3, "bad", "track", track, true) == "hash_mismatch");
    CHECK(p.flash().find("bad") == nullptr);
    std::vector<uint8_t> huge(51'150 * 164);  // ≈ 8 MB of ADPCM
    cbor::Writer b;
    b.map(7);
    b.key("codec"); b.text("ima-adpcm-16k");
    b.key("transfer_id"); b.uint(4);
    b.key("content_id"); b.text("huge");
    b.key("kind"); b.text("track");
    b.key("title"); b.text("huge");
    b.key("size"); b.uint(huge.size());
    uint8_t z[32] = {};
    b.key("sha256"); b.bytes(z, 32);
    ph.command(Cmd::ContentBegin, b);
    CHECK(last_result(ph) == "no_space");  // 8 MB DK: ~2.6 MB for bhajans
    // Only ADPCM in whole frames is accepted (one decoder on the pendant; Opus was dropped).
    cbor::Writer op;
    op.map(7);
    op.key("transfer_id"); op.uint(5);
    op.key("content_id"); op.text("opus-track");
    op.key("kind"); op.text("track");
    op.key("title"); op.text("opus");
    op.key("size"); op.uint(1640);
    op.key("sha256"); op.bytes(z, 32);
    op.key("codec"); op.text("opus-24k");
    ph.command(Cmd::ContentBegin, op);
    CHECK(last_result(ph) == "bad_request" && p.flash().find("opus-track") == nullptr);
    cbor::Writer del; del.map(1); del.key("content_id"); del.text("sim-morning-bhajan");
    ph.command(Cmd::ContentDelete, del);
    CHECK(last_result(ph) == "protected");
    cbor::Writer del2; del2.map(1); del2.key("content_id"); del2.text("chalisa");
    ph.command(Cmd::ContentDelete, del2);
    CHECK(last_result(ph) == "deleted" && p.flash().find("chalisa") == nullptr);
    CHECK(state(p, ph.now).find("\"playing\":null") != std::string::npos);
    CHECK(!replies_of(ph, 2).empty());  // inventory replies were sent
  }
  // 17. Reminder clip: played from flash when present; freed when the schedule no longer needs it.
  {
    Pendant p(17, "svp-test");
    p.boot(0, false);
    Phone ph{p};
    ph.connect();
    const uint64_t utc0 = 1'790'000'000'000ULL;
    cbor::Writer t; t.map(1); t.key("utc_ms"); t.uint(utc0 + ph.now);
    ph.command(Cmd::TimeSync, t);
    std::vector<uint8_t> clip(147 * 164);  // ≈ 2.9 s of ADPCM
    for (size_t i = 0; i < clip.size(); ++i) clip[i] = static_cast<uint8_t>(i * 13 + 1);
    CHECK(copy_content(ph, 9, "clip-bp", "reminder_clip", clip) == "stored");
    // The clip audio is kept byte for byte on flash: that is what the speaker plays at due time.
    CHECK(p.clip_audio("clip-bp") && *p.clip_audio("clip-bp") == clip);
    cbor::Writer s;
    s.map(1);
    s.key("items"); s.array(1);
    s.map(5);
    uint8_t rid[16] = {7};
    s.key("reminder_id"); s.bytes(rid, 16);
    s.key("due_at"); s.uint(utc0 + ph.now + 2000);
    s.key("text"); s.text("Time for your BP medicine.");
    s.key("repeat_until_confirmed"); s.boolean(false);
    s.key("clip_id"); s.text("clip-bp");
    ph.command(Cmd::ReminderSchedule, s);
    ph.advance(3000);
    bool played = false;
    for (auto& e : ph.effects) if (e.type == "clip" && e.id == "clip-bp") played = true;
    CHECK(played);
    cbor::Writer empty; empty.map(1); empty.key("items"); empty.array(0);
    ph.command(Cmd::ReminderSchedule, empty);
    CHECK(p.flash().find("clip-bp") == nullptr);
  }
  // 18. Power: signed power.off -> device.power_off, then off (button/radio dead); charger -> power_on.
  {
    Pendant p(18, "svp-test");
    p.boot(0, false);
    Phone ph{p};
    ph.connect();
    cbor::Writer by; by.map(1); by.key("by"); by.text("Anu (daughter)");
    ph.command(Cmd::PowerOffCmd, by);            // unsigned: ignored
    CHECK(p.power() == Power::Active);
    ph.command(Cmd::PowerOffCmd, by, true);
    CHECK(count_kind(ph, Kind::PowerOff) == 1);
    ph.advance(4100);
    CHECK(p.power() == Power::Off && !p.linked());
    ph.press(4200);
    CHECK(p.sos().state().phase == Phase::Ready);  // off means off
    p.battery(40, true, ph.now);
    CHECK(p.power() == Power::Active);
    ph.connect();
    CHECK(count_kind(ph, Kind::PowerOn) == 1);
    CHECK(state(p, ph.now).find("\"utc_known\":false") != std::string::npos);
  }
  // 19. Power off is refused during an SOS.
  {
    Pendant p(19, "svp-test");
    p.boot(0, false);
    Phone ph{p};
    ph.connect();
    ph.press(4200);
    cbor::Writer by; by.map(1); by.key("by"); by.text("x");
    ph.command(Cmd::PowerOffCmd, by, true);
    CHECK(p.power() == Power::Active && count_kind(ph, Kind::PowerOff) == 0);
  }
  // 20. Battery: warning at 20 %, low at 10 %, clean shutdown with an event at 3 %.
  {
    Pendant p(20, "svp-test");
    p.boot(0, false);
    Phone ph{p};
    ph.connect();
    const int hb0 = count_kind(ph, Kind::Heartbeat);
    p.battery(19, false, ph.now); ph.pump();
    p.battery(9, false, ph.now); ph.pump();
    CHECK(count_kind(ph, Kind::Heartbeat) == hb0 + 2);
    CHECK(ph.status.size() == 8 && (ph.status[2] & 4));
    p.battery(3, false, ph.now); ph.pump();
    CHECK(count_kind(ph, Kind::PowerOff) == 1 && p.power() == Power::PoweringOff);
    ph.advance(4100);
    CHECK(p.power() == Power::Off);
  }
  // 21. Resting after 30 min without movement; movement wakes it; STATUS byte 7 reports it.
  {
    Pendant p(21, "svp-test");
    p.boot(0, false);
    Phone ph{p};
    ph.connect();
    for (int i = 0; i < 31 * 60; ++i) { ph.now += 1000; p.accel(3, -1000, 2, ph.now); p.tick(ph.now); ph.pump(); }
    CHECK(p.power() == Power::Resting && ph.status[7] == 1);
    feed(ph, 300, -700, 200, 200);
    CHECK(p.power() == Power::Active);
  }
  // 22. Wake word: listens like a tap; ignored with the mic switched off; stops a bhajan first.
  {
    Pendant p(22, "svp-test");
    p.boot(0, false);
    Phone ph{p};
    ph.connect();
    p.privacy(true, ph.now);
    p.wake_word(ph.now);
    CHECK(std::string(p.voice_state()) == "idle");
    p.privacy(false, ph.now);
    ph.press(100); ph.advance(150); ph.press(100); ph.advance(500);  // double tap -> bhajan
    CHECK(state(p, ph.now).find("\"playing\":{") != std::string::npos);
    p.wake_word(ph.now); ph.pump();
    CHECK(std::string(p.voice_state()) == "listening");
    CHECK(state(p, ph.now).find("\"playing\":null") != std::string::npos);
  }

  // 23. Hands-free: the closed mic only keeps a rolling 2.5 s buffer (nothing sent); "Hey Svaraa" sends the
  //     pre-roll then streams; after the reply, speech re-opens the mic without the wake word until 8 s of quiet.
  {
    Pendant p(23, "svp-test");
    p.boot(0, false);
    Phone ph{p};
    ph.connect();
    auto wakes = [&] { int c = 0; for (auto& k : ph.control) if (k[0] == WakeDetected) ++c; return c; };
    auto ends = [&] { int c = 0; for (auto& k : ph.control) if (k[0] == UtteranceEnd) ++c; return c; };
    ph.control.clear();
    mic(ph, 3000, 30);    // room noise, mic closed
    mic(ph, 800, 9000);   // "hey svaraa, play…" while the detector is still deciding
    CHECK(ph.audio_tx.empty() && wakes() == 0);                                   // nothing left the pendant
    CHECK(state(p, ph.now).find("\"preroll_ms\":2500") != std::string::npos);      // capped: older audio dropped
    p.wake_word(ph.now, 1000);
    ph.pump();
    CHECK(wakes() == 1 && ph.audio_tx.size() == 50);                              // 1 s of pre-roll sent first
    CHECK(((ph.audio_tx[0][0] << 8) | ph.audio_tx[0][1]) == 0);
    CHECK(state(p, ph.now).find("\"session\":true") != std::string::npos);
    mic(ph, 1400, 30);                                                            // pause -> end of request
    CHECK(ends() == 1 && std::string(p.voice_state()) == "idle");

    // Reply from the backend (via the phone): the mic stays shut while the pendant speaks.
    const uint8_t rx[3] = {0, 0, 0x11};
    p.ble_write(AudioRx, rx, sizeof rx, ph.now);
    mic(ph, 600, 9000);
    CHECK(wakes() == 1 && std::string(p.voice_state()) == "speaking");
    const uint8_t pe = PlaybackEnd;
    p.ble_write(Control, &pe, 1, ph.now);
    ph.pump();

    // Scattered noise in the follow-up window does not add up to speech.
    for (int i = 0; i < 60; ++i) mic(ph, 20, i % 3 == 0 ? 9000 : 30);
    CHECK(wakes() == 1);
    // Real speech: re-opens without the wake word, with its onset included.
    const size_t before = ph.audio_tx.size();
    mic(ph, 700, 9000);
    CHECK(wakes() == 2 && std::string(p.voice_state()) == "listening");
    CHECK(ph.audio_tx.size() - before >= 25);                                     // onset pre-roll + live frames
    mic(ph, 1400, 30);
    CHECK(ends() == 2);

    // 8 s of quiet: back to wake-word-only. Speaking then sends nothing.
    mic(ph, 8500, 30);
    CHECK(state(p, ph.now).find("\"session\":false") != std::string::npos);
    const size_t sent = ph.audio_tx.size();
    mic(ph, 1000, 9000);
    CHECK(wakes() == 2 && ph.audio_tx.size() == sent);

    // follow_up_ms = 0: one request per wake word.
    cbor::Writer s; s.map(1); s.key("follow_up_ms"); s.uint(0);
    ph.command(Cmd::Settings, s);
    p.wake_word(ph.now, 0); ph.pump();
    mic(ph, 600, 9000); mic(ph, 1400, 30);
    CHECK(wakes() == 3 && ends() == 3);
    mic(ph, 1000, 9000);
    CHECK(wakes() == 3);

    // Privacy switch: the buffer is wiped and nothing is kept while it is on.
    p.privacy(true, ph.now);
    mic(ph, 500, 9000);
    CHECK(state(p, ph.now).find("\"preroll_ms\":0") != std::string::npos);
  }


  // Speaker mode (speaker.mode / speaker.state): the phone's music may use the pendant's speaker over LE Audio,
  // only on request, and the pendant takes it back for SOS, reminders, voice and gestures.
  {
    // Without LE Audio (the default) the answer is "unsupported" and nothing changes.
    Pendant p(40, "svp-test");
    p.boot(0, false);
    Phone ph{p};
    ph.connect();
    speaker_mode(ph, true);
    CHECK(!p.speaker_on());
    CHECK(!speaker_replies(ph).empty() && !speaker_replies(ph).back().on &&
          speaker_replies(ph).back().reason == "unsupported");
  }
  {
    Pendant p(41, "svp-test");
    p.set_le_audio(true);
    p.boot(0, false);
    Phone ph{p};
    ph.connect();
    CHECK(!p.speaker_on());  // off until the phone asks: notifications and calls stay on the phone

    speaker_mode(ph, true);
    CHECK(p.speaker_on());
    CHECK(speaker_replies(ph).back().on && speaker_replies(ph).back().reason == "phone");
    CHECK(speaker_effect(ph, "on", "phone"));
    CHECK(ph.status.size() == 8 && (ph.status[2] & 64));  // STATUS flags b6
    CHECK(state(p, ph.now).find("\"speaker\":true") != std::string::npos);

    speaker_mode(ph, false);
    CHECK(!p.speaker_on());
    CHECK(!speaker_replies(ph).back().on && !(ph.status[2] & 64));

    // "on" that is not a bool: still answered (bad_request), nothing changes.
    {
      const size_t before = speaker_replies(ph).size();
      cbor::Writer bad; bad.map(1); bad.key("on"); bad.uint(1);
      ph.command(Cmd::SpeakerMode, bad);
      CHECK(speaker_replies(ph).size() == before + 1 && !p.speaker_on() &&
            speaker_replies(ph).back().reason == "bad_request");
    }

    // A tap stops the music (the pendant takes the speaker back) instead of opening the microphone.
    speaker_mode(ph, true);
    ph.tap();
    CHECK(!p.speaker_on());
    CHECK(speaker_replies(ph).back().reason == "wearer_stopped");
    CHECK(std::string(p.voice_state()) == "idle");

    // Wake word: voice needs the speaker.
    speaker_mode(ph, true);
    p.wake_word(ph.now, 0); ph.pump();
    CHECK(!p.speaker_on() && speaker_replies(ph).back().reason == "wake_word");
    CHECK(std::string(p.voice_state()) == "listening");
    speaker_mode(ph, true);  // refused while the pendant is listening
    CHECK(!p.speaker_on() && speaker_replies(ph).back().reason == "voice");
    p.voice_end(0, ph.now); ph.pump();
    ph.advance(1000);

    // A link loss ends it without a reply (there is nobody to tell).
    speaker_mode(ph, true);
    CHECK(p.speaker_on());
    p.link(false, ph.now); ph.pump();
    CHECK(!p.speaker_on() && speaker_effect(ph, "off", "link_lost"));
    ph.connect();
    CHECK(!p.speaker_on());  // a new link starts with the speaker off

    // SOS owns the speaker, and music cannot take it back during the SOS.
    speaker_mode(ph, true);
    CHECK(p.speaker_on());
    ph.press(4200);
    CHECK(count_kind(ph, Kind::SosCreated) == 1);
    CHECK(!p.speaker_on() && speaker_replies(ph).back().reason == "sos");
    speaker_mode(ph, true);
    CHECK(!p.speaker_on() && speaker_replies(ph).back().reason == "sos");
  }
  {
    // A reminder takes the speaker for its clip; the phone asks again when the person wants.
    Pendant p(42, "svp-test");
    p.set_le_audio(true);
    p.boot(0, false);
    Phone ph{p};
    ph.connect();
    const uint64_t utc0 = 1'790'000'000'000ULL;
    cbor::Writer t; t.map(1); t.key("utc_ms"); t.uint(utc0 + ph.now);
    ph.command(Cmd::TimeSync, t);
    cbor::Writer s;
    s.map(2);
    s.key("version"); s.text("v1");
    s.key("items"); s.array(1);
    s.map(4);
    uint8_t rid[16] = {9, 2, 3, 4, 5, 6, 0x47, 8, 0x89, 10, 11, 12, 13, 14, 15, 16};
    s.key("reminder_id"); s.bytes(rid, 16);
    s.key("due_at"); s.uint(utc0 + ph.now + 3000);
    s.key("text"); s.text("Water time.");
    s.key("repeat_until_confirmed"); s.boolean(true);
    ph.command(Cmd::ReminderSchedule, s);
    speaker_mode(ph, true);
    CHECK(p.speaker_on());
    ph.advance(3500);
    CHECK(count_kind(ph, Kind::ReminderFired) == 1);
    CHECK(!p.speaker_on() && speaker_replies(ph).back().reason == "reminder");
    speaker_mode(ph, true);  // refused while it rings
    CHECK(!p.speaker_on() && speaker_replies(ph).back().reason == "reminder");
  }

  std::printf("%s: %d pendant-core checks, %d failed; software only, no hardware tested\n",
              failures ? "FAIL" : "PASS", checks, failures);
  return failures ? 1 : 0;
}

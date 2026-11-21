// Host tests for the pendant application core (firmware/pendant). Pure software:
// no radio, sensor or timing hardware is exercised.
#include <cmath>
#include <cstdio>
#include <iostream>
#include <string>
#include <vector>

#include "../../firmware/pendant/cbor.hpp"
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

  void pump() {
    for (auto& pk : p.take_packets()) {
      if (pk.channel == EventCh) {
        ble::Reassembler::Message m;
        const char* err = nullptr;
        // De-duplicate by event_id (key 2), as the app must: unconfirmed events are re-sent.
        if (events.accept(pk.data.data(), pk.data.size(), m, err)) {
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
  // 2. Manual SOS: hold 3 s -> one sos.created with the pendant's incident; ACK flow.
  {
    Pendant p(2, "svp-test");
    p.boot(0, false);
    Phone ph{p};
    ph.connect();
    ph.press(2000);
    CHECK(count_kind(ph, Kind::SosCreated) == 0);  // abandoned hold: nothing
    ph.press(3200);
    CHECK(count_kind(ph, Kind::SosCreated) == 1);
    CHECK(p.sos().state().phase == Phase::Pending);
    Ev sos;
    for (auto& b : ph.received) if (decode(b).kind == static_cast<int>(Kind::SosCreated)) sos = decode(b);
    CHECK(sos.ok && sos.incident.size() == 16);
    CHECK(sos.payload_text_keys.find("trigger") != std::string::npos);
    // Unsigned update must be ignored; signed one applies.
    cbor::Writer u;
    u.map(4);
    u.key("incident_id"); u.bytes(sos.incident.data(), 16);
    u.key("phase"); u.text("server_accepted");
    u.key("revision"); u.uint(1);
    u.key("by"); u.text("");
    ph.command(Cmd::SosUpdate, u, false);
    CHECK(p.sos().state().phase == Phase::Pending);
    ph.command(Cmd::SosUpdate, u, true);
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
    CHECK(std::string(p.voice_state()) == "listening");  // voice answer window opened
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
    ph.press(3200);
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

  std::printf("%s: %d pendant-core checks, %d failed; software only, no hardware tested\n",
              failures ? "FAIL" : "PASS", checks, failures);
  return failures ? 1 : 0;
}

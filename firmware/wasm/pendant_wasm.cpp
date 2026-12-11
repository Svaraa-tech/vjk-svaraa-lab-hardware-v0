// WebAssembly boundary for the browser pendant. Thin C API over the same
// svaraa::pendant::Pendant that will run on the nRF5340. No behaviour lives here.
#include <emscripten/emscripten.h>

#include <cstdio>
#include <memory>
#include <string>

#include "../pendant/pendant.hpp"

using svaraa::pendant::Pendant;

namespace {
std::unique_ptr<Pendant> g;
std::string g_state, g_drain, g_clip;

void json_str(std::string& o, const std::string& s) {
  o += '"';
  for (char c : s) {
    if (c == '"' || c == '\\') { o += '\\'; o += c; }
    else if (c == '\n') o += "\\n";
    else if (static_cast<unsigned char>(c) < 0x20) { char b[8]; std::snprintf(b, sizeof b, "\\u%04x", c); o += b; }
    else o += c;
  }
  o += '"';
}
uint64_t ms(double t) { return t < 0 ? 0 : static_cast<uint64_t>(t); }
}  // namespace

extern "C" {

EMSCRIPTEN_KEEPALIVE void pd_init(double seed, const char* device_id, double now, int button_down, int flash_mb) {
  g = std::make_unique<Pendant>(static_cast<uint64_t>(seed), device_id ? device_id : "svp-sim",
                                static_cast<uint32_t>(flash_mb > 0 ? flash_mb : 16));
  // The Lab pendant stands in for the nRF5340, which can be an LE Audio speaker: speaker.mode is accepted, so the
  // app's flow can be tried. The tab itself is not a Bluetooth speaker; the phone keeps the sound (see sim.ts).
  g->set_le_audio(true);
  g->boot(ms(now), button_down != 0);
}
EMSCRIPTEN_KEEPALIVE void pd_tick(double now) { if (g) g->tick(ms(now)); }
EMSCRIPTEN_KEEPALIVE void pd_button(int down, double now) { if (g) g->button(down != 0, ms(now)); }
EMSCRIPTEN_KEEPALIVE void pd_privacy(int on, double now) { if (g) g->privacy(on != 0, ms(now)); }
EMSCRIPTEN_KEEPALIVE void pd_accel(float x, float y, float z, double now) { if (g) g->accel(x, y, z, ms(now)); }
EMSCRIPTEN_KEEPALIVE void pd_altitude(float m) { if (g) g->altitude(m); }
EMSCRIPTEN_KEEPALIVE void pd_battery(float pct, int charging, double now) { if (g) g->battery(pct, charging != 0, ms(now)); }
EMSCRIPTEN_KEEPALIVE void pd_link(int up, double now) { if (g) g->link(up != 0, ms(now)); }
EMSCRIPTEN_KEEPALIVE void pd_ble_write(int channel, const uint8_t* p, int n, double now) {
  if (g && p && n > 0) g->ble_write(static_cast<uint8_t>(channel), p, static_cast<size_t>(n), ms(now));
}
EMSCRIPTEN_KEEPALIVE void pd_voice_end(int frames, double now) { if (g) g->voice_end(static_cast<uint16_t>(frames), ms(now)); }
// 16 kHz mono PCM, 320 samples (20 ms) per call.
EMSCRIPTEN_KEEPALIVE void pd_audio(const int16_t* pcm, int n, double now) { if (g) g->audio(pcm, static_cast<size_t>(n), ms(now)); }
EMSCRIPTEN_KEEPALIVE void pd_wake_word(double now, int preroll_ms) { if (g) g->wake_word(ms(now), preroll_ms > 0 ? static_cast<uint32_t>(preroll_ms) : 0); }

EMSCRIPTEN_KEEPALIVE const char* pd_state(double now) {
  g_state = g ? g->state_json(ms(now)) : "{}";
  return g_state.c_str();
}

// A stored reminder clip's audio as hex (ADPCM frames), "" when there is none. The Lab plays it when a
// "clip" effect fires, as the pendant's speaker would.
EMSCRIPTEN_KEEPALIVE const char* pd_clip(const char* id) {
  static const char* hex = "0123456789abcdef";
  g_clip.clear();
  const std::vector<uint8_t>* a = g && id ? g->clip_audio(id) : nullptr;
  if (a) {
    g_clip.reserve(a->size() * 2);
    for (uint8_t b : *a) { g_clip += hex[b >> 4]; g_clip += hex[b & 15]; }
  }
  return g_clip.c_str();
}

// Everything the pendant produced since the last call:
// {"packets":[{"ch":4,"hex":"02..."}],"effects":[{"type":"say","id":"..","text":".."}],"log":["..."]}
EMSCRIPTEN_KEEPALIVE const char* pd_drain() {
  static const char* hex = "0123456789abcdef";
  g_drain = "{\"packets\":[";
  if (g) {
    bool first = true;
    for (const auto& p : g->take_packets()) {
      if (!first) g_drain += ',';
      first = false;
      g_drain += "{\"ch\":" + std::to_string(p.channel) + ",\"hex\":\"";
      for (uint8_t b : p.data) { g_drain += hex[b >> 4]; g_drain += hex[b & 15]; }
      g_drain += "\"}";
    }
    g_drain += "],\"effects\":[";
    first = true;
    for (const auto& e : g->take_effects()) {
      if (!first) g_drain += ',';
      first = false;
      g_drain += "{\"type\":"; json_str(g_drain, e.type);
      g_drain += ",\"id\":"; json_str(g_drain, e.id);
      g_drain += ",\"text\":"; json_str(g_drain, e.text);
      g_drain += "}";
    }
    g_drain += "],\"log\":[";
    first = true;
    for (const auto& l : g->take_log()) {
      if (!first) g_drain += ',';
      first = false;
      json_str(g_drain, l);
    }
    g_drain += "]}";
  } else {
    g_drain += "],\"effects\":[],\"log\":[]}";
  }
  return g_drain.c_str();
}

}  // extern "C"

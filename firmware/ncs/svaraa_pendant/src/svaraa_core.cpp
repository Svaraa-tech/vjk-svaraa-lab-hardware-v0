// The pendant core on Zephyr: a thin C API over the same svaraa::pendant::Pendant that runs in the browser
// (firmware/wasm/pendant_wasm.cpp) and in the host tests. No behaviour lives here.
#include "svaraa_core.h"

#include "pendant.hpp"

using svaraa::pendant::Pendant;

namespace {
Pendant* g = nullptr;
}  // namespace

extern "C" {

void svp_core_init(uint64_t seed, const char* device_id, uint32_t flash_mb, bool le_audio, uint64_t now_ms) {
  if (g) return;
  g = new Pendant(seed, device_id ? device_id : "svp-ncs", flash_mb ? flash_mb : 8);
  g->set_le_audio(le_audio);
  g->boot(now_ms, false);
}

void svp_core_link(bool up, uint64_t now_ms) {
  if (g) g->link(up, now_ms);
}

void svp_core_write(uint8_t channel, const uint8_t* data, size_t len, uint64_t now_ms) {
  if (g && data && len) g->ble_write(channel, data, len, now_ms);
}

void svp_core_button(bool down, uint64_t now_ms) {
  if (g) g->button(down, now_ms);
}

void svp_core_tick(uint64_t now_ms) {
  if (g) g->tick(now_ms);
}

void svp_core_drain(void) {
  if (!g) return;
  for (const auto& line : g->take_log()) svp_out_log(line.c_str());
  for (const auto& e : g->take_effects()) svp_out_effect(e.type.c_str(), e.id.c_str(), e.text.c_str());
  for (const auto& p : g->take_packets()) svp_out_packet(p.channel, p.data.data(), p.data.size());
}

}  // extern "C"

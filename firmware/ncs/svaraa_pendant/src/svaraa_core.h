/*
 * C boundary between the Zephyr side (svaraa_gatt.c) and the pendant core (C++). Like the WebAssembly
 * boundary (firmware/wasm/pendant_wasm.cpp): no behaviour lives here. All calls come from one thread.
 */
#ifndef SVARAA_CORE_H_
#define SVARAA_CORE_H_

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

/* Characteristic numbers = last digit of the UUID (96b0710X-79ac-407f-88a5-23fae7871e06). */
enum svp_channel {
	SVP_CH_AUDIO_TX = 1,
	SVP_CH_AUDIO_RX = 2,
	SVP_CH_CONTROL = 3,
	SVP_CH_EVENT = 4,
	SVP_CH_COMMAND = 5,
	SVP_CH_STATUS = 6,
	SVP_CH_CONTENT = 7,
};

/* Inputs (the core). */
void svp_core_init(uint64_t seed, const char *device_id, uint32_t flash_mb, bool le_audio, uint64_t now_ms);
void svp_core_link(bool up, uint64_t now_ms);
void svp_core_write(uint8_t channel, const uint8_t *data, size_t len, uint64_t now_ms);
void svp_core_button(bool down, uint64_t now_ms);
void svp_core_tick(uint64_t now_ms);
/* Hands everything the core produced since the last call to the svp_out_* functions below. */
void svp_core_drain(void);

/* Outputs (implemented in svaraa_gatt.c). */
void svp_out_packet(uint8_t channel, const uint8_t *data, size_t len);
void svp_out_effect(const char *type, const char *id, const char *text);
void svp_out_log(const char *line);

#ifdef __cplusplus
}
#endif

#endif /* SVARAA_CORE_H_ */

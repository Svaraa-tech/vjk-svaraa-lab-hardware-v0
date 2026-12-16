/*
 * Svaraa pendant on the nRF5340 (nRF Connect SDK): the Bluetooth side.
 *
 *  - The Svaraa GATT service (contracts/pendant_ble_v2.md §1). Every characteristic needs an encrypted link, so the
 *    phone's first subscription starts the OS pairing (bonding) dialog. LE Audio needs the same bond, so one pairing
 *    covers both the app's link and the audio stream.
 *  - Speaker mode (contract §6.5): the core's "speaker" effect sets the PACS available sink contexts. Media while the
 *    app plays music, none otherwise, so the phone routes only music to the pendant; calls and notifications stay on
 *    the phone. The LE Audio stream itself (BAP unicast server, LC3, I2S) is Nordic's nRF Audio headset application,
 *    which this module is built into (see ../README.md).
 *  - One thread owns the pendant core: GATT writes and link changes are queued to it, it ticks the core every 20 ms
 *    and sends what the core produced (notifications, indications).
 *
 * Not on this prototype yet: the pendant's own sounds (prompts, reminder clips) on the speaker, the microphone,
 * motion sensing, flash storage (reminder clips are kept in RAM). They are logged instead.
 */
#include <string.h>

#include <zephyr/kernel.h>
#include <zephyr/logging/log.h>
#include <zephyr/bluetooth/bluetooth.h>
#include <zephyr/bluetooth/conn.h>
#include <zephyr/bluetooth/gatt.h>
#include <zephyr/bluetooth/uuid.h>
#include <zephyr/drivers/gpio.h>
#include <zephyr/drivers/hwinfo.h>
#include <zephyr/random/random.h>

#if defined(CONFIG_SVARAA_PENDANT_LE_AUDIO_SPEAKER)
#include <zephyr/bluetooth/audio/audio.h>
#include <zephyr/bluetooth/audio/pacs.h>
#endif

#include "svaraa_core.h"

LOG_MODULE_REGISTER(svaraa_pendant, LOG_LEVEL_INF);

/* ------------------------------------------------------------------ GATT service */

#define SVP_UUID(n) BT_UUID_128_ENCODE(0x96b07100 + (n), 0x79ac, 0x407f, 0x88a5, 0x23fae7871e06ULL)

static const struct bt_uuid_128 uuid_service = BT_UUID_INIT_128(SVP_UUID(0));
static const struct bt_uuid_128 uuid_audio_tx = BT_UUID_INIT_128(SVP_UUID(1));
static const struct bt_uuid_128 uuid_audio_rx = BT_UUID_INIT_128(SVP_UUID(2));
static const struct bt_uuid_128 uuid_control = BT_UUID_INIT_128(SVP_UUID(3));
static const struct bt_uuid_128 uuid_event = BT_UUID_INIT_128(SVP_UUID(4));
static const struct bt_uuid_128 uuid_command = BT_UUID_INIT_128(SVP_UUID(5));
static const struct bt_uuid_128 uuid_status = BT_UUID_INIT_128(SVP_UUID(6));
static const struct bt_uuid_128 uuid_content = BT_UUID_INIT_128(SVP_UUID(7));

/* Largest GATT write we accept (ATT MTU 247 - 3). The app asks for MTU 185. */
#define SVP_MAX_WRITE 244

enum svp_input_type { SVP_IN_WRITE, SVP_IN_LINK_UP, SVP_IN_LINK_DOWN };

struct svp_input {
	uint8_t type;
	uint8_t channel;
	uint16_t len;
	uint8_t data[SVP_MAX_WRITE];
};

/* Audio replies arrive at 50 writes/s; commands and content in bursts. */
K_MSGQ_DEFINE(svp_inq, sizeof(struct svp_input), 48, 4);

static uint8_t status_cache[8] = {1, 255};
static struct k_spinlock status_lock;

static ssize_t on_write(struct bt_conn *conn, const struct bt_gatt_attr *attr, const void *buf, uint16_t len,
			uint16_t offset, uint8_t flags)
{
	ARG_UNUSED(conn);
	ARG_UNUSED(flags);
	if (offset != 0) {
		return BT_GATT_ERR(BT_ATT_ERR_INVALID_OFFSET);
	}
	if (len == 0 || len > SVP_MAX_WRITE) {
		return BT_GATT_ERR(BT_ATT_ERR_INVALID_ATTRIBUTE_LEN);
	}
	struct svp_input in = {
		.type = SVP_IN_WRITE,
		.channel = (uint8_t)(uintptr_t)attr->user_data,
		.len = len,
	};
	memcpy(in.data, buf, len);
	if (k_msgq_put(&svp_inq, &in, K_NO_WAIT) != 0) {
		LOG_WRN("input queue full: write on channel %u dropped", in.channel);
		/* Commands are written with response: let the phone see the failure. Audio/content just drop. */
		if (in.channel == SVP_CH_COMMAND || in.channel == SVP_CH_CONTROL) {
			return BT_GATT_ERR(BT_ATT_ERR_UNLIKELY);
		}
	}
	return len;
}

static ssize_t on_read_status(struct bt_conn *conn, const struct bt_gatt_attr *attr, void *buf, uint16_t len,
			      uint16_t offset)
{
	uint8_t copy[sizeof(status_cache)];
	k_spinlock_key_t key = k_spin_lock(&status_lock);

	memcpy(copy, status_cache, sizeof(copy));
	k_spin_unlock(&status_lock, key);
	return bt_gatt_attr_read(conn, attr, buf, len, offset, copy, sizeof(copy));
}

static void ccc_changed(const struct bt_gatt_attr *attr, uint16_t value)
{
	ARG_UNUSED(attr);
	LOG_DBG("subscription changed: 0x%04x", value);
}

/* Reading the CCC is open; subscribing needs encryption, which makes the phone pair (bond) on first use. */
#define SVP_CCC_PERM (BT_GATT_PERM_READ | BT_GATT_PERM_WRITE_ENCRYPT)

/* Attribute order matters: the indexes below point at the value attributes. */
BT_GATT_SERVICE_DEFINE(svaraa_svc,
	BT_GATT_PRIMARY_SERVICE(&uuid_service),
	/* 1, 2, 3: AUDIO_TX (pendant -> phone, notify) */
	BT_GATT_CHARACTERISTIC(&uuid_audio_tx.uuid, BT_GATT_CHRC_NOTIFY, BT_GATT_PERM_NONE, NULL, NULL, NULL),
	BT_GATT_CCC(ccc_changed, SVP_CCC_PERM),
	/* 4, 5: AUDIO_RX (phone -> pendant, write without response) */
	BT_GATT_CHARACTERISTIC(&uuid_audio_rx.uuid, BT_GATT_CHRC_WRITE_WITHOUT_RESP, BT_GATT_PERM_WRITE_ENCRYPT,
			       NULL, on_write, (void *)SVP_CH_AUDIO_RX),
	/* 6, 7, 8: CONTROL (both ways) */
	BT_GATT_CHARACTERISTIC(&uuid_control.uuid,
			       BT_GATT_CHRC_WRITE | BT_GATT_CHRC_WRITE_WITHOUT_RESP | BT_GATT_CHRC_NOTIFY,
			       BT_GATT_PERM_WRITE_ENCRYPT, NULL, on_write, (void *)SVP_CH_CONTROL),
	BT_GATT_CCC(ccc_changed, SVP_CCC_PERM),
	/* 9, 10, 11: EVENT (pendant -> phone, indicate) */
	BT_GATT_CHARACTERISTIC(&uuid_event.uuid, BT_GATT_CHRC_INDICATE, BT_GATT_PERM_NONE, NULL, NULL, NULL),
	BT_GATT_CCC(ccc_changed, SVP_CCC_PERM),
	/* 12, 13: COMMAND (phone -> pendant, write with response) */
	BT_GATT_CHARACTERISTIC(&uuid_command.uuid, BT_GATT_CHRC_WRITE, BT_GATT_PERM_WRITE_ENCRYPT, NULL, on_write,
			       (void *)SVP_CH_COMMAND),
	/* 14, 15, 16: STATUS (read + notify) */
	BT_GATT_CHARACTERISTIC(&uuid_status.uuid, BT_GATT_CHRC_READ | BT_GATT_CHRC_NOTIFY, BT_GATT_PERM_READ_ENCRYPT,
			       on_read_status, NULL, NULL),
	BT_GATT_CCC(ccc_changed, SVP_CCC_PERM),
	/* 17, 18, 19: CONTENT (both ways) */
	BT_GATT_CHARACTERISTIC(&uuid_content.uuid, BT_GATT_CHRC_WRITE_WITHOUT_RESP | BT_GATT_CHRC_NOTIFY,
			       BT_GATT_PERM_WRITE_ENCRYPT, NULL, on_write, (void *)SVP_CH_CONTENT),
	BT_GATT_CCC(ccc_changed, SVP_CCC_PERM),
);

static const struct bt_gatt_attr *value_attr(uint8_t channel)
{
	switch (channel) {
	case SVP_CH_AUDIO_TX: return &svaraa_svc.attrs[2];
	case SVP_CH_CONTROL: return &svaraa_svc.attrs[7];
	case SVP_CH_EVENT: return &svaraa_svc.attrs[10];
	case SVP_CH_STATUS: return &svaraa_svc.attrs[15];
	case SVP_CH_CONTENT: return &svaraa_svc.attrs[18];
	default: return NULL;
	}
}

/* ------------------------------------------------------------------ the phone's connection */

static struct bt_conn *phone;
static struct k_spinlock phone_lock;

static struct bt_conn *phone_get(void)
{
	k_spinlock_key_t key = k_spin_lock(&phone_lock);
	struct bt_conn *c = phone ? bt_conn_ref(phone) : NULL;

	k_spin_unlock(&phone_lock, key);
	return c;
}

static void queue_link(uint8_t type)
{
	struct svp_input in = {.type = type};

	if (k_msgq_put(&svp_inq, &in, K_MSEC(50)) != 0) {
		LOG_ERR("input queue full: link change lost");
	}
}

static void connected(struct bt_conn *conn, uint8_t err)
{
	if (err) {
		return;
	}
	k_spinlock_key_t key = k_spin_lock(&phone_lock);
	bool first = phone == NULL;

	if (first) {
		phone = bt_conn_ref(conn);
	}
	k_spin_unlock(&phone_lock, key);
	if (first) {
		queue_link(SVP_IN_LINK_UP);
	}
}

static void disconnected(struct bt_conn *conn, uint8_t reason)
{
	k_spinlock_key_t key = k_spin_lock(&phone_lock);
	bool ours = conn == phone;

	if (ours) {
		bt_conn_unref(phone);
		phone = NULL;
	}
	k_spin_unlock(&phone_lock, key);
	if (ours) {
		LOG_INF("phone disconnected (reason 0x%02x)", reason);
		queue_link(SVP_IN_LINK_DOWN);
	}
}

static void security_changed(struct bt_conn *conn, bt_security_t level, enum bt_security_err err)
{
	ARG_UNUSED(conn);
	if (err) {
		LOG_WRN("pairing failed (%d): the app cannot use the Svaraa service", err);
	} else {
		LOG_INF("link encrypted (level %d): bonded with the phone", level);
	}
}

BT_CONN_CB_DEFINE(svaraa_conn_cb) = {
	.connected = connected,
	.disconnected = disconnected,
	.security_changed = security_changed,
};

/* ------------------------------------------------------------------ outputs */

static struct bt_gatt_indicate_params ind_params;
static uint8_t ind_buf[SVP_MAX_WRITE];
static K_SEM_DEFINE(ind_free, 1, 1);

static void ind_done(struct bt_conn *conn, struct bt_gatt_indicate_params *params, uint8_t err)
{
	ARG_UNUSED(conn);
	ARG_UNUSED(params);
	if (err) {
		LOG_DBG("indication not confirmed (0x%02x); the core re-sends unconfirmed events", err);
	}
}

static void ind_destroy(struct bt_gatt_indicate_params *params)
{
	ARG_UNUSED(params);
	k_sem_give(&ind_free);
}

void svp_out_packet(uint8_t channel, const uint8_t *data, size_t len)
{
	if (channel == SVP_CH_STATUS && len == sizeof(status_cache)) {
		k_spinlock_key_t key = k_spin_lock(&status_lock);

		memcpy(status_cache, data, len);
		k_spin_unlock(&status_lock, key);
	}
	const struct bt_gatt_attr *attr = value_attr(channel);
	struct bt_conn *conn = phone_get();

	if (!attr || !conn || len > SVP_MAX_WRITE) {
		if (conn) {
			bt_conn_unref(conn);
		}
		return;
	}

	if (channel == SVP_CH_EVENT) {
		/* One indication in flight at a time. A lost one is fine: events are re-sent until receipted. */
		if (k_sem_take(&ind_free, K_MSEC(3000)) == 0) {
			memcpy(ind_buf, data, len);
			ind_params.attr = attr;
			ind_params.func = ind_done;
			ind_params.destroy = ind_destroy;
			ind_params.data = ind_buf;
			ind_params.len = (uint16_t)len;
			if (bt_gatt_indicate(conn, &ind_params) != 0) {
				k_sem_give(&ind_free);
			}
		} else {
			LOG_WRN("indication timed out: EVENT packet dropped");
		}
	} else {
		/* Notifications: retry briefly while the stack's buffers are busy (-ENOMEM). */
		for (int tries = 0; tries < 20; tries++) {
			int err = bt_gatt_notify(conn, attr, data, (uint16_t)len);

			if (err != -ENOMEM) {
				break;
			}
			k_sleep(K_MSEC(2));
		}
	}
	bt_conn_unref(conn);
}

/* No context available. Named BT_AUDIO_CONTEXT_TYPE_NONE from Zephyr 4.2, ..._PROHIBITED before; both are 0. */
#define SVP_NO_CONTEXT ((enum bt_audio_context)0)

/* Speaker mode: what the phone may route to the pendant. Media only while the app plays music. */
static void speaker_apply(bool on)
{
#if defined(CONFIG_SVARAA_PENDANT_LE_AUDIO_SPEAKER)
	int err = bt_pacs_set_available_contexts(BT_AUDIO_DIR_SINK,
						 on ? BT_AUDIO_CONTEXT_TYPE_MEDIA : SVP_NO_CONTEXT);
	if (err) {
		LOG_WRN("speaker mode %s: setting available contexts failed (%d)", on ? "on" : "off", err);
	} else {
		LOG_INF("speaker mode %s: LE Audio sink available for %s", on ? "on" : "off", on ? "media" : "nothing");
	}
#else
	ARG_UNUSED(on);
#endif
}

void svp_out_effect(const char *type, const char *id, const char *text)
{
	if (strcmp(type, "speaker") == 0) {
		speaker_apply(strcmp(id, "on") == 0);
		return;
	}
	/* Sounds, LEDs and haptics of this prototype are logged, not played. */
	LOG_INF("effect %s %s %s", type, id, text);
}

void svp_out_log(const char *line)
{
	LOG_INF("%s", line);
}

/* ------------------------------------------------------------------ the pendant thread */

#if DT_NODE_EXISTS(DT_ALIAS(svaraa_button))
#define SVP_HAVE_BUTTON 1
static const struct gpio_dt_spec button = GPIO_DT_SPEC_GET(DT_ALIAS(svaraa_button), gpios);
#endif

static uint64_t now_ms(void)
{
	return (uint64_t)k_uptime_get();
}

static void device_id(char *out, size_t size)
{
	uint8_t id[8];
	ssize_t n = hwinfo_get_device_id(id, sizeof(id));
	size_t at = (size_t)snprintk(out, size, "svp-");

	for (ssize_t i = 0; i < n && at + 2 < size; i++) {
		at += (size_t)snprintk(out + at, size - at, "%02x", id[i]);
	}
	if (n <= 0) {
		snprintk(out, size, "svp-ncs");
	}
}

static void svp_thread(void *a, void *b, void *c)
{
	ARG_UNUSED(a);
	ARG_UNUSED(b);
	ARG_UNUSED(c);

	char dev[32];

	device_id(dev, sizeof(dev));
	uint64_t seed = ((uint64_t)sys_rand32_get() << 32) | sys_rand32_get();

	/* Nothing is routed to the pendant until the app asks for music. */
	speaker_apply(false);
	svp_core_init(seed, dev, CONFIG_SVARAA_PENDANT_FLASH_MB, IS_ENABLED(CONFIG_SVARAA_PENDANT_LE_AUDIO_SPEAKER),
		      now_ms());
	svp_core_drain();
	LOG_INF("Svaraa pendant core running as %s", dev);

#ifdef SVP_HAVE_BUTTON
	bool button_ok = gpio_is_ready_dt(&button) && gpio_pin_configure_dt(&button, GPIO_INPUT) == 0;
	bool was_down = false;

	if (!button_ok) {
		LOG_WRN("svaraa-button not usable: no gestures (SOS hold, tap)");
	}
#endif

	int64_t next_tick = k_uptime_get();

	for (;;) {
		struct svp_input in;
		int64_t wait = next_tick - k_uptime_get();

		if (k_msgq_get(&svp_inq, &in, K_MSEC(wait > 0 ? wait : 0)) == 0) {
			if (in.type == SVP_IN_WRITE) {
				svp_core_write(in.channel, in.data, in.len, now_ms());
			} else {
				bool up = in.type == SVP_IN_LINK_UP;

				/* Every link starts and ends with the speaker off (the core does the same). On link up
				 * this also undoes the nRF Audio app's own "all contexts available" if it ran after us.
				 */
				speaker_apply(false);
				svp_core_link(up, now_ms());
			}
		}
		if (k_uptime_get() >= next_tick) {
#ifdef SVP_HAVE_BUTTON
			if (button_ok) {
				bool down = gpio_pin_get_dt(&button) > 0;

				if (down != was_down) {
					was_down = down;
					svp_core_button(down, now_ms());
				}
			}
#endif
			svp_core_tick(now_ms());
			next_tick += 20;
			if (next_tick < k_uptime_get()) {
				next_tick = k_uptime_get() + 20; /* fell behind: do not burst */
			}
		}
		svp_core_drain();
	}
}

K_THREAD_DEFINE(svaraa_pendant_tid, CONFIG_SVARAA_PENDANT_STACK_SIZE, svp_thread, NULL, NULL, NULL,
		CONFIG_SVARAA_PENDANT_PRIORITY, 0, CONFIG_SVARAA_PENDANT_START_DELAY_MS);

# Pendant ↔ phone BLE protocol v2

Status: **proposed, implemented in simulation** (firmware core `firmware/pendant/`, browser pendant, host tests).
Not yet run on nRF5340 hardware or against the React Native app over a real radio.

Supersedes `contracts/ble_profile.yaml` (service `b7e4…`), which was never implemented. v2 **extends the service the
app already uses** (`Svaraa_v0_general/services/pendant/protocol.ts`): AUDIO_TX, AUDIO_RX and CONTROL are unchanged, so
pendant voice keeps working. EVENT, COMMAND, STATUS and CONTENT are new.

Reference phone-side code to copy into the app (dependency-free, Hermes-safe): `apps/workbench/src/pendant/protocol.ts`,
`cbor.ts`, `adpcm.ts` (same decoder as the app's), `sha256.ts`. Byte-exact test vectors: §11.

## 1. GATT

Service `96b07100-79ac-407f-88a5-23fae7871e06`. Characteristic `96b0710N-…`, N below.

| N | Name | Direction | Properties | Payload |
|---|---|---|---|---|
| 1 | AUDIO_TX | pendant → phone | notify | `[2B seq BE][codec frame]` (unchanged, §2.1) |
| 2 | AUDIO_RX | phone → pendant | write without response | `[2B seq BE][codec frame]` (unchanged) |
| 3 | CONTROL | both | write + notify | `[opcode][fields]` (unchanged, §2) |
| 4 | **EVENT** | pendant → phone | **indicate** | fragments of one CBOR event (§4) or reply (§6) |
| 5 | **COMMAND** | phone → pendant | write with response | fragments of one CBOR command (§5) |
| 6 | **STATUS** | pendant → phone | read + notify | 8 bytes (§7) |
| 7 | **CONTENT** | both | write without response + notify | `[transfer_id u16 LE][offset u32 LE][bytes]` (§6) |

The phone requests MTU 185 (as today). The link is encrypted (LE Secure Connections bonding). Pairing proof uses the
backend's existing challenge: Ed25519 over the nonce with the per-unit key (`PairingVerifyIn`). The COMMAND for it is
**pending** (§12).

## 2. CONTROL (unchanged opcodes, new uses)

| Op | Name | Dir | Pendant behaviour in v2 |
|---|---|---|---|
| 0x01 | HELLO | ↑ | Sent after LINK_READY: `adpcm, 16000 Hz, 1 ch, 20 ms, 64 kbit/s` |
| 0x02 | WAKE_DETECTED | ↑ | Mic opened: **tap** to talk, **"Hey Svaraa"** (wake word, §2.2), or a **reminder** finished speaking (voice answer window) |
| 0x03 | UTTERANCE_END | ↑ | `frames u16 BE`. Silence after speech (1.2 s), nobody spoke (5 s), a second tap, or the 10 s limit. **`frames = 0` means cancelled** (privacy switch, reminder answered by tap): discard the audio, do not answer |
| 0x04 | PLAYBACK_INTERRUPT | ↑ | Tap (or wake word) while a reply is playing |
| 0x80 | LINK_READY | ↓ | Pendant replies HELLO, then STATUS, a heartbeat and its flash inventory (§6), then flushes its outbox |
| 0x81 | HELLO_ACK | ↓ | — |
| 0x82 | PLAYBACK_END | ↓ | Ends the "speaking" state |
| 0x83 | ERROR | ↓ | Logged |

Reply audio on AUDIO_RX is **dropped while an SOS is active** (SOS owns the speaker).

### 2.1 Microphone audio (AUDIO_TX)

The firmware encodes the microphone itself: 16 kHz mono, 20 ms frames, IMA ADPCM (`firmware/pendant/adpcm.hpp`) — the
same frame layout as the app's `services/audio/adpcm.ts` and the Python simulator. Each notification is
`[seq u16 BE][164-byte frame]` = 166 bytes, 50 per second (≈ 66 kbit/s on air). The first frame's ADPCM state starts at
zero; every frame carries its own state, so a lost frame does not corrupt the next.

- **Half duplex.** The mic stays closed while the pendant's speaker is talking (a reminder clip, a prompt). The reminder
  answer window opens only when the clip has finished, so the pendant never records itself.
- **Privacy switch** on = the microphone is unpowered: no frames are produced or kept, and an open request is cancelled
  (`UTTERANCE_END 0`).
- **End of speech** is decided on the pendant (energy detector with an adaptive noise floor; to be re-tuned on the real
  MEMS mic and enclosure).
- **Phone away:** a tap records a **voice note** to flash instead (§6.3).

### 2.2 Wake word ("Hey Svaraa")

`wake_word` is a firmware input: it behaves like a tap-to-talk (or barges in on a reply, or stops a bhajan first) and is
ignored during an SOS / fall check or with the privacy switch on. The detector itself is a **hardware decision** (always-on
mic + keyword model on the nRF5340, a dedicated low-power detector chip, or none); it costs standby battery and needs
"Hey Svaraa" recordings from elderly speakers to train. The browser simulator offers a button (detector fired) and a
stand-in using the browser's speech recognition (which sends audio to Google while on; the pendant sends nothing).

Always-on listening and the hands-free session (firmware, no new bytes on the air):

- **Mic closed (sleeping)**: frames go only into a rolling **2.5 s buffer**, overwritten continuously, and into a
  room-noise tracker. Nothing is encoded or sent. The privacy switch wipes the buffer.
- **Wake word**: `wake_word(now, preroll_ms)` opens the mic (WAKE_DETECTED), then sends the last `preroll_ms` of the
  buffer first on AUDIO_TX (the detector hears the phrase late; the simulator uses 1.5 s), then live frames. The
  request ends as usual (1.2 s of quiet → UTTERANCE_END). The pre-roll may include the end of "Hey Svaraa"; the
  backend should ignore it.
- **Follow-ups**: a wake word opens a hands-free session. After each request (and after the reply, at PLAYBACK_END)
  the mic stays closed but watches for speech; 200 ms of voice re-opens it with **no wake word**, sending WAKE_DETECTED
  and 0.5 s of pre-roll. 600 ms after a reply is ignored (speaker tail). The session ends after `follow_up_ms`
  (default **8 s**) without speech, a cancelled or empty request, a bhajan starting, SOS, privacy, or link loss. Then
  only "Hey Svaraa" (or a tap) opens the mic. Tap-to-talk does not open a session.

## 3. Framing for EVENT and COMMAND

Each message is CBOR, split into fragments. Every fragment starts with a 10-byte header (little endian):

```
version u8 = 2 | kind u8 | msg_id u16 | index u8 | count u8 | total_length u16 | crc16 u16 | payload…
kind: 1 = event, 2 = signed command, 3 = reply (pendant → phone, §6), 4 = command
crc16: CCITT-FALSE (poly 0x1021, init 0xFFFF) over the whole reassembled payload — integrity, not authentication
```

Payload per fragment = MTU − 3 − 10 (172 bytes at MTU 185). Max message 8192 bytes. Out-of-order fragments, bad CRC or
bad length drop the message.

## 4. Events (pendant → phone → backend)

**Delivery.** The pendant stores every event in its outbox (flash on hardware, 64 slots) **before** sending it.
It re-sends an event every 20 s while connected and again after every reconnect, until the phone sends
`event.receipt` (§5) **after the backend has stored it**. So:

- the phone **must de-duplicate by `event_id`** (the backend's `Idempotency-Key`);
- the ATT indication confirmation only means "the phone got the bytes", not "delivered";
- when the outbox is full, the oldest non-critical event is dropped; SOS, fall, power-off and no-response events are
  never dropped.

**Envelope: CBOR map with integer keys** (payload keys stay text and match the JSON):

| CBOR key | JSON field | CBOR type → JSON |
|---|---|---|
| 1 | `schema_version` | text (`"1.1"`) |
| 2 | `event_id` | 16-byte bstr → UUID text |
| 3 | `device_id` | text |
| 4 | `boot_id` | 16-byte bstr → UUID text |
| 5 | `seq` | uint (per device, increasing) |
| 6 | `mode` | 0 → `"live"`, 1 → `"drill"` |
| 7 | `kind` | uint → name (table below) |
| 8 | `occurred_at` | uint ms since epoch → ISO-8601, or null when the pendant has no trusted time |
| 9 | `uptime_ms` | uint |
| 10 | `incident_id` | bstr16 or null |
| 11 | `drill_id` | bstr16 or null |
| 12 | `payload` | map with text keys; any 16-byte bstr → UUID text; `due_at` ms → ISO-8601 |

The phone converts this to the JSON `DeviceEvent` in `contracts/device_event.schema.json` (v1.1) and POSTs it unchanged.

| Code | kind | Critical | When |
|---|---|---|---|
| 1 | `sos.created` | yes | Hold 4 s; fall countdown expired; phone heard "help" (`voice.sos`); drill |
| 2 | `sos.cancel_requested` | yes | Double-tap during a live SOS. The incident stays open until resolved. |
| 3 | `device.heartbeat` | — | Every 15 min while linked (60 min while resting), on connect, at 20 % and 10 % battery |
| 4–6 | `location.updated`, `location.tagged`, `drill.step` | — | Reserved (v1.0). The pendant has no GNSS. |
| 10 | `fall.detected` | yes | Fall candidate: 20 s "Are you okay?" countdown starts |
| 11 | `fall.dismissed` | yes | Tap during the countdown |
| 20 | `reminder.fired` | — | Reminder played (each try) |
| 21 | `reminder.responded` | `no_response` only | taken / snoozed / no_response (after 3 tries, 5 min apart) |
| 30 | `privacy.changed` | — | Microphone switch moved |
| 40 | `recite.session` | — | Bhajan stopped (wearer, phone, SOS, fall check, wake word, power off) |
| 50 | `device.fault` | — | Reserved |
| 51 | `device.power_off` | yes | `reason`: `ship_mode` (family app, `by`) or `battery_empty` (3 %). Sent before switching off |
| 52 | `device.power_on` | — | Charger connected after being off; `previous_off_reason` |
| 60 | `voice_note.recorded` | — | A note recorded with the phone away is on flash: `note_id`, `duration_ms`, `bytes`, `codec`, `sha256` (§6.3) |

Measured sizes from the simulation (CBOR on air vs JSON at the backend):

| Event | CBOR | JSON | Fragments @ MTU 185 |
|---|---|---|---|
| `sos.created` | 280 B | 590 B | 2 |
| `fall.detected` | 270 B | 533 B | 2 |
| `device.heartbeat` | 231 B | 496 B | 2 |
| `voice_note.recorded` | 225 B | 489 B | 2 |
| `recite.session` | 198 B | 431 B | 2 |
| `reminder.responded` | 168 B | 446 B | 1 |
| `device.power_on` / `power_off` | 147 / 137 B | 359 / 364 B | 1 |
| `reminder.fired` | 138 B | 404 B | 1 |

Example: a fall that got no answer, exactly as the backend receives it (from the simulation):

```json
{ "schema_version": "1.1", "event_id": "318808e2-aa64-41d9-a4ee-f93ee33ee3fc", "device_id": "svp-sim-2041",
  "boot_id": "e836bae6-f4ca-4e08-b824-4c1c87508268", "seq": 2, "mode": "live", "kind": "fall.detected",
  "occurred_at": "2026-11-21T08:54:02.070Z", "uptime_ms": 5300, "incident_id": null, "drill_id": null,
  "payload": { "fall_id": "623f1d35-b0e8-4577-a9e9-72934701bb80", "algorithm": "fall-v0.1", "confidence": 1,
    "countdown_s": 20,
    "features": { "freefall_ms": 300, "impact_peak_g": 4.514, "post_impact_still_s": 2,
                  "orientation_change_deg": 90.071, "baro_drop_m": 0.9 } } }
```

20 s later: `sos.created` with `"trigger": "fall_candidate_confirmed"`, a new `incident_id`, `"fall_id"` linking the
two, `"model_version": "fall-v0.1"` and `"location": {"source": "none", …}`.

**Location.** The pendant never waits for location. After forwarding `sos.created`, the phone sends its own fix for that
incident. This is **phone-authored**, so it does not fit the device envelope (no boot_id, seq or uptime). Proposal for
the backend: `POST /api/v1/incidents/{incident_id}/location` with the existing `location` object and
`"source": "phone"`. Pending backend decision.

## 5. Commands (phone → pendant)

CBOR map `{1: code, 2: body (text keys), 3: signature}`. Key 3 and frame kind 2 are present for signed commands only.

| Code | Command | Signed | Body |
|---|---|---|---|
| 1 | `time.sync` | no | `utc_ms` — send on every connect; reminders cannot fire without it |
| 2 | `event.receipt` | no¹ | `ids: [bstr16…]`, `level: "server"` — only after the backend stored them |
| 3 | `sos.update` | **yes**² | `incident_id`, `phase` (`server_accepted`/`human_ack`/`resolved`), `revision`, `by` (e.g. "Anu (daughter)") |
| 4 | `reminder.schedule` | no¹ | `version`, `items: [{reminder_id, due_at (ms), text, repeat_until_confirmed, clip_id}]` — **48 h** from `GET …/reminders/schedule` |
| 5 | `recite.play` | no | `track_id`, `title` — the track must be on flash (else the pendant says so) |
| 6 | `recite.stop` | no | — |
| 7 | `settings` | no¹ | `volume_max` (0–100); `follow_up_ms` (hands-free window after a wake-word request: 0 = off, else 3000–20000, default 8000, §2.2). (The track list now comes from the flash inventory, §6.) |
| 8 | `find_pendant` | no | — (10 s light + tone) |
| 9 | `drill.start` | **yes** | `drill_id` |
| 10 | `voice.sos` | no | — (the phone heard "help me") |
| 11 | `reminder.respond` | no | `reminder_id`, `due_at`, `response` — the phone heard "I have taken it" |
| 12 | `content.begin` | no¹ | `transfer_id`, `content_id`, `kind` (`track`/`reminder_clip`), `title`, `size`, `sha256` (bstr32), `codec` (must be `ima-adpcm-16k`, §6.4), `duration_ms` |
| 13 | `content.commit` | no¹ | `transfer_id` |
| 14 | `content.delete` | no¹ | `content_id` (factory content is protected) |
| 15 | `note.fetch` | no | `note_id`, `transfer_id` — pendant sends the note on CONTENT notifications |
| 16 | `note.delete` | no | `note_id` — only after the backend stored the audio |
| 17 | `power.off` | **yes** | `by` — storage/shipping mode; **refused during an SOS or fall check** |
| 18 | `content.list` | no | — (pendant answers with the inventory reply) |
| 19 | `speaker.mode` | no | `on` (bool) — the phone wants to stream music to the pendant's speaker over LE Audio (`true`) or is done (`false`). Always answered with `speaker.state` (§6). See §6.5 |

¹ Should become signed on hardware: they change what the pendant does without the wearer.

² **V0 decision (2026-12-06):** the backend does not sign yet, so the firmware accepts `sos.update` unsigned (frame kind 4) from the linked phone (`kAcceptUnsignedSosUpdate` in `firmware/pendant/pendant.cpp`). It still requires the current incident, a higher revision and no step back. `power.off` and `drill.start` stay signed-only. Turn it off once the backend signs.

**Signatures.** Safety and power state changes (`sos.update`, `drill.start`, `power.off`) are accepted only when signed
by the **backend** with Ed25519 (`contracts/authenticated_relay.yaml`). The phone only relays them, so it cannot fake an
acknowledgement. The simulation accepts the marker `sim-ed25519:…` in place of real verification. Unsigned or stale
updates are ignored, and the reducer never moves an incident backwards.

**Reminders.** This matches the backend's `ScheduleItemOut` plus `clip_id`. The pendant does the "repeat up to 3 times,
5 minutes apart" job itself, so it works with the phone away. The pendant **cannot synthesise speech**: it plays the
clip `clip_id` that the phone copied to flash (§6). Without the clip it plays a stored generic prompt ("You have a
reminder. Your phone has the details."). Clips no longer referenced by the schedule are deleted automatically.
The clock is the pendant's own (UTC from `time.sync`, kept by its 32.768 kHz crystal): reminders fire with the phone
away, but never before the first `time.sync` after a power-on. The phone keys each clip on reminder id + text, so an
edited reminder gets a new clip.

## 6. Replies and content transfer

**Replies** (frame kind 3 on EVENT) answer commands. They are not events: not stored in the outbox, not re-sent, never
forwarded to the backend. CBOR `{1: code, 2: body}`:

| Code | Reply | Body |
|---|---|---|
| 1 | `content.result` | `transfer_id`, `content_id`, `result`, `bytes`, optional `detail` |
| 2 | `content.inventory` | `flash_bytes`, `partitions: [{name, size, used}]`, `items: [{content_id, kind, title, bytes, duration_ms, complete, factory}]` |
| 3 | `speaker.state` | `on` (bool), `reason` — the answer to `speaker.mode`, and sent unasked when the pendant takes the speaker back (§6.5) |

`result` values: `ready` (send data; `bytes` = offset to start from, non-zero when resuming), `already_stored`, `stored`,
`no_space` (`bytes` = free space), `hash_mismatch`, `incomplete`, `bad_offset` (`bytes` = where to continue),
`too_long`, `protected`, `bad_request` (also: codec not `ima-adpcm-16k` or size not whole 164-byte frames), `deleted`, `not_found`, `sending` / `sent` (note uploads; `detail` = SHA-256 hex).

### 6.1 Phone → pendant (bhajans, reminder clips)

```
phone: content.begin {transfer_id, content_id, kind, size, sha256, …}
pendant: reply ready (space reserved up front, or no_space before any data is sent)
phone: CONTENT writes without response: [transfer_id][offset][≤176 bytes] … in order
pendant: hashes while writing; bad_offset if a packet is missing (phone continues from `bytes`)
phone: content.commit {transfer_id}
pendant: reply stored (size and SHA-256 match) or hash_mismatch / incomplete (space freed) + inventory
```

A transfer cut by a disconnect resumes: the same `content.begin` (same `sha256`) answers `ready` with the offset reached.
The simulation assumes ≈ 35 KB/s (an 8-minute bhajan ≈ 3.9 MB in ≈ 110 s; a 3 s reminder clip ≈ 25 KB in under 1 s); real phones range roughly 20–100+ KB/s,
to be measured on the nRF5340 DK.

### 6.2 Flash layout (external QSPI NOR; the nRF5340's internal 1 MB holds only MCUboot + firmware)

| Area | 16 MB pendant | 8 MB nRF5340 DK |
|---|---|---|
| Firmware update slot (MCUboot secondary: app + network core) | 1.5 MB | 1.5 MB |
| Fixed voice prompts (≈ 50 × 3 s) | 1.5 MB | 1.5 MB |
| Reminder clips (48 h; ≈ 25 KB per 3 s clip, ≈ 2 min in all) | 1 MB | 1 MB |
| Outbox | 64 KB | 64 KB |
| Settings, keys, schedule | 64 KB | 64 KB |
| Offline voice notes | 1 MB | 1 MB |
| Logs | 256 KB | 256 KB |
| **Bhajans** (rest; ADPCM ≈ 480 KB/min) | **≈ 10.6 MB ≈ 22 min** | **≈ 2.6 MB ≈ 5 min** |

Sizes are rounded up to 4 KB erase sectors. One bhajan (5 min, ≈ 2.4 MB) is installed at the factory and cannot be
deleted by the phone, which leaves little room on the 8 MB DK.

### 6.4 Audio format of stored content (decided: ADPCM, not Opus)

Everything copied to the pendant (bhajans, reminder clips) and everything it records (voice notes) is **IMA ADPCM,
16 kHz mono**, codec name `ima-adpcm-16k`: the file is a plain sequence of self-contained 164-byte frames
(`[predictor i16 LE][step index u8][0][160 bytes = 320 samples]`, 20 ms each, ≈ 8.2 KB/s), exactly the frames of
AUDIO_TX / AUDIO_RX (§2.1). One decoder on the pendant, no licence or CPU questions; the cost is ≈ 4× the size of Opus.
The phone makes a clip by asking the backend for 16 kHz PCM (`GET /api/v1/tts?format=pcm16&rate=16000`) and encoding
it with the same ADPCM encoder it uses for AUDIO_RX. `duration_ms` may be 0 (the pendant derives it from the size).

### 6.3 Pendant → phone (offline voice notes)

With the phone away, a tap records a note (after a short spoken prompt and a beep, up to 30 s, ending on silence) as
ADPCM into the notes area (1 MB ≈ 2 min). Then:

```
pendant: event voice_note.recorded {note_id, duration_ms, bytes, codec, sha256}   (outbox, delivered on reconnect)
phone:   note.fetch {note_id, transfer_id}
pendant: reply sending; CONTENT notifications [transfer_id][offset][bytes] (paced); reply sent {detail: sha256}
phone:   checks SHA-256, uploads the audio to the backend (transcription happens there), then note.delete {note_id}
```

Notes are stored as **audio, never transcribed on the pendant**. Retention of audio vs transcript on the backend is a
privacy/consent decision (pending).

### 6.5 Speaker mode: the phone's music on the pendant (LE Audio)

The pendant is also a **Bluetooth LE Audio speaker** (nRF5340: BAP unicast server, PACS, LC3), so the phone's own audio
system can play music on it, from Svaraa's library or any other app. It accepts phone audio **only while the app asks for
it**, so calls, notifications and other sounds stay on the phone the rest of the time:

- PACS *available* sink contexts are **none** by default. `speaker.mode {on: true}` makes **Media** available; the phone
  routes music to the pendant. `speaker.mode {on: false}`, a link loss, or the pendant taking the speaker back makes
  them none again. *Supported* contexts are left as the nRF Audio app sets them (all contexts).
- The phone pairs (bonds) the pendant once: LE Audio needs an encrypted, bonded link. Every Svaraa characteristic
  requires encryption, so the first subscription starts the OS pairing dialog. Same link for our GATT service and
  the audio stream.
- **The pendant takes the speaker back** (and sends `speaker.state {on: false, reason}`) for: `sos` (SOS and its alarm),
  `fall_check`, `reminder` (a reminder rings), `wake_word` (voice needs the speaker), `wearer_stopped` (a tap or
  double-tap stops the music, as for a bhajan), `replaced` (a bhajan from flash starts), `power_off`. After a link loss
  it is off with no reply (`link_lost`). It never turns itself back on: the phone asks again when the person wants.
- **Refused** (`speaker.state {on: false}` with the reason) while an SOS or fall check is active (`sos`), a reminder
  rings (`reminder`), the microphone is open or the pendant speaks (`voice`), it is switching off (`power_off`), or
  the build has no LE Audio (`unsupported`; the phone keeps music on its own speaker). A body without a boolean
  `on` is answered `speaker.state {on: <current>, reason: "bad_request"}` and changes nothing.
- While speaker mode is on the pendant does not enter resting mode and ends a hands-free follow-up session (the
  music is not the wearer speaking).
- Accepting stops a bhajan playing from flash. Speaker mode is not a bhajan: no `recite.session` event.

The simulators (Lab tab, host tests) accept `speaker.mode` like the nRF5340 but are not Bluetooth speakers, so the music
stays on the phone there. Exception for bench tests: on Windows the BLE bridge makes the laptop the phone's classic
Bluetooth (A2DP) speaker while speaker mode is on (WB-046, `services/ble_bridge/README.md`); A2DP is not LE Audio and
proves nothing about the points below. How a phone reacts when Media stops being available mid-song (pause, move to the phone's
speaker) is **to be measured** on the nRF5340 Audio DK with real phones.

## 7. STATUS (8 bytes, read + notify on change)

```
[0] version = 1
[1] battery %  (255 = unknown)
[2] flags: b0 charging, b1 privacy on, b2 low battery (≤ 10 %), b3 trusted time, b4 bhajan playing, b5 content transfer,
          b6 speaker mode (the phone may stream music, §6.5)
[3] SOS phase: 0 ready, 1 fall check, 2 pending, 3 server accepted, 4 human ack, 5 resolved
[4] mode: 0 live, 1 drill
[5] events waiting in the outbox (0–255)
[6] voice: 0 idle, 1 listening, 2 speaking, 3 recording a note
[7] power: 0 active, 1 resting, 2 powering off
```

## 8. Power

| State | How it gets there | What works |
|---|---|---|
| Active | Normal | Everything |
| Resting | No movement for 30 min, not charging, nothing playing | Button, SOS, fall detection, reminders. LEDs dark, heartbeat every 60 min. Movement, button or charger wakes it |
| Powering off | `power.off` (signed) or battery ≤ 3 % | Says goodbye, sends `device.power_off` (critical), off after 4 s. An SOS cancels a ship-mode power-off |
| Off | — | Nothing (not advertising, button ignored). **Only the charger turns it on** → new `boot_id`, `device.power_on`, waits for `time.sync` |

There is **no wearer gesture for "off"**: a long press is SOS. Battery warnings: spoken + heartbeat at 20 % and 10 %
(red status LED from 10 %). The outbox, schedule, content and notes live in flash and survive power-off.

## 9. Wearer gestures (one gold button)

| Gesture | Idle | Bhajan playing | Reminder ringing | Fall countdown | SOS active |
|---|---|---|---|---|---|
| Tap (< 0.6 s) | Talk (or **record a note** if no phone) | Stop | **Taken** | **"I'm okay"** (cancel) | — |
| Double-tap | Play first bhajan on flash | Stop | Snooze 10 min | — | Cancel request (live only) |
| Hold 4 s | **SOS** | **SOS** (music stops) | **SOS** | **SOS now** | — |
| Press 0.6–4 s | nothing (abandoned hold) | | | | |

While listening, a second tap ends the request; while recording a note, a tap saves it. A button held at boot is ignored
until released. With the privacy switch on, "talk" is refused with a spoken hint.

## 10. LEDs (5 pixels: status dot + bar of 4)

Computed by `Pendant::face()` in the firmware; the browser only paints them.

| Situation | Status dot | Bar |
|---|---|---|
| Normal | dim green (phone) / dim amber (no phone); dark while resting | off |
| Privacy on / battery ≤ 10 % | orange / red | — |
| Holding the button | — | red, filling over 4 s |
| Fall check | amber | amber, draining over 20 s |
| SOS sent / accepted | red pulse / red | red |
| Family acknowledged | green | green |
| Reminder ringing | — | amber pulse |
| Listening / recording a note / speaking / bhajan | blue / red / — / — | blue / blue / white / saffron |
| Drill / find my pendant | magenta / white blink | magenta / white blink |
| Powering off / off | white breathe / dark | dark |

## 11. Packet walkthrough and test vectors

`contracts/pendant_ble_v2_vectors.json` holds byte-exact packets produced by the firmware core: connect (HELLO, STATUS,
heartbeat, inventory reply), time sync, receipts, tap-to-talk with three microphone frames on AUDIO_TX, a 400-byte
content copy (begin → CONTENT writes → commit → `stored`), a 4 s hold → `sos.created`, a signed `sos.update`, and one
corrupted message. Your parser must turn each `packets` list into `expect`. Regenerate with
`node tests/web/run_ble_vectors.mjs`; CI runs it with `--check`, so any change to the bytes fails the build until the
vectors are updated together with this spec.

The second AUDIO_TX packet is `0001` + `e4d13600…`: the same ADPCM frame as the app's own codec test
(`__tests__/audio-codecs.test.ts`), so app and firmware agree byte for byte.

The SOS from that file arrives as two EVENT indications (182 + 71 bytes):

```
fragment 0: 02 01 0600 00 02 e900 60e6 | ac 01 63 312e31 02 50 77cbc4a1… 03 6f 7376702d…
            │  │  │    │  │  │    │      │  │  └ "1.1"   │  └ 16-byte event_id  └ text(15) "svp-vector-0001"
            │  │  │    │  │  │    │      │  key 1         key 2
            │  │  │    │  │  │    │      CBOR map, 12 entries (the envelope, §4)
            │  │  │    │  │  │    crc16 = 0xe660 over the whole 233-byte payload
            │  │  │    │  │  total length = 233 (0x00e9, little endian)
            │  │  │    │  count = 2 fragments
            │  │  │    index 0
            │  │  msg_id = 6
            │  kind 1 = event
            version 2
fragment 1: 02 01 0600 01 02 e900 60e6 | …remaining 61 payload bytes
```

The phone joins the payloads, checks the length and CRC, decodes the CBOR and gets exactly the JSON in `expect`. That is
the body it POSTs to the backend. A reply looks the same with kind `03` (e.g. `02 03 0400 00 01 3e00 db68 | a2 01 01 02
a4 …` = `content.result stored`).

## 12. Pending (not yet specified)

- Pairing signature command (backend nonce → pendant Ed25519 signature), replacing `signChallenge`'s `sim:` placeholder.
- Firmware update (MCUmgr/SMP over BLE) into the update slot.
- Phone-authored location endpoint (§4).
- Backend endpoints for voice-note audio upload and for rendering reminder clips (TTS), and their retention rules.
- Wake-word detector hardware and its battery cost (§2.2).
- Raw sensor windows: **not planned** (decided 2026-11-21).
- Speaker mode on hardware (§6.5): phone behaviour when Media becomes unavailable mid-stream, mixing the pendant's own
  sounds (prompts, reminder clips) with an LE Audio stream, and the battery cost of streaming. Firmware:
  `firmware/ncs/svaraa_pendant`.

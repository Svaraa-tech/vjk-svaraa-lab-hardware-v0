# Pendant ↔ phone BLE protocol v2

Status: **proposed, implemented in simulation** (firmware core `firmware/pendant/`, browser pendant, host tests).
Not yet run on nRF5340 hardware or against the React Native app over a real radio.

Supersedes `contracts/ble_profile.yaml` (service `b7e4…`), which was never implemented. v2 **extends the service the
app already uses** (`Svaraa_v0_general/services/pendant/protocol.ts`): AUDIO_TX, AUDIO_RX and CONTROL are unchanged, so
pendant voice keeps working. EVENT, COMMAND and STATUS are new.

Reference phone-side code to copy into the app: `apps/workbench/src/pendant/protocol.ts` and `cbor.ts`
(dependency-free, Hermes-safe).

## 1. GATT

Service `96b07100-79ac-407f-88a5-23fae7871e06`. Characteristic `96b0710N-…`, N below.

| N | Name | Direction | Properties | Payload |
|---|---|---|---|---|
| 1 | AUDIO_TX | pendant → phone | notify | `[2B seq BE][codec frame]` (unchanged) |
| 2 | AUDIO_RX | phone → pendant | write without response | `[2B seq BE][codec frame]` (unchanged) |
| 3 | CONTROL | both | write + notify | `[opcode][fields]` (unchanged, §2) |
| 4 | **EVENT** | pendant → phone | **indicate** | fragments of one CBOR event (§3, §4) |
| 5 | **COMMAND** | phone → pendant | write with response | fragments of one CBOR command (§3, §5) |
| 6 | **STATUS** | pendant → phone | read + notify | 8 bytes (§6) |

The phone requests MTU 185 (as today). The link is encrypted (LE Secure Connections bonding). Pairing proof uses the
backend's existing challenge: Ed25519 over the nonce with the per-unit key (`PairingVerifyIn`). The COMMAND for it is
**pending** (§8).

## 2. CONTROL (unchanged opcodes, new uses)

| Op | Name | Dir | Pendant behaviour in v2 |
|---|---|---|---|
| 0x01 | HELLO | ↑ | Sent after LINK_READY: `adpcm, 16000 Hz, 1 ch, 20 ms, 64 kbit/s` |
| 0x02 | WAKE_DETECTED | ↑ | **Tap** to talk (press-to-talk), or automatically after a **reminder** rings (voice answer window) |
| 0x03 | UTTERANCE_END | ↑ | Silence, a second tap, a 10 s timeout, privacy switched on, or a reminder answered |
| 0x04 | PLAYBACK_INTERRUPT | ↑ | Tap while a reply is playing |
| 0x80 | LINK_READY | ↓ | Pendant replies HELLO, then sends STATUS and a heartbeat, then flushes its outbox |
| 0x81 | HELLO_ACK | ↓ | — |
| 0x82 | PLAYBACK_END | ↓ | Ends the "speaking" state |
| 0x83 | ERROR | ↓ | Logged |

Reply audio on AUDIO_RX is **dropped while an SOS is active** (SOS owns the speaker).

## 3. Framing for EVENT and COMMAND

Each message is CBOR, split into fragments. Every fragment starts with a 10-byte header (little endian):

```
version u8 = 2 | kind u8 | msg_id u16 | index u8 | count u8 | total_length u16 | crc16 u16 | payload…
kind: 1 = event, 2 = signed command, 4 = command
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
- when the outbox is full, the oldest non-critical event is dropped; SOS, fall and no-response events are never dropped.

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
| 1 | `sos.created` | yes | Hold 3 s; fall countdown expired; phone heard "help" (`voice.sos`); drill |
| 2 | `sos.cancel_requested` | yes | Double-tap during a live SOS. The incident stays open until resolved. |
| 3 | `device.heartbeat` | — | Every 15 min while linked, on connect, on low battery |
| 4–6 | `location.updated`, `location.tagged`, `drill.step` | — | Reserved (v1.0). The pendant has no GNSS. |
| 10 | `fall.detected` | yes | Fall candidate: 20 s "Are you okay?" countdown starts |
| 11 | `fall.dismissed` | yes | Tap during the countdown |
| 20 | `reminder.fired` | — | Reminder played (each try) |
| 21 | `reminder.responded` | `no_response` only | taken / snoozed / no_response (after 3 tries, 5 min apart) |
| 30 | `privacy.changed` | — | Microphone switch moved |
| 40 | `recite.session` | — | Bhajan stopped (wearer, phone, SOS, fall check) |
| 50 | `device.fault` | — | Reserved |

Measured sizes from the simulation (CBOR on air vs JSON at the backend):

| Event | CBOR | JSON | Fragments @ MTU 185 |
|---|---|---|---|
| `sos.created` | 280 B | 590 B | 2 |
| `fall.detected` | 270 B | 533 B | 2 |
| `device.heartbeat` | 231 B | 496 B | 2 |
| `reminder.responded` | 168 B | 446 B | 1 |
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
| 3 | `sos.update` | **yes** | `incident_id`, `phase` (`server_accepted`/`human_ack`/`resolved`), `revision`, `by` (e.g. "Anu (daughter)") |
| 4 | `reminder.schedule` | no¹ | `version`, `items: [{reminder_id, due_at (ms), text, repeat_until_confirmed}]` — **48 h** from `GET …/reminders/schedule` |
| 5 | `recite.play` | no | `track_id`, `title` — track must already be on the pendant |
| 6 | `recite.stop` | no | — |
| 7 | `settings` | no¹ | `volume_max` (0–100), `library: [{track_id, title}]` (tracks on flash) |
| 8 | `find_pendant` | no | — (10 s light + tone) |
| 9 | `drill.start` | **yes** | `drill_id` |
| 10 | `voice.sos` | no | — (the phone heard "help me") |
| 11 | `reminder.respond` | no | `reminder_id`, `due_at`, `response` — the phone heard "I have taken it" |

¹ Should become signed on hardware: they change what the pendant does without the wearer.

**Signatures.** Safety state changes (`sos.update`, `drill.start`) are accepted only when signed by the **backend** with
Ed25519 (`contracts/authenticated_relay.yaml`). The phone only relays them, so it cannot fake an acknowledgement. The
simulation accepts the marker `sim-ed25519:…` in place of real verification. Unsigned or stale updates are ignored, and
the reducer never moves an incident backwards.

**Reminders.** This matches the backend's `ScheduleItemOut`. The pendant does the "repeat up to 3 times, 5 minutes apart"
job itself, so it works with the phone away. On hardware the spoken text needs a pre-rendered audio clip per item
(pending: clip transfer, §8).

## 6. STATUS (8 bytes, read + notify on change)

```
[0] version = 1
[1] battery %  (255 = unknown)
[2] flags: b0 charging, b1 privacy on, b2 low battery, b3 trusted time, b4 bhajan playing
[3] SOS phase: 0 ready, 1 fall check, 2 pending, 3 server accepted, 4 human ack, 5 resolved
[4] mode: 0 live, 1 drill
[5] events waiting in the outbox (0–255)
[6] voice: 0 idle, 1 listening, 2 speaking
[7] reserved = 0
```

## 7. Wearer gestures (one gold button)

| Gesture | Idle | Bhajan playing | Reminder ringing | Fall countdown | SOS active |
|---|---|---|---|---|---|
| Tap (< 0.6 s) | Talk (WAKE_DETECTED) | Stop | **Taken** | **"I'm okay"** (cancel) | — |
| Double-tap | Play first bhajan | Stop | Snooze 10 min | — | Cancel request (live only) |
| Hold 3 s | **SOS** | **SOS** (music stops) | **SOS** | **SOS now** | — |
| Press 0.6–3 s | nothing (abandoned hold) | | | | |

A button held at boot is ignored until released. With the privacy switch on, "talk" is refused with a spoken hint.
With no phone, "talk" is refused, but SOS, reminders and bhajans keep working.

## 8. Pending (not yet specified)

- Pairing signature command (backend nonce → pendant Ed25519 signature), replacing `signChallenge`'s `sim:` placeholder.
- Content transfer: bhajan files and pre-rendered reminder clips into pendant flash (manifest + chunked writes + SHA-256).
- Firmware update (MCUmgr/SMP over BLE).
- Phone-authored location endpoint (§4).
- Raw sensor windows: **not planned** (decided 2026-11-21).

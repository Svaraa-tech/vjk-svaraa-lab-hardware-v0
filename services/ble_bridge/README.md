# Pendant BLE bridge: a real Bluetooth pendant without hardware

Clone the repo, start this bridge and the workbench, and your phone app finds a pendant over Bluetooth,
exactly as it will find the real nRF5340 pendant. The pendant itself runs in the browser's Pendant Lab tab
(the C++ firmware core compiled to WebAssembly); the bridge is only the radio.

```
phone app ──BLE (protocol v2)──▶ bridge.py (this computer's Bluetooth) ──WebSocket, localhost──▶ Pendant Lab tab
                                                                                                (firmware core)
```

Every byte the phone sees is produced by the firmware core: HELLO, microphone audio (ADPCM), SOS and fall
events, STATUS, reminder and content replies. The spec and byte-exact test vectors are
[`contracts/pendant_ble_v2.md`](../../contracts/pendant_ble_v2.md) and
[`contracts/pendant_ble_v2_vectors.json`](../../contracts/pendant_ble_v2_vectors.json).

## Needs

- A computer with Bluetooth LE that can act as a **peripheral**: any recent Mac; Windows 10/11 with a
  built-in adapter (most Intel/Realtek adapters can; some USB dongles can't); Linux with BlueZ ≥ 5.50.
- Python 3.11 or newer.
- Node 22 (for the workbench).
- The phone app built as a development build (react-native-ble-plx does not run in Expo Go).

## Run

```bash
# 1. once
python -m venv services/ble_bridge/.venv
services/ble_bridge/.venv/bin/pip install -r services/ble_bridge/requirements.txt        # Windows: .venv\Scripts\pip

# 2. the radio
services/ble_bridge/.venv/bin/python services/ble_bridge/bridge.py                      # add -v to log every packet

# 3. the pendant (another terminal)
cd apps/workbench && npm install && npm run dev
#    open http://localhost:5173 → Pendant Lab → "Real phone over Bluetooth"

# 4. the phone
#    open the app → add pendant → it finds "Svaraa-SIM" (or this computer's name on Windows) → connect
```

Then use the pendant in the browser: tap the gold dot and speak (turn the mic on), hold it 4 s for SOS, play a
fall, drain the battery. The timeline shows every packet, marked "sent to the real phone app" / "from the
real phone app".

Options: `--name` (advertised name), `--port` (default 8765), `--pair` (require OS pairing, as the real
pendant will), `--allow-origin REGEX` (let a non-local page, e.g. the GitHub Pages build, connect).

## What the current app does with it

| Works today (characteristics 1–3) | Needs app work (characteristics 4–7) |
|---|---|
| Connect, LINK_READY → HELLO → HELLO_ACK | Subscribe to EVENT, decode CBOR events, POST them, send `event.receipt` |
| Tap to talk: AUDIO_TX frames + UTTERANCE_END | Send COMMANDs: `time.sync`, `reminder.schedule`, `sos.update`, … |
| Reply audio on AUDIO_RX + PLAYBACK_END, played on this computer | Read/subscribe STATUS; CONTENT transfers |

Until the app sends `event.receipt`, the pendant resends unconfirmed events every 20 s — that is the
protocol working, not a bug.

## Platform notes

- **macOS**: allow Bluetooth for your terminal/IDE (System Settings → Privacy & Security → Bluetooth) on first run.
- **Windows**: the advertised name is the computer's name, not `--name`; the app still finds the pendant by its
  service UUID. Windows may cache the GATT table: after changing characteristics, remove the device from the
  phone's Bluetooth settings.
- **Linux**: run with a user allowed to use BlueZ over D-Bus.

## Limits (honest)

- The bridge can't always see the phone disconnect (a `bless` limitation on some OSes). The phone's
  LINK_READY marks "linked"; use "Phone disconnected" in the Lab if the app was killed. Switching the
  pendant off stops advertising, which the phone does see as a disconnect.
- The negotiated MTU is whatever the phone reports in LINK_READY.
- Radio range, throughput limits, power use and pairing security of the real pendant are not simulated.
- Only one Pendant Lab tab drives the pendant at a time; a newer tab replaces the older one.
- Reloading the Lab page (or a hot reload, or Reset) does **not** break the phone's link: the page reconnects to the
  bridge by itself, the bridge hands it the phone's link and the control/command writes that arrived meanwhile, and the
  pendant says HELLO again (the app then sets its clock again). Microphone frames that cannot go out within ~15 ms are
  dropped (stale audio); events, control and status are never dropped quickly.
- Keep the Lab in its own window if you can. In a background tab it still keeps real time (a worker drives its
  clock), but the browser may still slow other work on the page.
- Only local pages (`localhost`, `127.0.0.1`) may connect, unless you add `--allow-origin`.

Tests: `tests/host/test_ble_bridge.py` (bridge with a fake radio) and `tests/web/pendant_bridge.test.ts`
(the Lab's real-phone mode with a fake phone). Neither needs Bluetooth.

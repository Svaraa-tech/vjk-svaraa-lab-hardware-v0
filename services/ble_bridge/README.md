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
- Python 3.11 or newer on macOS and Linux. **Windows: Python 3.11 exactly** (bless 0.2.6 needs `bleak-winrt`, which
  has no build for 3.12+; with a newer Python, pip stops at `bleak-winrt`). Install it with
  `winget install Python.Python.3.11`. Windows also needs Git on the PATH (pip fetches `pysetupdi` from GitHub).
- Node 22 (for the workbench).
- The phone app built as a development build (react-native-ble-plx does not run in Expo Go).

## Run

```bash
# 1. once
python -m venv services/ble_bridge/.venv                                                   # Windows: py -3.11 -m venv ...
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

## This laptop as the pendant's speaker (Windows, WB-046)

On the nRF5340 the pendant is an LE Audio speaker that accepts the phone's music only in **speaker mode**
(contract §6.5). Windows cannot be an LE Audio speaker, but it can be a classic Bluetooth (**A2DP**) speaker. On
Windows the bridge does that by itself, driven by the pendant core:

- speaker mode on (the app's `speaker.mode {on: true}`) → the bridge opens this laptop as the phone's speaker;
- speaker mode off for any reason → the bridge closes it, and the phone stops playing here. That includes the app
  turning it off and the pendant taking the speaker back: SOS, fall check, reminder, wake word, a tap, a bhajan,
  power off, link lost. Also when the Lab tab is reloaded or closed, and when the radio stops.

Set up once:

1. Turn Bluetooth on and **pair the phone with the laptop** (Settings → Bluetooth & devices → Add device). This is a
   separate pairing from the app's BLE link.
2. `services\ble_bridge\.venv\Scripts\python services\ble_bridge\bridge.py --list-speaker-devices` should print the
   phone's name. If several are listed, start the bridge with `--speaker-device "<part of the phone's name>"`.
3. Start the bridge as usual. Its log says `speaker: in speaker mode this computer becomes the phone's Bluetooth
   speaker (A2DP)`, and the Lab's bridge line says "speaker mode plays on this computer".

You don't need a "Bluetooth Audio Receiver" app from the Store: the bridge does the same thing, at the right moments.
`--speaker off` turns it off. On macOS and Linux the bridge answers "unsupported" and the music stays on the phone.

What this does **not** simulate (A2DP is not LE Audio):

- One pairing for both links: here, the audio link is a separate classic pairing.
- Media-only routing: while open, the laptop gets **all** the phone's media, not only Svaraa's music.
- LC3, its latency and timing; the pendant's own sounds mixed with the music; the pendant's battery and range.
- What Android does when the speaker goes away mid-song (pause, or move to the phone's speaker) depends on the phone
  and player. Write down what you see, but it does not predict LE Audio behaviour.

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

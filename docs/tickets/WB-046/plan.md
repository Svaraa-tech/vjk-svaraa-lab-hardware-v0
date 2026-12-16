# Plan — WB-046 Windows laptop as the pendant's speaker (A2DP sink driven by speaker mode)

Revision: v1
Profile: SIM (bench helper on a Windows laptop; not LE Audio, not hardware evidence)
Parent: FE-98 speaker mode (contract `pendant_ble_v2.md` §6.5, merged in PR #4)
Status: **implemented, awaiting owner acceptance.** Plan go-ahead given by the owner in chat on 2026-12-16, in their
words: "bridge i guess already exists. if there are some fixes to do, make it and list down the things you need from
me" (not the `APPROVE PLAN WB-046 v1` phrase). Implementation: `implementation.md`; tests: `tests.md`.

## Intent

When the phone app turns speaker mode on, the phone's music plays on the laptop that runs the Lab. When speaker mode
turns off for any reason (the app's `speaker.mode {on:false}`, or the pendant taking the speaker back: `sos`,
`fall_check`, `reminder`, `wake_word`, `wearer_stopped`, `replaced`, `power_off`, `link_lost`), the laptop stops
being the phone's speaker. This tests the take-back flow end to end without an nRF5340 Audio DK.

Windows cannot be an LE Audio sink. It can be a classic Bluetooth **A2DP sink** through the WinRT API
`Windows.Media.Audio.AudioPlaybackConnection` (Windows 10 2004+). The bridge opens that connection on speaker mode on and
closes it on speaker mode off. Closing it drops the phone's A2DP link, so Android moves or pauses the music.

## Scope

### 0. Follow-ups from the PR #4 review (merged without them)

1. `.github/workflows/host-tests.yml`: `runs-on: ubuntu-latest` (macOS jobs were cancelled after 15 min, never
   picked up by a runner).
2. Remove `.vscode/settings.json` (one person's `D:/` cmake path).
3. `services/ble_bridge`: Windows needs Python 3.11 (bless 0.2.6 imports `bleak_winrt`, no build for 3.12+). Say so in
   the README; list `bleak-winrt` for Windows in `requirements.txt` so pip fails clearly on a wrong Python.

### 1. Bridge: a speaker backend (`services/ble_bridge/speaker.py`, new)

- `SpeakerBackend` interface: `available() -> str | None` (why not), `async open() -> result`, `async close()`.
- `WindowsA2dpSpeaker`: finds the paired phone with `AudioPlaybackConnection.get_device_selector()`, creates the
  connection with `try_create_from_id`, `start_async()`, then `open_async()` on speaker on, `close()` on speaker off.
  Picks the device by `--speaker-device NAME` (substring), else the only paired audio source; several and no name →
  error listing them. `--list-speaker-devices` prints them and exits.
- `NoSpeaker` on macOS/Linux, or with `--speaker off`: reports `unsupported` and does nothing.
- `FakeSpeaker` for tests.
- Dependencies, Windows only, via markers: `winrt-runtime`, `winrt-Windows.Media.Audio`,
  `winrt-Windows.Devices.Enumeration`, `winrt-Windows.Foundation` (versions pinned after a working install on
  Python 3.11). The `winrt` namespace does not clash with bless's `bleak_winrt`.

### 2. Bridge ↔ Lab messages (additive; `BRIDGE_PROTOCOL` stays 1, an old bridge ignores the new type)

- tab → bridge: `{"type": "speaker", "on": bool, "reason": str}`
- bridge → tab: `{"type": "speaker", "on": bool, "state": "open" | "closed" | "unsupported" | "error", "detail"?}`
- The `bridge` hello gains `"speaker": "a2dp" | "none"`.
- On a phone disconnect seen by the bridge, or when the tab goes away for more than a few seconds while open, the bridge
  closes the speaker itself (never stays a speaker for a phone that is gone). Exact grace period set in implementation.

### 3. Lab (`apps/workbench/src/pendant/sim.ts`, `bridge.ts`)

- The existing `speaker` effect handler also calls `bridge.speaker(on, reason)` when in real-phone mode.
- Timeline lines: "🔈 Laptop is the phone's speaker (A2DP)" / "🔇 Laptop speaker closed (reason)" /
  "speaker not available on this bridge: …". The virtual-phone mode is unchanged.
- No change to the firmware core or to what the phone receives (`speaker.state` replies stay exactly as today).

### 4. Tests (no Bluetooth needed)

- `tests/host/test_ble_bridge.py`: with `FakeSpeaker`: on → open, off → close, take-back reasons close, phone
  disconnect closes, `NoSpeaker` answers `unsupported`, unknown message ignored by the old path.
- `tests/web/pendant_bridge.test.ts`: in real-phone mode, `speaker.mode on` from the fake phone sends
  `{"type":"speaker","on":true}`; an SOS sends `on:false, reason:"sos"`; virtual mode sends nothing.
- `scripts/test.sh` stays green.

### 5. Docs

- `services/ble_bridge/README.md`: "Laptop as the speaker (Windows)" section: pairing, `--speaker-device`, what it does
  and does not simulate (below).

## Honest limits (written into the README)

- A2DP, not LE Audio: separate classic pairing; while open the laptop gets **all** of the phone's media, not only
  Svaraa's; SBC/AAC, not LC3. PACS context behaviour, single bonding, LC3 timing and pendant battery are **not** tested.
- What Android does when A2DP drops mid-song (pause vs. phone speaker) depends on the phone and player; record what is
  seen, do not claim it predicts LE Audio behaviour.
- Manual check on a real phone is the only proof that sound plays; the automated tests use a fake speaker.

## Out of scope

- Changing the firmware core to answer `unsupported` when the bridge has no speaker.
- macOS/Linux sinks; LE Audio on Linux/BlueZ; Electron/Tauri wrapper.
- Mixing the pendant's own prompts into the music.

## Acceptance (owner)

1. Tests green locally (Node + Python) and on CI.
2. Manual: Windows laptop + Android phone: play in the app → sound on the laptop; tap the pendant in the Lab → laptop
   stops being the speaker and the Lab logs `wearer_stopped`; same for SOS and a reminder; app pause → closed.

# Implementation — WB-046

Profile: SIM (bench helper). Branch: `feat/WB-speaker-windows-a2dp`, cut from `main` at `af9b835` (PR #4 merge).

## What changed

| Area | Files | Change |
|---|---|---|
| PR #4 follow-ups | `.github/workflows/host-tests.yml`, `.vscode/settings.json` | CI on `ubuntu-latest` (macOS jobs were never picked up and were cancelled at 15 min); machine-specific VS Code settings removed |
| Bridge on Windows | `services/ble_bridge/requirements.txt`, `README.md` | Python 3.11 on Windows; `bleak-winrt` and `pysetupdi` (pinned GitHub commit; bless 0.2.6 imports it but does not install it) listed for Windows; WinRT audio packages pinned |
| Bridge errors | `services/ble_bridge/bridge.py` | Bluetooth off on Windows now stops with "Is Bluetooth on?" instead of a `NoneType` traceback |
| Speaker backend | `services/ble_bridge/speaker.py` (new) | `WindowsA2dpSpeaker` (WinRT `AudioPlaybackConnection`: find the paired phone, `start_async`, `open_async`, `close`); `SpeakerBackend` = unsupported; `make_speaker(auto/off)` |
| Bridge ↔ Lab | `bridge.py`, `apps/workbench/src/pendant/bridge.ts` | tab → bridge `{"type":"speaker","on","reason"}`; bridge → tab `{"type":"speaker","on","state","detail"?}`; hello gains `speaker: "a2dp" | "none"`. Additive, protocol stays 1 |
| Bridge behaviour | `bridge.py` | Speaker changes run in order in background tasks, so an SOS notify never waits behind a slow Bluetooth connect. Closes on speaker off, radio off, tab gone. CLI: `--speaker auto/off`, `--speaker-device NAME`, `--list-speaker-devices` |
| Lab | `apps/workbench/src/pendant/sim.ts`, `components/pendant/PendantPanels.tsx` | The core's `speaker` effect is forwarded to the bridge in real-phone mode (every reason: app, `sos`, `fall_check`, `reminder`, `wake_word`, `wearer_stopped`, `replaced`, `power_off`, `link_lost`); the bridge's answer is logged on the timeline; the bridge line shows when the laptop can be the speaker |
| Contract | `contracts/pendant_ble_v2.md` §6.5 | One sentence: the Windows bridge is an A2DP bench stand-in, not LE Audio evidence |

Not changed: the firmware core, what the phone receives (`speaker.state` replies), the virtual-phone mode.

## Grace period

The plan left open a grace period before closing when the tab goes away. Chosen: none. A reloaded Lab starts a new
pendant core with speaker mode off, so keeping the phone's audio here would disagree with the pendant.

## Not evidence of

LE Audio, single bonding, media-only routing (PACS contexts), LC3 timing, the pendant's battery, or how Android reacts
when an LE Audio sink withdraws Media. A2DP sound on a laptop is a bench convenience only.

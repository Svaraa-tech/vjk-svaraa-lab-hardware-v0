# Tests — WB-046

## Automated (no Bluetooth; fake speaker / fake phone)

Run on Windows 11, 2026-12-16, branch `feat/WB-speaker-windows-a2dp`:

| Suite | Result |
|---|---|
| `python -m unittest discover -s tests/host -p 'test_*.py'` | 70 tests OK (6 new in `test_ble_bridge.py`) |
| `node tests/web/run_pendant_bridge.mjs` | all checks pass (6 new speaker checks) |
| `node tests/web/run_pendant_scenarios.mjs` | all pass |
| `node tests/web/run_ble_vectors.mjs --check` | vectors match |
| `npx tsc --noEmit` (apps/workbench) | clean |
| C++ host tests (`scripts/test.sh`) | not run locally (no C++ compiler on this laptop); CI runs them. No C++ changed |

New checks:
- bridge: speaker on → open, off → close, answers sent to the tab; a slow open does not delay an EVENT notify; closes
  when the tab goes and when the radio stops, and not twice; no speaker → `unsupported`; non-boolean `on` ignored;
  Bluetooth off → "Is Bluetooth on" error.
- Lab: bridge hello `speaker: a2dp` shown; app `speaker.mode on` → `{"type":"speaker","on":true}`; a tap →
  `{"on":false,"reason":"wearer_stopped"}`; a second off sends nothing; bridge answers (open / error) logged.

## On this laptop (real Windows APIs, no phone)

- Fresh `py -3.11` venv + `pip install -r services/ble_bridge/requirements.txt`: bless and WinRT audio import.
- `bridge.py --list-speaker-devices`: runs; no paired phone yet.
- `bridge.py` with Bluetooth off: stops with the new "Is Bluetooth on" message.
- Adapter (Intel Wireless Bluetooth): LE and peripheral role supported.

## Manual acceptance (owner, needs the phone)

Not run yet. Steps in `services/ble_bridge/README.md` → "This laptop as the pendant's speaker". Pass when: music from
the app plays on the laptop; a tap in the Lab, an SOS (hold 4 s) and a ringing reminder each stop it with the reason
in the Lab timeline; pausing in the app closes it.

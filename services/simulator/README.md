# services/simulator

> **Legacy (retired 2026-11-21).** Backs the old "Device Simulator" tab only. Its SOS logic (`core.py`) duplicates the
> C++ core and must not be extended. The new pendant simulator runs the real firmware core as WebAssembly:
> `firmware/pendant/`, `apps/workbench/src/pendant/`, spec `contracts/pendant_ble_v2.md`.

Deterministic SIM run engine (WB-005):

- `clock.py` — virtual monotonic clock (pause/step/speed)
- `core.py` — Python port of `firmware/core/sos_core.hpp` (keep aligned)
- `engine.py` — journal, outbox, traces, `manual_no_gps` scenario

C++ JSONL bridge: `firmware/host-bridge/`.

API: `/lab/v1/sim/*` on the Lab FastAPI service.

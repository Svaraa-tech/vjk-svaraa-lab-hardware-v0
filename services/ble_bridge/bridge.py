#!/usr/bin/env python3
"""Svaraa pendant BLE bridge: makes this computer a real Bluetooth LE peripheral for the simulated pendant.

    phone app --(BLE GATT, protocol v2)--> this bridge --(WebSocket, localhost)--> Pendant Lab tab
                                                                                   (firmware core, WebAssembly)

The bridge is only the radio. It advertises the pendant's GATT service (contracts/pendant_ble_v2.md §1) and
relays bytes unchanged:
  - every write the phone makes (CONTROL, COMMAND, AUDIO_RX, CONTENT) goes to the Pendant Lab tab;
  - every packet the firmware core emits (AUDIO_TX, CONTROL, EVENT, STATUS, CONTENT) is sent to the phone as
    a notification (EVENT: indication).
All pendant behaviour — SOS, reminders, microphone, flash, LEDs — runs in the Pendant Lab tab, from the same
C++ core that is built for the nRF5340. Nothing here interprets the protocol beyond logging.

WebSocket messages (JSON text, one per message; `data` is base64):
  bridge -> tab : {"type": "bridge", "protocol": 1, "name", "platform", "pair", "speaker"} on connect
                                                                         (speaker: "a2dp" | "none")
                  {"type": "write", "ch": 1..7, "data"}                                  phone wrote a characteristic
                  {"type": "radio", "on": bool, "error"?}                                advertising started/stopped
                  {"type": "speaker", "on": bool, "state", "detail"?}                    open | closed | unsupported | error
  tab -> bridge : {"type": "notify", "ch": 1..7, "data"}                               send to the phone
                  {"type": "radio", "on": bool}                                          pendant powered off / on
                  {"type": "speaker", "on": bool, "reason"}                              speaker mode changed (WB-046)
The speaker messages are additive: an older bridge ignores them, an older tab never sends them.

Speaker (speaker.py): while speaker mode is on, this computer is the phone's Bluetooth speaker (Windows: A2DP sink).
It closes when speaker mode goes off, when the radio stops, and when the tab goes away (a reloaded pendant starts
with speaker mode off).

Limits (stated, not hidden): bless cannot report connects/disconnects or the negotiated MTU on every OS, so the
phone's LINK_READY write marks "linked" (as with the Python audio simulator). Stopping the radio (pendant
switched off) is how the phone sees a disconnect.

The tab can come and go while the phone stays connected (page reload, hot reload, a second tab). The phone only
sends LINK_READY on a new Bluetooth connection, so the bridge keeps the last one and replays it to a tab that
connects later, together with the control and command writes that arrived meanwhile. The link survives the reload.

Run:  python services/ble_bridge/bridge.py            (then open Pendant Lab → "Real phone over Bluetooth")
"""
from __future__ import annotations

import argparse
import asyncio
import base64
import functools
import json
import logging
import operator
import platform
import re
import sys
from collections import deque
from collections.abc import Callable
from pathlib import Path
from typing import Any

if str(Path(__file__).resolve().parent) not in sys.path:   # speaker.py next to this file, also when loaded by path
    sys.path.insert(0, str(Path(__file__).resolve().parent))
from speaker import SpeakerBackend, WindowsA2dpSpeaker, make_speaker  # noqa: E402

BRIDGE_PROTOCOL = 1

SERVICE_UUID = "96b07100-79ac-407f-88a5-23fae7871e06"
AUDIO_TX, AUDIO_RX, CONTROL, EVENT, COMMAND, STATUS, CONTENT = range(1, 8)
CH_NAME = {AUDIO_TX: "AUDIO_TX", AUDIO_RX: "AUDIO_RX", CONTROL: "CONTROL", EVENT: "EVENT",
           COMMAND: "COMMAND", STATUS: "STATUS", CONTENT: "CONTENT"}


def char_uuid(ch: int) -> str:
    return f"96b0710{ch}-79ac-407f-88a5-23fae7871e06"


UUID_TO_CH = {char_uuid(ch): ch for ch in CH_NAME}

# contracts/pendant_ble_v2.md §1. Property names are bless's GATTCharacteristicProperties members.
GATT: list[tuple[int, tuple[str, ...]]] = [
    (AUDIO_TX, ("read", "notify")),
    (AUDIO_RX, ("write_without_response", "write")),
    (CONTROL, ("read", "write", "notify")),
    (EVENT, ("read", "indicate")),
    (COMMAND, ("write",)),
    (STATUS, ("read", "notify")),
    (CONTENT, ("write_without_response", "write", "notify")),
]
PHONE_WRITES = {AUDIO_RX, CONTROL, COMMAND, CONTENT}
PENDANT_SENDS = {AUDIO_TX, CONTROL, EVENT, STATUS, CONTENT}

LINK_READY = 0x80
NOTIFY_RETRY_DELAY_S = 0.005
# TX queue full: how long to keep trying before a packet is dropped. Microphone audio is real time, so a frame that
# cannot go out within ~15 ms is stale and is dropped (it must not hold up an SOS event behind it). Everything else
# (EVENT, CONTROL, STATUS, CONTENT) waits up to 2 s: losing one costs a 20 s resend or a broken transfer.
NOTIFY_RETRIES = {AUDIO_TX: 3}
NOTIFY_RETRIES_DEFAULT = 400
# Phone writes kept while no Pendant Lab tab is connected (delivered when one connects). Audio and content are not
# kept: stale audio is useless and a content transfer resumes from where the pendant says.
PENDING_CHANNELS = {CONTROL, COMMAND}
PENDING_MAX = 200

# Browser pages allowed to drive the bridge. Anything else (another website open in the same browser) is refused.
LOCAL_ORIGIN = re.compile(r"^https?://(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$")

log = logging.getLogger("ble_bridge")

ServerFactory = Callable[[str, asyncio.AbstractEventLoop], Any]


def _bless_server(name: str, loop: asyncio.AbstractEventLoop) -> Any:
    try:
        from bless import BlessServer
    except ImportError as e:
        # Say why: bless may be installed but fail to import (e.g. a bleak or pyobjc version it does not support).
        raise SystemExit(f"the bridge needs 'bless' ({e}): pip install -r services/ble_bridge/requirements.txt") from e
    return BlessServer(name=name, loop=loop)


def _bless_enums() -> tuple[Any, Any]:
    from bless import GATTAttributePermissions, GATTCharacteristicProperties
    return GATTCharacteristicProperties, GATTAttributePermissions


def describe(ch: int, data: bytes) -> str:
    """One short line for the console log."""
    head = data[:12].hex(" ")
    more = "…" if len(data) > 12 else ""
    return f"{CH_NAME.get(ch, ch)} {len(data)} B  {head}{more}"


def b64(data: bytes) -> str:
    return base64.b64encode(data).decode("ascii")


class Bridge:
    def __init__(self, name: str, pair: bool = False, server_factory: ServerFactory | None = None,
                 enums: Callable[[], tuple[Any, Any]] | None = None, verbose: bool = False,
                 speaker: SpeakerBackend | None = None):
        self.name = name
        self.pair = pair
        self.verbose = verbose
        self.speaker = speaker or SpeakerBackend()
        # Speaker changes run in order, off the message loop: opening can take seconds, and an SOS notify must not
        # wait behind it.
        self._speaker_lock = asyncio.Lock()
        self._speaker_tasks: set[asyncio.Task[None]] = set()
        self._factory = server_factory or _bless_server
        self._enums = enums or _bless_enums
        self.server: Any = None
        self.loop: asyncio.AbstractEventLoop | None = None
        self.radio_on = False
        self.client: Any = None                    # the Pendant Lab tab's WebSocket
        self._out: asyncio.Queue[str] | None = None
        self._sender: asyncio.Task[None] | None = None
        self._tx_lock = asyncio.Lock()
        # The phone's last LINK_READY (it is still connected until the radio stops), for a tab that connects later.
        self.phone_link: bytes | None = None
        self._pending: deque[tuple[int, bytes]] = deque(maxlen=PENDING_MAX)
        self.drops = 0
        self.dropped_writes = 0
        self.counts: dict[str, int] = {}

    # ------------------------------------------------------------------ radio (GATT server)

    async def start_radio(self) -> None:
        if self.radio_on:
            return
        self.loop = asyncio.get_running_loop()
        self.server = self._factory(self.name, self.loop)
        self.server.read_request_func = self._on_read
        self.server.write_request_func = self._on_write
        try:
            await self._add_gatt()
        except AttributeError as e:
            # bless on Windows: GattServiceProvider.create fails (no provider) when Bluetooth is off.
            raise RuntimeError("could not create the pendant's Bluetooth service. Is Bluetooth on (Windows: Settings > "
                               f"Bluetooth & devices)? ({e})") from e
        if await self.server.start() is False:
            raise RuntimeError("could not start BLE advertising. Is Bluetooth on, and is this terminal allowed to "
                               "use it (macOS: System Settings > Privacy & Security > Bluetooth)?")
        self.radio_on = True
        log.info("advertising as %r, service %s", self.name, SERVICE_UUID)

    async def stop_radio(self) -> None:
        if not self.radio_on:
            return
        self.radio_on = False
        self.phone_link = None      # the phone is disconnected now
        self._pending.clear()
        self.set_speaker(False, "radio_off")
        try:
            await self.server.stop()
        except Exception:  # noqa: BLE001 — stopping; nothing useful to do with a failure
            log.debug("BLE server stop failed", exc_info=True)
        self.server = None
        log.info("radio off (pendant switched off): the phone sees a disconnect")

    async def _add_gatt(self) -> None:
        prop_enum, perm_enum = self._enums()
        # --pair: encrypted-only characteristics make the phone run OS pairing/bonding (LE Secure Connections).
        read = perm_enum.read_encryption_required if self.pair else perm_enum.readable
        write = perm_enum.write_encryption_required if self.pair else perm_enum.writeable
        await self.server.add_new_service(SERVICE_UUID)
        for ch, names in GATT:
            # Combine flags with each other, never with a plain 0: newer bless makes them Flag (not IntFlag) enums.
            props = functools.reduce(operator.or_, (getattr(prop_enum, n) for n in names))
            wanted = []
            if "read" in names:
                wanted.append(read)
            if {"write", "write_without_response"} & set(names):
                wanted.append(write)
            # notify/indicate-only characteristics still need a permission on some stacks
            perms = functools.reduce(operator.or_, wanted) if wanted else read
            await self.server.add_new_characteristic(SERVICE_UUID, char_uuid(ch), props, None, perms)

    def _on_read(self, characteristic: Any, **_: Any) -> bytearray:
        return characteristic.value or bytearray()

    def _on_write(self, characteristic: Any, value: Any, **_: Any) -> None:
        """Runs on the BLE stack's thread (CoreBluetooth / WinRT / BlueZ). Must be quick and never raise."""
        try:
            assert self.loop is not None
            self.loop.call_soon_threadsafe(self.phone_wrote, str(characteristic.uuid).lower(), bytes(value))
        except Exception:  # noqa: BLE001
            log.debug("dropping a write received during shutdown", exc_info=True)

    # ------------------------------------------------------------------ phone -> tab

    def phone_wrote(self, uuid: str, data: bytes) -> None:
        ch = UUID_TO_CH.get(uuid)
        if ch is None or ch not in PHONE_WRITES:
            log.debug("write to unexpected characteristic %s", uuid)
            return
        link_ready = ch == CONTROL and data[:1] == bytes([LINK_READY]) and len(data) == 3
        if link_ready:
            log.info("phone linked (LINK_READY, MTU %d)", (data[1] << 8) | data[2])
            self.phone_link = data
            self._pending.clear()   # a new connection: what was waiting belonged to the old one
        self._count(f"phone {CH_NAME[ch]}")
        if self.verbose:
            log.info("phone → pendant  %s", describe(ch, data))
        if self._out is None:
            if link_ready:
                log.info("no Pendant Lab tab yet: the link is kept and handed to the tab when it connects")
            elif ch in PENDING_CHANNELS:
                self._pending.append((ch, data))
            else:
                self.dropped_writes += 1
                if self.dropped_writes == 1 or self.dropped_writes % 50 == 0:
                    log.warning("phone wrote %s but no Pendant Lab tab is connected (%d dropped). Open the workbench → "
                                "Pendant Lab → 'Real phone over Bluetooth'.", CH_NAME[ch], self.dropped_writes)
            return
        self._out.put_nowait(json.dumps({"type": "write", "ch": ch, "data": b64(data)}))

    # ------------------------------------------------------------------ tab -> phone

    async def notify(self, ch: int, data: bytes) -> bool:
        if ch not in PENDANT_SENDS:
            log.warning("tab asked to send on %s, which the pendant never sends on", CH_NAME.get(ch, ch))
            return False
        if not self.radio_on or self.server is None:
            return False
        self._count(f"pendant {CH_NAME[ch]}")
        if self.verbose:
            log.info("pendant → phone  %s", describe(ch, data))
        uuid = char_uuid(ch)
        async with self._tx_lock:
            self.server.get_characteristic(uuid).value = bytearray(data)
            for _ in range(NOTIFY_RETRIES.get(ch, NOTIFY_RETRIES_DEFAULT)):
                # macOS returns False while CoreBluetooth's TX queue is full; other backends return True/None.
                if self.server.update_value(SERVICE_UUID, uuid) is not False:
                    return True
                await asyncio.sleep(NOTIFY_RETRY_DELAY_S)
        self.drops += 1
        self._count(f"dropped {CH_NAME[ch]}")
        if ch != AUDIO_TX or self.drops == 1 or self.drops % 50 == 0:
            log.warning("%s notification dropped (BLE TX queue stayed full); %d so far", CH_NAME[ch], self.drops)
        return False

    async def handle_message(self, text: str) -> None:
        try:
            msg = json.loads(text)
            kind = msg.get("type")
            if kind == "notify":
                await self.notify(int(msg["ch"]), base64.b64decode(msg["data"]))
            elif kind == "radio":
                if msg.get("on"):
                    try:
                        await self.start_radio()
                        self._send({"type": "radio", "on": True})
                    except Exception as e:  # noqa: BLE001
                        log.error("could not restart advertising: %s", e)
                        self._send({"type": "radio", "on": False, "error": str(e)})
                else:
                    await self.stop_radio()
                    self._send({"type": "radio", "on": False})
            elif kind == "speaker":
                on = msg["on"]
                if not isinstance(on, bool):
                    raise TypeError("speaker: 'on' must be a boolean")
                self.set_speaker(on, str(msg.get("reason", "")), report=True)
            else:
                log.debug("ignoring message type %r", kind)
        except (ValueError, KeyError, TypeError) as e:
            log.warning("ignoring malformed message from the tab: %s", e)

    # ------------------------------------------------------------------ speaker (this computer as the phone's speaker)

    def set_speaker(self, on: bool, reason: str, report: bool = False) -> None:
        """Open or close the speaker in the background, in the order asked. report: answer the tab with the result.
        Closing a speaker that is not open, unasked (radio off, tab gone), does nothing."""
        if not on and not report and not self.speaker.is_open:
            return
        task = asyncio.ensure_future(self._speaker_change(on, reason, report))
        self._speaker_tasks.add(task)
        task.add_done_callback(self._speaker_tasks.discard)

    async def _speaker_change(self, on: bool, reason: str, report: bool) -> None:
        async with self._speaker_lock:
            if on:
                log.info("speaker mode on: opening this computer as the phone's speaker")
                result = await self.speaker.open()
            else:
                if self.speaker.is_open:
                    log.info("speaker mode off (%s): closing", reason or "no reason given")
                result = await self.speaker.close()
            if report:
                self._send(result.message())

    async def speaker_idle(self) -> None:
        """Wait until every speaker change asked so far is done (tests, shutdown)."""
        while self._speaker_tasks:
            await asyncio.gather(*list(self._speaker_tasks), return_exceptions=True)

    # ------------------------------------------------------------------ the Pendant Lab tab (WebSocket)

    def attach(self, ws: Any) -> None:
        """A tab connected. One tab drives the pendant at a time; a newer tab replaces an older one."""
        self.detach()
        self.client = ws
        self._out = asyncio.Queue()
        self._sender = asyncio.ensure_future(self._send_loop(ws, self._out))
        self._send({"type": "bridge", "protocol": BRIDGE_PROTOCOL, "name": self.name,
                    "platform": f"{platform.system()} {platform.release()}", "pair": self.pair,
                    "speaker": self.speaker.kind})
        self._send({"type": "radio", "on": self.radio_on})
        # The phone is still connected from before this tab: hand the link over, then what it wrote meanwhile.
        if self.radio_on and self.phone_link is not None:
            log.info("handing the phone's link (and %d waiting write(s)) to the new tab", len(self._pending))
            self._send({"type": "write", "ch": CONTROL, "data": b64(self.phone_link)})
            while self._pending:
                ch, data = self._pending.popleft()
                self._send({"type": "write", "ch": ch, "data": b64(data)})

    def detach(self) -> None:
        if self._sender is not None:
            self._sender.cancel()
        self.client = None
        self._out = None
        self._sender = None
        # The pendant that turned speaker mode on is gone; a reloaded one starts with it off.
        self.set_speaker(False, "tab_gone")

    def _send(self, msg: dict[str, Any]) -> None:
        if self._out is not None:
            self._out.put_nowait(json.dumps(msg))

    @staticmethod
    async def _send_loop(ws: Any, out: asyncio.Queue[str]) -> None:
        """One sender per tab keeps the phone's writes in order."""
        try:
            while True:
                await ws.send(await out.get())
        except asyncio.CancelledError:
            pass
        except Exception:  # noqa: BLE001 — the tab went away; handle_client cleans up
            log.debug("send to tab failed", exc_info=True)

    async def handle_client(self, ws: Any, *_: Any) -> None:
        origin = _origin(ws)
        if origin is not None and not allowed_origin(origin):
            log.warning("refused a WebSocket from %s (only local pages; see --allow-origin)", origin)
            await ws.close(code=1008, reason="origin not allowed")
            return
        if self.client is not None:
            log.info("a newer Pendant Lab tab connected; the older one is disconnected")
            old = self.client
            self.detach()
            try:
                await old.close(code=1000, reason="replaced by a newer tab")
            except Exception:  # noqa: BLE001
                pass
        self.attach(ws)
        log.info("Pendant Lab connected (%s)", origin or "no origin header")
        try:
            async for text in ws:
                if isinstance(text, str):
                    await self.handle_message(text)
        except Exception:  # noqa: BLE001 — connection closed
            log.debug("tab connection ended", exc_info=True)
        finally:
            if self.client is ws:
                self.detach()
                log.info("Pendant Lab disconnected: phone writes are dropped until it reconnects")

    def _count(self, key: str) -> None:
        self.counts[key] = self.counts.get(key, 0) + 1


EXTRA_ORIGINS: list[re.Pattern[str]] = []


def allowed_origin(origin: str) -> bool:
    return bool(LOCAL_ORIGIN.match(origin)) or any(p.match(origin) for p in EXTRA_ORIGINS)


def _origin(ws: Any) -> str | None:
    req = getattr(ws, "request", None)            # websockets >= 13 (asyncio API)
    headers = getattr(req, "headers", None) or getattr(ws, "request_headers", None)
    return headers.get("Origin") if headers is not None else None


async def _stats(bridge: Bridge) -> None:
    while True:
        await asyncio.sleep(30)
        if bridge.counts:
            log.info("packets so far: %s", ", ".join(f"{k} {v}" for k, v in sorted(bridge.counts.items())))


async def run(args: argparse.Namespace) -> None:
    try:
        from websockets.asyncio.server import serve
    except ImportError as e:
        raise SystemExit("the bridge needs 'websockets' >= 13: pip install -r services/ble_bridge/requirements.txt") from e
    speaker = make_speaker(args.speaker, args.speaker_device)
    if speaker.kind == "none":
        log.info("speaker: off (%s). Speaker mode is logged in the Lab; music stays on the phone", speaker.why)
    else:
        log.info("speaker: in speaker mode this computer becomes the phone's Bluetooth speaker (A2DP)")
    bridge = Bridge(args.name, pair=args.pair, verbose=args.verbose, speaker=speaker)
    await bridge.start_radio()
    async with serve(bridge.handle_client, args.host, args.port, max_size=2**20):
        log.info("waiting for the Pendant Lab tab on ws://%s:%d", args.host, args.port)
        log.info("then connect from the phone app (it finds the pendant by service UUID or the name %r)", args.name)
        stats = asyncio.ensure_future(_stats(bridge))
        try:
            await asyncio.Future()
        finally:
            stats.cancel()
            await bridge.stop_radio()
            await bridge.speaker_idle()


async def _list_speaker_devices() -> None:
    try:
        sources = await WindowsA2dpSpeaker.list_sources()
    except ImportError as e:
        raise SystemExit(f"listing needs Windows and the winrt packages ({e})") from e
    if not sources:
        print("No paired device can send audio to this computer. Pair the phone in Settings > Bluetooth & devices.")
    for name, _ in sources:
        print(name)


def main(argv: list[str] | None = None) -> None:
    p = argparse.ArgumentParser(description="Svaraa pendant BLE bridge (real Bluetooth peripheral for Pendant Lab)")
    p.add_argument("--name", default="Svaraa-SIM", help="advertised name (the app matches the 'Svaraa' prefix). "
                   "Windows advertises the computer name instead; the app still finds it by service UUID")
    p.add_argument("--host", default="127.0.0.1", help="WebSocket host for the Pendant Lab tab")
    p.add_argument("--port", type=int, default=8765, help="WebSocket port for the Pendant Lab tab")
    p.add_argument("--pair", action="store_true", help="require OS pairing/encryption, as the real pendant will")
    p.add_argument("--allow-origin", action="append", default=[], metavar="REGEX",
                   help="extra page origin allowed to connect, e.g. 'https://.*\\.github\\.io'")
    p.add_argument("-v", "--verbose", action="store_true", help="log every packet")
    p.add_argument("--speaker", choices=["auto", "off"], default="auto",
                   help="auto: on Windows, become the phone's Bluetooth speaker (A2DP) while speaker mode is on; "
                        "off: never (default: auto)")
    p.add_argument("--speaker-device", metavar="NAME",
                   help="the paired phone to take audio from (part of its name); needed if several are paired")
    p.add_argument("--list-speaker-devices", action="store_true",
                   help="list the paired phones that can send audio to this computer, then exit")
    args = p.parse_args(argv)
    EXTRA_ORIGINS.extend(re.compile(r) for r in args.allow_origin)
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(message)s", datefmt="%H:%M:%S")
    if args.list_speaker_devices:
        asyncio.run(_list_speaker_devices())
        return
    try:
        asyncio.run(run(args))
    except KeyboardInterrupt:
        pass
    except RuntimeError as e:
        sys.exit(str(e))


if __name__ == "__main__":
    main()

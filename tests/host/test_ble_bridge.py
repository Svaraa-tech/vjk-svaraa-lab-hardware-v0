"""BLE bridge (services/ble_bridge/bridge.py) with a fake radio and a fake Pendant Lab tab: no Bluetooth needed."""
from __future__ import annotations

import asyncio
import base64
import enum
import importlib.util
import json
import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
spec = importlib.util.spec_from_file_location("ble_bridge", ROOT / "services" / "ble_bridge" / "bridge.py")
bridge_mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(bridge_mod)


class Prop(enum.IntFlag):
    read = 0x02
    write_without_response = 0x04
    write = 0x08
    notify = 0x10
    indicate = 0x20


class Perm(enum.IntFlag):
    readable = 0x1
    writeable = 0x2
    read_encryption_required = 0x4
    write_encryption_required = 0x8


class FakeChar:
    def __init__(self, uuid: str, props: int, perms: int):
        self.uuid, self.props, self.perms, self.value = uuid, props, perms, None


class FakeServer:
    def __init__(self, name, loop):
        self.name = name
        self.chars: dict[str, FakeChar] = {}
        self.sent: list[tuple[str, bytes]] = []
        self.full = 0          # update_value returns False this many times (TX queue full)
        self.started = False

    async def add_new_service(self, uuid):
        self.service = uuid

    async def add_new_characteristic(self, service, uuid, props, value, perms):
        self.chars[uuid] = FakeChar(uuid, props, perms)

    async def start(self):
        self.started = True
        return True

    async def stop(self):
        self.started = False

    def get_characteristic(self, uuid):
        return self.chars[uuid]

    def update_value(self, service, uuid):
        if self.full:
            self.full -= 1
            return False
        self.sent.append((uuid, bytes(self.chars[uuid].value)))
        return True


class FakeTab:
    def __init__(self):
        self.got: list[dict] = []

    async def send(self, text):
        self.got.append(json.loads(text))


speaker_mod = sys.modules["speaker"]   # loaded by bridge.py from services/ble_bridge/speaker.py


class FakeSpeaker(speaker_mod.SpeakerBackend):
    """Stands in for the Windows A2DP sink. `hold` keeps open() waiting, like a slow Bluetooth connect."""
    kind = "a2dp"

    def __init__(self):
        super().__init__()
        self.calls: list[str] = []
        self.hold: asyncio.Event | None = None

    async def open(self):
        self.calls.append("open")
        if self.hold is not None:
            await self.hold.wait()
        self.is_open = True
        return speaker_mod.SpeakerResult(True, "open", "Test Phone")

    async def close(self):
        self.calls.append("close")
        self.is_open = False
        return speaker_mod.SpeakerResult(False, "closed", "Test Phone")


def make(pair=False, speaker=None):
    servers = []

    def factory(name, loop):
        servers.append(FakeServer(name, loop))
        return servers[-1]

    return bridge_mod.Bridge("Svaraa-SIM", pair=pair, server_factory=factory, enums=lambda: (Prop, Perm),
                             speaker=speaker), servers


async def settle():
    for _ in range(5):
        await asyncio.sleep(0)


class TestBleBridge(unittest.IsolatedAsyncioTestCase):
    async def test_gatt_matches_the_spec(self):
        b, servers = make()
        await b.start_radio()
        s = servers[0]
        self.assertEqual(s.service, "96b07100-79ac-407f-88a5-23fae7871e06")
        self.assertEqual(len(s.chars), 7)
        ev = s.chars["96b07104-79ac-407f-88a5-23fae7871e06"]
        self.assertTrue(ev.props & Prop.indicate and not ev.props & Prop.notify)
        cmd = s.chars["96b07105-79ac-407f-88a5-23fae7871e06"]
        self.assertEqual(cmd.props, Prop.write)
        content = s.chars["96b07107-79ac-407f-88a5-23fae7871e06"]
        self.assertTrue(content.props & Prop.write_without_response and content.props & Prop.notify)

    async def test_pair_requires_encryption(self):
        b, servers = make(pair=True)
        await b.start_radio()
        ctl = servers[0].chars["96b07103-79ac-407f-88a5-23fae7871e06"]
        self.assertEqual(ctl.perms, Perm.read_encryption_required | Perm.write_encryption_required)

    async def test_phone_writes_reach_the_tab_in_order(self):
        b, _ = make()
        await b.start_radio()
        tab = FakeTab()
        b.attach(tab)
        b.phone_wrote("96b07103-79ac-407f-88a5-23fae7871e06", bytes([0x80, 0x00, 0xB9]))
        b.phone_wrote("96b07105-79ac-407f-88a5-23fae7871e06", b"\x02\x02frag0")
        b.phone_wrote("96b07105-79ac-407f-88a5-23fae7871e06", b"\x02\x02frag1")
        b.phone_wrote("96b07101-79ac-407f-88a5-23fae7871e06", b"ignored")  # AUDIO_TX is pendant -> phone only
        await settle()
        self.assertEqual(tab.got[0]["type"], "bridge")
        self.assertEqual(tab.got[1], {"type": "radio", "on": True})
        writes = [m for m in tab.got if m["type"] == "write"]
        self.assertEqual([m["ch"] for m in writes], [3, 5, 5])
        self.assertEqual(base64.b64decode(writes[2]["data"]), b"\x02\x02frag1")
        b.detach()

    async def test_tab_notifies_reach_the_phone_with_retry(self):
        b, servers = make()
        await b.start_radio()
        servers[0].full = 3
        data = bytes([0x02, 0x01, 0x06, 0x00, 0x00, 0x01])
        await b.handle_message(json.dumps({"type": "notify", "ch": 4, "data": base64.b64encode(data).decode()}))
        self.assertEqual(servers[0].sent, [("96b07104-79ac-407f-88a5-23fae7871e06", data)])
        self.assertEqual(b.drops, 0)
        await b.handle_message(json.dumps({"type": "notify", "ch": 5, "data": "AA=="}))  # COMMAND: phone -> pendant only
        self.assertEqual(len(servers[0].sent), 1)
        await b.handle_message("not json")  # ignored, no exception

    async def test_a_tab_that_connects_later_gets_the_phone_link_and_what_it_wrote(self):
        """Page reload / hot reload while the phone stays connected: the link is handed to the new tab."""
        b, _ = make()
        await b.start_radio()
        ctl, cmd, rx = ("96b07103-79ac-407f-88a5-23fae7871e06", "96b07105-79ac-407f-88a5-23fae7871e06",
                        "96b07102-79ac-407f-88a5-23fae7871e06")
        first = FakeTab()
        b.attach(first)
        b.phone_wrote(ctl, bytes([0x80, 0x00, 0xB9]))      # LINK_READY
        b.detach()                                          # the tab went away; the phone did not
        b.phone_wrote(cmd, b"\x02\x04time.sync")            # kept
        b.phone_wrote(rx, b"\x00\x01audio")                 # stale audio: dropped
        self.assertEqual(b.dropped_writes, 1)
        second = FakeTab()
        b.attach(second)
        await settle()
        writes = [(m["ch"], base64.b64decode(m["data"])) for m in second.got if m["type"] == "write"]
        self.assertEqual(writes, [(3, bytes([0x80, 0x00, 0xB9])), (5, b"\x02\x04time.sync")])
        third = FakeTab()                                   # handed over again, but the waiting writes only once
        b.attach(third)
        await settle()
        self.assertEqual([m["ch"] for m in third.got if m["type"] == "write"], [3])
        await b.stop_radio()                                # radio off: the phone is disconnected
        fourth = FakeTab()
        b.attach(fourth)
        await settle()
        self.assertEqual([m for m in fourth.got if m["type"] == "write"], [])
        b.detach()

    async def test_stale_microphone_audio_never_holds_up_an_event(self):
        b, servers = make()
        await b.start_radio()
        servers[0].full = 10                                # TX queue full for ~50 ms
        self.assertFalse(await b.notify(1, b"\x00\x01" + bytes(164)))   # AUDIO_TX: given up after ~15 ms
        self.assertTrue(await b.notify(4, b"\x02\x01event"))            # EVENT: waits until it goes out
        self.assertEqual([uuid for uuid, _ in servers[0].sent], ["96b07104-79ac-407f-88a5-23fae7871e06"])
        self.assertEqual(b.counts.get("dropped AUDIO_TX"), 1)

    async def test_radio_off_and_on(self):
        b, servers = make()
        await b.start_radio()
        tab = FakeTab()
        b.attach(tab)
        await b.handle_message(json.dumps({"type": "radio", "on": False}))
        self.assertFalse(b.radio_on)
        self.assertFalse(await b.notify(6, b"\x00" * 8))  # nothing to send through while off
        await b.handle_message(json.dumps({"type": "radio", "on": True}))
        self.assertTrue(b.radio_on and len(servers) == 2 and servers[1].started)
        await settle()
        self.assertEqual([m for m in tab.got if m["type"] == "radio"][-2:], [{"type": "radio", "on": False}, {"type": "radio", "on": True}])
        b.detach()

    # ------------------------------------------------------------------ WB-046 speaker

    async def test_speaker_mode_opens_and_closes_the_speaker(self):
        spk = FakeSpeaker()
        b, _ = make(speaker=spk)
        await b.start_radio()
        tab = FakeTab()
        b.attach(tab)
        await b.handle_message(json.dumps({"type": "speaker", "on": True, "reason": ""}))
        await b.speaker_idle()
        await b.handle_message(json.dumps({"type": "speaker", "on": False, "reason": "sos"}))
        await b.speaker_idle()
        await settle()
        self.assertEqual(tab.got[0]["speaker"], "a2dp")
        self.assertEqual(spk.calls, ["open", "close"])
        answers = [m for m in tab.got if m["type"] == "speaker"]
        self.assertEqual(answers, [{"type": "speaker", "on": True, "state": "open", "detail": "Test Phone"},
                                   {"type": "speaker", "on": False, "state": "closed", "detail": "Test Phone"}])
        b.detach()

    async def test_a_slow_speaker_never_holds_up_an_event(self):
        spk = FakeSpeaker()
        spk.hold = asyncio.Event()
        b, servers = make(speaker=spk)
        await b.start_radio()
        b.attach(FakeTab())
        await b.handle_message(json.dumps({"type": "speaker", "on": True, "reason": ""}))
        await b.handle_message(json.dumps({"type": "notify", "ch": 4, "data": base64.b64encode(b"sos").decode()}))
        self.assertEqual(servers[0].sent, [("96b07104-79ac-407f-88a5-23fae7871e06", b"sos")])  # while open() waits
        spk.hold.set()
        await b.speaker_idle()
        self.assertTrue(spk.is_open)
        b.detach()
        await b.speaker_idle()

    async def test_speaker_closes_when_the_tab_goes_or_the_radio_stops(self):
        spk = FakeSpeaker()
        b, _ = make(speaker=spk)
        await b.start_radio()
        b.attach(FakeTab())
        await b.handle_message(json.dumps({"type": "speaker", "on": True}))
        await b.speaker_idle()
        b.detach()                                          # page reloaded: the new pendant starts with it off
        await b.speaker_idle()
        self.assertEqual(spk.calls, ["open", "close"])
        b.attach(FakeTab())
        await b.handle_message(json.dumps({"type": "speaker", "on": True}))
        await b.speaker_idle()
        await b.stop_radio()                                # pendant switched off
        await b.speaker_idle()
        self.assertEqual(spk.calls, ["open", "close", "open", "close"])
        b.detach()
        await b.speaker_idle()
        self.assertEqual(len(spk.calls), 4)                 # already closed: nothing more

    async def test_no_speaker_answers_unsupported(self):
        b, _ = make()                                       # default: macOS/Linux or --speaker off
        await b.start_radio()
        tab = FakeTab()
        b.attach(tab)
        await b.handle_message(json.dumps({"type": "speaker", "on": True}))
        await b.handle_message(json.dumps({"type": "speaker", "on": "yes"}))   # malformed: ignored
        await b.speaker_idle()
        await settle()
        self.assertEqual(tab.got[0]["speaker"], "none")
        answers = [m for m in tab.got if m["type"] == "speaker"]
        self.assertEqual(len(answers), 1)
        self.assertEqual((answers[0]["on"], answers[0]["state"]), (False, "unsupported"))
        b.detach()

    async def test_bluetooth_off_is_said_plainly(self):
        class NoProvider(FakeServer):
            async def add_new_service(self, uuid):
                raise AttributeError("'NoneType' object has no attribute 'add_advertisement_status_changed'")

        b = bridge_mod.Bridge("Svaraa-SIM", server_factory=NoProvider, enums=lambda: (Prop, Perm))
        with self.assertRaisesRegex(RuntimeError, "Is Bluetooth on"):
            await b.start_radio()

    def test_make_speaker_off(self):
        self.assertEqual(speaker_mod.make_speaker("off", None).kind, "none")

    def test_only_local_pages_may_connect(self):
        self.assertTrue(bridge_mod.allowed_origin("http://localhost:5173"))
        self.assertTrue(bridge_mod.allowed_origin("http://127.0.0.1:5173"))
        self.assertFalse(bridge_mod.allowed_origin("https://evil.example"))
        self.assertFalse(bridge_mod.allowed_origin("http://localhost.evil.example"))


if __name__ == "__main__":
    unittest.main()

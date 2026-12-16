"""This computer as the pendant's speaker while speaker mode is on (WB-046).

On the nRF5340 the pendant is an LE Audio sink and makes media available only in speaker mode
(contracts/pendant_ble_v2.md §6.5). A laptop cannot be an LE Audio sink, but Windows 10 2004+ can be a classic
Bluetooth **A2DP sink** (`Windows.Media.Audio.AudioPlaybackConnection`). The bridge opens that connection to the
paired phone when the Pendant Lab says speaker mode is on, and closes it when speaker mode goes off for any reason
(the app turned it off, or the pendant took the speaker back: SOS, fall check, reminder, wake word, a tap, …).
Closing it drops the phone's A2DP link, so the phone stops playing here.

Not simulated (A2DP is not LE Audio): one pairing for both links, media-only routing (while open, the laptop gets
all of the phone's media), LC3, the pendant's battery. See services/ble_bridge/README.md.
"""
from __future__ import annotations

import asyncio
import logging
import platform
from dataclasses import dataclass
from typing import Any

log = logging.getLogger("ble_bridge")

OPEN_TIMEOUT_S = 15.0


@dataclass
class SpeakerResult:
    """What happened, as sent to the Pendant Lab tab: state is open | closed | unsupported | error."""
    on: bool
    state: str
    detail: str = ""

    def message(self) -> dict[str, Any]:
        msg: dict[str, Any] = {"type": "speaker", "on": self.on, "state": self.state}
        if self.detail:
            msg["detail"] = self.detail
        return msg


class SpeakerBackend:
    """Base: a computer that cannot be the phone's speaker."""
    kind = "none"

    def __init__(self, why: str = "this bridge has no speaker"):
        self.why = why
        self.is_open = False

    async def open(self) -> SpeakerResult:
        return SpeakerResult(False, "unsupported", self.why)

    async def close(self) -> SpeakerResult:
        return SpeakerResult(False, "unsupported", self.why)


class WindowsA2dpSpeaker(SpeakerBackend):
    """A2DP sink through WinRT AudioPlaybackConnection. The phone must be paired with this computer first."""
    kind = "a2dp"

    def __init__(self, device: str | None = None):
        super().__init__()
        self.device = device          # substring of the phone's name; None = the only paired audio source
        self._conn: Any = None
        self.device_name = ""

    @staticmethod
    async def list_sources() -> list[tuple[str, str]]:
        """(name, device id) of every paired device Windows can receive audio from."""
        from winrt.windows.devices.enumeration import DeviceInformation
        from winrt.windows.media.audio import AudioPlaybackConnection
        devs = await DeviceInformation.find_all_async_aqs_filter(AudioPlaybackConnection.get_device_selector())
        return [(d.name, d.id) for d in devs]

    async def _pick(self) -> tuple[str, str]:
        sources = await self.list_sources()
        if self.device:
            sources = [s for s in sources if self.device.lower() in s[0].lower()]
        if not sources:
            wanted = f" named like {self.device!r}" if self.device else ""
            raise LookupError(f"no paired phone{wanted} can send audio to this computer. Pair the phone in Windows "
                              "Settings > Bluetooth & devices, and keep its Bluetooth on")
        if len(sources) > 1:
            raise LookupError("several paired audio sources: " + ", ".join(n for n, _ in sources) +
                              ". Start the bridge with --speaker-device NAME")
        return sources[0]

    async def open(self) -> SpeakerResult:
        if self.is_open:
            return SpeakerResult(True, "open", self.device_name)
        from winrt.windows.media.audio import AudioPlaybackConnection, AudioPlaybackConnectionOpenResultStatus
        try:
            name, device_id = await self._pick()
            conn = AudioPlaybackConnection.try_create_from_id(device_id)
            if conn is None:
                raise RuntimeError(f"Windows would not create an audio connection for {name}")
            await conn.start_async()
            result = await asyncio.wait_for(conn.open_async(), OPEN_TIMEOUT_S)
            if result.status != AudioPlaybackConnectionOpenResultStatus.SUCCESS:
                conn.close()
                raise RuntimeError(f"{name}: {result.status.name} (is the phone nearby, Bluetooth on, and paired?)")
        except (LookupError, RuntimeError, OSError, asyncio.TimeoutError) as e:
            detail = str(e) or type(e).__name__
            log.warning("speaker: could not open the A2DP sink: %s", detail)
            return SpeakerResult(False, "error", detail)
        self._conn, self.device_name, self.is_open = conn, name, True
        log.info("speaker: this computer is %s's Bluetooth speaker (A2DP)", name)
        return SpeakerResult(True, "open", name)

    async def close(self) -> SpeakerResult:
        conn, self._conn = self._conn, None
        was = self.is_open
        self.is_open = False
        if conn is not None:
            try:
                conn.close()
            except OSError:
                log.debug("speaker: close failed", exc_info=True)
        if was:
            log.info("speaker: closed; %s plays on its own speaker again", self.device_name or "the phone")
        return SpeakerResult(False, "closed", self.device_name)


def make_speaker(mode: str, device: str | None) -> SpeakerBackend:
    """mode: auto (A2DP on Windows, else none) | off."""
    if mode == "off":
        return SpeakerBackend("started with --speaker off")
    if platform.system() != "Windows":
        return SpeakerBackend(f"{platform.system()} cannot be a Bluetooth speaker for the phone here (Windows only)")
    try:
        import winrt.windows.media.audio  # noqa: F401
    except ImportError as e:
        return SpeakerBackend(f"Windows audio packages missing ({e}): pip install -r services/ble_bridge/requirements.txt")
    return WindowsA2dpSpeaker(device)

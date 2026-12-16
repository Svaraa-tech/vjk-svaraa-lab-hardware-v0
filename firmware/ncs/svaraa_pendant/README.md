# Svaraa pendant on the nRF5340 (nRF Connect SDK)

A Zephyr module that turns Nordic's **nRF Audio headset** application (LE Audio unicast server: BAP, PACS, LC3, I2S)
into a Svaraa pendant prototype:

- **The Svaraa GATT service** (`contracts/pendant_ble_v2.md` §1), so the Svaraa app links to the board exactly as it
  does to the Lab: SOS, events, reminders, content, voice control messages.
- **Bonding.** Every Svaraa characteristic needs an encrypted link, so the phone shows the OS pairing dialog the first
  time the app subscribes. LE Audio needs the same bond: one pairing covers the app's link and the audio stream.
- **Speaker mode** (contract §6.5). The pendant accepts phone audio **only while the app plays music**:
  `speaker.mode {on}` → PACS available sink contexts = **Media**; otherwise **none**, so calls and notifications stay
  on the phone. SOS, a fall check, a reminder, the wake word or a tap take the speaker back
  (`speaker.state {on: false, reason}`).

Nordic's application is used as is (no edits to the SDK). This folder is added to its build as an extra Zephyr module.

| File | What it does |
|---|---|
| `src/svaraa_gatt.c` | GATT service, connection and pairing callbacks, notify/indicate, speaker mode (`bt_pacs_set_available_contexts`), the pendant thread (20 ms tick) |
| `src/svaraa_core.cpp` / `.h` | C boundary over `firmware/pendant` (same core as the Lab and the host tests) |
| `svaraa_pendant.conf` | Kconfig for the headset image: module on, C++17 + full C++ library, heap, device name |
| `Kconfig`, `CMakeLists.txt`, `zephyr/module.yml` | Module plumbing; nothing builds unless `CONFIG_SVARAA_PENDANT=y` |

**Status: written against the nRF Connect SDK documentation, not yet built or run.** The pendant core and the C++
boundary are tested on the host; the Zephyr side needs the first build on your machine.

## What you need

- **nRF5340 Audio DK** (the nRF Audio application supports only this board; the plain nRF5340 DK has no audio codec).
- nRF Connect SDK **v3.2 or newer** (checked against v3.4.3; the app lives at `nrf/applications/nrf_audio`, older
  releases call it `nrf5340_audio`) and its toolchain: install with nRF Connect for Desktop → Toolchain Manager, or `nrfutil sdk-manager`.
- An **LE Audio phone**: Android 13+ with LE Audio support (for example Pixel 7 or newer, Galaxy S23 or newer).
  Check Settings → Developer options → "Bluetooth LE audio" is on.

## Build and flash

From the SDK's `nrf/applications/nrf_audio` folder (replace `<lab>` with this repository's absolute path):

```bash
west build -b nrf5340_audio_dk/nrf5340/cpuapp --pristine -- \
  -DEXTRA_CONF_FILE="unicast_server/overlay-unicast_server.conf;<lab>/firmware/ncs/svaraa_pendant/svaraa_pendant.conf" \
  -DEXTRA_ZEPHYR_MODULES=<lab>/firmware/ncs/svaraa_pendant
west flash --recover
```

Set the headset's channel once (1 = left, 2 = right, 3 = stereo; the pendant has one speaker):

```bash
nrfutil device write --address 0x00FF80F4 --value 3
```

If the build cannot find the module or the conf file, the sysbuild image may need its name as a prefix:
`-Dnrf_audio_EXTRA_ZEPHYR_MODULES=...` and `-Dnrf_audio_EXTRA_CONF_FILE=...`. Send the first error output back.

## Try it

1. Open a serial terminal on the DK's app-core port (115200). You should see `Svaraa pendant core running as svp-…`.
2. In the Svaraa app (development build, `EXPO_PUBLIC_PENDANT_TRANSPORT=ble`), open the pendant dev screen → **Scan**
   → pick **Svaraa-DK**. Android shows **Pair** → accept. The log shows `link encrypted … bonded with the phone`.
3. Android also connects the board as an audio device ("LE Audio"). In the phone's Bluetooth settings, the board's
   **Media audio** should be on.
4. Play a song in the app. The DK log shows `speaker mode on: LE Audio sink available for media` and the song plays on
   the DK's headphone output. Pause → `speaker mode off`, the phone stops routing to the DK.
5. While nothing plays, a notification or YouTube video stays on the phone.

## To measure on the board (open questions)

- Does Android stop or move the stream when Media becomes unavailable mid-song, or does the app need to pause first?
  (The app pauses first when the pendant takes the speaker back.)
- Does the nRF Audio app set available contexts itself after start or on stream changes? This module sets them to none
  2 s after boot (`CONFIG_SVARAA_PENDANT_START_DELAY_MS`) and on every link change; check the log.
- Is the board found by name? The app matches the `Svaraa` name prefix; the nRF Audio app may advertise its own name.
- RAM: the core's heap next to the audio application. If linking fails with "region RAM overflowed", or the core
  runs out of memory, set `CONFIG_COMMON_LIBC_MALLOC_ARENA_SIZE` in `svaraa_pendant.conf`.
- MTU: with the audio app's settings the link MTU may be about 65 instead of 185. It still works (the app tells the
  pendant the real MTU in LINK_READY), with more fragments. To raise it, try `CONFIG_BT_L2CAP_TX_MTU=247` and
  `CONFIG_BT_BUF_ACL_TX_SIZE=251`.
- Discovery: the audio app advertises with **extended advertising** only. The Svaraa app must scan with
  `legacyScan: false` on Android (react-native-ble-plx scans legacy-only by default) or it will not see the board.
- nrf_audio announces its sink as available for every context in its advertising data, and sets available contexts
  itself when it starts; this module sets them to none 2 s after boot and on every link change. Check the log.
- Not on this prototype: the pendant's own sounds (prompts, reminder clips) on the speaker, microphone, motion,
  flash storage (reminder clips are kept in RAM). A button for SOS/tap can be mapped with a devicetree alias
  `svaraa-button` (the Audio DK's buttons are used by the audio application, so pick one you can spare).

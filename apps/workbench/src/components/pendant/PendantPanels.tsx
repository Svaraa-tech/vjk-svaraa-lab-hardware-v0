import { useEffect, useRef, useState } from "react";
import { DEFAULT_BRIDGE_URL } from "../../pendant/bridge";
import { MicInput } from "../../pendant/mic";
import { CATALOG, trackBytes, type PendantSim, type SimSnapshot } from "../../pendant/sim";
import { SpeechToText, WAKE_RE } from "../../pendant/speech";

/** Audio from before the detection that the pendant sends first: covers the browser detector's latency. */
const WAKE_PREROLL_MS = 1500;
/** After the pendant stops listening or speaking, the browser may still report what it heard (about 1 s late). */
const WAKE_ECHO_GUARD_MS = 1500;

const kb = (b: number) => (b >= 1024 * 1024 ? `${(b / 1024 / 1024).toFixed(1)} MB` : `${Math.round(b / 1024)} KB`);

const PART_LABEL: Record<string, string> = {
  ota_slot: "Firmware update slot",
  prompts: "Voice prompts",
  reminder_clips: "Reminder clips (48 h)",
  outbox: "Unsent events",
  settings: "Settings + keys",
  notes: "Offline voice notes",
  logs: "Logs",
  library: "Bhajans",
};

// ------------------------------------------------------------------ which phone: virtual or the real app over Bluetooth

export function PhoneLinkPanel({ sim, snap }: { sim: PendantSim; snap: SimSnapshot }) {
  const [url, setUrl] = useState(DEFAULT_BRIDGE_URL);
  const ph = snap.phone;
  const b = ph.bridge;
  const real = ph.mode === "ble";
  const bridgeLine = !b
    ? ""
    : b.state === "connecting"
      ? `Connecting to the bridge at ${b.url}…`
      : b.state === "open"
        ? `Bridge connected${b.info ? ` (${b.info.platform})` : ""} · ${b.radioOn ? `advertising as “${b.info?.name ?? "?"}”` : "not advertising"}${b.info?.pair ? " · pairing required" : ""}${b.info?.speaker === "a2dp" ? " · speaker mode plays on this computer (A2DP)" : ""}`
        : `Bridge not connected. ${b.error}`;

  return (
    <div className={`pd-link-panel ${real ? "is-real" : ""}`}>
      <div className="pd-seg" role="group" aria-label="Which phone talks to the pendant">
        <button type="button" aria-pressed={!real} onClick={() => sim.useVirtualPhone()}>
          Virtual phone (in this page)
        </button>
        <button type="button" aria-pressed={real} onClick={() => sim.useRealPhone(url.trim() || DEFAULT_BRIDGE_URL)}>
          Real phone over Bluetooth
        </button>
      </div>
      {real ? (
        <>
          <p className={`small ${b?.state === "open" ? "" : "status-bad"}`}>{bridgeLine}</p>
          <p className="small">
            {ph.real.linked
              ? `📱 Phone app linked (MTU ${ph.real.mtu}) · ${ph.real.fromPhone} writes in · ${ph.real.toPhone} packets out${ph.real.lastFromPhone ? ` · last: ${ph.real.lastFromPhone}` : ""}`
              : "Waiting for the phone app to connect (it sends LINK_READY after subscribing)."}
          </p>
          <div className="pd-row">
            {b?.state !== "open" ? (
              <button type="button" onClick={() => { sim.useVirtualPhone(); sim.useRealPhone(url.trim() || DEFAULT_BRIDGE_URL); }}>
                Retry bridge
              </button>
            ) : null}
            <button type="button" disabled={!ph.real.linked} onClick={() => sim.realPhoneGone("marked by hand")} title="The bridge can't always see the phone leave; use this if the app was closed or disconnected.">
              Phone disconnected
            </button>
          </div>
          <p className="muted small">
            Runs in real time. The app sees this page’s pendant: press the gold dot, speak with the mic, play motion —
            every byte goes over the air. Start the bridge first: <code className="mono">python services/ble_bridge/bridge.py</code>
          </p>
        </>
      ) : (
        <label className="pd-row small">
          Bridge
          <input className="mono" value={url} onChange={(e) => setUrl(e.target.value)} aria-label="BLE bridge address" size={22} />
        </label>
      )}
    </div>
  );
}

// ------------------------------------------------------------------ microphone + wake word

export function VoicePanel({ sim, snap }: { sim: PendantSim; snap: SimSnapshot }) {
  const mic = useRef<MicInput | null>(null);
  const stt = useRef<SpeechToText | null>(null);
  const [on, setOn] = useState(false);
  const [wake, setWake] = useState(false);
  const [lang, setLang] = useState("en-IN");
  const [interim, setInterim] = useState("");
  const [heardAsleep, setHeardAsleep] = useState("");
  const [wakeIgnored, setWakeIgnored] = useState(false);
  /** Until when detections are ignored: the pendant is listening or speaking, or has just finished. */
  const busyUntil = useRef(0);
  const [level, setLevel] = useState(-90);
  const [err, setErr] = useState<string | null>(null);
  const sttOk = SpeechToText.supported();

  useEffect(() => {
    if (!on) return;
    const t = window.setInterval(() => setLevel(mic.current?.levelDb ?? -90), 120);
    return () => window.clearInterval(t);
  }, [on]);

  useEffect(
    () => () => {
      mic.current?.stop();
      stt.current?.stop();
      sim.transcriber = undefined;
    },
    [sim],
  );

  const ensureStt = () => {
    if (!sttOk) return null;
    if (!stt.current) {
      const s = new SpeechToText();
      s.onText = (t) => setInterim(t);
      // The browser hears the wake word ~1 s late, so the pendant sends 1.5 s of its buffer first.
      s.onWake = () => {
        // The real pendant cannot hear "Hey Svaraa" while it listens or speaks (its mic is closed while the speaker
        // plays). Here the reply comes out of the laptop speakers and the browser hears it, so a reply that says
        // "Svaraa" would wake the pendant again: ignore detections then, and for a moment after.
        if (Date.now() < busyUntil.current || sim.snapshot().state.voice !== "idle") {
          setWakeIgnored(true);
          return;
        }
        setWakeIgnored(false);
        sim.wakeWord("browser speech recognition", WAKE_PREROLL_MS);
      };
      s.onHeard = (t) => setHeardAsleep(t);
      s.onError = (m) => setErr(m);
      stt.current = s;
    }
    stt.current.lang = lang;
    return stt.current;
  };

  const toggleMic = async (want: boolean) => {
    setErr(null);
    if (want) {
      try {
        const m = mic.current ?? new MicInput();
        m.onFrame = (pcm) => sim.micFrame(pcm);
        await m.start();
        mic.current = m;
        const s = ensureStt();
        sim.transcriber = s
          ? {
              begin: () => {
                setInterim("");
                s.beginUtterance();
              },
              end: () => s.endUtterance(),
            }
          : undefined;
        sim.setMicLive(true);
        setOn(true);
      } catch (e) {
        setErr(`Microphone not available: ${e instanceof Error ? e.message : String(e)}`);
      }
    } else {
      mic.current?.stop();
      stt.current?.stop();
      setWake(false);
      sim.transcriber = undefined;
      sim.setMicLive(false);
      setOn(false);
    }
  };

  const toggleWake = (want: boolean) => {
    const s = ensureStt();
    if (!s) return;
    s.setWake(want);
    setWake(want);
  };

  const st = snap.state;
  const u = snap.lastUtterance;
  if (st.voice !== "idle") busyUntil.current = Date.now() + WAKE_ECHO_GUARD_MS;
  const pct = Math.max(0, Math.min(100, ((level + 70) / 60) * 100));

  return (
    <div className={`pd-voice pd-mic ${st.mic.open ? "is-listening" : ""}`}>
      <div className="pd-row">
        <label className="pd-switch">
          <input type="checkbox" checked={on} disabled={!MicInput.supported()} onChange={(e) => void toggleMic(e.target.checked)} />
          🎙️ Use my microphone
        </label>
        <select aria-label="Speech language" value={lang} onChange={(e) => setLang(e.target.value)} disabled={!sttOk}>
          <option value="en-IN">English (India)</option>
          <option value="hi-IN">Hindi</option>
        </select>
      </div>
      {on ? (
        <>
          <div className="pd-meter" aria-label="Microphone level">
            <span style={{ width: `${pct}%` }} className={st.mic.open ? "is-open" : ""} />
          </div>
          <p className="muted small">
            {st.privacy
              ? "Privacy switch is on: the firmware discards every microphone frame."
              : st.mic.open
                ? `Pendant mic OPEN — ${st.mic.frames} frames (${(st.mic.frames * 0.02).toFixed(1)} s) captured. Pause for ~1 s to finish, or tap again.`
                : st.voice === "listening" || st.voice === "recording"
                  ? "Waiting for the pendant to finish speaking before it opens the mic…"
                  : wake && st.mic.hands_free.session
                    ? `Awake (hands-free): just speak, no wake word needed. Back to sleep after ${Math.ceil(st.mic.hands_free.ms_left / 1000)} s of quiet.`
                    : wake
                      ? `Sleeping: the pendant keeps only the last ${(st.mic.preroll_ms / 1000).toFixed(1)} s of audio and discards anything older. Nothing is sent until you say “Hey Svaraa”.`
                      : "Mic closed. Tap the gold dot (or turn on hands-free below) and speak."}
          </p>
          {interim || snap.phone.heard ? (
            <p className="pd-heard">
              <span className="pd-cap-src">Speech-to-text (browser, standing in for the backend)</span>“{interim || snap.phone.heard}”
            </p>
          ) : null}
          {!sttOk ? <p className="muted small">This browser has no speech recognition (use Chrome or Edge). Audio still flows; pick a phrase below to say what was meant.</p> : null}
        </>
      ) : (
        <p className="muted small">
          Off: tap the gold dot, then pick a phrase. On: your laptop mic feeds the pendant’s mic input at 16 kHz; the
          firmware encodes ADPCM and streams it on AUDIO_TX like the real pendant. Simulation runs at 1× while on.
        </p>
      )}
      <div className="pd-row">
        <button type="button" onClick={() => sim.wakeWord("button", on ? WAKE_PREROLL_MS : 0)} title="Simulates the on-device keyword detector firing">
          “Hey Svaraa” (detector fired)
        </button>
        <label className="pd-switch" title="The wake-word detector here is Chrome/Edge speech recognition, which sends audio to Google while it listens. The pendant itself sends nothing until the wake word.">
          <input type="checkbox" checked={wake} disabled={!on || !sttOk} onChange={(e) => toggleWake(e.target.checked)} />
          Hands-free: listen for “Hey Svaraa”
        </label>
      </div>
      {wake ? (
        <p className="muted small">
          Stand-in detector: your browser’s speech recognition (sends audio to Google while on). On the pendant this is
          an always-on keyword chip; the firmware logic after the detection — pre-roll, streaming, follow-ups, sleep — is
          the real core.
          <br />
          Detector heard:{" "}
          {heardAsleep ? (
            <>
              “{heardAsleep}”{" "}
              {!WAKE_RE.test(heardAsleep)
                ? "— not the wake word"
                : wakeIgnored
                  ? "— ignored: the pendant was listening or speaking (its own voice)"
                  : "✅ wake word"}
            </>
          ) : (
            "nothing yet (if this stays empty while you talk, Chrome isn't getting your voice: check the mic permission)"
          )}
        </p>
      ) : null}
      {u ? (
        <p className="muted small">
          Last request: {u.frames} frames · {kb(u.bytes)} over BLE · {(u.ms / 1000).toFixed(1)} s{" "}
          <button type="button" onClick={() => sim.playLastUtterance()}>▶ Play what the phone received</button>
        </p>
      ) : null}
      {err ? <p className="status-bad small">{err}</p> : null}
    </div>
  );
}

// ------------------------------------------------------------------ flash storage

export function FlashPanel({ sim, snap }: { sim: PendantSim; snap: SimSnapshot }) {
  const f = snap.state.flash;
  const items = f.items;
  const downloading = new Map(snap.phone.downloads.map((d) => [d.contentId, d]));
  const onFlash = (id: string) => items.some((i) => i.id === id && i.complete);
  const off = snap.state.power === "off";

  return (
    <section className="pd-panel pd-flash">
      <header className="pd-panel-head">
        <h3>Pendant flash · {snap.flashMb} MB</h3>
        <select aria-label="External flash size" value={snap.flashMb} onChange={(e) => sim.setFlash(Number(e.target.value))}>
          <option value={8}>8 MB (nRF5340 DK)</option>
          <option value={16}>16 MB (proposed pendant)</option>
          <option value={32}>32 MB</option>
        </select>
      </header>
      <p className="muted small">
        Internal 1 MB holds only the firmware. Everything below lives on the external QSPI chip. Changing the size
        restarts the pendant.
      </p>
      <ul className="pd-parts">
        {f.partitions.map((p) => (
          <li key={p.name}>
            <span className="pd-part-name">{PART_LABEL[p.name] ?? p.name}</span>
            <span className="pd-bar" aria-hidden="true">
              <span style={{ width: `${Math.min(100, (p.used / Math.max(1, p.size)) * 100)}%` }} />
            </span>
            <span className="mono small">{kb(p.used)} / {kb(p.size)}</span>
          </li>
        ))}
      </ul>
      <div>
        <p className="pd-label">On the pendant</p>
        <ul className="pd-notes">
          {items.map((i) => (
            <li key={i.id}>
              {i.kind === "track" ? "♪" : i.kind === "reminder_clip" ? "⏰" : "🎙️"} {i.title}{" "}
              <span className="muted small">
                · {kb(i.bytes)}
                {i.duration_ms ? ` · ${Math.round(i.duration_ms / 1000)} s` : ""}
                {!i.complete ? ` · copying ${Math.round((i.received / Math.max(1, i.bytes)) * 100)}%` : ""}
                {i.factory ? " · factory" : ""}
              </span>
              {i.kind === "track" && !i.factory && i.complete ? (
                <button type="button" className="pd-link" onClick={() => sim.deleteContent(i.id)} disabled={off || !snap.phone.inRange}>
                  delete
                </button>
              ) : null}
            </li>
          ))}
        </ul>
      </div>
      <div>
        <p className="pd-label">Phone’s bhajan catalogue (copy over BLE)</p>
        <ul className="pd-notes">
          {CATALOG.map((t) => {
            const d = downloading.get(t.track_id);
            return (
              <li key={t.track_id}>
                {t.title.replace(" (placeholder drone)", "")}{" "}
                <span className="muted small">· {t.minutes} min · {kb(trackBytes(t.minutes))}</span>
                {onFlash(t.track_id) ? (
                  <span className="muted small"> · on pendant</span>
                ) : d ? (
                  <span className="pd-bar pd-bar-inline" title={`${kb(d.offset)} of ${kb(d.size)}`}>
                    <span style={{ width: `${(d.offset / d.size) * 100}%` }} />
                  </span>
                ) : (
                  <button type="button" className="pd-link" onClick={() => sim.copyTrack(t.track_id)} disabled={off || !snap.phone.inRange}>
                    copy to pendant
                  </button>
                )}
              </li>
            );
          })}
        </ul>
        <p className="muted small">
          Copy speed assumed ≈35 KB/s (4 writes per 20 ms). Real phones manage roughly 20–100+ KB/s depending on
          model and connection settings: measure on the DK. Bhajan bytes are filler of the right size; the SHA-256
          check is real.
        </p>
      </div>
    </section>
  );
}

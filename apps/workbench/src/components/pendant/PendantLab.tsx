import { useEffect, useMemo, useRef, useState } from "react";
import { FACE_ANIM } from "../../pendant/core";
import { SCENARIOS, type Scenario } from "../../pendant/scenarios";
import {
  PHRASES,
  PendantSim,
  type SimSnapshot,
  type TimelineItem,
} from "../../pendant/sim";
import { TRACES } from "../../pendant/traces";
import { FlashPanel, PhoneLinkPanel, VoicePanel } from "./PendantPanels";

const fmtTime = (ms: number) => {
  const s = Math.floor(ms / 1000);
  return `${String(Math.floor(s / 60)).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}.${String(Math.floor((ms % 1000) / 100))}`;
};

const PHASE_LABEL: Record<string, string> = {
  ready: "Ready",
  prealert: "Fall check",
  pending: "SOS sent",
  server_accepted: "SOS received by server",
  human_ack: "Family acknowledged",
  resolved: "Resolved",
};

// ------------------------------------------------------------------ pendant face

function PendantFace({ sim, snap }: { sim: PendantSim; snap: SimSnapshot }) {
  const s = snap.state;
  const anim = FACE_ANIM[s.face.anim] ?? "solid";
  const [down, setDown] = useState(false);
  const shakeKey = snap.haptic.seq;

  const press = (d: boolean) => {
    if (d === down) return;
    setDown(d);
    sim.button(d);
  };

  // LED positions: px0 at the top; px1–px4 along the lower arc.
  const leds = [
    { x: 100, y: 38 },
    { x: 52, y: 128 },
    { x: 78, y: 152 },
    { x: 122, y: 152 },
    { x: 148, y: 128 },
  ];
  const hp = s.hold_progress;
  const circ = 2 * Math.PI * 30;

  return (
    <div className="pd-face-wrap">
      <div key={shakeKey} className={`pd-face ${snap.haptic.pattern ? `pd-haptic-${snap.haptic.pattern}` : ""}`}>
        <svg viewBox="0 0 200 200" className="pd-svg" aria-label="Pendant">
          <defs>
            <radialGradient id="pd-body" cx="50%" cy="40%" r="65%">
              <stop offset="0%" stopColor="#3a3330" />
              <stop offset="100%" stopColor="#1c1817" />
            </radialGradient>
            <radialGradient id="pd-gold" cx="40%" cy="35%" r="70%">
              <stop offset="0%" stopColor="#ffe9a8" />
              <stop offset="60%" stopColor="#d4a72c" />
              <stop offset="100%" stopColor="#8a6510" />
            </radialGradient>
          </defs>
          <circle cx="100" cy="100" r="92" fill="url(#pd-body)" stroke="#c9a24a" strokeWidth="4" />
          {leds.map((p, i) => {
            const [r, g, b] = s.face.px[i];
            const on = r + g + b > 0;
            return (
              <g key={i} className={on ? `pd-led pd-led-${anim}` : "pd-led"}>
                {on ? <circle cx={p.x} cy={p.y} r="14" fill={`rgb(${r},${g},${b})`} opacity="0.35" className="pd-glow" /> : null}
                <circle cx={p.x} cy={p.y} r="7" fill={on ? `rgb(${r},${g},${b})` : "#2d2826"} stroke="#000" strokeOpacity="0.4" />
              </g>
            );
          })}
          <circle cx="100" cy="98" r="30" fill="none" stroke="#5a4b3a" strokeWidth="4" />
          {hp > 0 ? (
            <circle
              cx="100"
              cy="98"
              r="30"
              fill="none"
              stroke="#ff3b30"
              strokeWidth="4"
              strokeDasharray={`${hp * circ} ${circ}`}
              transform="rotate(-90 100 98)"
            />
          ) : null}
          <circle
            cx="100"
            cy="98"
            r={down ? 23 : 25}
            fill="url(#pd-gold)"
            className="pd-button"
            role="button"
            tabIndex={0}
            aria-label="Gold SOS button: tap to talk, double-tap for bhajan, hold 4 seconds for SOS"
            onPointerDown={(e) => {
              (e.target as Element).setPointerCapture?.(e.pointerId);
              press(true);
            }}
            onPointerUp={() => press(false)}
            onPointerCancel={() => press(false)}
            onKeyDown={(e) => {
              if ((e.key === " " || e.key === "Enter") && !e.repeat) {
                e.preventDefault();
                press(true);
              }
            }}
            onKeyUp={(e) => {
              if (e.key === " " || e.key === "Enter") press(false);
            }}
          />
        </svg>
        {s.buzzer ? <span className="pd-buzz" aria-label="Alarm buzzer sounding">🔔</span> : null}
      </div>
      <p className="pd-caption" aria-live="polite">
        {s.power === "off" ? (
          <span className="muted">Switched off. Only the charger turns it on (tick “Charging”).</span>
        ) : snap.caption.text ? (
          <>
            <span className="pd-cap-src">{snap.caption.source === "phone" ? "Reply (from phone) on pendant speaker" : "Pendant says"}</span>
            “{snap.caption.text}”
          </>
        ) : s.playing ? (
          <>
            <span className="pd-cap-src">Playing from pendant flash</span>♪ {s.playing.title}
            {s.playing.paused ? " (paused)" : ""}
          </>
        ) : (
          <span className="muted">Tap = talk · double-tap = bhajan · hold 4 s = SOS</span>
        )}
      </p>
      <div className="pd-chips">
        <span className={`pd-chip pd-chip-${s.phase}`}>{PHASE_LABEL[s.phase]}{s.mode === "drill" && s.phase !== "ready" ? " (drill)" : ""}</span>
        {s.countdown_ms !== undefined ? <span className="pd-chip pd-chip-prealert">SOS in {Math.ceil(s.countdown_ms / 1000)} s</span> : null}
        {s.power !== "active" ? <span className={`pd-chip pd-chip-power-${s.power}`}>Power: {s.power.replace("_", " ")}</span> : null}
        <span className="pd-chip">Mic: {s.privacy ? "off (switch)" : s.mic.open ? "open" : s.voice}</span>
        <span className="pd-chip">Battery {s.battery === null ? "?" : Math.round(s.battery)}%{s.charging ? " ⚡" : ""}</span>
        <span className="pd-chip">{s.link.ready ? `BLE linked · MTU ${s.link.mtu}` : "No phone"}</span>
        <span className="pd-chip">Outbox {s.outbox.length}</span>
        {snap.haptic.pattern ? <span className="pd-chip pd-chip-haptic" key={shakeKey}>buzz: {snap.haptic.pattern}</span> : null}
      </div>
    </div>
  );
}

// ------------------------------------------------------------------ timeline

function Timeline({ items }: { items: TimelineItem[] }) {
  const [filter, setFilter] = useState<"all" | "ble" | "backend">("all");
  const [open, setOpen] = useState<number | null>(null);
  const shown = useMemo(() => {
    const f = items.filter((i) =>
      filter === "all" ? true : filter === "ble" ? Boolean(i.dir) : i.who === "backend" || i.who === "family" || (i.who === "phone" && !!i.json && !i.dir),
    );
    return f.slice(-200).reverse();
  }, [items, filter]);

  return (
    <section className="pd-panel pd-timeline">
      <header className="pd-panel-head">
        <h3>What is happening inside</h3>
        <div className="pd-seg" role="group" aria-label="Timeline filter">
          {(["all", "ble", "backend"] as const).map((f) => (
            <button key={f} type="button" aria-pressed={filter === f} onClick={() => setFilter(f)}>
              {f === "all" ? "Everything" : f === "ble" ? "BLE packets" : "Backend"}
            </button>
          ))}
        </div>
      </header>
      <ol className="pd-tl">
        {shown.map((i) => (
          <li key={i.id} className={`pd-tl-item pd-who-${i.who}`}>
            <button type="button" className="pd-tl-row" onClick={() => setOpen(open === i.id ? null : i.id)} disabled={!i.json && !i.detail}>
              <span className="mono pd-tl-t">{fmtTime(i.t)}</span>
              <span className="pd-tl-who">
                {i.dir === "up" ? "pendant → phone" : i.dir === "down" ? "phone → pendant" : i.who}
              </span>
              {i.channel ? <span className="pd-tl-ch mono">{i.channel}</span> : null}
              <span className="pd-tl-title">{i.title}</span>
              {i.bytes !== undefined ? <span className="pd-tl-bytes mono">{i.bytes} B</span> : null}
            </button>
            {open === i.id ? (
              <div className="pd-tl-detail">
                {i.detail ? <p>{i.detail}</p> : null}
                {i.json ? <pre className="mono">{JSON.stringify(i.json, null, 2)}</pre> : null}
              </div>
            ) : null}
          </li>
        ))}
      </ol>
    </section>
  );
}

// ------------------------------------------------------------------ main

export function PendantLab() {
  const [sim, setSim] = useState<PendantSim | null>(null);
  const [snap, setSnap] = useState<SimSnapshot | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [running, setRunning] = useState<string | null>(null);
  const [muted, setMuted] = useState(false);
  const runToken = useRef(0);

  useEffect(() => {
    let alive = true;
    let s: PendantSim | null = null;
    let timer = 0;
    PendantSim.create()
      .then((created) => {
        if (!alive) return;
        s = created;
        s.start();
        setSim(s);
        setSnap(s.snapshot());
        timer = window.setInterval(() => setSnap(s!.snapshot()), 100);
      })
      .catch((e: unknown) => setError(e instanceof Error ? e.message : String(e)));
    return () => {
      alive = false;
      window.clearInterval(timer);
      s?.stop();
    };
  }, []);

  if (error) return <p className="status-bad">Could not start the pendant core: {error}</p>;
  if (!sim || !snap) return <p className="muted">Loading the pendant firmware (WebAssembly)…</p>;

  const s = snap.state;
  const runScenario = async (sc: Scenario) => {
    const token = ++runToken.current;
    sim.flashMb = sc.flashMb ?? 16;
    sim.reset();
    sim.autoAck = false;
    setRunning(sc.id);
    sim.narrate(`${sc.pillar}: ${sc.title}`);
    try {
      await sc.run(sim, () => runToken.current === token);
    } finally {
      if (runToken.current === token) {
        setRunning(null);
        sim.narrate(`Finished: ${sc.title}. Try it yourself with the controls, or run another scenario.`);
      }
    }
  };
  const stopScenario = () => {
    runToken.current++;
    setRunning(null);
    sim.reset();
  };

  const openIncident = sim.openIncident();
  const realPhone = snap.phone.mode === "ble";
  const pillars = Array.from(new Set(SCENARIOS.map((x) => x.pillar)));

  return (
    <div className="pd">
      <header className="integ-hero">
        <p className="integ-kicker">nRF5340 pendant · firmware core in WebAssembly · BLE protocol v2</p>
        <h2 className="integ-title">Pendant simulator</h2>
        <p className="integ-lead">
          The pendant below runs the real firmware logic (C++ compiled to WebAssembly): SOS, fall checks,
          reminders, bhajans, press-to-talk and the offline queue. A virtual phone talks to it with the same
          BLE bytes your app will use, and a mock family app shows what guardians see.
        </p>
      </header>
      <p className="integ-callout" role="note">
        Simulated: motion traces are synthetic; speech-to-text is your browser’s (standing in for the backend);
        bhajan bytes are filler of the right size; signatures are a SIM marker and the backend is a mock. Real:
        the firmware logic, the microphone frames it encodes, the flash bookkeeping and every BLE byte. Nothing
        here proves sensor accuracy, battery life, audio quality or radio range.
      </p>

      {snap.narration ? <p className="pd-narration">▶ {snap.narration}</p> : null}

      <div className="pd-grid">
        <section className="pd-panel pd-device">
          <header className="pd-panel-head">
            <h3>Pendant · {s.fw}</h3>
            <span className="mono muted small">sim time {fmtTime(snap.now)}</span>
          </header>
          <PendantFace sim={sim} snap={snap} />

          <div className="pd-controls">
            <label className="pd-switch">
              <input type="checkbox" checked={s.privacy} onChange={(e) => sim.privacy(e.target.checked)} />
              Privacy switch (mic off)
            </label>
            <div>
              <p className="pd-label">Motion (accelerometer + barometer)</p>
              <div className="pd-btns">
                {Object.values(TRACES).map((t) => (
                  <button key={t.id} type="button" title={t.note} onClick={() => sim.playMotion(t.id as keyof typeof TRACES)}>
                    {t.label}
                  </button>
                ))}
                <button type="button" onClick={() => sim.standUp()}>Stand up</button>
              </div>
              {snap.motion ? <p className="muted small">Playing: {snap.motion.label} · detector: {s.fall_detector}</p> : <p className="muted small">Detector: {s.fall_detector}</p>}
            </div>
            <div className="pd-row">
              <label className="pd-range">
                Battery {Math.round(s.battery ?? 0)}%
                <input type="range" min={0} max={100} value={Math.round(s.battery ?? 0)} onChange={(e) => sim.setBattery(Number(e.target.value))} />
              </label>
              <label className="pd-switch">
                <input type="checkbox" checked={s.charging} onChange={(e) => sim.setBattery(s.battery ?? 50, e.target.checked)} />
                Charging
              </label>
            </div>
          </div>
        </section>

        <section className="pd-panel pd-phone">
          <header className="pd-panel-head">
            <h3>{realPhone ? "Phone: your real app over Bluetooth" : "Phone + family app (virtual)"}</h3>
            {realPhone ? null : (
              <label className="pd-switch">
                <input type="checkbox" checked={snap.phone.inRange} onChange={(e) => sim.setInRange(e.target.checked)} />
                Phone in range
              </label>
            )}
          </header>

          <PhoneLinkPanel sim={sim} snap={snap} />
          <VoicePanel sim={sim} snap={snap} />
          {realPhone ? (
            <p className="muted small">
              The real app now handles speech, reminders, SOS acknowledgements and content. The phrase buttons,
              family actions and mock backend come back when you switch to the virtual phone.
            </p>
          ) : (
          <>
          <div className={`pd-voice ${snap.phone.listening ? "is-listening" : ""}`}>
            <p className="pd-label">
              {snap.phone.listening ? "🎙️ Listening — what does Amma say? (speak, or pick a phrase)" : "Or simulate speech: tap the gold dot, then pick a phrase"}
            </p>
            <div className="pd-btns">
              {PHRASES.map((p) => (
                <button key={p.id} type="button" disabled={!snap.phone.listening} onClick={() => sim.speak(p.id)} title={p.pillar}>
                  {p.text}
                </button>
              ))}
            </div>
          </div>

          <div className="pd-family-actions">
            <button type="button" onClick={() => sim.addReminder("Time for your BP medicine, one Amlodipine tablet.", 10_000)}>
              + Reminder in 10 s
            </button>
            <button type="button" onClick={() => sim.startDrill()}>Start drill</button>
            <button type="button" onClick={() => sim.findPendant()}>Find pendant</button>
            {openIncident ? (
              <>
                <button type="button" className="pd-danger" onClick={() => sim.ack(openIncident)}>I’m on it (ACK)</button>
                <button type="button" onClick={() => sim.resolve(openIncident)}>Resolve</button>
              </>
            ) : null}
            <button type="button" onClick={() => sim.fastForward(5 * 60_000)}>Skip 5 min</button>
            <button type="button" onClick={() => sim.switchOff()} disabled={s.power !== "active" && s.power !== "resting"} title="Storage/shipping mode. Signed by the backend; refused during an SOS.">
              Switch pendant off
            </button>
          </div>
          </>
          )}

          <ol className="pd-cards">
            {snap.family.slice(0, 12).map((c) => (
              <li key={c.id} className={`pd-card pd-card-${c.tone}`}>
                <strong>{c.title}</strong>
                {c.body ? <span>{c.body}</span> : null}
                {c.audioId !== undefined ? (
                  <button type="button" className="pd-link" onClick={() => sim.playAudio(c.audioId!)}>▶ Play the recording</button>
                ) : null}
                <span className="mono muted small">{fmtTime(c.t)}</span>
              </li>
            ))}
            {!snap.family.length ? <li className="muted small">Family notifications appear here.</li> : null}
          </ol>

          {snap.notes.length ? (
            <div>
              <p className="pd-label">Repository (notes waiting for review)</p>
              <ul className="pd-notes">
                {snap.notes.map((n) => (
                  <li key={n.id}>
                    {n.text} <span className="muted small">· {n.status.replace("_", " ")}</span>
                    {n.audioId !== undefined ? (
                      <button type="button" className="pd-link" onClick={() => sim.playAudio(n.audioId!)}>▶ play</button>
                    ) : null}
                  </li>
                ))}
              </ul>
            </div>
          ) : null}

          {s.reminders.length ? (
            <div>
              <p className="pd-label">Reminders stored on the pendant (next 48 h)</p>
              <ul className="pd-notes">
                {s.reminders.map((r) => (
                  <li key={`${r.reminder_id}-${r.due_at}`}>
                    {r.text} <span className="muted small">· {new Date(r.next_at).toLocaleTimeString("en-IN")} · {r.state}{r.attempts ? ` · try ${r.attempts}` : ""}{r.clip ? " · voice clip on flash" : " · no clip yet (generic prompt)"}</span>
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
        </section>

        <section className="pd-panel pd-scen">
          <header className="pd-panel-head">
            <h3>Scenarios · the 7 Svaraas</h3>
            <div className="pd-row">
              <button type="button" onClick={() => { setMuted(!muted); sim.audio.setMuted(!muted); }}>
                {muted ? "🔇 Sound off" : "🔊 Sound on"}
              </button>
              <select
                aria-label="Simulation speed"
                value={snap.speed}
                disabled={snap.phone.micLive || realPhone}
                title={snap.phone.micLive || realPhone ? "Real time while the microphone or a real phone is connected" : undefined}
                onChange={(e) => { sim.speed = Number(e.target.value); }}
              >
                {[1, 2, 5].map((x) => <option key={x} value={x}>{x}× speed</option>)}
              </select>
              <button type="button" onClick={() => (running ? stopScenario() : sim.reset())}>{running ? "Stop" : "Reset"}</button>
            </div>
          </header>
          {pillars.map((p) => (
            <div key={p} className="pd-scen-group">
              <p className="pd-label">{p}</p>
              {SCENARIOS.filter((x) => x.pillar === p).map((sc) => (
                <button
                  key={sc.id}
                  type="button"
                  className={`pd-scen-btn ${running === sc.id ? "is-running" : ""}`}
                  disabled={realPhone || (!!running && running !== sc.id)}
                  title={realPhone ? "Scenarios drive the virtual phone; switch back to it to run them" : undefined}
                  onClick={() => void runScenario(sc)}
                >
                  <strong>{sc.title}</strong>
                  <span>{sc.summary}</span>
                </button>
              ))}
            </div>
          ))}
        </section>

        <FlashPanel sim={sim} snap={snap} />

        <Timeline items={snap.timeline} />
      </div>
    </div>
  );
}

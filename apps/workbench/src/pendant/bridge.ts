/**
 * WebSocket client for the BLE bridge (services/ble_bridge/bridge.py). The bridge is the radio: it advertises the
 * pendant's GATT service on this computer's Bluetooth and relays bytes unchanged. Message format is documented
 * at the top of bridge.py (protocol 1).
 */
export const BRIDGE_PROTOCOL = 1;
export const DEFAULT_BRIDGE_URL = 'ws://127.0.0.1:8765';

export type BridgeState = 'connecting' | 'open' | 'closed';
/** speaker: "a2dp" = this computer becomes the phone's Bluetooth speaker in speaker mode (Windows); "none" = it can't. */
export type BridgeInfo = { name: string; platform: string; pair: boolean; protocol: number; speaker: 'a2dp' | 'none' };
/** The bridge's answer to a speaker change (WB-046). */
export type SpeakerResult = { on: boolean; state: 'open' | 'closed' | 'unsupported' | 'error'; detail: string };

/** Waits between reconnect attempts after the bridge connection drops (it reconnects until close() is called). */
export const RECONNECT_MS = [500, 1000, 2000, 5000];

/** The subset of the browser WebSocket the client needs (tests pass a fake). */
export type SocketLike = {
  send(data: string): void;
  close(): void;
  onopen: ((ev: unknown) => void) | null;
  onclose: ((ev: unknown) => void) | null;
  onerror: ((ev: unknown) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
};

const toB64 = (b: Uint8Array) => {
  let s = '';
  for (let i = 0; i < b.length; i++) s += String.fromCharCode(b[i]);
  return btoa(s);
};
const fromB64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

export class BleBridgeClient {
  state: BridgeState = 'connecting';
  info: BridgeInfo | null = null;
  radioOn = false;
  error = '';
  /** The phone wrote a characteristic (1..7). */
  onWrite?: (ch: number, data: Uint8Array) => void;
  onChange?: () => void;
  /** The bridge opened or closed this computer as the phone's speaker, or could not. */
  onSpeaker?: (r: SpeakerResult) => void;
  private ws: SocketLike | null = null;
  private closedByUs = false;
  /** Reconnect attempts since the connection was last open. */
  attempts = 0;
  private retry?: ReturnType<typeof setTimeout>;

  constructor(
    readonly url = DEFAULT_BRIDGE_URL,
    private makeSocket: (url: string) => SocketLike = (u) => new WebSocket(u) as unknown as SocketLike,
  ) {}

  connect() {
    this.closedByUs = false;
    this.state = 'connecting';
    this.error = '';
    let ws: SocketLike;
    try {
      ws = this.makeSocket(this.url);
    } catch (e) {
      this.fail(e instanceof Error ? e.message : String(e));
      return;
    }
    this.ws = ws;
    ws.onopen = () => {
      this.state = 'open';
      this.attempts = 0;
      this.error = '';
      this.onChange?.();
    };
    ws.onerror = () => {
      this.error = `No bridge at ${this.url}. Start it: python services/ble_bridge/bridge.py`;
    };
    ws.onclose = () => {
      if (this.ws !== ws) return;
      this.ws = null;
      this.state = 'closed';
      this.radioOn = false;
      if (!this.closedByUs && !this.error) this.error = 'The bridge closed the connection.';
      this.onChange?.();
      // Not closed on purpose (bridge restarted, laptop slept, page throttled): try again. If the phone stayed
      // connected meanwhile, the bridge hands its link back as soon as this page reconnects.
      if (!this.closedByUs) this.scheduleReconnect();
    };
    ws.onmessage = (ev) => {
      if (typeof ev.data !== 'string') return;
      this.onMessage(ev.data);
    };
    this.onChange?.();
  }

  /** Pendant → phone: a notification (EVENT: indication) on characteristic `ch`. */
  notify(ch: number, data: Uint8Array) {
    this.sendJson({ type: 'notify', ch, data: toB64(data) });
  }

  /** Pendant switched off / back on: the bridge stops / restarts advertising (the phone sees a disconnect). */
  radio(on: boolean) {
    this.sendJson({ type: 'radio', on });
  }

  /** Speaker mode changed in the pendant core: the bridge makes this computer the phone's speaker, or stops. */
  speaker(on: boolean, reason: string) {
    this.sendJson({ type: 'speaker', on, reason });
  }

  private scheduleReconnect() {
    clearTimeout(this.retry);
    const wait = RECONNECT_MS[Math.min(this.attempts, RECONNECT_MS.length - 1)];
    this.attempts++;
    this.retry = setTimeout(() => {
      if (!this.closedByUs && this.state === 'closed') this.connect();
    }, wait);
  }

  close() {
    clearTimeout(this.retry);
    this.closedByUs = true;
    const ws = this.ws;
    this.ws = null;
    this.state = 'closed';
    this.radioOn = false;
    ws?.close();
    this.onChange?.();
  }

  private sendJson(msg: unknown) {
    if (this.state !== 'open' || !this.ws) return;
    this.ws.send(JSON.stringify(msg));
  }

  private onMessage(text: string) {
    let msg: { type?: string; ch?: number; data?: string; on?: boolean; error?: string; state?: string; detail?: string } &
      Omit<Partial<BridgeInfo>, 'speaker'> & { speaker?: string };
    try {
      msg = JSON.parse(text);
    } catch {
      return;
    }
    if (msg.type === 'bridge') {
      this.info = {
        name: String(msg.name), platform: String(msg.platform), pair: !!msg.pair, protocol: Number(msg.protocol),
        speaker: msg.speaker === 'a2dp' ? 'a2dp' : 'none', // an older bridge does not say: it has no speaker
      };
      if (this.info.protocol !== BRIDGE_PROTOCOL) this.error = `Bridge speaks protocol ${this.info.protocol}; this page expects ${BRIDGE_PROTOCOL}. Update one of them.`;
      this.onChange?.();
    } else if (msg.type === 'radio') {
      this.radioOn = !!msg.on;
      if (msg.error) this.error = `Bridge could not restart advertising: ${msg.error}`;
      this.onChange?.();
    } else if (msg.type === 'write' && typeof msg.ch === 'number' && typeof msg.data === 'string') {
      this.onWrite?.(msg.ch, fromB64(msg.data));
    } else if (msg.type === 'speaker' && typeof msg.on === 'boolean') {
      const state = (['open', 'closed', 'unsupported', 'error'] as const).find((s) => s === msg.state) ?? 'error';
      this.onSpeaker?.({ on: msg.on, state, detail: String(msg.detail ?? '') });
    }
  }

  private fail(error: string) {
    this.error = error;
    this.state = 'closed';
    this.onChange?.();
    if (!this.closedByUs) this.scheduleReconnect();
  }
}

/**
 * Laptop microphone -> 16 kHz mono 20 ms PCM frames for the pendant firmware's microphone input.
 * Echo cancellation and noise suppression are on (the browser's), standing in for the pendant's own
 * half-duplex design (the firmware keeps the mic closed while its speaker talks).
 */
export const MIC_RATE = 16000;
export const MIC_FRAME = 320;

type AnyWindow = typeof globalThis & { webkitAudioContext?: typeof AudioContext };

export class MicInput {
  onFrame?: (pcm: Int16Array) => void;
  levelDb = -90;
  private ctx?: AudioContext;
  private stream?: MediaStream;
  private node?: ScriptProcessorNode;
  private src?: MediaStreamAudioSourceNode;
  private frame = new Int16Array(MIC_FRAME);
  private fill = 0;
  private sum = 0;
  private n = 0;
  private t = 0;

  static supported(): boolean {
    return typeof navigator !== 'undefined' && !!navigator.mediaDevices?.getUserMedia;
  }

  get active() {
    return !!this.stream;
  }

  async start(): Promise<void> {
    if (this.stream) return;
    this.stream = await navigator.mediaDevices.getUserMedia({
      audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
    });
    const Ctx = window.AudioContext ?? (window as AnyWindow).webkitAudioContext!;
    this.ctx = new Ctx();
    this.src = this.ctx.createMediaStreamSource(this.stream);
    // ScriptProcessor is deprecated but runs everywhere without a separate worklet file.
    this.node = this.ctx.createScriptProcessor(2048, 1, 1);
    const ratio = this.ctx.sampleRate / MIC_RATE;
    this.node.onaudioprocess = (e) => {
      const input = e.inputBuffer.getChannelData(0);
      // Box-filter downsample to 16 kHz (averages the input samples of each output sample).
      for (let i = 0; i < input.length; i++) {
        this.sum += input[i];
        this.n++;
        this.t += 1;
        if (this.t >= ratio) {
          this.t -= ratio;
          const v = Math.max(-1, Math.min(1, this.sum / this.n));
          this.sum = 0;
          this.n = 0;
          this.frame[this.fill++] = Math.round(v * 32767);
          if (this.fill === MIC_FRAME) {
            let e2 = 0;
            for (let k = 0; k < MIC_FRAME; k++) e2 += this.frame[k] * this.frame[k];
            this.levelDb = e2 > 0 ? 10 * Math.log10(e2 / MIC_FRAME / (32768 * 32768)) : -90;
            this.onFrame?.(this.frame.slice());
            this.fill = 0;
          }
        }
      }
      e.outputBuffer.getChannelData(0).fill(0);  // silent: the node only needs a destination to run
    };
    this.src.connect(this.node);
    this.node.connect(this.ctx.destination);
  }

  stop() {
    this.node?.disconnect();
    this.src?.disconnect();
    this.stream?.getTracks().forEach((t) => t.stop());
    void this.ctx?.close();
    this.node = undefined;
    this.src = undefined;
    this.stream = undefined;
    this.ctx = undefined;
    this.fill = 0;
    this.levelDb = -90;
  }
}

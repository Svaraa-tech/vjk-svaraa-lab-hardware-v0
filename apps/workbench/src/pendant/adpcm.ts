/**
 * IMA ADPCM decoder: phone side of AUDIO_TX and voice-note uploads. Same code and frame layout as the app
 * (svaraa_pendant_voice services/audio/adpcm.ts) and the firmware (firmware/pendant/adpcm.hpp):
 *   [int16 LE predictor][u8 step index][u8 0][4-bit codes, low nibble first] — each frame decodes on its own.
 */
const STEPS = [
  7, 8, 9, 10, 11, 12, 13, 14, 16, 17, 19, 21, 23, 25, 28, 31, 34, 37, 41, 45, 50, 55, 60, 66, 73, 80, 88, 97,
  107, 118, 130, 143, 157, 173, 190, 209, 230, 253, 279, 307, 337, 371, 408, 449, 494, 544, 598, 658, 724,
  796, 876, 963, 1060, 1166, 1282, 1411, 1552, 1707, 1878, 2066, 2272, 2499, 2749, 3024, 3327, 3660, 4026,
  4428, 4871, 5358, 5894, 6484, 7132, 7845, 8630, 9493, 10442, 11487, 12635, 13899, 15289, 16818, 18500,
  20350, 22385, 24623, 27086, 29794, 32767,
];
const INDEX_STEP = [-1, -1, -1, -1, 2, 4, 6, 8];
export const ADPCM_FRAME_BYTES = 164;

const clamp = (v: number, lo: number, hi: number) => (v < lo ? lo : v > hi ? hi : v);

export function decodeAdpcmFrame(frame: Uint8Array): Int16Array {
  if (frame.length < 4) throw new Error('adpcm frame too short');
  const raw = frame[0] | (frame[1] << 8);
  let predictor = raw >= 0x8000 ? raw - 0x10000 : raw;
  let index = clamp(frame[2], 0, 88);
  const out = new Int16Array((frame.length - 4) * 2);
  const step = (code: number) => {
    const s = STEPS[index];
    let diff = s >> 3;
    if (code & 4) diff += s;
    if (code & 2) diff += s >> 1;
    if (code & 1) diff += s >> 2;
    predictor = clamp(predictor + (code & 8 ? -diff : diff), -32768, 32767);
    index = clamp(index + INDEX_STEP[code & 7], 0, 88);
    return predictor;
  };
  for (let i = 4, o = 0; i < frame.length; i++) {
    out[o++] = step(frame[i] & 0x0f);
    out[o++] = step(frame[i] >> 4);
  }
  return out;
}

/** Concatenated frames (a voice note) -> PCM. */
export function decodeAdpcmStream(bytes: Uint8Array, frameBytes = ADPCM_FRAME_BYTES): Int16Array {
  const frames = Math.floor(bytes.length / frameBytes);
  const out = new Int16Array(frames * (frameBytes - 4) * 2);
  for (let f = 0; f < frames; f++) out.set(decodeAdpcmFrame(bytes.subarray(f * frameBytes, (f + 1) * frameBytes)), f * (frameBytes - 4) * 2);
  return out;
}

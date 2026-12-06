#pragma once
// IMA ADPCM, 4 bits per sample (4:1). Byte-identical to the app (services/audio/adpcm.ts) and the
// Python simulator (simulator/codecs.py, "adpcm"):
//   frame = [int16 LE predictor][u8 step index][u8 0][codes, low nibble = earlier sample]
// The header is the coder state before the frame, so each frame decodes on its own.
// 20 ms at 16 kHz = 320 samples = 164 bytes; with the 2-byte AUDIO_TX sequence number, 166 bytes.
#include <cstddef>
#include <cstdint>
#include <vector>

namespace svaraa::audio {

constexpr int kSampleRate = 16000;
constexpr int kFrameMs = 20;
constexpr size_t kFrameSamples = kSampleRate * kFrameMs / 1000;  // 320
constexpr size_t kAdpcmHeader = 4;
constexpr size_t kAdpcmFrameBytes = kAdpcmHeader + kFrameSamples / 2;  // 164

namespace detail {
constexpr int16_t kSteps[89] = {
    7,     8,     9,     10,    11,    12,    13,    14,    16,    17,    19,    21,    23,    25,    28,
    31,    34,    37,    41,    45,    50,    55,    60,    66,    73,    80,    88,    97,    107,   118,
    130,   143,   157,   173,   190,   209,   230,   253,   279,   307,   337,   371,   408,   449,   494,
    544,   598,   658,   724,   796,   876,   963,   1060,  1166,  1282,  1411,  1552,  1707,  1878,  2066,
    2272,  2499,  2749,  3024,  3327,  3660,  4026,  4428,  4871,  5358,  5894,  6484,  7132,  7845,  8630,
    9493,  10442, 11487, 12635, 13899, 15289, 16818, 18500, 20350, 22385, 24623, 27086, 29794, 32767};
constexpr int8_t kIndex[8] = {-1, -1, -1, -1, 2, 4, 6, 8};

struct State { int32_t predictor = 0; int32_t index = 0; };

inline int32_t step(State& s, uint8_t code) {
  const int32_t st = kSteps[s.index];
  int32_t diff = st >> 3;
  if (code & 4) diff += st;
  if (code & 2) diff += st >> 1;
  if (code & 1) diff += st >> 2;
  s.predictor += (code & 8) ? -diff : diff;
  if (s.predictor > 32767) s.predictor = 32767;
  if (s.predictor < -32768) s.predictor = -32768;
  s.index += kIndex[code & 7];
  if (s.index < 0) s.index = 0;
  if (s.index > 88) s.index = 88;
  return s.predictor;
}
}  // namespace detail

class AdpcmEncoder {
 public:
  void reset() { s_ = {}; }

  /** Encodes `n` samples (an odd last sample is dropped) into one self-contained frame. */
  std::vector<uint8_t> encode(const int16_t* pcm, size_t n) {
    n &= ~static_cast<size_t>(1);
    std::vector<uint8_t> out(kAdpcmHeader + n / 2, 0);
    const uint16_t p = static_cast<uint16_t>(static_cast<int16_t>(s_.predictor));
    out[0] = static_cast<uint8_t>(p & 0xff);
    out[1] = static_cast<uint8_t>(p >> 8);
    out[2] = static_cast<uint8_t>(s_.index);
    for (size_t i = 0; i < n; ++i) {
      const int32_t st = detail::kSteps[s_.index];
      int32_t diff = pcm[i] - s_.predictor;
      uint8_t code = 0;
      if (diff < 0) { code = 8; diff = -diff; }
      if (diff >= st) { code |= 4; diff -= st; }
      if (diff >= (st >> 1)) { code |= 2; diff -= st >> 1; }
      if (diff >= (st >> 2)) code |= 1;
      detail::step(s_, code);
      out[kAdpcmHeader + (i >> 1)] |= static_cast<uint8_t>((i & 1) ? (code << 4) : code);
    }
    return out;
  }

 private:
  detail::State s_;
};

inline std::vector<int16_t> adpcm_decode(const uint8_t* f, size_t n) {
  std::vector<int16_t> out;
  if (n < kAdpcmHeader) return out;
  detail::State s;
  s.predictor = static_cast<int16_t>(static_cast<uint16_t>(f[0] | (f[1] << 8)));
  s.index = f[2] > 88 ? 88 : f[2];
  for (size_t i = kAdpcmHeader; i < n; ++i) {
    out.push_back(static_cast<int16_t>(detail::step(s, f[i] & 0x0f)));
    out.push_back(static_cast<int16_t>(detail::step(s, f[i] >> 4)));
  }
  return out;
}

/**
 * End-of-speech detector for press-to-talk and reminder answers (energy based, adaptive noise floor).
 * The pendant ends an utterance after `kTrailingSilenceMs` of quiet following speech, or gives up
 * when nobody speaks within `kNoSpeechMs`. Tuned for a desk microphone; must be re-tuned on the real
 * MEMS mic + enclosure.
 */
class VoiceActivity {
 public:
  static constexpr uint32_t kTrailingSilenceMs = 1200;
  static constexpr uint32_t kNoSpeechMs = 5000;
  static constexpr uint32_t kMinSpeechMs = 200;

  enum class Result : uint8_t { Continue, Ended, NothingHeard };

  void reset() { floor_ = 0; speech_ms_ = silence_ms_ = elapsed_ms_ = 0; level_ = 0; voiced_ = false; }

  Result frame(const int16_t* pcm, size_t n) {
    double sum = 0;
    for (size_t i = 0; i < n; ++i) sum += static_cast<double>(pcm[i]) * pcm[i];
    const float rms = n ? static_cast<float>(sum / static_cast<double>(n)) : 0.f;
    level_ = rms;
    // Noise floor: tracks quiet frames quickly, loud frames very slowly.
    if (floor_ == 0) floor_ = rms;
    floor_ = rms < floor_ ? floor_ * 0.8f + rms * 0.2f : floor_ * 0.995f + rms * 0.005f;
    const float threshold = floor_ * 6.f > kMinEnergy ? floor_ * 6.f : kMinEnergy;  // ≈ +8 dB over the floor
    const bool voiced = rms > threshold;
    voiced_ = voiced;
    elapsed_ms_ += kFrameMs;
    if (voiced) { speech_ms_ += kFrameMs; silence_ms_ = 0; }
    else silence_ms_ += kFrameMs;
    if (speech_ms_ >= kMinSpeechMs && silence_ms_ >= kTrailingSilenceMs) return Result::Ended;
    if (speech_ms_ < kMinSpeechMs && elapsed_ms_ >= kNoSpeechMs) return Result::NothingHeard;
    return Result::Continue;
  }

  bool heard_speech() const { return speech_ms_ >= kMinSpeechMs; }
  bool voiced() const { return voiced_; }  // the last frame was above the noise floor
  float floor() const { return floor_; }
  /** Start from a known room noise level (the always-on mic measured it) instead of the first frame. */
  void seed(float floor) { floor_ = floor; }
  float level() const { return level_; }

 private:
  static constexpr float kMinEnergy = 250.f * 250.f;  // ≈ −42 dBFS: below this it is silence
  float floor_ = 0, level_ = 0;
  bool voiced_ = false;
  uint32_t speech_ms_ = 0, silence_ms_ = 0, elapsed_ms_ = 0;
};

/**
 * Room noise level from the always-on microphone (mean square). Falls quickly with quiet frames and rises very
 * slowly with loud ones (about 2.5 % per second of speech), so talking before a wake word does not register as
 * noise, while a TV left on is learned over tens of seconds. Seeds the end-of-speech and onset detectors.
 */
class NoiseFloor {
 public:
  void reset() { floor_ = 0; }
  void frame(const int16_t* pcm, size_t n) {
    double sum = 0;
    for (size_t i = 0; i < n; ++i) sum += static_cast<double>(pcm[i]) * pcm[i];
    const float ms = n ? static_cast<float>(sum / static_cast<double>(n)) : 0.f;
    if (floor_ == 0) floor_ = ms;
    floor_ = ms < floor_ ? floor_ * 0.8f + ms * 0.2f : floor_ * 0.9995f + ms * 0.0005f;
  }
  float value() const { return floor_; }

 private:
  float floor_ = 0;
};

}  // namespace svaraa::audio

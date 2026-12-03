#pragma once
// One-button gesture language (the gold dot).
//   hold >= 4 s       -> Hold (fires while still held, once)
//   press < 600 ms    -> Tap, or DoubleTap when a second press follows within 350 ms
//   press 600–4000 ms -> nothing (escape hatch for a hold the wearer abandons)
// A button already down at boot is ignored until released (never a boot-time SOS).
#include <cstdint>

namespace svaraa::pendant {

enum class Gesture : uint8_t { None, Tap, DoubleTap, Hold };

class Button {
 public:
  static constexpr uint64_t kHoldMs = 4000;  // V1 decision (plan T-001 / T-090)
  static constexpr uint64_t kTapMaxMs = 600;
  static constexpr uint64_t kDoubleGapMs = 350;

  void on_boot(bool down) { boot_lock_ = down; down_ = down; }

  Gesture set(bool down, uint64_t now) {
    if (down == down_) return Gesture::None;
    down_ = down;
    if (boot_lock_) {
      if (!down) boot_lock_ = false;
      return Gesture::None;
    }
    if (down) {
      pressed_at_ = now;
      hold_fired_ = false;
      return Gesture::None;
    }
    // Released.
    const uint64_t held = now - pressed_at_;
    if (hold_fired_ || held >= kTapMaxMs) return Gesture::None;
    if (tap_pending_ && now - last_tap_at_ <= kDoubleGapMs + kTapMaxMs) {
      tap_pending_ = false;
      return Gesture::DoubleTap;
    }
    tap_pending_ = true;
    last_tap_at_ = now;
    return Gesture::None;
  }

  Gesture tick(uint64_t now) {
    if (boot_lock_) return Gesture::None;
    if (down_ && !hold_fired_ && now - pressed_at_ >= kHoldMs) {
      hold_fired_ = true;
      tap_pending_ = false;
      return Gesture::Hold;
    }
    if (!down_ && tap_pending_ && now - last_tap_at_ > kDoubleGapMs) {
      tap_pending_ = false;
      return Gesture::Tap;
    }
    return Gesture::None;
  }

  bool down() const { return down_ && !boot_lock_; }
  // 0..1 while a hold is building (for the face fill and haptic ticks).
  float hold_progress(uint64_t now) const {
    if (!down() || hold_fired_) return 0.f;
    const uint64_t held = now - pressed_at_;
    if (held < kTapMaxMs) return 0.f;
    const float p = static_cast<float>(held) / static_cast<float>(kHoldMs);
    return p > 1.f ? 1.f : p;
  }

 private:
  bool down_ = false;
  bool boot_lock_ = false;
  bool hold_fired_ = false;
  bool tap_pending_ = false;
  uint64_t pressed_at_ = 0;
  uint64_t last_tap_at_ = 0;
};

}  // namespace svaraa::pendant

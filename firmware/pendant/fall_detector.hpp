#pragma once
// fall-v0.1 — threshold fall detector on accelerometer magnitude (+ optional barometer).
// Pipeline: free fall (|a| < 0.45 g for >= 60 ms) -> impact (|a| > 2.0 g within 1 s; or a
// > 3.5 g impact with no free fall) -> 2 s settle -> 2 s stillness check -> decide.
// Candidate when: impact >= 2.5 g AND still AND (orientation change >= 45° OR height drop >= 0.5 m).
// This is a heuristic to exercise the system end to end. Its accuracy is unmeasured until it is
// replayed against recorded datasets (e.g. SisFall) and bench data. Not a clinical claim.
#include <cmath>
#include <cstdint>

namespace svaraa::pendant {

struct FallFeatures {
  uint32_t freefall_ms = 0;
  float impact_peak_g = 0;
  float post_impact_still_s = 0;
  float orientation_change_deg = 0;
  float baro_drop_m = 0;  // NaN when no barometer reading
  float confidence = 0;
};

class FallDetector {
 public:
  static constexpr const char* kAlgorithm = "fall-v0.1";

  // Accel in mg. Returns true exactly once per detected candidate; read features() then.
  bool on_accel(uint64_t now, float ax, float ay, float az) {
    const float mag = std::sqrt(ax * ax + ay * ay + az * az);
    last_[0] = ax; last_[1] = ay; last_[2] = az;
    switch (st_) {
      case St::Watching:
        track_rest(ax, ay, az, mag);
        if (mag < 450.f) {
          st_ = St::Freefall;
          t0_ = now;
          snapshot_rest();
        } else if (mag > 3500.f) {
          snapshot_rest();
          begin_impact(now, mag, 0);
        }
        break;
      case St::Freefall:
        if (mag < 450.f) break;
        if (now - t0_ < 60) { st_ = St::Watching; break; }
        ff_ms_ = static_cast<uint32_t>(now - t0_);
        st_ = St::AwaitImpact;
        t1_ = now;
        [[fallthrough]];
      case St::AwaitImpact:
        if (mag > 2000.f) begin_impact(now, mag, ff_ms_);
        else if (now - t1_ > 1000) st_ = St::Watching;
        break;
      case St::Impact: {
        if (mag > peak_) peak_ = mag;
        const uint64_t since = now - t_impact_;
        if (since >= 2000 && since < 4000) {
          // Stillness window: magnitude stays near 1 g.
          const float dev = std::fabs(mag - 1000.f);
          if (dev > max_dev_) max_dev_ = dev;
          sum_[0] += ax; sum_[1] += ay; sum_[2] += az; ++n_;
        }
        if (since >= 4000) return decide(now);
        break;
      }
      case St::Cooldown:
        if (now - t_impact_ > 8000) st_ = St::Watching;
        break;
    }
    return false;
  }

  // Relative altitude in metres (from the barometer). Optional.
  void on_altitude(float metres) {
    alt_now_ = metres;
    if (st_ == St::Watching) alt_rest_ = has_alt_ ? alt_rest_ * 0.9f + metres * 0.1f : metres;
    has_alt_ = true;
  }

  const FallFeatures& features() const { return f_; }
  const char* state_name() const {
    switch (st_) {
      case St::Watching: return "watching";
      case St::Freefall: return "free_fall";
      case St::AwaitImpact: return "await_impact";
      case St::Impact: return "post_impact";
      default: return "cooldown";
    }
  }

 private:
  enum class St { Watching, Freefall, AwaitImpact, Impact, Cooldown };

  void track_rest(float ax, float ay, float az, float mag) {
    if (std::fabs(mag - 1000.f) < 150.f) {
      for (int i = 0; i < 3; ++i) rest_[i] = rest_[i] * 0.95f + (i == 0 ? ax : i == 1 ? ay : az) * 0.05f;
    }
  }
  void snapshot_rest() {
    for (int i = 0; i < 3; ++i) rest_at_event_[i] = rest_[i];
    alt_before_ = alt_rest_;
  }
  void begin_impact(uint64_t now, float mag, uint32_t ff) {
    st_ = St::Impact;
    t_impact_ = now;
    peak_ = mag;
    ff_ms_ = ff;
    max_dev_ = 0;
    sum_[0] = sum_[1] = sum_[2] = 0;
    n_ = 0;
  }
  bool decide(uint64_t /*now*/) {
    st_ = St::Cooldown;
    const bool still = n_ > 0 && max_dev_ < 200.f;
    float after[3] = {0, 0, 0};
    if (n_ > 0) for (int i = 0; i < 3; ++i) after[i] = sum_[i] / static_cast<float>(n_);
    const float orient = angle_deg(rest_at_event_, after);
    const float drop = has_alt_ ? alt_before_ - alt_now_ : NAN;
    f_ = FallFeatures{};
    f_.freefall_ms = ff_ms_;
    f_.impact_peak_g = peak_ / 1000.f;
    f_.post_impact_still_s = still ? 2.0f : 0.f;
    f_.orientation_change_deg = orient;
    f_.baro_drop_m = drop;
    const bool fell_low = !std::isnan(drop) && drop >= 0.5f;
    const bool candidate = peak_ >= 2500.f && still && (orient >= 45.f || fell_low);
    float c = 0.f;
    if (peak_ >= 3000.f) c += 0.3f; else if (peak_ >= 2500.f) c += 0.15f;
    if (ff_ms_ >= 150) c += 0.25f;
    if (orient >= 60.f) c += 0.25f; else if (orient >= 45.f) c += 0.1f;
    if (fell_low) c += 0.2f;
    f_.confidence = c > 1.f ? 1.f : c;
    return candidate;
  }
  static float angle_deg(const float a[3], const float b[3]) {
    const float na = std::sqrt(a[0] * a[0] + a[1] * a[1] + a[2] * a[2]);
    const float nb = std::sqrt(b[0] * b[0] + b[1] * b[1] + b[2] * b[2]);
    if (na < 1.f || nb < 1.f) return 0.f;
    float c = (a[0] * b[0] + a[1] * b[1] + a[2] * b[2]) / (na * nb);
    c = c > 1.f ? 1.f : c < -1.f ? -1.f : c;
    return std::acos(c) * 57.29578f;
  }

  St st_ = St::Watching;
  uint64_t t0_ = 0, t1_ = 0, t_impact_ = 0;
  uint32_t ff_ms_ = 0;
  float peak_ = 0, max_dev_ = 0;
  float sum_[3] = {0, 0, 0};
  uint32_t n_ = 0;
  float rest_[3] = {0, -1000.f, 0};
  float rest_at_event_[3] = {0, -1000.f, 0};
  float last_[3] = {0, 0, 0};
  bool has_alt_ = false;
  float alt_rest_ = 0, alt_before_ = 0, alt_now_ = 0;
  FallFeatures f_{};
};

}  // namespace svaraa::pendant

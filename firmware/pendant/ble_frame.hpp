#pragma once
// Fragmenting for the EVENT (…7104) and COMMAND (…7105) characteristics.
// Header (10 bytes, little endian), unchanged from contracts/ble_profile.yaml:
//   version u8 | kind u8 | msg_id u16 | index u8 | count u8 | total_length u16 | crc16 u16
// crc16 = CCITT-FALSE over the complete reassembled payload (integrity, not authentication).
#include <cstdint>
#include <vector>

namespace svaraa::ble {

constexpr uint8_t kFrameVersion = 2;
constexpr size_t kHeaderBytes = 10;
constexpr size_t kAttHeaderBytes = 3;
constexpr size_t kMaxMessageBytes = 8192;

// Reply = pendant -> phone answer to a command (content results, inventory). Not an event: never forwarded
// to the backend, not stored in the outbox.
enum FrameKind : uint8_t { Event = 1, SignedCommand = 2, Reply = 3, Command = 4 };

inline uint16_t crc16_ccitt_false(const uint8_t* p, size_t n) {
  uint16_t crc = 0xFFFF;
  for (size_t i = 0; i < n; ++i) {
    crc ^= static_cast<uint16_t>(p[i]) << 8;
    for (int b = 0; b < 8; ++b) crc = (crc & 0x8000) ? static_cast<uint16_t>((crc << 1) ^ 0x1021) : static_cast<uint16_t>(crc << 1);
  }
  return crc;
}

inline std::vector<std::vector<uint8_t>> fragment(uint8_t kind, uint16_t msg_id, const std::vector<uint8_t>& payload,
                                                  uint16_t att_mtu) {
  std::vector<std::vector<uint8_t>> out;
  const size_t per = att_mtu > kAttHeaderBytes + kHeaderBytes ? att_mtu - kAttHeaderBytes - kHeaderBytes : 1;
  const size_t count = payload.empty() ? 1 : (payload.size() + per - 1) / per;
  if (count > 255 || payload.size() > kMaxMessageBytes) return out;
  const uint16_t crc = crc16_ccitt_false(payload.data(), payload.size());
  for (size_t i = 0; i < count; ++i) {
    std::vector<uint8_t> f;
    f.push_back(kFrameVersion);
    f.push_back(kind);
    f.push_back(static_cast<uint8_t>(msg_id));
    f.push_back(static_cast<uint8_t>(msg_id >> 8));
    f.push_back(static_cast<uint8_t>(i));
    f.push_back(static_cast<uint8_t>(count));
    f.push_back(static_cast<uint8_t>(payload.size()));
    f.push_back(static_cast<uint8_t>(payload.size() >> 8));
    f.push_back(static_cast<uint8_t>(crc));
    f.push_back(static_cast<uint8_t>(crc >> 8));
    const size_t start = i * per;
    const size_t end = start + per < payload.size() ? start + per : payload.size();
    f.insert(f.end(), payload.begin() + static_cast<long>(start), payload.begin() + static_cast<long>(end));
    out.push_back(std::move(f));
  }
  return out;
}

// Reassembles one message at a time (the phone writes commands in order, with response).
class Reassembler {
 public:
  struct Message {
    uint8_t kind;
    uint16_t msg_id;
    std::vector<uint8_t> payload;
  };

  // Returns true and fills `done` when a complete, CRC-valid message arrived.
  // Bad frames reset the partial message; `error` says why (for the trace).
  bool accept(const uint8_t* f, size_t n, Message& done, const char*& error) {
    error = nullptr;
    if (n < kHeaderBytes || f[0] != kFrameVersion) { error = "bad_header"; reset(); return false; }
    const uint8_t kind = f[1];
    const uint16_t id = static_cast<uint16_t>(f[2] | (f[3] << 8));
    const uint8_t index = f[4], count = f[5];
    const uint16_t total = static_cast<uint16_t>(f[6] | (f[7] << 8));
    const uint16_t crc = static_cast<uint16_t>(f[8] | (f[9] << 8));
    if (count == 0 || index >= count || total > kMaxMessageBytes) { error = "bad_counts"; reset(); return false; }
    if (index == 0) {
      reset();
      active_ = true;
      kind_ = kind; id_ = id; count_ = count; total_ = total; crc_ = crc;
    } else if (!active_ || id != id_ || index != next_ || kind != kind_) {
      error = "out_of_order"; reset(); return false;
    }
    buf_.insert(buf_.end(), f + kHeaderBytes, f + n);
    next_ = static_cast<uint8_t>(index + 1);
    if (next_ < count_) return false;
    const bool good = buf_.size() == total_ && crc16_ccitt_false(buf_.data(), buf_.size()) == crc_;
    if (!good) { error = "crc_or_length"; reset(); return false; }
    done = Message{kind_, id_, buf_};
    reset();
    return true;
  }

 private:
  void reset() { active_ = false; buf_.clear(); next_ = 0; }
  bool active_ = false;
  uint8_t kind_ = 0, count_ = 0, next_ = 0;
  uint16_t id_ = 0, total_ = 0, crc_ = 0;
  std::vector<uint8_t> buf_;
};

}  // namespace svaraa::ble

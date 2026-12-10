#pragma once
// External QSPI NOR flash: layout and the content store (bhajans, reminder clips, voice notes).
//
// The nRF5340's internal 1 MB flash holds only MCUboot + the running firmware. Everything else lives
// on an external QSPI NOR chip (nRF5340 DK: 8 MB MX25R64; pendant PCB: 16 MB proposed). Sizes are
// rounded up to 4 KB erase sectors, as on real NOR flash.
//
// All stored audio is IMA ADPCM, 16 kHz mono, in self-contained 164-byte frames of 20 ms (the same frames as
// AUDIO_TX / AUDIO_RX), ≈ 8.2 KB/s. Opus was dropped (decoder cost and licensing-free simplicity on the nRF5340).
//
// In the simulator the bytes of bhajans are not kept (only size + a running SHA-256, which is what decides
// whether a transfer succeeded); reminder clips keep their bytes so they can be played, and voice notes keep
// theirs because they are uploaded.
#include <array>
#include <cstdint>
#include <string>
#include <vector>

#include "sha256.hpp"

namespace svaraa::pendant {

enum class Part : uint8_t { OtaSlot, Prompts, ReminderClips, Outbox, Settings, Notes, Logs, Library, Count };

inline const char* part_name(Part p) {
  switch (p) {
    case Part::OtaSlot: return "ota_slot";
    case Part::Prompts: return "prompts";
    case Part::ReminderClips: return "reminder_clips";
    case Part::Outbox: return "outbox";
    case Part::Settings: return "settings";
    case Part::Notes: return "notes";
    case Part::Logs: return "logs";
    case Part::Library: return "library";
    default: return "?";
  }
}

constexpr uint32_t kSector = 4096;
constexpr uint32_t kAdpcmFrameBytes = 164;   // [predictor i16 LE][step index][0][160 bytes = 320 samples]
constexpr uint32_t kAdpcmFrameMs = 20;
constexpr const char* kAudioCodec = "ima-adpcm-16k";
constexpr uint32_t KB = 1024;
inline uint32_t sectors(uint32_t bytes) { return (bytes + kSector - 1) / kSector * kSector; }

/** Fixed areas; the bhajan library gets whatever is left. */
struct FlashLayout {
  uint32_t total = 0;
  std::array<uint32_t, static_cast<size_t>(Part::Count)> size{};

  static FlashLayout for_megabytes(uint32_t mb) {
    FlashLayout l;
    l.total = mb * 1024 * KB;
    auto set = [&](Part p, uint32_t b) { l.size[static_cast<size_t>(p)] = b; };
    set(Part::OtaSlot, 1536 * KB);       // MCUboot secondary slot: next app-core + net-core image during an update
    set(Part::Prompts, 1536 * KB);       // fixed voice prompts ("Are you okay?", "Help is coming", …), ADPCM
    set(Part::ReminderClips, 1024 * KB); // pre-rendered spoken reminders for the next 48 h: ≈ 2 min of ADPCM
    set(Part::Outbox, 64 * KB);          // unsent events (64 slots + wear levelling)
    set(Part::Settings, 64 * KB);        // keys, bonding, schedule, settings
    set(Part::Notes, 1024 * KB);         // offline voice notes until the phone takes them
    set(Part::Logs, 256 * KB);           // fault and diagnostic logs
    uint32_t fixed = 0;
    for (size_t i = 0; i < l.size.size(); ++i) fixed += l.size[i];
    set(Part::Library, l.total > fixed ? l.total - fixed : 0);
    return l;
  }
};

struct StoredItem {
  std::string id;          // content_id (track_id, clip id = reminder_id text, note id)
  Part part = Part::Library;
  std::string title;
  std::string codec;
  uint32_t size = 0;       // declared size
  uint32_t received = 0;   // bytes written so far
  uint32_t duration_ms = 0;
  std::array<uint8_t, 32> sha{};  // expected (downloads) or computed (notes)
  bool complete = false;
  bool factory = false;    // installed at the factory (not removable by the phone)
  std::vector<uint8_t> data;  // voice notes only
  crypto::Sha256 running;
};

class Flash {
 public:
  explicit Flash(uint32_t megabytes = 16) : layout_(FlashLayout::for_megabytes(megabytes)) {}

  const FlashLayout& layout() const { return layout_; }
  uint32_t capacity(Part p) const { return layout_.size[static_cast<size_t>(p)]; }

  /** Bytes taken in a partition (allocated sectors). `fixed_used` covers areas the store doesn't itemise. */
  uint32_t used(Part p) const {
    uint32_t u = fixed_[static_cast<size_t>(p)];
    for (const auto& it : items_) if (it.part == p) u += sectors(it.size);
    return u;
  }
  uint32_t free_bytes(Part p) const {
    const uint32_t c = capacity(p), u = used(p);
    return c > u ? c - u : 0;
  }
  void set_fixed_used(Part p, uint32_t bytes) { fixed_[static_cast<size_t>(p)] = sectors(bytes); }

  StoredItem* find(const std::string& id) {
    for (auto& it : items_) if (it.id == id) return &it;
    return nullptr;
  }
  const StoredItem* find(const std::string& id) const {
    for (const auto& it : items_) if (it.id == id) return &it;
    return nullptr;
  }
  bool has_complete(const std::string& id) const {
    const StoredItem* it = find(id);
    return it && it->complete;
  }

  /** Reserves space for a new item. Returns nullptr when the partition is full. */
  StoredItem* allocate(StoredItem item) {
    if (sectors(item.size) > free_bytes(item.part)) return nullptr;
    items_.push_back(std::move(item));
    return &items_.back();
  }

  bool remove(const std::string& id) {
    for (size_t i = 0; i < items_.size(); ++i) {
      if (items_[i].id == id) { items_.erase(items_.begin() + static_cast<long>(i)); return true; }
    }
    return false;
  }

  std::vector<StoredItem>& items() { return items_; }
  const std::vector<StoredItem>& items() const { return items_; }

 private:
  FlashLayout layout_;
  std::array<uint32_t, static_cast<size_t>(Part::Count)> fixed_{};
  std::vector<StoredItem> items_;
};

}  // namespace svaraa::pendant

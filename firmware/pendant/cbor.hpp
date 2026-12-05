#pragma once
// Minimal CBOR (RFC 8949) writer and pull reader for pendant <-> phone messages.
// Only what the pendant protocol uses: unsigned/negative ints, byte/text strings,
// arrays, maps, null, bool, float32. No indefinite lengths, no tags.
#include <cstdint>
#include <cstring>
#include <string>
#include <vector>

namespace svaraa::cbor {

class Writer {
 public:
  std::vector<uint8_t> out;

  void head(uint8_t major, uint64_t v) {
    const uint8_t m = static_cast<uint8_t>(major << 5);
    if (v < 24) {
      out.push_back(m | static_cast<uint8_t>(v));
    } else if (v <= 0xff) {
      out.push_back(m | 24);
      out.push_back(static_cast<uint8_t>(v));
    } else if (v <= 0xffff) {
      out.push_back(m | 25);
      for (int s = 8; s >= 0; s -= 8) out.push_back(static_cast<uint8_t>(v >> s));
    } else if (v <= 0xffffffffULL) {
      out.push_back(m | 26);
      for (int s = 24; s >= 0; s -= 8) out.push_back(static_cast<uint8_t>(v >> s));
    } else {
      out.push_back(m | 27);
      for (int s = 56; s >= 0; s -= 8) out.push_back(static_cast<uint8_t>(v >> s));
    }
  }
  void uint(uint64_t v) { head(0, v); }
  void sint(int64_t v) {
    if (v >= 0) head(0, static_cast<uint64_t>(v));
    else head(1, static_cast<uint64_t>(-1 - v));
  }
  void bytes(const uint8_t* p, size_t n) {
    head(2, n);
    out.insert(out.end(), p, p + n);
  }
  void text(const std::string& s) {
    head(3, s.size());
    out.insert(out.end(), s.begin(), s.end());
  }
  void array(size_t n) { head(4, n); }
  void map(size_t n) { head(5, n); }
  void null() { out.push_back(0xf6); }
  void boolean(bool b) { out.push_back(b ? 0xf5 : 0xf4); }
  void f32(float f) {
    uint32_t u;
    std::memcpy(&u, &f, 4);
    out.push_back(0xfa);
    for (int s = 24; s >= 0; s -= 8) out.push_back(static_cast<uint8_t>(u >> s));
  }
  // Text-keyed helpers for payload maps.
  void key(const char* k) { text(k); }
};

enum class Type { Uint, Nint, Bytes, Text, Array, Map, Null, Bool, Float, Invalid };

// Pull reader over one buffer. Every read checks bounds; on any error `ok` goes false
// and later reads return defaults, so callers check `ok` once at the end.
class Reader {
 public:
  Reader(const uint8_t* p, size_t n) : p_(p), n_(n) {}
  bool ok = true;

  bool at_end() const { return i_ >= n_; }

  Type peek() const {
    if (!ok || i_ >= n_) return Type::Invalid;
    const uint8_t b = p_[i_];
    switch (b >> 5) {
      case 0: return Type::Uint;
      case 1: return Type::Nint;
      case 2: return Type::Bytes;
      case 3: return Type::Text;
      case 4: return Type::Array;
      case 5: return Type::Map;
      case 7:
        if (b == 0xf6) return Type::Null;
        if (b == 0xf4 || b == 0xf5) return Type::Bool;
        if (b == 0xfa || b == 0xfb) return Type::Float;
        return Type::Invalid;
      default: return Type::Invalid;
    }
  }

  uint64_t uint() { return head(0); }
  int64_t sint() {
    if (peek() == Type::Nint) return -1 - static_cast<int64_t>(head(1));
    return static_cast<int64_t>(head(0));
  }
  std::string text() {
    const uint64_t n = head(3);
    if (!ok || n > n_ - i_) { ok = false; return {}; }
    std::string s(reinterpret_cast<const char*>(p_ + i_), static_cast<size_t>(n));
    i_ += static_cast<size_t>(n);
    return s;
  }
  std::vector<uint8_t> bytes() {
    const uint64_t n = head(2);
    if (!ok || n > n_ - i_) { ok = false; return {}; }
    std::vector<uint8_t> v(p_ + i_, p_ + i_ + n);
    i_ += static_cast<size_t>(n);
    return v;
  }
  size_t array() { return static_cast<size_t>(head(4)); }
  size_t map() { return static_cast<size_t>(head(5)); }
  bool boolean() {
    if (peek() != Type::Bool) { ok = false; return false; }
    return p_[i_++] == 0xf5;
  }
  bool null() {
    if (peek() != Type::Null) return false;
    ++i_;
    return true;
  }
  double number() {
    const Type t = peek();
    if (t == Type::Uint) return static_cast<double>(uint());
    if (t == Type::Nint) return static_cast<double>(sint());
    if (t != Type::Float) { ok = false; return 0; }
    const uint8_t b = p_[i_++];
    if (b == 0xfa) {
      if (n_ - i_ < 4) { ok = false; return 0; }
      uint32_t u = 0;
      for (int k = 0; k < 4; ++k) u = (u << 8) | p_[i_++];
      float f;
      std::memcpy(&f, &u, 4);
      return f;
    }
    if (n_ - i_ < 8) { ok = false; return 0; }
    uint64_t u = 0;
    for (int k = 0; k < 8; ++k) u = (u << 8) | p_[i_++];
    double d;
    std::memcpy(&d, &u, 8);
    return d;
  }
  // Skip one complete item (used for unknown keys: forward compatibility).
  void skip(int depth = 0) {
    if (depth > 16) { ok = false; return; }
    switch (peek()) {
      case Type::Uint: uint(); break;
      case Type::Nint: sint(); break;
      case Type::Bytes: bytes(); break;
      case Type::Text: text(); break;
      case Type::Array: { size_t n = array(); for (size_t k = 0; k < n && ok; ++k) skip(depth + 1); break; }
      case Type::Map: { size_t n = map(); for (size_t k = 0; k < n * 2 && ok; ++k) skip(depth + 1); break; }
      case Type::Null: case Type::Bool: ++i_; break;
      case Type::Float: number(); break;
      default: ok = false;
    }
  }

 private:
  uint64_t head(uint8_t major) {
    if (!ok || i_ >= n_) { ok = false; return 0; }
    const uint8_t b = p_[i_++];
    if ((b >> 5) != major) { ok = false; return 0; }
    const uint8_t ai = b & 0x1f;
    if (ai < 24) return ai;
    int len = ai == 24 ? 1 : ai == 25 ? 2 : ai == 26 ? 4 : ai == 27 ? 8 : 0;
    if (len == 0 || n_ - i_ < static_cast<size_t>(len)) { ok = false; return 0; }
    uint64_t v = 0;
    for (int k = 0; k < len; ++k) v = (v << 8) | p_[i_++];
    return v;
  }
  const uint8_t* p_;
  size_t n_;
  size_t i_ = 0;
};

}  // namespace svaraa::cbor

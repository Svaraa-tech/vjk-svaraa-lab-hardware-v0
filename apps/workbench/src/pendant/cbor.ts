/**
 * Minimal CBOR (RFC 8949) encode/decode — the subset the pendant protocol uses.
 * Dependency-free so it can be copied into the React Native app as is (Hermes-safe: no TextDecoder).
 */

export type CborValue =
  | number
  | string
  | boolean
  | null
  | Uint8Array
  | CborValue[]
  | Map<CborValue, CborValue>;

// ---------------------------------------------------------------- decode

export function decodeCbor(bytes: Uint8Array): CborValue {
  let i = 0;
  const need = (n: number) => {
    if (i + n > bytes.length) throw new Error('cbor: truncated');
  };
  const readLen = (ai: number): number => {
    if (ai < 24) return ai;
    const size = ai === 24 ? 1 : ai === 25 ? 2 : ai === 26 ? 4 : ai === 27 ? 8 : 0;
    if (!size) throw new Error(`cbor: unsupported length ${ai}`);
    need(size);
    let v = 0;
    for (let k = 0; k < size; k++) v = v * 256 + bytes[i++];
    return v;
  };
  const item = (depth: number): CborValue => {
    if (depth > 16) throw new Error('cbor: too deep');
    need(1);
    const b = bytes[i++];
    const major = b >> 5;
    const ai = b & 0x1f;
    switch (major) {
      case 0:
        return readLen(ai);
      case 1:
        return -1 - readLen(ai);
      case 2: {
        const n = readLen(ai);
        need(n);
        const out = bytes.slice(i, i + n);
        i += n;
        return out;
      }
      case 3: {
        const n = readLen(ai);
        need(n);
        const s = utf8(bytes.subarray(i, i + n));
        i += n;
        return s;
      }
      case 4: {
        const n = readLen(ai);
        const arr: CborValue[] = [];
        for (let k = 0; k < n; k++) arr.push(item(depth + 1));
        return arr;
      }
      case 5: {
        const n = readLen(ai);
        const m = new Map<CborValue, CborValue>();
        for (let k = 0; k < n; k++) {
          const key = item(depth + 1);
          m.set(key, item(depth + 1));
        }
        return m;
      }
      case 7: {
        if (b === 0xf4) return false;
        if (b === 0xf5) return true;
        if (b === 0xf6 || b === 0xf7) return null;
        if (b === 0xfa) {
          need(4);
          const v = new DataView(bytes.buffer, bytes.byteOffset + i, 4).getFloat32(0, false);
          i += 4;
          return Math.round(v * 1000) / 1000;
        }
        if (b === 0xfb) {
          need(8);
          const v = new DataView(bytes.buffer, bytes.byteOffset + i, 8).getFloat64(0, false);
          i += 8;
          return v;
        }
        throw new Error(`cbor: unsupported simple 0x${b.toString(16)}`);
      }
      default:
        throw new Error(`cbor: unsupported major type ${major}`);
    }
  };
  const v = item(0);
  if (i !== bytes.length) throw new Error('cbor: trailing bytes');
  return v;
}

function utf8(b: Uint8Array): string {
  let out = '';
  let i = 0;
  while (i < b.length) {
    const c = b[i];
    const n = c < 0x80 ? 1 : c >= 0xf0 ? 4 : c >= 0xe0 ? 3 : c >= 0xc0 ? 2 : 1;
    let cp = n === 1 ? c : c & (0xff >> (n + 1));
    for (let k = 1; k < n; k++) cp = (cp << 6) | (b[i + k] & 63);
    out += String.fromCodePoint(cp);
    i += n;
  }
  return out;
}

// ---------------------------------------------------------------- encode

export class CborWriter {
  private out: number[] = [];

  private head(major: number, v: number) {
    const m = major << 5;
    if (v < 24) this.out.push(m | v);
    else if (v <= 0xff) this.out.push(m | 24, v);
    else if (v <= 0xffff) this.out.push(m | 25, v >> 8, v & 0xff);
    else if (v <= 0xffffffff) this.out.push(m | 26, (v >>> 24) & 0xff, (v >>> 16) & 0xff, (v >>> 8) & 0xff, v & 0xff);
    else {
      const hi = Math.floor(v / 2 ** 32);
      const lo = v >>> 0;
      this.out.push(m | 27, (hi >>> 24) & 0xff, (hi >>> 16) & 0xff, (hi >>> 8) & 0xff, hi & 0xff);
      this.out.push((lo >>> 24) & 0xff, (lo >>> 16) & 0xff, (lo >>> 8) & 0xff, lo & 0xff);
    }
    return this;
  }
  uint(v: number) {
    return this.head(0, v);
  }
  bytes(b: Uint8Array) {
    this.head(2, b.length);
    for (const x of b) this.out.push(x);
    return this;
  }
  text(s: string) {
    const enc: number[] = [];
    for (const ch of s) {
      const c = ch.codePointAt(0)!;
      if (c < 0x80) enc.push(c);
      else if (c < 0x800) enc.push(0xc0 | (c >> 6), 0x80 | (c & 63));
      else if (c < 0x10000) enc.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));
      else enc.push(0xf0 | (c >> 18), 0x80 | ((c >> 12) & 63), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));
    }
    this.head(3, enc.length);
    this.out.push(...enc);
    return this;
  }
  bool(v: boolean) {
    this.out.push(v ? 0xf5 : 0xf4);
    return this;
  }
  null() {
    this.out.push(0xf6);
    return this;
  }
  array(n: number) {
    return this.head(4, n);
  }
  map(n: number) {
    return this.head(5, n);
  }
  /** Appends an already-encoded item. */
  raw(b: Uint8Array) {
    for (const x of b) this.out.push(x);
    return this;
  }
  /** A plain JS value with text keys (strings, numbers ≥ 0 integers, booleans, null, Uint8Array, arrays, objects). */
  value(v: unknown): this {
    if (v === null || v === undefined) return this.null();
    if (typeof v === 'boolean') return this.bool(v);
    if (typeof v === 'number') {
      if (!Number.isInteger(v) || v < 0) throw new Error('cbor writer: only non-negative integers');
      return this.uint(v);
    }
    if (typeof v === 'string') return this.text(v);
    if (v instanceof Uint8Array) return this.bytes(v);
    if (Array.isArray(v)) {
      this.array(v.length);
      for (const x of v) this.value(x);
      return this;
    }
    const entries = Object.entries(v as Record<string, unknown>);
    this.map(entries.length);
    for (const [k, x] of entries) {
      this.text(k);
      this.value(x);
    }
    return this;
  }
  done(): Uint8Array {
    return Uint8Array.from(this.out);
  }
}

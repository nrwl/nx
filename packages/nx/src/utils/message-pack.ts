/**
 * MessagePack, the binary format socket messages use under
 * `NX_NATIVE_EXPERIMENT`, so a Rust peer can read them.
 *
 * A payload begins with `MESSAGE_PACK_MARKER`, a byte MessagePack never uses
 * and JSON and v8 never begin with. Values convert with `JSON.stringify`'s
 * rules, except that a BigInt survives as extension `BIGINT_EXTENSION`: a sign
 * byte, then its 64-bit words, little-endian.
 *
 * Every string literal takes the next index, and a repeat of an earlier
 * string is written as extension `STRING_REF_EXTENSION` holding that index.
 * Project graphs repeat most of their strings, so this keeps payloads small and
 * decoding fast. A decoder must count literals in the order they appear.
 */

export const MESSAGE_PACK_MARKER = 0xc1;
const BIGINT_EXTENSION = 1;
const STRING_REF_EXTENSION = 2;

/** Deeper than any message Nx sends, shallow enough to refuse a cycle. */
const MAX_DEPTH = 512;

/** The encoder's starting buffer, and what it shrinks back to after a big message. */
const BUFFER_SIZE = 64 * 1024;
const RETAINED_BUFFER_LIMIT = 1024 * 1024;

/** Short ASCII strings are copied by hand; `Buffer.write` costs more below this. */
const INLINE_STRING_LENGTH = 32;

/** `String.prototype.isWellFormed` is ES2024, past the lib this package targets. */
type WellFormedString = string & { isWellFormed(): boolean };

class Encoder {
  busy = false;
  private buf = Buffer.allocUnsafe(BUFFER_SIZE);
  private pos = 0;
  private strings = new Map<string, number>();

  encode(value: unknown): Buffer {
    this.busy = true;
    try {
      this.pos = 0;
      this.reserve(1);
      this.buf[this.pos++] = MESSAGE_PACK_MARKER;
      this.value(toJson(value, ''), 0);
      return Buffer.from(this.buf.subarray(0, this.pos));
    } finally {
      this.busy = false;
      this.strings.clear();
      if (this.buf.length > RETAINED_BUFFER_LIMIT) {
        this.buf = Buffer.allocUnsafe(BUFFER_SIZE);
      }
    }
  }

  private reserve(bytes: number): void {
    if (this.pos + bytes <= this.buf.length) {
      return;
    }
    let size = this.buf.length * 2;
    while (size < this.pos + bytes) {
      size *= 2;
    }
    const grown = Buffer.allocUnsafe(size);
    this.buf.copy(grown, 0, 0, this.pos);
    this.buf = grown;
  }

  private byte(b: number): void {
    this.reserve(1);
    this.buf[this.pos++] = b;
  }

  private value(v: unknown, depth: number): void {
    switch (typeof v) {
      case 'string':
        return this.string(v);
      case 'number':
        return this.number(v);
      case 'boolean':
        return this.byte(v ? 0xc3 : 0xc2);
      case 'bigint':
        return this.bigint(v);
      case 'object':
        if (v === null) {
          return this.byte(0xc0);
        }
        if (depth >= MAX_DEPTH) {
          throw new Error(
            `Cannot encode a value nested deeper than ${MAX_DEPTH} levels; it may be circular`
          );
        }
        return Array.isArray(v)
          ? this.array(v, depth + 1)
          : this.map(v as Record<string, unknown>, depth + 1);
      default:
        // `JSON.stringify` writes undefined, a function or a symbol in an array as null.
        return this.byte(0xc0);
    }
  }

  private string(s: string): void {
    const ref = this.strings.get(s);
    if (ref !== undefined) {
      return this.stringRef(ref);
    }
    this.strings.set(s, this.strings.size);

    const length = s.length;
    if (length < INLINE_STRING_LENGTH) {
      this.reserve(1 + length);
      const start = this.pos;
      let p = start + 1;
      let i = 0;
      for (; i < length; i++) {
        const c = s.charCodeAt(i);
        if (c >= 0x80) {
          break;
        }
        this.buf[p++] = c;
      }
      if (i === length) {
        this.buf[start] = 0xa0 | length;
        this.pos = p;
        return;
      }
    }

    // UTF-8 would write a lone surrogate as U+FFFD. Refusing it falls back to
    // JSON, which escapes it; when JSON already failed, the send fails rather
    // than change the string.
    if (!(s as WellFormedString).isWellFormed()) {
      throw new Error(
        'Cannot encode a string with an unpaired UTF-16 surrogate as MessagePack'
      );
    }

    // Write after the largest header, then move the bytes down if a smaller
    // header fits.
    this.reserve(5 + length * 3);
    const start = this.pos;
    const written = this.buf.write(s, start + 5, 'utf8');
    if (written < 32) {
      this.buf[start] = 0xa0 | written;
      this.buf.copy(this.buf, start + 1, start + 5, start + 5 + written);
      this.pos = start + 1 + written;
    } else if (written < 0x100) {
      this.buf[start] = 0xd9;
      this.buf[start + 1] = written;
      this.buf.copy(this.buf, start + 2, start + 5, start + 5 + written);
      this.pos = start + 2 + written;
    } else if (written < 0x10000) {
      this.buf[start] = 0xda;
      this.buf.writeUInt16BE(written, start + 1);
      this.buf.copy(this.buf, start + 3, start + 5, start + 5 + written);
      this.pos = start + 3 + written;
    } else {
      this.buf[start] = 0xdb;
      this.buf.writeUInt32BE(written, start + 1);
      this.pos = start + 5 + written;
    }
  }

  private stringRef(index: number): void {
    this.reserve(6);
    const b = this.buf;
    if (index < 0x100) {
      b[this.pos++] = 0xd4;
      b[this.pos++] = STRING_REF_EXTENSION;
      b[this.pos++] = index;
    } else if (index < 0x10000) {
      b[this.pos++] = 0xd5;
      b[this.pos++] = STRING_REF_EXTENSION;
      b.writeUInt16BE(index, this.pos);
      this.pos += 2;
    } else {
      b[this.pos++] = 0xd6;
      b[this.pos++] = STRING_REF_EXTENSION;
      b.writeUInt32BE(index, this.pos);
      this.pos += 4;
    }
  }

  private number(n: number): void {
    this.reserve(9);
    const b = this.buf;
    if (!Number.isFinite(n)) {
      b[this.pos++] = 0xc0;
      return;
    }
    // Safe integers stay integers so a Rust reader can take them as one. -0
    // takes this path and is written as 0, as JSON writes it.
    if (Number.isInteger(n)) {
      if (n >= 0) {
        if (n < 0x80) {
          b[this.pos++] = n;
          return;
        }
        if (n < 0x100) {
          b[this.pos++] = 0xcc;
          b[this.pos++] = n;
          return;
        }
        if (n < 0x10000) {
          b[this.pos++] = 0xcd;
          b.writeUInt16BE(n, this.pos);
          this.pos += 2;
          return;
        }
        if (n < 0x100000000) {
          b[this.pos++] = 0xce;
          b.writeUInt32BE(n, this.pos);
          this.pos += 4;
          return;
        }
        if (n <= Number.MAX_SAFE_INTEGER) {
          b[this.pos++] = 0xcf;
          b.writeUInt32BE(Math.floor(n / 0x100000000), this.pos);
          b.writeUInt32BE(n >>> 0, this.pos + 4);
          this.pos += 8;
          return;
        }
      } else {
        if (n >= -32) {
          b[this.pos++] = n & 0xff;
          return;
        }
        if (n >= -0x80000000) {
          b[this.pos++] = 0xd2;
          b.writeInt32BE(n, this.pos);
          this.pos += 4;
          return;
        }
        if (n >= -Number.MAX_SAFE_INTEGER) {
          b[this.pos++] = 0xd3;
          b.writeBigInt64BE(BigInt(n), this.pos);
          this.pos += 8;
          return;
        }
      }
    }
    b[this.pos++] = 0xcb;
    b.writeDoubleBE(n, this.pos);
    this.pos += 8;
  }

  private bigint(v: bigint): void {
    const negative = v < 0n;
    let magnitude = negative ? -v : v;
    const words: bigint[] = [];
    do {
      words.push(magnitude & 0xffffffffffffffffn);
      magnitude >>= 64n;
    } while (magnitude > 0n);

    const length = 1 + words.length * 8;
    this.reserve(6 + length);
    const b = this.buf;
    if (length < 0x100) {
      b[this.pos++] = 0xc7;
      b[this.pos++] = length;
    } else {
      b[this.pos++] = 0xc9;
      b.writeUInt32BE(length, this.pos);
      this.pos += 4;
    }
    b[this.pos++] = BIGINT_EXTENSION;
    b[this.pos++] = negative ? 1 : 0;
    for (const word of words) {
      b.writeBigUInt64LE(word, this.pos);
      this.pos += 8;
    }
  }

  private header(length: number, fix: number, h16: number, h32: number): void {
    this.reserve(5);
    const b = this.buf;
    if (length < 16) {
      b[this.pos++] = fix | length;
    } else if (length < 0x10000) {
      b[this.pos++] = h16;
      b.writeUInt16BE(length, this.pos);
      this.pos += 2;
    } else {
      b[this.pos++] = h32;
      b.writeUInt32BE(length, this.pos);
      this.pos += 4;
    }
  }

  private array(items: unknown[], depth: number): void {
    this.header(items.length, 0x90, 0xdc, 0xdd);
    for (let i = 0; i < items.length; i++) {
      this.value(toJson(items[i], String(i)), depth);
    }
  }

  private map(object: Record<string, unknown>, depth: number): void {
    // The entry count is known only after skipping what JSON leaves out, so
    // reserve a map32 header and shrink it afterwards.
    this.reserve(5);
    const start = this.pos;
    this.pos += 5;
    let count = 0;
    for (const key of Object.keys(object)) {
      const v = toJson(object[key], key);
      if (v === undefined || typeof v === 'function' || typeof v === 'symbol') {
        continue;
      }
      this.string(key);
      this.value(v, depth);
      count++;
    }
    if (count < 16) {
      this.buf[start] = 0x80 | count;
      this.buf.copy(this.buf, start + 1, start + 5, this.pos);
      this.pos -= 4;
    } else {
      this.buf[start] = 0xdf;
      this.buf.writeUInt32BE(count, start + 1);
    }
  }
}

/** What `JSON.stringify` writes for `value`: its `toJSON`, then unboxed. */
function toJson(value: unknown, key: string): unknown {
  if (value === null || typeof value !== 'object') {
    return value;
  }
  if (typeof (value as { toJSON?: unknown }).toJSON === 'function') {
    value = (value as { toJSON(key: string): unknown }).toJSON(key);
  }
  if (value instanceof Number) {
    return Number(value);
  }
  if (value instanceof String) {
    return String(value);
  }
  return value instanceof Boolean
    ? Boolean.prototype.valueOf.call(value)
    : value;
}

class Decoder {
  private pos = 1;
  private depth = 0;
  private strings: string[] = [];

  constructor(private readonly buf: Buffer) {}

  decode(): unknown {
    const value = this.value();
    if (this.pos !== this.buf.length) {
      throw new Error(
        `MessagePack payload has ${this.buf.length - this.pos} bytes after its value`
      );
    }
    return value;
  }

  /** Claims the next `bytes` bytes and returns where they start. */
  private take(bytes: number): number {
    const start = this.pos;
    if (start + bytes > this.buf.length) {
      throw new Error('MessagePack payload ended early');
    }
    this.pos = start + bytes;
    return start;
  }

  private value(): unknown {
    const buf = this.buf;
    const b = buf[this.take(1)];
    if (b < 0x80) return b;
    if (b < 0x90) return this.map(b & 0x0f);
    if (b < 0xa0) return this.array(b & 0x0f);
    if (b < 0xc0) return this.string(b & 0x1f);
    if (b >= 0xe0) return b - 0x100;
    switch (b) {
      case 0xc0:
        return null;
      case 0xc2:
        return false;
      case 0xc3:
        return true;
      case 0xc4:
        return this.binary(buf[this.take(1)]);
      case 0xc5:
        return this.binary(buf.readUInt16BE(this.take(2)));
      case 0xc6:
        return this.binary(buf.readUInt32BE(this.take(4)));
      case 0xc7:
        return this.extension(buf[this.take(1)]);
      case 0xc8:
        return this.extension(buf.readUInt16BE(this.take(2)));
      case 0xc9:
        return this.extension(buf.readUInt32BE(this.take(4)));
      case 0xca:
        return buf.readFloatBE(this.take(4));
      case 0xcb:
        return buf.readDoubleBE(this.take(8));
      case 0xcc:
        return buf[this.take(1)];
      case 0xcd:
        return buf.readUInt16BE(this.take(2));
      case 0xce:
        return buf.readUInt32BE(this.take(4));
      case 0xcf:
        return Number(buf.readBigUInt64BE(this.take(8)));
      case 0xd0:
        return buf.readInt8(this.take(1));
      case 0xd1:
        return buf.readInt16BE(this.take(2));
      case 0xd2:
        return buf.readInt32BE(this.take(4));
      case 0xd3:
        return Number(buf.readBigInt64BE(this.take(8)));
      case 0xd4:
        return this.extension(1);
      case 0xd5:
        return this.extension(2);
      case 0xd6:
        return this.extension(4);
      case 0xd7:
        return this.extension(8);
      case 0xd8:
        return this.extension(16);
      case 0xd9:
        return this.string(buf[this.take(1)]);
      case 0xda:
        return this.string(buf.readUInt16BE(this.take(2)));
      case 0xdb:
        return this.string(buf.readUInt32BE(this.take(4)));
      case 0xdc:
        return this.array(buf.readUInt16BE(this.take(2)));
      case 0xdd:
        return this.array(buf.readUInt32BE(this.take(4)));
      case 0xde:
        return this.map(buf.readUInt16BE(this.take(2)));
      case 0xdf:
        return this.map(buf.readUInt32BE(this.take(4)));
      default:
        throw new Error(`Invalid MessagePack byte 0x${b.toString(16)}`);
    }
  }

  private string(length: number): string {
    const start = this.take(length);
    const s = this.buf.toString('utf8', start, start + length);
    this.strings.push(s);
    return s;
  }

  private binary(length: number): Buffer {
    const start = this.take(length);
    return Buffer.from(this.buf.subarray(start, start + length));
  }

  private enter(): void {
    if (++this.depth > MAX_DEPTH) {
      throw new Error(
        `Cannot decode a MessagePack value nested deeper than ${MAX_DEPTH} levels`
      );
    }
  }

  private array(length: number): unknown[] {
    this.enter();
    const items = new Array(length);
    for (let i = 0; i < length; i++) {
      items[i] = this.value();
    }
    this.depth--;
    return items;
  }

  private map(length: number): Record<string, unknown> {
    this.enter();
    const object: Record<string, unknown> = {};
    for (let i = 0; i < length; i++) {
      const key = this.value();
      if (typeof key !== 'string') {
        throw new Error('MessagePack map keys must be strings');
      }
      const value = this.value();
      if (key === '__proto__') {
        // `JSON.parse` makes this an own property; assignment would set the prototype.
        Object.defineProperty(object, key, {
          value,
          enumerable: true,
          writable: true,
          configurable: true,
        });
      } else {
        object[key] = value;
      }
    }
    this.depth--;
    return object;
  }

  private extension(length: number): unknown {
    const type = this.buf.readInt8(this.take(1));
    const start = this.take(length);
    const buf = this.buf;
    if (type === STRING_REF_EXTENSION) {
      const index =
        length === 1
          ? buf[start]
          : length === 2
            ? buf.readUInt16BE(start)
            : length === 4
              ? buf.readUInt32BE(start)
              : -1;
      if (index < 0) {
        throw new Error('Malformed string reference in MessagePack payload');
      }
      if (index >= this.strings.length) {
        throw new Error(
          `MessagePack string reference ${index} points past the ${this.strings.length} strings read so far`
        );
      }
      return this.strings[index];
    }
    if (type === BIGINT_EXTENSION) {
      if (length < 1 || (length - 1) % 8 !== 0) {
        throw new Error('Malformed BigInt in MessagePack payload');
      }
      // One hex string keeps a large BigInt linear to rebuild; shifting it
      // in word by word is quadratic.
      let hex = '';
      for (let w = (length - 1) / 8 - 1; w >= 0; w--) {
        hex += buf
          .readBigUInt64LE(start + 1 + w * 8)
          .toString(16)
          .padStart(16, '0');
      }
      const value = BigInt(`0x${hex}`);
      return buf[start] ? -value : value;
    }
    throw new Error(`Unknown MessagePack extension type ${type}`);
  }
}

const encoder = new Encoder();

export function encodeMessagePack(value: unknown): Buffer {
  // A `toJSON` may encode another message while the shared encoder is busy.
  return (encoder.busy ? new Encoder() : encoder).encode(value);
}

export function decodeMessagePack(payload: Buffer): unknown {
  if (payload[0] !== MESSAGE_PACK_MARKER) {
    throw new Error(
      'Not a MessagePack payload: it does not begin with the MessagePack marker'
    );
  }
  return new Decoder(payload).decode();
}

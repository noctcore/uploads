/**
 * MD5 (RFC 1321), fed in pieces.
 *
 * WebCrypto has no MD5, and a `signed-put` store needs one from the browser.
 * The traps are in the plumbing more than in the rounds: a chunk of any size
 * that ends inside a 64-byte block, a chunk that is a view into a larger
 * buffer, and the message length, which is 64 bits of BITS and so passes 32
 * bits at 512 MiB.
 */

const BLOCK = 64;

/** T[1..64] of RFC 1321: the integer part of 4294967296 * abs(sin(i)). */
// prettier-ignore
const T = Int32Array.from([
  0xd76aa478, 0xe8c7b756, 0x242070db, 0xc1bdceee,
  0xf57c0faf, 0x4787c62a, 0xa8304613, 0xfd469501,
  0x698098d8, 0x8b44f7af, 0xffff5bb1, 0x895cd7be,
  0x6b901122, 0xfd987193, 0xa679438e, 0x49b40821,
  0xf61e2562, 0xc040b340, 0x265e5a51, 0xe9b6c7aa,
  0xd62f105d, 0x02441453, 0xd8a1e681, 0xe7d3fbc8,
  0x21e1cde6, 0xc33707d6, 0xf4d50d87, 0x455a14ed,
  0xa9e3e905, 0xfcefa3f8, 0x676f02d9, 0x8d2a4c8a,
  0xfffa3942, 0x8771f681, 0x6d9d6122, 0xfde5380c,
  0xa4beea44, 0x4bdecfa9, 0xf6bb4b60, 0xbebfbc70,
  0x289b7ec6, 0xeaa127fa, 0xd4ef3085, 0x04881d05,
  0xd9d4d039, 0xe6db99e5, 0x1fa27cf8, 0xc4ac5665,
  0xf4292244, 0x432aff97, 0xab9423a7, 0xfc93a039,
  0x655b59c3, 0x8f0ccc92, 0xffeff47d, 0x85845dd1,
  0x6fa87e4f, 0xfe2ce6e0, 0xa3014314, 0x4e0811a1,
  0xf7537e82, 0xbd3af235, 0x2ad7d2bb, 0xeb86d391,
]);

/** The four shift amounts of each of the four rounds. */
// prettier-ignore
const SHIFTS = Int32Array.from([
  7, 12, 17, 22,
  5, 9, 14, 20,
  4, 11, 16, 23,
  6, 10, 15, 21,
]);

export class Md5 {
  private a = 0x67452301;
  private b = 0xefcdab89 | 0;
  private c = 0x98badcfe | 0;
  private d = 0x10325476;

  /** The bytes of a block that is not full yet. */
  private readonly pending = new Uint8Array(BLOCK);
  private readonly pendingView = new DataView(this.pending.buffer);
  private pendingLength = 0;
  private bytes = 0;

  update(chunk: Uint8Array): void {
    let offset = 0;

    this.bytes += chunk.length;

    if (this.pendingLength > 0) {
      offset = Math.min(BLOCK - this.pendingLength, chunk.length);
      this.pending.set(chunk.subarray(0, offset), this.pendingLength);
      this.pendingLength += offset;

      if (this.pendingLength < BLOCK) return;

      this.compress(this.pendingView, 0);
      this.pendingLength = 0;
    }

    // Full blocks are read in place. The view is bounded by the chunk's own
    // offset and length: its buffer may hold other bytes on both sides.
    const view = new DataView(chunk.buffer, chunk.byteOffset, chunk.byteLength);

    for (; offset + BLOCK <= chunk.length; offset += BLOCK) this.compress(view, offset);

    this.pending.set(chunk.subarray(offset));
    this.pendingLength = chunk.length - offset;
  }

  /** The 16 digest bytes. Call once: the padding goes into the state. */
  digest(): Uint8Array {
    // A 1 bit, zeros, then the length in bits as 64 bits, low word first. The
    // length needs 8 bytes, so from 56 pending bytes on it takes a second block.
    const tail = new Uint8Array(this.pendingLength < BLOCK - 8 ? BLOCK : 2 * BLOCK);
    const view = new DataView(tail.buffer);

    tail.set(this.pending.subarray(0, this.pendingLength));
    tail[this.pendingLength] = 0x80;

    // bytes * 8 does not fit 32 bits from 512 MiB on, and `<<` or `>>>` alone
    // would drop the top: split before multiplying.
    view.setUint32(tail.length - 8, (this.bytes % 0x20000000) * 8, true);
    view.setUint32(tail.length - 4, Math.floor(this.bytes / 0x20000000), true);

    for (let offset = 0; offset < tail.length; offset += BLOCK) this.compress(view, offset);

    const digest = new Uint8Array(16);
    const out = new DataView(digest.buffer);

    [this.a, this.b, this.c, this.d].forEach((word, i) => out.setInt32(i * 4, word, true));

    return digest;
  }

  /**
   * The 64 steps over the block at `offset`: four rounds, each with its own mix
   * and word order. The loops are written out on purpose: with the step in a
   * closure that writes the state, hashing is several times slower, and this
   * runs on a page's main thread.
   */
  private compress(view: DataView, offset: number): void {
    let { a, b, c, d } = this;
    let i = 0;

    for (; i < 16; i++) {
      const word = view.getInt32(offset + (i & 15) * 4, true);
      const sum = (a + ((b & c) | (~b & d)) + (T[i] as number) + word) | 0;
      const shift = SHIFTS[((i >> 4) << 2) | (i & 3)] as number;

      a = d;
      d = c;
      c = b;
      b = (b + ((sum << shift) | (sum >>> (32 - shift)))) | 0;
    }

    for (; i < 32; i++) {
      const word = view.getInt32(offset + ((5 * i + 1) & 15) * 4, true);
      const sum = (a + ((b & d) | (c & ~d)) + (T[i] as number) + word) | 0;
      const shift = SHIFTS[((i >> 4) << 2) | (i & 3)] as number;

      a = d;
      d = c;
      c = b;
      b = (b + ((sum << shift) | (sum >>> (32 - shift)))) | 0;
    }

    for (; i < 48; i++) {
      const word = view.getInt32(offset + ((3 * i + 5) & 15) * 4, true);
      const sum = (a + (b ^ c ^ d) + (T[i] as number) + word) | 0;
      const shift = SHIFTS[((i >> 4) << 2) | (i & 3)] as number;

      a = d;
      d = c;
      c = b;
      b = (b + ((sum << shift) | (sum >>> (32 - shift)))) | 0;
    }

    for (; i < 64; i++) {
      const word = view.getInt32(offset + ((7 * i) & 15) * 4, true);
      const sum = (a + (c ^ (b | ~d)) + (T[i] as number) + word) | 0;
      const shift = SHIFTS[((i >> 4) << 2) | (i & 3)] as number;

      a = d;
      d = c;
      c = b;
      b = (b + ((sum << shift) | (sum >>> (32 - shift)))) | 0;
    }

    this.a = (this.a + a) | 0;
    this.b = (this.b + b) | 0;
    this.c = (this.c + c) | 0;
    this.d = (this.d + d) | 0;
  }
}

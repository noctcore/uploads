import { createHash, randomBytes, randomInt } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import { md5Base64 } from '../../src/browser';
import { Md5 } from '../../src/browser/md5';
import { md5 } from '../support';

const encoder = new TextEncoder();

/** A `Blob` as far as the helper sees one, with a stream the test controls. */
function streaming(stream: ReadableStream<Uint8Array>): Blob {
  return { stream: () => stream } as unknown as Blob;
}

/** A default (not byte) stream, so a chunk reaches the reader as the very view enqueued. */
function chunked(chunks: readonly Uint8Array[]): ReadableStream<Uint8Array> {
  let next = 0;

  return new ReadableStream<Uint8Array>({
    pull(controller) {
      const chunk = chunks[next++];

      if (chunk === undefined) controller.close();
      else controller.enqueue(chunk);
    },
  });
}

/** A copy of `bytes` as a view into the middle of a larger buffer of other bytes. */
function inside(bytes: Uint8Array, offset: number): Uint8Array {
  const buffer = new Uint8Array(randomBytes(offset + bytes.length + 7));

  buffer.set(bytes, offset);

  return buffer.subarray(offset, offset + bytes.length);
}

describe('md5Base64', () => {
  it.each([
    ['', 'd41d8cd98f00b204e9800998ecf8427e'],
    ['a', '0cc175b9c0f1b6a831c399e269772661'],
    ['abc', '900150983cd24fb0d6963f7d28e17f72'],
    ['message digest', 'f96b697d7cb7938d525a2f31aaf161d0'],
    ['abcdefghijklmnopqrstuvwxyz', 'c3fcd3d76192e4007dfb496cca67e13b'],
    [
      'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789',
      'd174ab98d277d9f5a5611c2c9f419d9f',
    ],
    ['1234567890'.repeat(8), '57edf4a22be3c955ac49da2e2107b67a'],
  ])('gives the RFC 1321 digest of %j', async (text, hex) => {
    await expect(md5Base64(new Blob([text]))).resolves.toBe(
      Buffer.from(hex, 'hex').toString('base64'),
    );
  });

  it('agrees with node:crypto at every length from 0 to 260', async () => {
    const bytes = new Uint8Array(randomBytes(260));

    for (let length = 0; length <= bytes.length; length++) {
      const input = bytes.slice(0, length);

      await expect(md5Base64(new Blob([input])), `length ${length}`).resolves.toBe(md5(input));
    }
  });

  it('gives the same digest however the stream is cut, views with an offset included', async () => {
    const bytes = new Uint8Array(randomBytes(4099));
    const expected = md5(bytes);

    for (let run = 0; run < 100; run++) {
      const chunks: Uint8Array[] = [];
      let at = 0;

      while (at < bytes.length) {
        // Mostly small odd sizes, some spanning several blocks, some empty.
        const size = run % 2 === 0 ? Math.floor(Math.random() * 40) * 2 + 1 : randomInt(1, 256);
        const piece = bytes.subarray(at, at + size);

        chunks.push(inside(piece, 1 + (at % 5)), new Uint8Array(0));
        at += piece.length;
      }

      const stream = chunked(chunks);

      await expect(md5Base64(streaming(stream)), `run ${run}`).resolves.toBe(expected);
      expect(stream.locked, `run ${run}`).toBe(false);
    }
  });

  it('rejects with the error of a stream that fails, and releases its reader', async () => {
    const failure = new Error('the file moved');
    let pulls = 0;

    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (pulls++ === 0) controller.enqueue(encoder.encode('the first chunk'));
        else controller.error(failure);
      },
    });

    await expect(md5Base64(streaming(stream))).rejects.toBe(failure);
    expect(stream.locked).toBe(false);
  });

  // 512 MiB is 2^32 bits: a length kept in 32 bits reads as zero there. One
  // buffer is streamed again and again, so the file is never held in memory.
  it('counts the length past 2^32 bits', { timeout: 180_000 }, async () => {
    const block = new Uint8Array(randomBytes(1024 * 1024));
    const tail = encoder.encode('past the 32 bit length');
    const chunks = [...Array.from({ length: 512 }, () => block), tail];
    const expected = createHash('md5');

    for (const chunk of chunks) expected.update(chunk);

    await expect(md5Base64(streaming(chunked(chunks)))).resolves.toBe(expected.digest('base64'));
  });

  // A policy goes up to 5 GiB, past the 2^32 bytes a 32-bit byte counter holds.
  // Too much to hash here, so the counter is set just short of it, and the
  // padding block that `digest` should build is written by hand.
  it('counts the bytes of a 5 GiB file', () => {
    const block = new Uint8Array(64);
    const seeded = new Md5();
    const byHand = new Md5();

    (seeded as unknown as { bytes: number }).bytes = 5 * 2 ** 30 - block.length;
    seeded.update(block);

    // 0x80, zeros, then 5 * 2^33 bits: nothing in the low word, 10 in the high.
    const padding = new Uint8Array(64);

    padding[0] = 0x80;
    padding[60] = 10;
    byHand.update(block);
    byHand.update(padding);

    // Two whole blocks, so the state of `byHand` is the digest as it stands.
    const state = byHand as unknown as Record<'a' | 'b' | 'c' | 'd', number>;
    const expected = Buffer.from(Int32Array.of(state.a, state.b, state.c, state.d).buffer);

    expect(Buffer.from(seeded.digest())).toEqual(expected);
  });
});

// The exact-length guard on its own: longer, shorter and exact bodies.
import { Readable, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

import { describe, expect, it } from 'vitest';

import { ExactLengthGuard, LengthMismatchError } from '../../src/stream-guard';

const sink = () =>
  new Writable({
    write(_chunk, _encoding, callback) {
      callback();
    },
  });

const through = (declared: number, bytes: number) =>
  pipeline(Readable.from([Buffer.alloc(bytes, 1)]), new ExactLengthGuard(declared), sink());

describe('ExactLengthGuard', () => {
  it('fails a body that ends short of the declared length', async () => {
    await expect(through(5, 3)).rejects.toThrow(LengthMismatchError);
    await expect(through(5, 3)).rejects.toMatchObject({ direction: 'short', seen: 3 });
  });

  it('fails a body longer than declared and passes an exact one', async () => {
    await expect(through(5, 6)).rejects.toMatchObject({ direction: 'long' });
    await expect(through(5, 5)).resolves.toBeUndefined();
  });
});

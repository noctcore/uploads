/**
 * Content ETags and bounded reads for the development stores.
 *
 * The seal compares ETags to prove that the bytes it checked are the bytes it
 * copied, so a development store must derive them from content the way S3
 * does for a single put (a quoted MD5), never from a counter or a timestamp.
 * `readAll` stops one byte past the expected length so a body that never ends
 * cannot fill memory.
 */
import { createHash } from 'node:crypto';
import type { Readable } from 'node:stream';

export function contentEtag(bytes: Uint8Array): string {
  return `"${createHash('md5').update(bytes).digest('hex')}"`;
}

export function md5Base64(bytes: Uint8Array): string {
  return createHash('md5').update(bytes).digest('base64');
}

/** Read a stream into memory, failing as soon as it passes `limit` bytes. */
export async function readAll(body: Readable, limit: number): Promise<Uint8Array> {
  const chunks: Buffer[] = [];
  let total = 0;

  for await (const chunk of body as AsyncIterable<Buffer | string>) {
    const bytes = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;

    total += bytes.length;

    if (total > limit) {
      body.destroy();
      throw new Error(`body is longer than ${limit} bytes`);
    }

    chunks.push(bytes);
  }

  return Buffer.concat(chunks);
}

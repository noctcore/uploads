/**
 * The streaming guard for proxied uploads: exactly the declared number of
 * bytes, or nothing.
 *
 * The attack it exists for is an oversized body that exhausts memory or disk:
 * a `Content-Length` header is a claim, and a body may be longer, shorter or
 * never end. The guard counts every byte, fails the stream on the first byte
 * past the declared size (so at most one chunk beyond it is ever read) and
 * fails it at the end when bytes are missing, so a truncated upload is never
 * stored as a whole one. It hashes on the fly so the caller learns the
 * digest of exactly what was stored.
 */
import { createHash, type Hash } from 'node:crypto';
import { Transform, type Readable, type TransformCallback } from 'node:stream';
import { pipeline as pipelineAsync } from 'node:stream/promises';

/** Not exported from the package: the length checks turn it into a refusal. */
export class LengthMismatchError extends Error {
  override readonly name = 'LengthMismatchError';

  constructor(
    readonly direction: 'long' | 'short',
    readonly declared: number,
    readonly seen: number,
  ) {
    super(
      `body is ${direction === 'long' ? 'longer' : 'shorter'} than the declared ${declared} bytes (saw ${seen})`,
    );
  }
}

export class ExactLengthGuard extends Transform {
  private seen = 0;
  private readonly hash: Hash = createHash('sha256');

  constructor(private readonly declared: number) {
    super();
  }

  get bytesSeen(): number {
    return this.seen;
  }

  /** The sha256 of every byte passed through, in hex; call after the stream ended. */
  digest(): string {
    return this.hash.copy().digest('hex');
  }

  override _transform(
    chunk: Buffer | string,
    _encoding: BufferEncoding,
    callback: TransformCallback,
  ): void {
    const bytes = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;

    this.seen += bytes.length;

    if (this.seen > this.declared) {
      callback(new LengthMismatchError('long', this.declared, this.seen));

      return;
    }

    this.hash.update(bytes);
    callback(null, bytes);
  }

  override _flush(callback: TransformCallback): void {
    callback(
      this.seen === this.declared
        ? null
        : new LengthMismatchError('short', this.declared, this.seen),
    );
  }
}

/**
 * `body` limited to exactly `declared` bytes, plus the promise of the copy
 * into it. The stream fails on the first byte past `declared` and at the end
 * when bytes are missing; `done` rejects with the same error. Used by store
 * adapters through `@noctcore/uploads/internal`.
 */
export function exactLengthStream(
  body: Readable,
  declared: number,
): { readonly stream: Readable; readonly done: Promise<void> } {
  const guard = new ExactLengthGuard(declared);

  return { stream: guard, done: pipelineAsync(body, guard) };
}

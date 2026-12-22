/**
 * @noctcore/uploads/browser: what the browser side of a presigned upload needs.
 *
 * A `signed-put` store (R2, RustFS) signs `Content-MD5` into the upload URL,
 * so the browser has to send the base64 MD5 of the file with its request for
 * an intent, and WebCrypto has no MD5.
 *
 * MD5 here is an integrity binding, not a security claim: a `signed-put` store
 * computes it again over the bytes that arrive and refuses any others (a
 * `post-policy` upload never has it checked). MD5 is broken for collisions,
 * and that buys a client nothing here. It picks both the file and the declared
 * MD5, so two colliding files of the declared size are two of its own files,
 * either of which it could have declared. They would share an ETag too, which
 * the reads of the staging object are pinned to, but no acceptance rests on
 * those alone: before it accepts, the commit checks the sealed copy again, and
 * no presigned URL can write that one. Do not use this hash to identify or
 * trust a file.
 *
 * The other trap is where this runs. It is browser code: it imports nothing
 * outside this folder and uses no Node global (lint enforces both), and it
 * reads the file as a stream, so a file of gigabytes is never held in memory.
 */
import { Md5 } from './md5';

/** The base64 MD5 of a `File` or `Blob`, as `intent` takes it in `md5`. */
export async function md5Base64(file: Blob): Promise<string> {
  const reader = file.stream().getReader();
  const md5 = new Md5();

  try {
    for (;;) {
      const chunk = await reader.read();

      if (chunk.done) break;

      md5.update(chunk.value);
    }
  } finally {
    reader.releaseLock();
  }

  return btoa(String.fromCharCode(...md5.digest()));
}

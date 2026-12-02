/**
 * The client side of a presigned upload, done the way a browser does it but
 * with raw HTTP, so a hostile header reaches the store exactly as written
 * (fetch would add, rewrite or refuse some). Shared by the integration suites
 * and the owner-run store probe (scripts/store-probe.ts).
 */
import { randomUUID } from 'node:crypto';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';

import type { PresignedUpload } from '@noctcore/uploads';
import type { PresignedSendInput } from '@noctcore/uploads/testing';

export interface RawResponse {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
}

/** One HTTP request with exactly these headers and body (no header added or rewritten). */
export function raw(
  method: string,
  url: string,
  headers: Readonly<Record<string, string>>,
  body?: Uint8Array,
): Promise<RawResponse> {
  const target = new URL(url);
  const send = target.protocol === 'https:' ? httpsRequest : httpRequest;

  return new Promise((resolve, reject) => {
    const req = send(target, { method, headers }, (res) => {
      const chunks: Buffer[] = [];

      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('error', reject);

      res.on('end', () => {
        const flat: Record<string, string> = {};

        for (const [name, value] of Object.entries(res.headers)) {
          if (value !== undefined) flat[name] = Array.isArray(value) ? value.join(', ') : value;
        }

        resolve({
          status: res.statusCode ?? 0,
          headers: flat,
          body: Buffer.concat(chunks).toString('utf8'),
        });
      });
    });

    req.on('error', reject);
    req.end(body === undefined ? undefined : Buffer.from(body));
  });
}

/** Case-insensitive merge: an override replaces the header of the same name. */
function mergeHeaders(
  base: Readonly<Record<string, string>>,
  overrides: Readonly<Record<string, string>> = {},
): Record<string, string> {
  const merged: Record<string, string> = {};
  const lowered = new Map(Object.keys(overrides).map((name) => [name.toLowerCase(), name]));

  for (const [name, value] of Object.entries(base)) {
    if (!lowered.has(name.toLowerCase())) merged[name] = value;
  }

  for (const [name, value] of Object.entries(overrides)) {
    // An empty override drops the header (a client that leaves it out).
    if (value !== '') merged[name] = value;
  }

  return merged;
}

/** A multipart/form-data body with the fields in order and the file last, as a browser form sends it. */
function formBody(
  fields: Readonly<Record<string, string>>,
  file: Uint8Array,
): { body: Buffer; contentType: string } {
  const boundary = `----uploads${randomUUID().replaceAll('-', '')}`;
  const parts: Buffer[] = [];

  for (const [name, value] of Object.entries(fields)) {
    parts.push(
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`,
      ),
    );
  }

  parts.push(
    Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="upload.bin"\r\nContent-Type: application/octet-stream\r\n\r\n`,
    ),
    Buffer.from(file),
    Buffer.from(`\r\n--${boundary}--\r\n`),
  );

  return { body: Buffer.concat(parts), contentType: `multipart/form-data; boundary=${boundary}` };
}

/** Perform a presigned upload as a browser would; the conformance suite's `send` hook. */
export async function sendPresigned(
  upload: PresignedUpload,
  input: PresignedSendInput,
): Promise<{ readonly status: number; readonly body: string }> {
  if (upload.kind === 'put') {
    const headers = mergeHeaders(upload.headers, input.headers);
    const names = Object.keys(headers).map((name) => name.toLowerCase());

    // A browser always sends the length; a request that asks for chunked
    // transfer instead goes out chunked, with no Content-Length at all.
    if (!names.includes('content-length') && !names.includes('transfer-encoding'))
      headers['Content-Length'] = String(input.body.length);

    return raw('PUT', upload.url, headers, input.body);
  }

  const fields: Record<string, string> = { ...upload.fields };

  for (const [name, value] of Object.entries(input.fields ?? {})) fields[name] = value;

  const form = formBody(fields, input.body);

  return raw(
    'POST',
    upload.url,
    { 'Content-Type': form.contentType, 'Content-Length': String(form.body.length) },
    form.body,
  );
}

/** A path-style object URL on the store, with no signature. */
export function objectUrl(endpoint: string, bucket: string, key: string): string {
  return `${endpoint}/${bucket}/${key.split('/').map(encodeURIComponent).join('/')}`;
}

export async function fetchDownload(
  url: string,
): Promise<{ readonly status: number; readonly headers: Readonly<Record<string, string>> }> {
  const response = await raw('GET', url, {});

  return { status: response.status, headers: response.headers };
}

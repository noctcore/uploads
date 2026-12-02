// U3: HTML or SVG renamed to .png (stored XSS).
//
// A document uploaded as image/png passes every metadata check and runs
// script when a browser renders it inline.
//
// Stopped by: seal.ts (the sniff runs on the sealed copy; the extension and
//   the stored type come from the sniffed type), policy.ts (SVG, HTML and
//   other active types refused unless allowActiveContent names a reason) and
//   sniff.ts `looksActive` for unsniffable types.
// Learn: The attack table, U3 (/uploads/learn/attacks/#u3)
import { describe, expect, it } from 'vitest';

import { definePolicy, mib, UploadsConfigError } from '../../src';
import { bodyOf, HTML, JPEG, PNG, presignedUpload, rig, SVG, type Rig } from '../support';

const ascii = (text: string) => new TextEncoder().encode(text);

function utf16le(text: string): Uint8Array {
  return Uint8Array.from([0xff, 0xfe, ...[...ascii(text)].flatMap((byte) => [byte, 0])]);
}

/** A proxied upload of `bytes` declared as the unsniffable text/plain. */
async function receiveText(r: Rig, bytes: Uint8Array) {
  const intent = await r.uploads.intent(r.document, {
    principalId: 'u',
    scope: 't',
    size: bytes.length,
    type: 'text/plain',
  });

  if (!intent.ok) throw new Error(intent.reason);

  return r.uploads.receive(r.document, {
    grant: intent.grant,
    contentType: 'application/octet-stream',
    contentLength: bytes.length,
    body: bodyOf(bytes),
  });
}

describe('U3 renamed-html-refused-at-commit', () => {
  it('refuses HTML declared as image/png and leaves nothing behind', async () => {
    const r = await rig();
    const grant = await presignedUpload(r, HTML);

    expect(await r.uploads.commit(r.avatar, { grant, principalId: 'user-1' })).toEqual({
      ok: false,
      reason: 'signature',
    });

    expect(r.store.keys()).toEqual([]);
  });

  it('refuses an SVG declared as image/png', async () => {
    const r = await rig();
    const grant = await presignedUpload(r, SVG);

    expect(await r.uploads.commit(r.avatar, { grant, principalId: 'user-1' })).toEqual({
      ok: false,
      reason: 'signature',
    });
  });

  it('refuses HTML declared as an unsniffable text/plain', async () => {
    const r = await rig();

    const intent = await r.uploads.intent(r.document, {
      principalId: 'u',
      scope: 't',
      size: HTML.length,
      type: 'text/plain',
    });

    if (!intent.ok) throw new Error(intent.reason);

    const result = await r.uploads.receive(r.document, {
      grant: intent.grant,
      contentType: 'application/octet-stream',
      contentLength: HTML.length,
      body: bodyOf(HTML),
    });

    expect(result).toEqual({ ok: false, reason: 'type' });
    expect(r.store.keys()).toEqual([]);
  });

  // Starts that a list of a few tag names missed: an XML declaration, a
  // doctype, a leading comment, a namespaced tag, tags outside the list and
  // UTF-16 text behind a byte order mark.
  const smuggled: Record<string, Uint8Array> = {
    'an XML declaration before SVG': ascii(
      '<?xml version="1.0" encoding="UTF-8"?>\n<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)">',
    ),
    'an SVG doctype': ascii(
      '<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "http://www.w3.org/Graphics/SVG/1.1/DTD/svg11.dtd"><svg onload=alert(1)>',
    ),
    'a leading HTML comment': ascii('<!-- hi --><html><script>alert(1)</script></html>'),
    'a namespaced script tag': ascii(
      '<a:script xmlns:a="http://www.w3.org/1999/xhtml">alert(1)</a:script>',
    ),
    'an img tag': ascii('<img src=x onerror=alert(1)>'),
    'a bare svg tag': ascii('<svg onload=alert(1)>'),
    'UTF-16LE with a byte order mark': utf16le('<html><script>alert(1)</script>'),
  };

  for (const [name, bytes] of Object.entries(smuggled)) {
    it(`refuses ${name} declared as an unsniffable text/plain`, async () => {
      const r = await rig();

      expect(await receiveText(r, bytes)).toEqual({ ok: false, reason: 'type' });
      expect(r.store.keys()).toEqual([]);
    });
  }

  it('stores what the bytes are, not what was declared: JPEG bytes declared as PNG become .jpg image/jpeg', async () => {
    const r = await rig();
    const grant = await presignedUpload(r, JPEG, { type: 'image/png' });
    const result = await r.uploads.commit(r.avatar, { grant, principalId: 'user-1' });

    expect(result).toMatchObject({ ok: true, type: 'image/jpeg' });
    expect(result.ok && result.key.endsWith('.jpg')).toBe(true);
    expect((await r.store.head(result.ok ? result.key : ''))?.contentType).toBe('image/jpeg');
  });

  it('a real PNG commits as .png', async () => {
    const r = await rig();
    const grant = await presignedUpload(r, PNG);
    const result = await r.uploads.commit(r.avatar, { grant, principalId: 'user-1' });

    expect(result).toMatchObject({ ok: true, type: 'image/png' });
  });
});

describe('U3 svg-refused-by-default', () => {
  for (const type of ['image/svg+xml', 'text/html', 'application/xhtml+xml', 'image/*']) {
    it(`definePolicy refuses ${type}`, () => {
      expect(() =>
        definePolicy('bad', {
          prefix: 'bad',
          types: { [type]: { kind: 'unsniffable', reason: 'x', ext: 'x' } },
          maxBytes: mib(1),
          shapes: ['proxied'],
          scan: 'required',
        }),
      ).toThrow(UploadsConfigError);
    });
  }

  it('admits SVG only with a named allowActiveContent reason', () => {
    const policy = definePolicy('icons', {
      prefix: 'icons',
      types: { 'image/svg+xml': { kind: 'unsniffable', reason: 'sanitized upstream', ext: 'svg' } },
      maxBytes: mib(1),
      shapes: ['proxied'],
      scan: 'required',
      allowActiveContent: 'admin-only icon set, served from a sandboxed domain',
    });

    expect(policy.types.has('image/svg+xml')).toBe(true);
  });
});

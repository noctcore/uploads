// U5: path traversal or key choice through the filename.
//
// An app that builds keys from `req.file.originalname` lets a client write
// `../../avatars/admin.png` or overwrite someone else's object.
//
// Stopped by: keys.ts (keys are built only from the policy prefix, the
//   validated scope (never a Windows device name), a random UUID and the
//   checked type's extension; no API takes a filename) and display-name.ts
//   (the original name is reduced to a display string used only in
//   Content-Disposition).
// Learn: The attack table, U5 (/uploads/learn/attacks/#u5)
import { randomUUID } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import { definePolicy, displayName, UploadsUsageError } from '../../src';
import { contentDisposition } from '../../src/display-name';
import { avatarIntent, PNG, presignedUpload, rig } from '../support';

describe('U5 filename-with-dotdot-never-reaches-key', () => {
  it('a committed key is prefix/scope/uuid.ext and nothing the client chose', async () => {
    const r = await rig();

    const grant = await presignedUpload(r, PNG, {
      ...({ filename: '../../avatars/admin.png' } as object),
    });

    const result = await r.uploads.commit(r.avatar, { grant, principalId: 'user-1' });

    expect(result.ok && result.key).toMatch(
      /^avatars\/user-1\/[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.png$/u,
    );

    expect(r.store.keys().some((key) => key.includes('..') || key.includes('admin'))).toBe(false);
  });

  it('refuses a scope with separators or dots', async () => {
    const r = await rig();

    for (const scope of ['../admin', 'a/b', 'a\\b', '..', '', 'x'.repeat(65), 'a\u0000b']) {
      await expect(r.uploads.intent(r.avatar, avatarIntent(PNG, { scope }))).rejects.toThrow(
        UploadsUsageError,
      );
    }
  });

  it('refuses a Windows device name as a scope or a prefix, on every OS', async () => {
    const r = await rig();
    const devices = ['CON', 'con', 'Prn', 'aux', 'NUL', 'nul', 'COM1', 'com9', 'LPT1', 'lpt9'];

    for (const scope of devices) {
      await expect(r.uploads.intent(r.avatar, avatarIntent(PNG, { scope }))).rejects.toThrow(
        /device name/u,
      );

      expect(r.uploads.parseKey(r.avatar, `avatars/${scope}/${randomUUID()}.png`)).toBeNull();
    }

    for (const prefix of ['con', 'nul', 'com1', 'lpt9']) {
      expect(() =>
        definePolicy('p', {
          prefix,
          types: { 'image/png': 'sniffed' },
          maxBytes: 10,
          shapes: ['proxied'],
          scan: 'required',
        }),
      ).toThrow(/device name/u);
    }

    // Names that only start like a device are ordinary scopes.
    for (const scope of ['console', 'com10', 'nullable', 'auxiliary']) {
      await expect(r.uploads.intent(r.avatar, avatarIntent(PNG, { scope }))).resolves.toMatchObject(
        { ok: true },
      );
    }
  });

  it('displayName strips path segments, control characters and bidi overrides', () => {
    expect(displayName('../../etc/passwd')).toBe('passwd');
    expect(displayName('C:\\Users\\x\\report.pdf')).toBe('report.pdf');
    expect(displayName('a\r\nSet-Cookie: x=1.txt')).toBe('aSet-Cookie: x=1.txt');
    expect(displayName('invoice\u202Efdp.exe')).toBe('invoicefdp.exe');
    expect(displayName('..')).toBe('file');

    expect(new TextEncoder().encode(displayName('\u00e9'.repeat(300))).length).toBeLessThanOrEqual(
      255,
    );
  });

  it('Content-Disposition carries an ASCII fallback and an RFC 5987 filename*, never raw CR/LF or quotes', () => {
    const value = contentDisposition('attachment', 'Zażółć "gęślą"\r\n.pdf');

    expect(value).toBe(
      `attachment; filename="Zazoc _gesla_.pdf"; filename*=UTF-8''Za%C5%BC%C3%B3%C5%82%C4%87%20%22g%C4%99%C5%9Bl%C4%85%22.pdf`,
    );

    expect(value).not.toMatch(/[\r\n]/u);
  });
});

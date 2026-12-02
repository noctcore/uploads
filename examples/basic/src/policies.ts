// The two upload policies: what each upload may be, decided once.
import { definePolicy, kib, mib, minutes, unsniffable } from '@noctcore/uploads';

/** Profile pictures: the browser uploads straight to the bucket, then the app commits. */
export const avatar = definePolicy('avatar', {
  prefix: 'avatars',
  types: { 'image/png': 'sniffed', 'image/jpeg': 'sniffed', 'image/webp': 'sniffed' },
  maxBytes: mib(1),
  shapes: ['presigned'],
  scan: 'required',
  grantTtl: minutes(5),
  // Inline is allowed because every type is a sniffed image.
  serve: { disposition: 'inline' },
});

/** Documents: streamed through the API, scanned by clamd, always served as attachments. */
export const document = definePolicy('document', {
  prefix: 'docs',
  types: {
    'application/pdf': 'sniffed',
    'text/plain': unsniffable('no magic number; served as an attachment'),
  },
  // Below clamd's StreamMaxLength (2 MiB in docker/clamd/clamd.conf); boot refuses more.
  maxBytes: kib(1536),
  shapes: ['proxied'],
  scan: 'required',
});

export const policies = [avatar, document];

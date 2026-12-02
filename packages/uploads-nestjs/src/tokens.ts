/**
 * The DI token of the uploads service.
 *
 * A string, not a `Symbol()`: an app that loads both the ESM and the CJS build
 * of this package would get two different symbols and a provider nobody can
 * find. A string names the same provider from either build.
 */
import { Inject } from '@nestjs/common';

/** The token of the `Uploads` instance `UploadsModule` creates. */
export const UPLOADS = 'noctcore.uploads:instance';

/** Injects the `Uploads` instance: `constructor(@InjectUploads() uploads: Uploads)`. */
export function InjectUploads(): PropertyDecorator & ParameterDecorator {
  return Inject(UPLOADS);
}

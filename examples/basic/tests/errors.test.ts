// The filter that answers an upload outage: 503 with the retryable flag, and
// nothing written once the response has started.
import type { ArgumentsHost } from '@nestjs/common';
import { UploadsUnavailableError } from '@noctcore/uploads';
import { describe, expect, it } from 'vitest';

import { UploadsUnavailableFilter } from '../src/errors';

function hostFor(response: Record<string, unknown>): ArgumentsHost {
  return { switchToHttp: () => ({ getResponse: () => response }) } as unknown as ArgumentsHost;
}

const outage = new UploadsUnavailableError('object_store', 'store down', { retryable: true });

describe('UploadsUnavailableFilter', () => {
  it('answers 503 unavailable with the retryable flag', () => {
    const written: Record<string, unknown> = {};

    new UploadsUnavailableFilter().catch(
      outage,
      hostFor({
        headersSent: false,
        setHeader: (name: string, value: string) => (written[name] = value),
        end: (payload: string) => (written['body'] = payload),
        set statusCode(value: number) {
          written['status'] = value;
        },
      }),
    );

    expect(written['status']).toBe(503);

    expect(JSON.parse(String(written['body']))).toEqual({
      error: { code: 'unavailable', retryable: true },
    });
  });

  it('writes nothing once the headers went out, and ends the connection', () => {
    let destroyed = 0;

    const response = {
      headersSent: true,
      setHeader: () => {
        throw new Error('ERR_HTTP_HEADERS_SENT');
      },
      end: () => {
        throw new Error('wrote a body into a started response');
      },
      destroy: () => (destroyed += 1),
      set statusCode(_value: number) {
        throw new Error('set a status on a started response');
      },
    };

    expect(() => new UploadsUnavailableFilter().catch(outage, hostFor(response))).not.toThrow();
    expect(destroyed).toBe(1);
  });
});

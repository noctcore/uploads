import type { S3Client } from '@aws-sdk/client-s3';

/**
 * A stand-in S3Client for unit tests: each command goes to the handler named
 * after its class (`HeadObjectCommand`, ...), with the command input. A
 * handler throws to answer with an error; `s3Error` builds one shaped like the
 * SDK's.
 */
export type Handler = (input: Record<string, unknown>) => unknown;

export interface StubClient {
  readonly client: S3Client;
  readonly calls: { readonly command: string; readonly input: Record<string, unknown> }[];
}

export function stubClient(handlers: Readonly<Record<string, Handler>>): StubClient {
  const calls: StubClient['calls'] = [];

  const client = {
    send(command: { constructor: { name: string }; input: Record<string, unknown> }) {
      const name = command.constructor.name;

      calls.push({ command: name, input: command.input });

      const handler = handlers[name];

      if (handler === undefined) return Promise.reject(new Error(`no stub for ${name}`));

      try {
        return Promise.resolve(handler(command.input));
      } catch (error) {
        return Promise.reject(error instanceof Error ? error : new Error(String(error)));
      }
    },
  } as unknown as S3Client;

  return { client, calls };
}

/** An error shaped like the SDK's service exceptions (status in $metadata, code in name and Code). */
export function s3Error(status: number, code: string): Error {
  return Object.assign(new Error(code), {
    name: code,
    Code: code,
    $metadata: { httpStatusCode: status },
  });
}

/** An error with no HTTP response, like a refused connection or a timeout. */
export function networkError(): Error {
  return Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:9'), { code: 'ECONNREFUSED' });
}

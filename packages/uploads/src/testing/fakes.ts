/**
 * Fakes for unit tests: a clock that moves only when told, an audit hook that
 * records, a scanner with a scripted verdict and an epoch fence a test can
 * bump. They exist so tests prove timing and revocation rules without
 * sleeping and without a real scanner.
 */
import type { Readable } from 'node:stream';

import type { AuditHook, UploadsEvent } from '../ports/audit';
import type { Clock } from '../ports/clock';
import type { EpochFence } from '../ports/epoch-fence';
import type { ScanOptions, Scanner, ScanVerdict } from '../ports/scanner';

export interface ManualClock extends Clock {
  advance(ms: number): void;
  set(ms: number): void;
}

export function manualClock(start = Date.UTC(2026, 0, 1)): ManualClock {
  let now = start;

  return {
    now: () => now,
    advance: (ms) => {
      now += ms;
    },
    set: (ms) => {
      now = ms;
    },
  };
}

export interface RecordingAudit extends AuditHook {
  readonly events: UploadsEvent[];
  ofType<T extends UploadsEvent['type']>(type: T): Extract<UploadsEvent, { type: T }>[];
}

export function recordingAudit(): RecordingAudit {
  const events: UploadsEvent[] = [];

  return {
    events,
    record: (event) => {
      events.push(event);
    },
    ofType: <T extends UploadsEvent['type']>(type: T) =>
      events.filter((event): event is Extract<UploadsEvent, { type: T }> => event.type === type),
  };
}

export interface ScriptedScanner extends Scanner {
  /** Bytes each scan read, in order. */
  readonly scanned: Uint8Array[];
  setVerdict(verdict: ScanVerdict | ((bytes: Uint8Array) => ScanVerdict)): void;
}

/** A scanner that reads the whole source and answers the scripted verdict (clean by default). */
export function scriptedScanner(streamMaxBytes = 100 * 1024 * 1024): ScriptedScanner {
  let verdict: ScanVerdict | ((bytes: Uint8Array) => ScanVerdict) = { kind: 'clean' };
  const scanned: Uint8Array[] = [];

  return {
    streamMaxBytes,
    scanned,
    setVerdict: (next) => {
      verdict = next;
    },
    async scan(source: Readable, options: ScanOptions): Promise<ScanVerdict> {
      const chunks: Buffer[] = [];
      let total = 0;

      try {
        for await (const chunk of source as AsyncIterable<Buffer>) {
          total += chunk.length;

          if (total > options.maxBytes) {
            source.destroy();

            return { kind: 'unavailable', reason: 'too_large' };
          }

          chunks.push(chunk);
        }
      } catch {
        return { kind: 'unavailable', reason: 'source_error' };
      }

      const bytes = Buffer.concat(chunks);

      scanned.push(bytes);

      return typeof verdict === 'function' ? verdict(bytes) : verdict;
    },
  };
}

export interface BumpableFence extends EpochFence {
  /** Revoke every outstanding grant of a principal, as logout-all would. */
  bump(principalId: string): void;
}

export function bumpableFence(): BumpableFence {
  const epochs = new Map<string, number>();

  return {
    read: (principalId) => Promise.resolve(epochs.get(principalId) ?? 0),
    bump: (principalId) => {
      epochs.set(principalId, (epochs.get(principalId) ?? 0) + 1);
    },
  };
}

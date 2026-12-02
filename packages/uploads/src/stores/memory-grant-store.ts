/**
 * An in-process grant store for tests and single-process development.
 *
 * It keeps the two properties the lifecycle depends on, single-use `take`
 * and expiry, so the attack tests exercise the real rules. Its scope is
 * `process`: production refuses it at boot, because on several replicas a
 * grant spent on one would still be live on the others.
 */
import { systemClock, type Clock } from '../ports/clock';
import type { GrantStore } from '../ports/grant-store';

export class MemoryGrantStore implements GrantStore {
  readonly scope = 'process' as const;
  private readonly entries = new Map<
    string,
    { readonly record: string; readonly expiresAt: number }
  >();

  constructor(private readonly clock: Clock = systemClock) {}

  get size(): number {
    return this.entries.size;
  }

  create(id: string, record: string, ttlMs: number): Promise<boolean> {
    const now = this.clock.now();
    const existing = this.entries.get(id);

    if (existing !== undefined && existing.expiresAt > now) return Promise.resolve(false);

    this.entries.set(id, { record, expiresAt: now + ttlMs });

    return Promise.resolve(true);
  }

  take(id: string): Promise<string | null> {
    const entry = this.entries.get(id);

    this.entries.delete(id);

    return Promise.resolve(
      entry === undefined || entry.expiresAt <= this.clock.now() ? null : entry.record,
    );
  }
}

export function memoryGrantStore(clock: Clock = systemClock): MemoryGrantStore {
  return new MemoryGrantStore(clock);
}

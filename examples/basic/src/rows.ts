// The app's own records: which avatar each user has and which documents they
// uploaded. In memory for the example; a real app keeps these rows in its
// database. They are also the claim index the orphan sweeps ask: an object no
// row points at is an orphan.
import { createHash } from 'node:crypto';

import { Global, Injectable, Module } from '@nestjs/common';
import type { ClaimIndex } from '@noctcore/uploads';

export interface DocumentRow {
  readonly id: string;
  readonly ownerId: string;
  readonly key: string;
  readonly name: string;
  readonly size: number;
  readonly type: string;
}

@Injectable()
export class Rows {
  /** userId -> avatar key */
  readonly avatars = new Map<string, string>();
  readonly documents = new Map<string, DocumentRow>();
  /**
   * sha256(grant) -> what the intent handler knew: the display name. An
   * example only: an intent that is never uploaded stays here until restart.
   * A real app keeps this in its database or in Redis with the grant's TTL.
   */
  private readonly pending = new Map<string, { readonly name: string }>();

  rememberIntent(grant: string, name: string): void {
    this.pending.set(hash(grant), { name });
  }

  takeIntent(grant: string): { readonly name: string } | null {
    const id = hash(grant);
    const found = this.pending.get(id) ?? null;

    this.pending.delete(id);

    return found;
  }

  documentsOf(ownerId: string): DocumentRow[] {
    return [...this.documents.values()].filter((row) => row.ownerId === ownerId);
  }
}

function hash(grant: string): string {
  return createHash('sha256').update(grant).digest('hex');
}

export const AVATAR_CLAIMS = 'example.avatar-claims';
export const DOCUMENT_CLAIMS = 'example.document-claims';

function claims(keys: () => Iterable<string>): ClaimIndex {
  return {
    claimed: (asked) => {
      const held = new Set(keys());

      return Promise.resolve(new Set(asked.filter((key) => held.has(key))));
    },
  };
}

@Global()
@Module({
  providers: [
    Rows,
    {
      provide: AVATAR_CLAIMS,
      inject: [Rows],
      useFactory: (rows: Rows): ClaimIndex => claims(() => rows.avatars.values()),
    },
    {
      provide: DOCUMENT_CLAIMS,
      inject: [Rows],
      useFactory: (rows: Rows): ClaimIndex =>
        claims(() => [...rows.documents.values()].map((row) => row.key)),
    },
  ],
  exports: [Rows, AVATAR_CLAIMS, DOCUMENT_CLAIMS],
})
export class RowsModule {}

/**
 * Which sealed keys the app's own rows still name.
 *
 * The orphan reconciler deletes objects that nothing references. Only the app
 * knows what references an object (an avatar column, a document row), so it
 * answers through this port. The package never keeps a reverse index of its
 * own: the gap between a commit and the app's row is covered by the age
 * floor, which is the only thing that keeps a reconciler from deleting an
 * upload whose row is still being written.
 */
export interface ClaimIndex {
  /**
   * The subset of `keys` that some row still names. Called with at most 500
   * keys at a time. A key missing from the answer is deleted when the
   * reconciler is armed, so an implementation that cannot answer must throw,
   * never return an empty set.
   */
  claimed(keys: readonly string[]): Promise<ReadonlySet<string>>;
}

/**
 * The malware scanner seam, fail closed by type.
 *
 * A scanner that cannot judge a file (down, timed out, over its stream limit,
 * an answer it did not understand) must not let the file through. Every such
 * case is a verdict of its own (`unavailable`, with the reason) rather than an
 * exception, so a caller that forgets a catch still refuses.
 */
import type { Readable } from 'node:stream';

/**
 * Why a scan has no verdict. All of them refuse the upload.
 *
 * - connect_failed: nothing accepted the connection.
 * - timeout: no connection in time, or the scanner went quiet mid-scan.
 * - connection_closed: the scanner dropped the connection without a verdict.
 * - too_large: the bytes are over the scanner's stream limit.
 * - scanner_error: the scanner answered with an error of its own.
 * - unexpected_reply: the scanner answered something that is no verdict.
 * - source_error: the bytes being scanned failed to read.
 * - source_stalled: the bytes stopped arriving for longer than the idle budget.
 * - aborted: the caller's signal fired.
 */
export type ScanUnavailableReason =
  | 'connect_failed'
  | 'timeout'
  | 'connection_closed'
  | 'too_large'
  | 'scanner_error'
  | 'unexpected_reply'
  | 'source_error'
  | 'source_stalled'
  | 'aborted';

export type ScanVerdict =
  | { readonly kind: 'clean' }
  | { readonly kind: 'infected'; readonly signature: string }
  | { readonly kind: 'unavailable'; readonly reason: ScanUnavailableReason };

export interface ScanOptions {
  /** The most bytes the caller will send; a longer source is `too_large`. */
  readonly maxBytes: number;
  readonly signal?: AbortSignal;
}

export interface Scanner {
  /**
   * The largest stream the scanner accepts (clamd's `StreamMaxLength`). Boot
   * refuses a `scan: 'required'` policy whose `maxBytes` is above it, so a
   * file is never refused only because it is large.
   */
  readonly streamMaxBytes: number;
  /**
   * Read `source` to its end and judge it. Never throws for a scan that
   * failed; returns `unavailable` instead. May destroy `source` when it stops
   * early.
   */
  scan(source: Readable, options: ScanOptions): Promise<ScanVerdict>;
}

/** Written out with a reason when an app runs without a scanner, and logged at boot. */
export interface ScannerOff {
  readonly off: string;
}

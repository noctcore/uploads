/**
 * Sizes and durations written with their unit.
 *
 * `maxBytes: 5242880` and `grantTtl: 300` invite the classic slip of a
 * kilobyte read as a mebibyte or seconds read as milliseconds. Every size in
 * the package is bytes and every duration is milliseconds; these helpers make
 * the unit visible where the number is written.
 */
export const kib = (n: number): number => n * 1024;
export const mib = (n: number): number => n * 1024 * 1024;
export const seconds = (n: number): number => n * 1000;
export const minutes = (n: number): number => n * 60_000;
export const hours = (n: number): number => n * 3_600_000;

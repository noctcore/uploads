// Swaps a directory for a symlink to `outside` and back, as fast as it can,
// for `ms` milliseconds: the real directory keeps its inode while it is away.
import { renameSync, symlinkSync, unlinkSync } from 'node:fs';
import process from 'node:process';

const [dir, outside, ms] = process.argv.slice(2);
const end = Date.now() + Number(ms);
let swaps = 0;

while (Date.now() < end) {
  try {
    renameSync(dir, `${dir}.real`);
    symlinkSync(outside, dir, 'dir');
    swaps += 1;
  } catch {
    // No symlink privilege (Windows) or a lost race with ourselves: try again.
  }

  try {
    unlinkSync(dir);
  } catch {
    // Nothing linked this round.
  }

  try {
    renameSync(`${dir}.real`, dir);
  } catch {
    // Not moved this round.
  }
}

process.stdout.write(String(swaps));

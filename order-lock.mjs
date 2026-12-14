import { createHash } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export function claimOrderLock(directory, ...identityKey) {
  const lockDirectory = join(directory, 'order-locks');
  mkdirSync(lockDirectory, { recursive: true, mode: 0o700 });
  const key = createHash('sha256').update(JSON.stringify(identityKey)).digest('hex');
  const db = new DatabaseSync(join(lockDirectory, key + '.sqlite'), { timeout: 0 });
  try {
    db.exec('BEGIN IMMEDIATE');
  } catch (error) {
    db.close();
    if (error.errcode === 5) return null;
    throw error;
  }
  // Keep the file stable so all processes contend for the same OS lock.
  return () => db.close();
}

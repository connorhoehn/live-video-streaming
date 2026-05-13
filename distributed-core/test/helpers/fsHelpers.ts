/**
 * Filesystem helpers for tests.
 *
 * Provides temp directory and temp file path generators that avoid
 * collisions across concurrent test workers.
 */

import os from 'os';
import path from 'path';
import { randomUUID } from 'crypto';

/**
 * Returns a unique temp directory path for test use.
 * Pattern: `os.tmpdir()/checkpoint-test-{UUID}`
 *
 * Caller is responsible for creation and cleanup.
 */
export function tmpDir(): string {
  return path.join(os.tmpdir(), `checkpoint-test-${randomUUID()}`);
}

/**
 * Returns a unique temp file path for test use.
 * Pattern: `os.tmpdir()/{prefix}-{UUID}.wal`
 *
 * Caller is responsible for creation and cleanup.
 */
export function tmpFilePath(prefix = 'walfile-test'): string {
  return path.join(os.tmpdir(), `${prefix}-${randomUUID()}.wal`);
}

/**
 * Returns a unique temp WAL file path for test use.
 * Pattern: `os.tmpdir()/wal-snap-test-{UUID}{suffix}.wal`
 *
 * Caller is responsible for creation and cleanup.
 *
 * @param suffix - Optional suffix to append before the .wal extension
 */
export function tmpPath(suffix = ''): string {
  return path.join(os.tmpdir(), `wal-snap-test-${randomUUID()}${suffix}.wal`);
}

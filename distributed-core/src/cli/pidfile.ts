/**
 * PID file management for daemon mode.
 *
 * Provides stale-PID detection and atomic writes so init systems
 * (systemd, supervisor, launchd) can reliably track the dcore process.
 */

import * as fs from 'fs';
import * as fsp from 'fs/promises';
import * as path from 'path';
import { atomicWriteFile } from '../persistence/atomicWrite';

/**
 * Check whether a process with the given PID is currently running.
 */
export function isPidRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * Read the PID from a file. Returns null if the file does not exist
 * or contains invalid content.
 */
export async function readPidFile(filePath: string): Promise<number | null> {
  try {
    const content = await fsp.readFile(filePath, 'utf-8');
    const pid = parseInt(content.trim(), 10);
    return isNaN(pid) ? null : pid;
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
}

/**
 * Write the current process PID to a file atomically.
 *
 * If the file already exists and the PID it contains belongs to a running
 * process, throws an error (another dcore instance is running). Stale PID
 * files (from a crashed process) are silently overwritten.
 */
export async function writePidFile(filePath: string): Promise<void> {
  const existing = await readPidFile(filePath);
  if (existing !== null && isPidRunning(existing)) {
    throw new Error(`Another dcore process is running (PID: ${existing})`);
  }

  // Ensure the parent directory exists.
  await fsp.mkdir(path.dirname(filePath), { recursive: true });

  await atomicWriteFile(filePath, async (tmpPath) => {
    await fsp.writeFile(tmpPath, `${process.pid}\n`, 'utf-8');
  });
}

/**
 * Remove the PID file. Silently ignores ENOENT (file already gone).
 */
export async function removePidFile(filePath: string): Promise<void> {
  try {
    await fsp.unlink(filePath);
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
}

/**
 * Synchronous PID file removal for use in process.on('exit') handlers
 * where async operations are not possible.
 */
export function removePidFileSync(filePath: string): void {
  try {
    fs.unlinkSync(filePath);
  } catch {
    // Best-effort cleanup
  }
}

import * as os from 'os';
import * as path from 'path';
import * as fs from 'fs';
import * as fsp from 'fs/promises';
import {
  isPidRunning,
  readPidFile,
  writePidFile,
  removePidFile,
  removePidFileSync,
} from '../../../src/cli/pidfile';

describe('PID File Management', () => {
  const tmpDir = os.tmpdir();
  const pidPath = path.join(tmpDir, `dcore-test-${process.pid}-${Date.now()}.pid`);

  afterEach(async () => {
    // Clean up any leftover PID file after each test.
    try {
      await fsp.unlink(pidPath);
    } catch {
      // ignore
    }
  });

  // ── isPidRunning ────────────────────────────────────────────────────

  describe('isPidRunning', () => {
    it('returns true for the current process', () => {
      expect(isPidRunning(process.pid)).toBe(true);
    });

    it('returns false for a very large nonexistent PID', () => {
      expect(isPidRunning(99999999)).toBe(false);
    });
  });

  // ── writePidFile ────────────────────────────────────────────────────

  describe('writePidFile', () => {
    it('creates a file containing the current process PID', async () => {
      await writePidFile(pidPath);
      const content = await fsp.readFile(pidPath, 'utf-8');
      expect(parseInt(content.trim(), 10)).toBe(process.pid);
    });

    it('overwrites a stale PID file (dead process)', async () => {
      // Write a fake PID that is not running.
      await fsp.writeFile(pidPath, '99999999\n', 'utf-8');

      await writePidFile(pidPath);
      const content = await fsp.readFile(pidPath, 'utf-8');
      expect(parseInt(content.trim(), 10)).toBe(process.pid);
    });

    it('throws if the PID file contains a running process PID', async () => {
      // Write the current (live) PID so writePidFile sees a live process.
      await fsp.writeFile(pidPath, `${process.pid}\n`, 'utf-8');

      await expect(writePidFile(pidPath)).rejects.toThrow(
        /Another dcore process is running/,
      );
    });
  });

  // ── readPidFile ─────────────────────────────────────────────────────

  describe('readPidFile', () => {
    it('returns null for a nonexistent file', async () => {
      const result = await readPidFile(path.join(tmpDir, 'no-such-pidfile.pid'));
      expect(result).toBeNull();
    });

    it('returns null for a file with non-numeric content', async () => {
      await fsp.writeFile(pidPath, 'not-a-number\n', 'utf-8');
      const result = await readPidFile(pidPath);
      expect(result).toBeNull();
    });

    it('returns the PID number for a valid file', async () => {
      await fsp.writeFile(pidPath, '42\n', 'utf-8');
      const result = await readPidFile(pidPath);
      expect(result).toBe(42);
    });
  });

  // ── removePidFile ───────────────────────────────────────────────────

  describe('removePidFile', () => {
    it('deletes an existing PID file', async () => {
      await fsp.writeFile(pidPath, `${process.pid}\n`, 'utf-8');
      await removePidFile(pidPath);
      await expect(fsp.access(pidPath)).rejects.toThrow();
    });

    it('does not throw when the file does not exist', async () => {
      await expect(
        removePidFile(path.join(tmpDir, 'nonexistent-pidfile.pid')),
      ).resolves.toBeUndefined();
    });
  });

  // ── removePidFileSync ───────────────────────────────────────────────

  describe('removePidFileSync', () => {
    it('does not throw when the file does not exist', () => {
      expect(() =>
        removePidFileSync(path.join(tmpDir, 'nonexistent-pidfile-sync.pid')),
      ).not.toThrow();
    });
  });
});

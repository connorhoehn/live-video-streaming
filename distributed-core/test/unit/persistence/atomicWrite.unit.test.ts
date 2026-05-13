/**
 * Unit tests for `atomicWriteFile` and `fsyncFile`.
 *
 * Covers:
 *   - atomicWriteFile: success path (content written, temp file removed)
 *   - atomicWriteFile: writer throws — finalPath untouched, temp cleaned up, error re-thrown
 *   - fsyncFile: syncs an existing file without throwing
 *   - fsyncFile: throws when the file does not exist
 */

import fs from 'fs/promises';
import path from 'path';
import { atomicWriteFile, fsyncFile } from '../../../src/persistence/atomicWrite';
import { tmpDir } from '../../helpers/fsHelpers';

describe('atomicWriteFile', () => {
  let dir: string;

  beforeEach(async () => {
    dir = tmpDir();
    await fs.mkdir(dir, { recursive: true });
  });

  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  it('writes the content to finalPath and removes the temp file', async () => {
    const finalPath = path.join(dir, 'output.json');
    await atomicWriteFile(finalPath, async (tmp) => {
      await fs.writeFile(tmp, JSON.stringify({ ok: true }));
    });

    const content = await fs.readFile(finalPath, 'utf-8');
    expect(JSON.parse(content)).toEqual({ ok: true });

    // Temp file (pid.tmp pattern) should be gone
    const files = await fs.readdir(dir);
    expect(files.filter((f) => f.endsWith('.tmp'))).toHaveLength(0);
  });

  it('does not overwrite finalPath when the writer throws', async () => {
    const finalPath = path.join(dir, 'safe.json');
    // Write a "good" file first
    await fs.writeFile(finalPath, JSON.stringify({ original: true }));

    await expect(
      atomicWriteFile(finalPath, async (tmp) => {
        await fs.writeFile(tmp, 'partial content');
        throw new Error('disk full');
      }),
    ).rejects.toThrow('disk full');

    // The original file must be untouched
    const content = await fs.readFile(finalPath, 'utf-8');
    expect(JSON.parse(content)).toEqual({ original: true });
  });

  it('removes the temp file when the writer throws', async () => {
    const finalPath = path.join(dir, 'ephemeral.json');

    await expect(
      atomicWriteFile(finalPath, async (tmp) => {
        await fs.writeFile(tmp, 'scratch');
        throw new Error('intentional error');
      }),
    ).rejects.toThrow();

    const files = await fs.readdir(dir);
    expect(files.filter((f) => f.endsWith('.tmp'))).toHaveLength(0);
  });

  it('re-throws the exact error from the writer', async () => {
    const sentinel = new TypeError('sentinel-error');
    await expect(
      atomicWriteFile(path.join(dir, 'x.json'), async () => { throw sentinel; }),
    ).rejects.toBe(sentinel);
  });

  it('creates intermediate directories implicitly via the writer', async () => {
    // The writer can do mkdir inside; atomicWriteFile itself does not restrict this.
    const finalPath = path.join(dir, 'nested', 'file.json');
    await fs.mkdir(path.dirname(finalPath), { recursive: true });

    await atomicWriteFile(finalPath, async (tmp) => {
      await fs.writeFile(tmp, '"nested"');
    });

    expect(await fs.readFile(finalPath, 'utf-8')).toBe('"nested"');
  });
});

describe('fsyncFile', () => {
  let dir: string;

  beforeEach(async () => {
    dir = tmpDir();
    await fs.mkdir(dir, { recursive: true });
  });

  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  it('resolves successfully for an existing file', async () => {
    const filePath = path.join(dir, 'sync-me.dat');
    await fs.writeFile(filePath, Buffer.alloc(64, 0xab));
    await expect(fsyncFile(filePath)).resolves.toBeUndefined();
  });

  it('throws when the file does not exist', async () => {
    await expect(fsyncFile(path.join(dir, 'nonexistent.dat'))).rejects.toThrow();
  });
});

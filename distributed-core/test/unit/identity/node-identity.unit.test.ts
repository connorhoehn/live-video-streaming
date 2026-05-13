import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { loadOrCreateNodeId } from '../../../src/identity/NodeIdentity';

describe('loadOrCreateNodeId', () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'node-identity-'));
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it('generates and persists a new id when the file does not exist', async () => {
    const file = path.join(tmpDir, 'node-id');
    const id = await loadOrCreateNodeId(file);

    expect(id).toMatch(/^[0-9a-f]{32}$/);
    const written = await fs.readFile(file, 'utf8');
    expect(written).toBe(id);
  });

  it('returns the same id on subsequent calls', async () => {
    const file = path.join(tmpDir, 'node-id');
    const first = await loadOrCreateNodeId(file);
    const second = await loadOrCreateNodeId(file);

    expect(second).toBe(first);
  });

  it('reads an existing id verbatim', async () => {
    const file = path.join(tmpDir, 'node-id');
    await fs.writeFile(file, 'preexisting-id-abc', 'utf8');

    const id = await loadOrCreateNodeId(file);
    expect(id).toBe('preexisting-id-abc');
  });

  it('trims surrounding whitespace from existing files', async () => {
    const file = path.join(tmpDir, 'node-id');
    await fs.writeFile(file, '  trimmed-id\n', 'utf8');

    const id = await loadOrCreateNodeId(file);
    expect(id).toBe('trimmed-id');
  });

  it('treats an empty / whitespace file as missing and regenerates', async () => {
    const file = path.join(tmpDir, 'node-id');
    await fs.writeFile(file, '   \n', 'utf8');

    const id = await loadOrCreateNodeId(file);
    expect(id).toMatch(/^[0-9a-f]{32}$/);
    const written = await fs.readFile(file, 'utf8');
    expect(written.trim()).toBe(id);
  });

  it('creates parent directories as needed', async () => {
    const file = path.join(tmpDir, 'nested', 'deep', 'node-id');
    const id = await loadOrCreateNodeId(file);

    expect(id).toMatch(/^[0-9a-f]{32}$/);
    const written = await fs.readFile(file, 'utf8');
    expect(written).toBe(id);
  });

  it('does not leak temp files on success', async () => {
    const file = path.join(tmpDir, 'node-id');
    await loadOrCreateNodeId(file);

    const entries = await fs.readdir(tmpDir);
    expect(entries.filter((e) => e.includes('.tmp'))).toEqual([]);
  });

  // ── Audit M10 (v0.3.3): regression guard for concurrent-startup callers ────
  // The implementation relies on `atomicWriteFile` to ensure only one writer
  // produces the final file even under a Promise.all() of fresh callers. This
  // test asserts that all five concurrent calls observe the same id, the file
  // is well-formed, and no `.tmp` files leak after the dust settles.
  it('returns the same id under 5 concurrent calls against the same path', async () => {
    const file = path.join(tmpDir, 'node-id');

    const ids = await Promise.all([
      loadOrCreateNodeId(file),
      loadOrCreateNodeId(file),
      loadOrCreateNodeId(file),
      loadOrCreateNodeId(file),
      loadOrCreateNodeId(file),
    ]);

    // All 5 calls must agree on a single id.
    const unique = new Set(ids);
    expect(unique.size).toBe(1);
    const persistedId = ids[0];
    expect(persistedId).toMatch(/^[0-9a-f]{32}$/);

    // The file on disk must match the agreed id (i.e. the last successful
    // atomic-write was the canonical one — but since all writers picked
    // their own random id, an "only one was actually written" guarantee
    // holds only if subsequent callers read the existing file rather than
    // re-write. Either way, the file's content matches the returned id.
    const written = (await fs.readFile(file, 'utf8')).trim();
    expect(written).toBe(persistedId);

    // No leaked temp files.
    const entries = await fs.readdir(tmpDir);
    expect(entries.filter((e) => e.includes('.tmp'))).toEqual([]);
  });
});

import * as fs from 'fs/promises';
import * as path from 'path';
import { atomicWriteFile } from '../persistence/atomicWrite';
import { createId } from '../common/utils';

/**
 * Per-process cache of in-flight `loadOrCreateNodeId` calls keyed by absolute
 * `filePath`. Coalesces concurrent callers in the same process so a `Promise.all`
 * of 5 fresh calls against the same path generates exactly one id and writes
 * exactly one file. Cross-process safety still relies on the atomic-write
 * (write-temp → fsync → rename) — last writer wins, but the value any caller
 * reads is consistent.
 *
 * Closes audit M10 (v0.3.3): regression guard for concurrent-startup callers.
 */
const inFlightLoads = new Map<string, Promise<string>>();

/**
 * Read a stable node identity from `filePath`, generating and persisting one
 * if the file does not exist. Designed for callers that want a node id that
 * survives process restarts without requiring an external orchestrator to
 * remember it for them.
 *
 * The id is written atomically (write-temp → fsync → rename) so a crash
 * mid-write cannot leave a partial file. The parent directory is created
 * with `recursive: true` if missing.
 *
 * If `filePath` exists but contains an empty / whitespace-only payload it is
 * treated as missing and replaced. Any other read or parse error propagates.
 *
 * Closes gap DC-1.3: stable cluster identity across restarts.
 *
 * @example
 * ```ts
 * import { loadOrCreateNodeId } from 'distributed-core';
 *
 * const id = await loadOrCreateNodeId('/var/lib/social-api/node-id');
 * const node = await createNode({ id, autoStart: true });
 * ```
 */
export async function loadOrCreateNodeId(filePath: string): Promise<string> {
  const absPath = path.resolve(filePath);

  // In-process coalescing: if another caller is already resolving this path,
  // piggyback on their promise. Without this, a Promise.all of 5 fresh
  // callers all observe ENOENT, generate 5 distinct ids, and race to atomic-
  // write 5 different files (last one wins).
  const existing = inFlightLoads.get(absPath);
  if (existing !== undefined) return existing;

  const work = (async () => {
    try {
      try {
        const onDisk = await fs.readFile(filePath, 'utf8');
        const trimmed = onDisk.trim();
        if (trimmed.length > 0) {
          return trimmed;
        }
      } catch (err: unknown) {
        if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
          throw err;
        }
      }

      await fs.mkdir(path.dirname(filePath), { recursive: true });

      const id = createId();
      await atomicWriteFile(filePath, async (tmpPath) => {
        await fs.writeFile(tmpPath, id, 'utf8');
      });
      return id;
    } finally {
      inFlightLoads.delete(absPath);
    }
  })();

  inFlightLoads.set(absPath, work);
  return work;
}

/**
 * Unit tests for HintedHandoffTargetLog — the file-backed CRC-checked store
 * that backs HintedHandoffQueue's durability layer.
 */

import * as fs from 'fs/promises';
import * as path from 'path';
import * as os from 'os';
import { HintedHandoffTargetLog, newHintId, type Hint } from '../../../../src/messaging/handoff/HintedHandoffStore';

async function makeTmpDir(): Promise<string> {
  return await fs.mkdtemp(path.join(os.tmpdir(), 'hh-store-'));
}

describe('HintedHandoffTargetLog', () => {
  let dir: string;

  beforeEach(async () => {
    dir = await makeTmpDir();
  });

  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  it('opens an empty file and reports zero recovered hints', async () => {
    const log = new HintedHandoffTargetLog(dir, 'node-x');
    const recovered = await log.openAndRecover();
    expect(recovered).toEqual([]);
    expect(log.getWriteOffset()).toBe(0);
    await log.close();
  });

  it('appends and recovers a single hint round-trip', async () => {
    const log = new HintedHandoffTargetLog(dir, 'node-x');
    await log.openAndRecover();

    const id = newHintId();
    const now = Date.now();
    const payload = Buffer.from('hello world', 'utf8');
    await log.append(id, 'node-x', now, now + 60_000, payload);
    await log.close();

    const log2 = new HintedHandoffTargetLog(dir, 'node-x');
    const recovered = await log2.openAndRecover();
    expect(recovered).toHaveLength(1);
    expect(recovered[0].hint.id).toBe(id);
    expect(recovered[0].hint.targetNodeId).toBe('node-x');
    expect(recovered[0].hint.enqueuedAt).toBe(now);
    expect(recovered[0].hint.expiresAt).toBe(now + 60_000);
    expect(recovered[0].hint.payload.toString('utf8')).toBe('hello world');
    await log2.close();
  });

  it('appends many hints and recovers them in order', async () => {
    const log = new HintedHandoffTargetLog(dir, 'node-x');
    await log.openAndRecover();

    const ids: string[] = [];
    for (let i = 0; i < 50; i++) {
      const id = newHintId();
      ids.push(id);
      const now = Date.now();
      await log.append(id, 'node-x', now, now + 60_000, Buffer.from(`payload-${i}`));
    }
    await log.close();

    const log2 = new HintedHandoffTargetLog(dir, 'node-x');
    const recovered = await log2.openAndRecover();
    expect(recovered.map(r => r.hint.id)).toEqual(ids);
    for (let i = 0; i < 50; i++) {
      expect(recovered[i].hint.payload.toString('utf8')).toBe(`payload-${i}`);
    }
    await log2.close();
  });

  it('detects CRC corruption and truncates trailing garbage on load', async () => {
    const log = new HintedHandoffTargetLog(dir, 'node-x');
    await log.openAndRecover();
    const now = Date.now();
    await log.append(newHintId(), 'node-x', now, now + 60_000, Buffer.from('a'));
    await log.append(newHintId(), 'node-x', now, now + 60_000, Buffer.from('b'));
    await log.close();

    // Append garbage to simulate a partial trailing write.
    const filePath = path.join(dir, 'handoff-node-x.log');
    const handle = await fs.open(filePath, 'a');
    try {
      await handle.write(Buffer.from([0x01, 0xff, 0xff, 0xff, 0xff, 0x42]), 0, 6);
      await handle.sync();
    } finally {
      await handle.close();
    }

    const sizeBefore = (await fs.stat(filePath)).size;
    const log2 = new HintedHandoffTargetLog(dir, 'node-x');
    const recovered = await log2.openAndRecover();
    expect(recovered).toHaveLength(2);
    const sizeAfter = (await fs.stat(filePath)).size;
    expect(sizeAfter).toBeLessThan(sizeBefore); // truncated
    await log2.close();
  });

  it('detects mid-record CRC bit-flip and truncates from that point', async () => {
    const log = new HintedHandoffTargetLog(dir, 'node-x');
    await log.openAndRecover();
    const now = Date.now();
    const r1 = await log.append(newHintId(), 'node-x', now, now + 60_000, Buffer.from('aaaaaa'));
    const r2 = await log.append(newHintId(), 'node-x', now, now + 60_000, Buffer.from('bbbbbb'));
    await log.close();

    // Flip a byte in the second record's payload region — its CRC will now
    // mismatch.
    const filePath = path.join(dir, 'handoff-node-x.log');
    const handle = await fs.open(filePath, 'r+');
    try {
      const buf = Buffer.alloc(1);
      const flipOffset = r2.offset + 20; // somewhere inside record 2
      await handle.read(buf, 0, 1, flipOffset);
      buf[0] ^= 0xff;
      await handle.write(buf, 0, 1, flipOffset);
      await handle.sync();
    } finally {
      await handle.close();
    }

    const log2 = new HintedHandoffTargetLog(dir, 'node-x');
    const recovered = await log2.openAndRecover();
    // Record 1 still valid, record 2 dropped due to CRC mismatch.
    expect(recovered).toHaveLength(1);
    expect(recovered[0].offset).toBe(r1.offset);
    await log2.close();
  });

  it('compacts away acked hints and resequences offsets', async () => {
    const log = new HintedHandoffTargetLog(dir, 'node-x');
    await log.openAndRecover();
    const now = Date.now();
    await log.append(newHintId(), 'node-x', now, now + 60_000, Buffer.from('a'));
    const keepIdB = newHintId();
    await log.append(keepIdB, 'node-x', now, now + 60_000, Buffer.from('b'));
    await log.append(newHintId(), 'node-x', now, now + 60_000, Buffer.from('c'));

    // Re-read everything via a fresh load so we have StoredHints with offsets.
    await log.close();
    const log2 = new HintedHandoffTargetLog(dir, 'node-x');
    const all = await log2.openAndRecover();

    // Compact down to just hint "b".
    const onlyB = all.filter(h => h.hint.id === keepIdB);
    const compacted = await log2.compact(onlyB);
    expect(compacted).toHaveLength(1);
    expect(compacted[0].offset).toBe(0);
    await log2.close();

    // Reload and verify only "b" survives.
    const log3 = new HintedHandoffTargetLog(dir, 'node-x');
    const after = await log3.openAndRecover();
    expect(after).toHaveLength(1);
    expect(after[0].hint.payload.toString('utf8')).toBe('b');
    await log3.close();
  });

  it('survives repeated open-append-close-reopen cycles', async () => {
    for (let cycle = 0; cycle < 5; cycle++) {
      const log = new HintedHandoffTargetLog(dir, 'node-x');
      const recovered = await log.openAndRecover();
      expect(recovered).toHaveLength(cycle);
      const now = Date.now();
      await log.append(newHintId(), 'node-x', now, now + 60_000, Buffer.from(`cycle-${cycle}`));
      await log.close();
    }

    const log = new HintedHandoffTargetLog(dir, 'node-x');
    const recovered = await log.openAndRecover();
    expect(recovered).toHaveLength(5);
    await log.close();
  });

  // ---------------------------------------------------------------------------
  // QueueStore interface (start / stop / size / drain / ack / nack)
  // ---------------------------------------------------------------------------
  describe('QueueStore interface', () => {
    function makeHint(id: string, payload = 'data'): Hint {
      const now = Date.now();
      return { id, targetNodeId: 'node-q', enqueuedAt: now, expiresAt: now + 60_000, payload: Buffer.from(payload) };
    }

    it('start() opens the file and recovers; second call is idempotent', async () => {
      const log = new HintedHandoffTargetLog(dir, 'node-q');
      await log.start();
      expect(await log.size()).toBe(0);
      // Second start() must be a no-op (idempotency guard).
      await log.start();
      expect(await log.size()).toBe(0);
      await log.stop();
    });

    it('stop() when not yet started returns immediately without error', async () => {
      const log = new HintedHandoffTargetLog(dir, 'node-q');
      await expect(log.stop()).resolves.toBeUndefined();
    });

    it('append(Hint) QueueStore form enqueues and size() reflects count', async () => {
      const log = new HintedHandoffTargetLog(dir, 'node-q');
      await log.start();

      const id1 = newHintId();
      const id2 = newHintId();
      await log.append(makeHint(id1, 'payload-1'));
      await log.append(makeHint(id2, 'payload-2'));

      expect(await log.size()).toBe(2);
      await log.stop();
    });

    it('append(Hint) throws if called before start()', async () => {
      const log = new HintedHandoffTargetLog(dir, 'node-q');
      const hint = makeHint(newHintId());
      await expect(log.append(hint)).rejects.toThrow('start()');
    });

    it('drain() iterates all live hints in FIFO order', async () => {
      const log = new HintedHandoffTargetLog(dir, 'node-q');
      await log.start();
      const ids = [newHintId(), newHintId(), newHintId()];
      for (const id of ids) {
        await log.append(makeHint(id, id));
      }
      const seen: string[] = [];
      for await (const hint of log.drain()) {
        seen.push(hint.id);
      }
      expect(seen).toEqual(ids);
      await log.stop();
    });

    it('ack() removes the hint and compacts the log', async () => {
      const log = new HintedHandoffTargetLog(dir, 'node-q');
      await log.start();
      const id1 = newHintId();
      const id2 = newHintId();
      await log.append(makeHint(id1, 'a'));
      await log.append(makeHint(id2, 'b'));

      await log.ack(id1);
      expect(await log.size()).toBe(1);

      // Reload to verify durable removal.
      await log.stop();
      const log2 = new HintedHandoffTargetLog(dir, 'node-q');
      const recovered = await log2.openAndRecover();
      expect(recovered).toHaveLength(1);
      expect(recovered[0].hint.id).toBe(id2);
      await log2.close();
    });

    it('ack() with unknown id is a no-op', async () => {
      const log = new HintedHandoffTargetLog(dir, 'node-q');
      await log.start();
      await log.append(makeHint(newHintId(), 'x'));
      await log.ack('non-existent-id');
      expect(await log.size()).toBe(1);
      await log.stop();
    });

    it('nack() is a no-op — hint stays in queue', async () => {
      const log = new HintedHandoffTargetLog(dir, 'node-q');
      await log.start();
      const id = newHintId();
      await log.append(makeHint(id, 'nack-me'));
      await log.nack(id);
      expect(await log.size()).toBe(1);
      await log.stop();
    });
  });

  // ---------------------------------------------------------------------------
  // openAndRecover() additional corruption paths
  // ---------------------------------------------------------------------------
  describe('openAndRecover() corruption paths', () => {
    it('truncates at first record with an unknown version byte', async () => {
      const log = new HintedHandoffTargetLog(dir, 'node-v');
      await log.openAndRecover();
      const now = Date.now();
      await log.append(newHintId(), 'node-v', now, now + 60_000, Buffer.from('good'));
      await log.close();

      // Append a record with version byte = 0x02 (unknown).
      const filePath = path.join(dir, 'handoff-node-v.log');
      const handle = await fs.open(filePath, 'a');
      try {
        // version=0x02, bodyLen=0x00000004, body=XXXX, crc=0x00000000
        const fake = Buffer.alloc(10);
        fake.writeUInt8(0x02, 0);         // unknown version
        fake.writeUInt32LE(4, 1);         // bodyLen = 4
        fake.fill(0x42, 5, 9);           // body bytes
        fake.writeUInt32LE(0xdeadbeef, 6); // wrong CRC
        await handle.write(fake);
      } finally {
        await handle.close();
      }

      const log2 = new HintedHandoffTargetLog(dir, 'node-v');
      const recovered = await log2.openAndRecover();
      // Only the valid first record survives; the unknown-version record is truncated.
      expect(recovered).toHaveLength(1);
      await log2.close();
    });

    it('truncates when header JSON cannot be parsed', async () => {
      const log = new HintedHandoffTargetLog(dir, 'node-j');
      await log.openAndRecover();
      const now = Date.now();
      await log.append(newHintId(), 'node-j', now, now + 60_000, Buffer.from('ok'));
      await log.close();

      // Craft a record whose body contains valid framing but invalid JSON in the header.
      const filePath = path.join(dir, 'handoff-node-j.log');
      const { __internals: { crc32: crc32fn } } = await import('../../../../src/messaging/handoff/HintedHandoffStore');
      const badJson = Buffer.from('not-valid-json!!!');
      const hdrLenBuf = Buffer.alloc(4);
      hdrLenBuf.writeUInt32LE(badJson.length, 0);
      const body = Buffer.concat([hdrLenBuf, badJson]);
      const crc = crc32fn(body);
      const totalLen = 1 + 4 + body.length + 4;
      const rec = Buffer.alloc(totalLen);
      rec.writeUInt8(1, 0);
      rec.writeUInt32LE(body.length, 1);
      body.copy(rec, 5);
      rec.writeUInt32LE(crc, 5 + body.length);

      const handle = await fs.open(filePath, 'a');
      try { await handle.write(rec); } finally { await handle.close(); }

      const log2 = new HintedHandoffTargetLog(dir, 'node-j');
      const recovered = await log2.openAndRecover();
      expect(recovered).toHaveLength(1); // only the valid first record
      await log2.close();
    });

    it('rethrows non-ENOENT errors from fs.open in openAndRecover()', async () => {
      // Making the log path a directory causes fs.open('r+') to fail with EISDIR,
      // which is not ENOENT — hitting the rethrow branch in openAndRecover().
      const filePath = path.join(dir, 'handoff-node-err.log');
      await fs.mkdir(filePath);
      const log = new HintedHandoffTargetLog(dir, 'node-err');
      await expect(log.openAndRecover()).rejects.toThrow();
    });
  });
});

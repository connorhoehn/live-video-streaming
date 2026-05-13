/**
 * Coverage-gap tests for WriteAheadLogEntityRegistry.
 * Existing test covers only compact(). This file covers:
 *   - getEntity / getEntityHost (hit, miss, expired TTL)
 *   - getLocalEntities / getAllKnownEntities / getEntitiesByNode / getEntitiesByPrefix
 *   - releaseEntity / updateEntity / transferEntity (happy-path + ownership guards)
 *   - hasSyncAdapter / applyRemoteUpdate (success + error branch)
 *   - getUpdatesAfter / exportSnapshot / importSnapshot
 *   - getCurrentLSN / getWALEntryCount / truncateWALBefore
 *   - createCheckpoint / forceCheckpoint (lsnThreshold gate)
 *   - ensureRunning guard (before start())
 *   - stop() idempotence
 *   - entity:created / entity:deleted / entity:updated / entity:transferred events
 *   - applyRemoteUpdate — error path emits 'error' event
 */

import os from 'os';
import path from 'path';
import fs from 'fs/promises';
import { randomUUID } from 'crypto';
import {
  WriteAheadLogEntityRegistry,
} from '../../../../src/cluster/entity/WriteAheadLogEntityRegistry';
import { EntityUpdate } from '../../../../src/persistence/wal/types';

jest.setTimeout(15000);

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeTmpPath(): string {
  return path.join(os.tmpdir(), randomUUID(), 'entity.wal');
}

async function makeRegistry(
  filePath: string,
  overrides: Record<string, any> = {},
): Promise<WriteAheadLogEntityRegistry> {
  const dir = path.dirname(filePath);
  await fs.mkdir(dir, { recursive: true });
  const registry = new WriteAheadLogEntityRegistry('node-1', {
    filePath,
    syncInterval: 0,
    interval: 0,       // disable periodic checkpoint timer
    lsnThreshold: 0,   // disable auto-checkpoint
    checkpointPath: path.join(path.dirname(filePath), 'checkpoints'),
    ...overrides,
  });
  await registry.start();
  return registry;
}

// Shared cleanup helper used in every afterEach
async function teardown(
  registry: WriteAheadLogEntityRegistry,
  filePath: string,
): Promise<void> {
  await registry.stop().catch(() => {});
  await fs.rm(path.dirname(filePath), { recursive: true, force: true });
}

// ---------------------------------------------------------------------------
// ensureRunning guard + stop idempotence
// ---------------------------------------------------------------------------

describe('WALEntityRegistry — lifecycle guards', () => {
  it('proposeEntity throws when not started', async () => {
    const filePath = makeTmpPath();
    const dir = path.dirname(filePath);
    await fs.mkdir(dir, { recursive: true });
    const registry = new WriteAheadLogEntityRegistry('node-1', {
      filePath,
      syncInterval: 0,
      interval: 0,
      lsnThreshold: 0,
      checkpointPath: path.join(dir, 'checkpoints'),
    });
    await expect(registry.proposeEntity('e1')).rejects.toThrow('is not started');
    await fs.rm(dir, { recursive: true, force: true });
  });

  it('stop() is idempotent (second call is no-op)', async () => {
    const filePath = makeTmpPath();
    const registry = await makeRegistry(filePath);
    await registry.stop();
    await expect(registry.stop()).resolves.toBeUndefined();
    await fs.rm(path.dirname(filePath), { recursive: true, force: true });
  });

  it('start() is idempotent (second call is no-op)', async () => {
    const filePath = makeTmpPath();
    const registry = await makeRegistry(filePath);
    await expect(registry.start()).resolves.toBeUndefined(); // already running
    await teardown(registry, filePath);
  });
});

// ---------------------------------------------------------------------------
// getEntity / getEntityHost
// ---------------------------------------------------------------------------

describe('WALEntityRegistry — getEntity / getEntityHost', () => {
  let filePath: string;
  let registry: WriteAheadLogEntityRegistry;

  beforeEach(async () => {
    filePath = makeTmpPath();
    registry = await makeRegistry(filePath);
  });

  afterEach(async () => { await teardown(registry, filePath); });

  it('getEntity returns null for unknown id', () => {
    expect(registry.getEntity('nope')).toBeNull();
  });

  it('getEntity returns record for known id', async () => {
    await registry.proposeEntity('alpha');
    const rec = registry.getEntity('alpha');
    expect(rec).not.toBeNull();
    expect(rec!.entityId).toBe('alpha');
  });

  it('getEntityHost returns null for unknown id', () => {
    expect(registry.getEntityHost('nope')).toBeNull();
  });

  it('getEntityHost returns ownerNodeId for known entity', async () => {
    await registry.proposeEntity('alpha');
    expect(registry.getEntityHost('alpha')).toBe('node-1');
  });

  it('getEntity returns null for an expired entity (TTL)', async () => {
    await registry.proposeEntity('ttl-entity', {}, { ttlMs: 1 });
    // Wait for TTL to expire
    await new Promise((r) => setTimeout(r, 20));
    expect(registry.getEntity('ttl-entity')).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// getLocalEntities / getAllKnownEntities / getEntitiesByNode / getEntitiesByPrefix
// ---------------------------------------------------------------------------

describe('WALEntityRegistry — query accessors', () => {
  let filePath: string;
  let registry: WriteAheadLogEntityRegistry;

  beforeEach(async () => {
    filePath = makeTmpPath();
    registry = await makeRegistry(filePath);
  });

  afterEach(async () => { await teardown(registry, filePath); });

  it('getLocalEntities returns only entities owned by this node', async () => {
    await registry.proposeEntity('local-1');
    await registry.proposeEntity('local-2');
    const locals = registry.getLocalEntities();
    expect(locals.length).toBe(2);
    expect(locals.every((e) => e.ownerNodeId === 'node-1')).toBe(true);
  });

  it('getLocalEntities excludes expired entities', async () => {
    await registry.proposeEntity('expiring', {}, { ttlMs: 1 });
    await new Promise((r) => setTimeout(r, 20));
    expect(registry.getLocalEntities()).toHaveLength(0);
  });

  it('getAllKnownEntities returns all non-expired entries', async () => {
    await registry.proposeEntity('e1');
    await registry.proposeEntity('e2');
    expect(registry.getAllKnownEntities()).toHaveLength(2);
  });

  it('getAllKnownEntities excludes expired entries', async () => {
    await registry.proposeEntity('short-lived', {}, { ttlMs: 1 });
    await new Promise((r) => setTimeout(r, 20));
    expect(registry.getAllKnownEntities()).toHaveLength(0);
  });

  it('getEntitiesByNode filters by ownerNodeId', async () => {
    await registry.proposeEntity('mine');
    // Inject a remote entity directly so we can test the node filter
    (registry as any).entities.set('theirs', {
      entityId: 'theirs',
      ownerNodeId: 'node-2',
      version: 1,
      createdAt: Date.now(),
      lastUpdated: Date.now(),
      metadata: {},
    });
    expect(registry.getEntitiesByNode('node-1').map((e) => e.entityId)).toEqual(['mine']);
    expect(registry.getEntitiesByNode('node-2').map((e) => e.entityId)).toEqual(['theirs']);
  });

  it('getEntitiesByNode excludes expired entries', async () => {
    await registry.proposeEntity('expiry-node', {}, { ttlMs: 1 });
    await new Promise((r) => setTimeout(r, 20));
    expect(registry.getEntitiesByNode('node-1')).toHaveLength(0);
  });

  it('getEntitiesByPrefix returns entities matching prefix', async () => {
    await registry.proposeEntity('prefix:alpha');
    await registry.proposeEntity('prefix:beta');
    await registry.proposeEntity('other');
    const matches = registry.getEntitiesByPrefix('prefix:');
    expect(matches.length).toBe(2);
    expect(matches.every((e) => e.entityId.startsWith('prefix:'))).toBe(true);
  });

  it('getEntitiesByPrefix excludes expired entries', async () => {
    await registry.proposeEntity('pf:expiry', {}, { ttlMs: 1 });
    await new Promise((r) => setTimeout(r, 20));
    expect(registry.getEntitiesByPrefix('pf:')).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// releaseEntity
// ---------------------------------------------------------------------------

describe('WALEntityRegistry — releaseEntity', () => {
  let filePath: string;
  let registry: WriteAheadLogEntityRegistry;

  beforeEach(async () => {
    filePath = makeTmpPath();
    registry = await makeRegistry(filePath);
  });

  afterEach(async () => { await teardown(registry, filePath); });

  it('removes the entity after release', async () => {
    await registry.proposeEntity('r1');
    await registry.releaseEntity('r1');
    expect(registry.getEntity('r1')).toBeNull();
  });

  it('emits entity:deleted event on release', async () => {
    await registry.proposeEntity('del-me');
    const deleted: any[] = [];
    registry.on('entity:deleted', (e) => deleted.push(e));
    await registry.releaseEntity('del-me');
    expect(deleted).toHaveLength(1);
    expect(deleted[0].entityId).toBe('del-me');
  });

  it('throws when entity not found', async () => {
    await expect(registry.releaseEntity('ghost')).rejects.toThrow('not found');
  });

  it('throws when not owned by this node', async () => {
    // Inject a foreign-owned entity
    (registry as any).entities.set('foreign', {
      entityId: 'foreign',
      ownerNodeId: 'node-99',
      version: 1,
      createdAt: Date.now(),
      lastUpdated: Date.now(),
      metadata: {},
    });
    await expect(registry.releaseEntity('foreign')).rejects.toThrow('not owned');
  });
});

// ---------------------------------------------------------------------------
// updateEntity
// ---------------------------------------------------------------------------

describe('WALEntityRegistry — updateEntity', () => {
  let filePath: string;
  let registry: WriteAheadLogEntityRegistry;

  beforeEach(async () => {
    filePath = makeTmpPath();
    registry = await makeRegistry(filePath);
  });

  afterEach(async () => { await teardown(registry, filePath); });

  it('merges new metadata into the entity', async () => {
    await registry.proposeEntity('upd', { a: 1 });
    const updated = await registry.updateEntity('upd', { b: 2 });
    expect(updated.metadata).toMatchObject({ a: 1, b: 2 });
    expect(updated.version).toBe(2);
  });

  it('emits entity:updated event', async () => {
    await registry.proposeEntity('ev-upd');
    const evts: any[] = [];
    registry.on('entity:updated', (e) => evts.push(e));
    await registry.updateEntity('ev-upd', { x: 42 });
    expect(evts).toHaveLength(1);
  });

  it('resets TTL when ttlMs option is provided', async () => {
    await registry.proposeEntity('ttl-upd');
    const rec = await registry.updateEntity('ttl-upd', {}, { ttlMs: 999_999 });
    expect(rec.expiresAt).toBeDefined();
    expect(rec.expiresAt!).toBeGreaterThan(Date.now());
  });

  it('throws when entity not found', async () => {
    await expect(registry.updateEntity('nobody', {})).rejects.toThrow('not found');
  });

  it('throws when not owned by this node', async () => {
    (registry as any).entities.set('foreign', {
      entityId: 'foreign',
      ownerNodeId: 'node-99',
      version: 1,
      createdAt: Date.now(),
      lastUpdated: Date.now(),
      metadata: {},
    });
    await expect(registry.updateEntity('foreign', {})).rejects.toThrow('not owned');
  });
});

// ---------------------------------------------------------------------------
// transferEntity
// ---------------------------------------------------------------------------

describe('WALEntityRegistry — transferEntity', () => {
  let filePath: string;
  let registry: WriteAheadLogEntityRegistry;

  beforeEach(async () => {
    filePath = makeTmpPath();
    registry = await makeRegistry(filePath);
  });

  afterEach(async () => { await teardown(registry, filePath); });

  it('changes ownerNodeId after transfer', async () => {
    await registry.proposeEntity('tx');
    const result = await registry.transferEntity('tx', 'node-2');
    expect(result.ownerNodeId).toBe('node-2');
    expect(result.version).toBe(2);
  });

  it('emits entity:transferred event', async () => {
    await registry.proposeEntity('tx-ev');
    const evts: any[] = [];
    registry.on('entity:transferred', (e) => evts.push(e));
    await registry.transferEntity('tx-ev', 'node-2');
    expect(evts).toHaveLength(1);
    expect(evts[0].ownerNodeId).toBe('node-2');
  });

  it('throws when entity not found', async () => {
    await expect(registry.transferEntity('ghost', 'node-2')).rejects.toThrow('not found');
  });

  it('throws when not owned by this node', async () => {
    (registry as any).entities.set('alien', {
      entityId: 'alien',
      ownerNodeId: 'node-99',
      version: 1,
      createdAt: Date.now(),
      lastUpdated: Date.now(),
      metadata: {},
    });
    await expect(registry.transferEntity('alien', 'node-3')).rejects.toThrow('not owned');
  });
});

// ---------------------------------------------------------------------------
// proposeEntity — duplicate guard + entity:created event
// ---------------------------------------------------------------------------

describe('WALEntityRegistry — proposeEntity', () => {
  let filePath: string;
  let registry: WriteAheadLogEntityRegistry;

  beforeEach(async () => {
    filePath = makeTmpPath();
    registry = await makeRegistry(filePath);
  });

  afterEach(async () => { await teardown(registry, filePath); });

  it('emits entity:created event', async () => {
    const evts: any[] = [];
    registry.on('entity:created', (e) => evts.push(e));
    await registry.proposeEntity('new-entity');
    expect(evts).toHaveLength(1);
    expect(evts[0].entityId).toBe('new-entity');
  });

  it('throws when proposing a duplicate entity', async () => {
    await registry.proposeEntity('dup');
    await expect(registry.proposeEntity('dup')).rejects.toThrow('already exists');
  });

  it('stores metadata on the record', async () => {
    const rec = await registry.proposeEntity('meta-entity', { key: 'value' });
    expect(rec.metadata).toEqual({ key: 'value' });
  });

  it('sets expiresAt when ttlMs is provided', async () => {
    const rec = await registry.proposeEntity('ttl-entity', {}, { ttlMs: 5000 });
    expect(rec.expiresAt).toBeDefined();
    expect(rec.expiresAt!).toBeGreaterThan(Date.now());
  });
});

// ---------------------------------------------------------------------------
// hasSyncAdapter / applyRemoteUpdate
// ---------------------------------------------------------------------------

describe('WALEntityRegistry — hasSyncAdapter / applyRemoteUpdate', () => {
  let filePath: string;
  let registry: WriteAheadLogEntityRegistry;

  beforeEach(async () => {
    filePath = makeTmpPath();
    registry = await makeRegistry(filePath);
  });

  afterEach(async () => { await teardown(registry, filePath); });

  it('hasSyncAdapter returns false initially', () => {
    expect(registry.hasSyncAdapter()).toBe(false);
  });

  it('hasSyncAdapter returns true after applyRemoteUpdate', async () => {
    const update: EntityUpdate = {
      entityId: 'remote-1',
      ownerNodeId: 'node-2',
      version: 1,
      timestamp: Date.now(),
      operation: 'CREATE',
    };
    await registry.applyRemoteUpdate(update);
    expect(registry.hasSyncAdapter()).toBe(true);
  });

  it('applyRemoteUpdate creates entity in local state', async () => {
    const update: EntityUpdate = {
      entityId: 'remote-create',
      ownerNodeId: 'node-2',
      version: 1,
      timestamp: Date.now(),
      operation: 'CREATE',
      metadata: { src: 'remote' },
    };
    const ok = await registry.applyRemoteUpdate(update);
    expect(ok).toBe(true);
    expect(registry.getEntity('remote-create')).not.toBeNull();
  });

  it('applyRemoteUpdate returns false and emits error when walWriter throws', async () => {
    jest.spyOn((registry as any).walWriter, 'append').mockRejectedValueOnce(
      new Error('WAL write failed'),
    );
    const errors: any[] = [];
    registry.on('error', (e) => errors.push(e));

    const update: EntityUpdate = {
      entityId: 'fail-entity',
      ownerNodeId: 'node-2',
      version: 1,
      timestamp: Date.now(),
      operation: 'CREATE',
    };
    const ok = await registry.applyRemoteUpdate(update);
    expect(ok).toBe(false);
    expect(errors).toHaveLength(1);
  });

  it('applyRemoteUpdate DELETE removes entity', async () => {
    await registry.proposeEntity('to-delete-remote');
    const del: EntityUpdate = {
      entityId: 'to-delete-remote',
      version: 2,
      timestamp: Date.now(),
      operation: 'DELETE',
    };
    const ok = await registry.applyRemoteUpdate(del);
    expect(ok).toBe(true);
    expect(registry.getEntity('to-delete-remote')).toBeNull();
  });

  it('applyRemoteUpdate TRANSFER changes owner', async () => {
    await registry.proposeEntity('transfer-me');
    const xfer: EntityUpdate = {
      entityId: 'transfer-me',
      ownerNodeId: 'node-3',
      version: 2,
      timestamp: Date.now(),
      operation: 'TRANSFER',
    };
    await registry.applyRemoteUpdate(xfer);
    expect(registry.getEntity('transfer-me')!.ownerNodeId).toBe('node-3');
  });
});

// ---------------------------------------------------------------------------
// getUpdatesAfter / exportSnapshot / importSnapshot
// ---------------------------------------------------------------------------

describe('WALEntityRegistry — snapshot / updates', () => {
  let filePath: string;
  let registry: WriteAheadLogEntityRegistry;

  beforeEach(async () => {
    filePath = makeTmpPath();
    registry = await makeRegistry(filePath);
  });

  afterEach(async () => { await teardown(registry, filePath); });

  it('getUpdatesAfter returns empty array (stub)', () => {
    expect(registry.getUpdatesAfter(0)).toEqual([]);
  });

  it('exportSnapshot captures all current entities', async () => {
    await registry.proposeEntity('snap-a', { v: 1 });
    await registry.proposeEntity('snap-b', { v: 2 });
    const snap = registry.exportSnapshot();
    expect(Object.keys(snap.entities)).toHaveLength(2);
    expect(snap.nodeId).toBe('node-1');
    expect(snap.version).toBeGreaterThanOrEqual(1);
  });

  it('importSnapshot replaces existing entities', async () => {
    await registry.proposeEntity('old-entity');
    const snap = {
      timestamp: Date.now(),
      version: 10,
      nodeId: 'node-x',
      entities: {
        'imported-a': {
          entityId: 'imported-a',
          ownerNodeId: 'node-x',
          version: 5,
          createdAt: Date.now(),
          lastUpdated: Date.now(),
          metadata: { from: 'snapshot' },
        },
      },
    };
    await registry.importSnapshot(snap);
    expect(registry.getEntity('old-entity')).toBeNull();
    expect(registry.getEntity('imported-a')).not.toBeNull();
    expect(registry.getEntity('imported-a')!.metadata).toEqual({ from: 'snapshot' });
  });
});

// ---------------------------------------------------------------------------
// getCurrentLSN / getWALEntryCount / truncateWALBefore
// ---------------------------------------------------------------------------

describe('WALEntityRegistry — WAL utility methods', () => {
  let filePath: string;
  let registry: WriteAheadLogEntityRegistry;

  beforeEach(async () => {
    filePath = makeTmpPath();
    registry = await makeRegistry(filePath);
  });

  afterEach(async () => { await teardown(registry, filePath); });

  it('getCurrentLSN returns 0 on fresh registry', async () => {
    const lsn = await registry.getCurrentLSN();
    expect(lsn).toBeGreaterThanOrEqual(0);
  });

  it('getCurrentLSN increases after writes', async () => {
    const before = await registry.getCurrentLSN();
    await registry.proposeEntity('lsn-test');
    const after = await registry.getCurrentLSN();
    expect(after).toBeGreaterThan(before);
  });

  it('getWALEntryCount returns non-negative integer', async () => {
    const count = await registry.getWALEntryCount();
    expect(count).toBeGreaterThanOrEqual(0);
  });

  it('getWALEntryCount increases after propose', async () => {
    const before = await registry.getWALEntryCount();
    await registry.proposeEntity('wal-count-test');
    const after = await registry.getWALEntryCount();
    expect(after).toBeGreaterThan(before);
  });

  it('truncateWALBefore does not throw', async () => {
    await registry.proposeEntity('trunc-test');
    const lsn = await registry.getCurrentLSN();
    await expect(registry.truncateWALBefore(lsn)).resolves.toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// createCheckpoint / forceCheckpoint
// ---------------------------------------------------------------------------

describe('WALEntityRegistry — checkpoints', () => {
  let filePath: string;
  let registry: WriteAheadLogEntityRegistry;

  beforeEach(async () => {
    filePath = makeTmpPath();
    registry = await makeRegistry(filePath);
  });

  afterEach(async () => { await teardown(registry, filePath); });

  it('forceCheckpoint does not throw on empty registry', async () => {
    await expect(registry.forceCheckpoint()).resolves.toBeUndefined();
  });

  it('forceCheckpoint emits checkpoint:created event', async () => {
    await registry.proposeEntity('chk-entity');
    const evts: any[] = [];
    registry.on('checkpoint:created', (e) => evts.push(e));
    await registry.forceCheckpoint();
    expect(evts).toHaveLength(1);
    expect(evts[0]).toHaveProperty('lsn');
    expect(evts[0]).toHaveProperty('entityCount');
  });

  it('createCheckpoint skips when lsnThreshold not reached', async () => {
    // Create a registry with a high threshold so checkpoint is skipped
    const fp2 = makeTmpPath();
    await fs.mkdir(path.dirname(fp2), { recursive: true });
    const reg2 = new WriteAheadLogEntityRegistry('node-1', {
      filePath: fp2,
      syncInterval: 0,
      interval: 0,
      lsnThreshold: 10_000, // very high — won't be reached
      checkpointPath: path.join(path.dirname(fp2), 'checkpoints'),
    });
    await reg2.start();

    const evts: any[] = [];
    reg2.on('checkpoint:created', (e) => evts.push(e));
    await (reg2 as any).createCheckpoint(); // should return early
    expect(evts).toHaveLength(0);

    await reg2.stop().catch(() => {});
    await fs.rm(path.dirname(fp2), { recursive: true, force: true });
  });
});

// ---------------------------------------------------------------------------
// applyUpdate — TRANSFER stale-version guard
// ---------------------------------------------------------------------------

describe('WALEntityRegistry — applyUpdate stale-version guard', () => {
  let filePath: string;
  let registry: WriteAheadLogEntityRegistry;

  beforeEach(async () => {
    filePath = makeTmpPath();
    registry = await makeRegistry(filePath);
  });

  afterEach(async () => { await teardown(registry, filePath); });

  it('TRANSFER with equal version is ignored (stale update)', async () => {
    await registry.proposeEntity('stale-xfer', { original: true });
    const entity = registry.getEntity('stale-xfer')!;

    // Simulate a stale TRANSFER (same version, not greater)
    const staleXfer: EntityUpdate = {
      entityId: 'stale-xfer',
      ownerNodeId: 'node-99',
      version: entity.version, // same version → should be ignored
      timestamp: Date.now(),
      operation: 'TRANSFER',
    };
    await registry.applyRemoteUpdate(staleXfer);
    // Owner should remain 'node-1' (not changed by stale update)
    expect(registry.getEntity('stale-xfer')!.ownerNodeId).toBe('node-1');
  });

  it('UPDATE with equal version is ignored (stale update)', async () => {
    await registry.proposeEntity('stale-upd', { v: 1 });
    const entity = registry.getEntity('stale-upd')!;

    const staleUpdate: EntityUpdate = {
      entityId: 'stale-upd',
      ownerNodeId: 'node-1',
      version: entity.version, // same version → should be ignored
      timestamp: Date.now(),
      operation: 'UPDATE',
      metadata: { overridden: true },
    };
    await registry.applyRemoteUpdate(staleUpdate);
    // metadata should remain { v: 1 }
    expect(registry.getEntity('stale-upd')!.metadata).toEqual({ v: 1 });
  });
});

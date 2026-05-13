import { InMemoryCrossDCCursorStore } from '../../../../src/cluster/replication/CrossDCCursorStore';

describe('InMemoryCrossDCCursorStore', () => {
  it('load returns null for an absent (partitionId, remoteCluster) pair', async () => {
    const store = new InMemoryCrossDCCursorStore();
    await expect(store.load('p1', 'us-east-1')).resolves.toBeNull();
  });

  it('save and load round-trip a cursor', async () => {
    const store = new InMemoryCrossDCCursorStore();
    await store.save('p1', 'us-east-1', 'cursor-abc');
    await expect(store.load('p1', 'us-east-1')).resolves.toBe('cursor-abc');
  });

  it('distinct (partitionId, remoteCluster) pairs are isolated', async () => {
    const store = new InMemoryCrossDCCursorStore();
    await store.save('p1', 'us-east-1', 'cursor-1');
    await store.save('p1', 'us-west-2', 'cursor-2');
    await store.save('p2', 'us-east-1', 'cursor-3');

    await expect(store.load('p1', 'us-east-1')).resolves.toBe('cursor-1');
    await expect(store.load('p1', 'us-west-2')).resolves.toBe('cursor-2');
    await expect(store.load('p2', 'us-east-1')).resolves.toBe('cursor-3');
  });

  it('save overwrites the previous cursor for the same key', async () => {
    const store = new InMemoryCrossDCCursorStore();
    await store.save('p1', 'us-east-1', 'cursor-old');
    await store.save('p1', 'us-east-1', 'cursor-new');
    await expect(store.load('p1', 'us-east-1')).resolves.toBe('cursor-new');
  });

  it('a key with matching prefix but different suffix does not collide', async () => {
    const store = new InMemoryCrossDCCursorStore();
    // 'p1|us-east' and 'p1' + 'us-east' vs 'p' + '1|us-east' could collide
    // if the separator is not handled correctly.
    await store.save('p1', 'us-east', 'cursor-a');
    await store.save('p', '1|us-east', 'cursor-b');
    await expect(store.load('p1', 'us-east')).resolves.toBe('cursor-a');
    await expect(store.load('p', '1|us-east')).resolves.toBe('cursor-b');
  });
});

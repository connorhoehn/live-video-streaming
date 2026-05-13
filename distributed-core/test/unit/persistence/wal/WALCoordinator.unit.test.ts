import { WALCoordinatorImpl } from '../../../../src/persistence/wal/WALCoordinator';
import type { WALEntry, EntityUpdate } from '../../../../src/persistence/wal/types';
import { LIBRARY_WIRE_VERSION } from '../../../../src/common/wireFormat';

function makeUpdate(overrides: Partial<EntityUpdate> = {}): EntityUpdate {
  return {
    entityId: 'e1',
    version: 1,
    timestamp: 1000,
    operation: 'CREATE',
    ...overrides,
  };
}

describe('WALCoordinatorImpl', () => {
  it('getCurrentLSN returns 0 by default', () => {
    const coord = new WALCoordinatorImpl();
    expect(coord.getCurrentLSN()).toBe(0);
  });

  it('constructor accepts a non-zero initial LSN', () => {
    const coord = new WALCoordinatorImpl(42);
    expect(coord.getCurrentLSN()).toBe(42);
  });

  it('getNextLSN increments LSN and returns the new value', () => {
    const coord = new WALCoordinatorImpl();
    expect(coord.getNextLSN()).toBe(1);
    expect(coord.getNextLSN()).toBe(2);
    expect(coord.getCurrentLSN()).toBe(2);
  });

  it('calculateChecksum returns a 64-character hex string', () => {
    const coord = new WALCoordinatorImpl();
    const checksum = coord.calculateChecksum({ foo: 'bar' });
    expect(checksum).toMatch(/^[0-9a-f]{64}$/);
  });

  it('calculateChecksum is deterministic for the same input', () => {
    const coord = new WALCoordinatorImpl();
    const a = coord.calculateChecksum({ x: 1 });
    const b = coord.calculateChecksum({ x: 1 });
    expect(a).toBe(b);
  });

  it('calculateChecksum differs for different inputs', () => {
    const coord = new WALCoordinatorImpl();
    expect(coord.calculateChecksum({ x: 1 })).not.toBe(coord.calculateChecksum({ x: 2 }));
  });

  it('validateEntry returns true for an entry with a correct checksum', () => {
    const coord = new WALCoordinatorImpl();
    const update = makeUpdate();
    const entry = coord.createEntry(update);
    expect(coord.validateEntry(entry)).toBe(true);
  });

  it('validateEntry returns false for a tampered checksum', () => {
    const coord = new WALCoordinatorImpl();
    const entry = coord.createEntry(makeUpdate());
    const tampered: WALEntry = { ...entry, checksum: 'deadbeef' };
    expect(coord.validateEntry(tampered)).toBe(false);
  });

  it('createEntry assigns a monotonically increasing logSequenceNumber', () => {
    const coord = new WALCoordinatorImpl();
    const e1 = coord.createEntry(makeUpdate());
    const e2 = coord.createEntry(makeUpdate());
    expect(e1.logSequenceNumber).toBe(1);
    expect(e2.logSequenceNumber).toBe(2);
  });

  it('createEntry stamps LIBRARY_WIRE_VERSION on the entry and update', () => {
    const coord = new WALCoordinatorImpl();
    const entry = coord.createEntry(makeUpdate());
    expect(entry.v).toBe(LIBRARY_WIRE_VERSION);
    expect(entry.data.v).toBe(LIBRARY_WIRE_VERSION);
  });

  it('createEntry preserves an existing v on the EntityUpdate', () => {
    const coord = new WALCoordinatorImpl();
    const update = makeUpdate({ v: 99 });
    const entry = coord.createEntry(update);
    expect(entry.data.v).toBe(99);
  });

  it('resetLSN changes the current LSN', () => {
    const coord = new WALCoordinatorImpl();
    coord.getNextLSN(); // LSN = 1
    coord.resetLSN(100);
    expect(coord.getCurrentLSN()).toBe(100);
    expect(coord.getNextLSN()).toBe(101);
  });
});

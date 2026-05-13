import { ClientSessionTable } from '../../../../../src/cluster/raft/node/ClientSessionTable';

describe('ClientSessionTable', () => {
  let table: ClientSessionTable;

  beforeEach(() => {
    table = new ClientSessionTable();
  });

  describe('isDuplicate', () => {
    it('returns false for a new session', () => {
      const result = table.isDuplicate('session-1', 1);
      expect(result.duplicate).toBe(false);
      expect(result.cachedResponse).toBeUndefined();
    });

    it('returns false when sequenceNumber is higher than recorded', () => {
      table.record('session-1', 1, 'result-1');
      const result = table.isDuplicate('session-1', 2);
      expect(result.duplicate).toBe(false);
    });

    it('returns true when sequenceNumber equals recorded', () => {
      table.record('session-1', 3, 'result-3');
      const result = table.isDuplicate('session-1', 3);
      expect(result.duplicate).toBe(true);
      expect(result.cachedResponse).toBe('result-3');
    });

    it('returns true when sequenceNumber is lower than recorded', () => {
      table.record('session-1', 5, 'result-5');
      const result = table.isDuplicate('session-1', 2);
      expect(result.duplicate).toBe(true);
      expect(result.cachedResponse).toBe('result-5');
    });

    it('returns the cached response for a duplicate request', () => {
      const complexResult = { id: 'entity-1', version: 3 };
      table.record('session-1', 1, complexResult);
      const result = table.isDuplicate('session-1', 1);
      expect(result.duplicate).toBe(true);
      expect(result.cachedResponse).toEqual(complexResult);
    });

    it('tracks sessions independently', () => {
      table.record('session-1', 5, 'r1');
      table.record('session-2', 3, 'r2');

      expect(table.isDuplicate('session-1', 5).duplicate).toBe(true);
      expect(table.isDuplicate('session-1', 6).duplicate).toBe(false);
      expect(table.isDuplicate('session-2', 3).duplicate).toBe(true);
      expect(table.isDuplicate('session-2', 4).duplicate).toBe(false);
    });
  });

  describe('record', () => {
    it('stores a session and makes future lower sequences duplicates', () => {
      table.record('session-1', 10, 'result-10');
      expect(table.size).toBe(1);
      expect(table.isDuplicate('session-1', 10).duplicate).toBe(true);
      expect(table.isDuplicate('session-1', 9).duplicate).toBe(true);
    });

    it('overwrites a session with a higher sequence number', () => {
      table.record('session-1', 1, 'result-1');
      table.record('session-1', 5, 'result-5');
      expect(table.size).toBe(1);

      const check = table.isDuplicate('session-1', 5);
      expect(check.duplicate).toBe(true);
      expect(check.cachedResponse).toBe('result-5');
    });
  });

  describe('exportSessions / importSessions', () => {
    it('round-trips sessions through export and import', () => {
      table.record('s1', 3, 'r1');
      table.record('s2', 7, 'r2');
      table.record('s3', 1, { complex: true });

      const exported = table.exportSessions();

      const newTable = new ClientSessionTable();
      newTable.importSessions(exported);

      expect(newTable.size).toBe(3);
      expect(newTable.isDuplicate('s1', 3)).toEqual({ duplicate: true, cachedResponse: 'r1' });
      expect(newTable.isDuplicate('s2', 7)).toEqual({ duplicate: true, cachedResponse: 'r2' });
      expect(newTable.isDuplicate('s3', 1)).toEqual({ duplicate: true, cachedResponse: { complex: true } });
      expect(newTable.isDuplicate('s1', 4)).toEqual({ duplicate: false });
    });

    it('importSessions clears existing sessions', () => {
      table.record('old-session', 1, 'old');
      table.importSessions({
        'new-session': { sessionId: 'new-session', lastSequenceNumber: 5, lastResponse: 'new' },
      });

      expect(table.size).toBe(1);
      expect(table.isDuplicate('old-session', 1).duplicate).toBe(false);
      expect(table.isDuplicate('new-session', 5).duplicate).toBe(true);
    });

    it('exportSessions returns a plain object', () => {
      table.record('s1', 1, 'r1');
      const exported = table.exportSessions();
      expect(typeof exported).toBe('object');
      expect(exported['s1']).toEqual({
        sessionId: 's1',
        lastSequenceNumber: 1,
        lastResponse: 'r1',
      });
    });
  });

  describe('size', () => {
    it('returns 0 for empty table', () => {
      expect(table.size).toBe(0);
    });

    it('reflects number of tracked sessions', () => {
      table.record('s1', 1, null);
      table.record('s2', 1, null);
      table.record('s3', 1, null);
      expect(table.size).toBe(3);
    });
  });

  describe('clear', () => {
    it('removes all sessions', () => {
      table.record('s1', 1, 'r1');
      table.record('s2', 2, 'r2');
      table.clear();
      expect(table.size).toBe(0);
      expect(table.isDuplicate('s1', 1).duplicate).toBe(false);
    });
  });
});

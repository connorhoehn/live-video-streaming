import { CheckpointFencer, Flushable } from '../../../../src/persistence/checkpoint/CheckpointFencer';

describe('CheckpointFencer', () => {
  describe('fencedCheckpoint', () => {
    it('calls flush before the callback', async () => {
      const callOrder: string[] = [];
      const mockWal: Flushable = {
        flush: jest.fn(async () => { callOrder.push('flush'); }),
      };
      const callback = jest.fn(async () => { callOrder.push('callback'); return 'result'; });

      const fencer = new CheckpointFencer(mockWal);
      await fencer.fencedCheckpoint(callback);

      expect(callOrder).toEqual(['flush', 'callback']);
      expect(mockWal.flush).toHaveBeenCalledTimes(1);
      expect(callback).toHaveBeenCalledTimes(1);
    });

    it('returns the callback return value', async () => {
      const mockWal: Flushable = { flush: jest.fn(async () => {}) };
      const fencer = new CheckpointFencer(mockWal);

      const result = await fencer.fencedCheckpoint(async () => 42);

      expect(result).toBe(42);
    });

    it('propagates flush errors and does not call the callback', async () => {
      const flushError = new Error('flush failed');
      const mockWal: Flushable = {
        flush: jest.fn(async () => { throw flushError; }),
      };
      const callback = jest.fn(async () => 'should not run');

      const fencer = new CheckpointFencer(mockWal);

      await expect(fencer.fencedCheckpoint(callback)).rejects.toThrow('flush failed');
      expect(callback).not.toHaveBeenCalled();
    });

    it('propagates callback errors after flush succeeds', async () => {
      const mockWal: Flushable = { flush: jest.fn(async () => {}) };
      const callbackError = new Error('callback failed');
      const callback = jest.fn(async () => { throw callbackError; });

      const fencer = new CheckpointFencer(mockWal);

      await expect(fencer.fencedCheckpoint(callback)).rejects.toThrow('callback failed');
      expect(mockWal.flush).toHaveBeenCalledTimes(1);
    });
  });

  describe('static fencedSnapshot', () => {
    it('works identically to instance method', async () => {
      const callOrder: string[] = [];
      const mockWal: Flushable = {
        flush: jest.fn(async () => { callOrder.push('flush'); }),
      };
      const snapshotFn = jest.fn(async () => { callOrder.push('snapshot'); return 'snap'; });

      const result = await CheckpointFencer.fencedSnapshot(mockWal, snapshotFn);

      expect(result).toBe('snap');
      expect(callOrder).toEqual(['flush', 'snapshot']);
      expect(mockWal.flush).toHaveBeenCalledTimes(1);
      expect(snapshotFn).toHaveBeenCalledTimes(1);
    });

    it('propagates flush errors and does not call the snapshot function', async () => {
      const mockWal: Flushable = {
        flush: jest.fn(async () => { throw new Error('wal broken'); }),
      };
      const snapshotFn = jest.fn(async () => 'nope');

      await expect(CheckpointFencer.fencedSnapshot(mockWal, snapshotFn)).rejects.toThrow('wal broken');
      expect(snapshotFn).not.toHaveBeenCalled();
    });
  });

  describe('edge cases', () => {
    it('works when callback returns a non-promise value wrapped in async', async () => {
      const mockWal: Flushable = { flush: jest.fn(async () => {}) };
      const fencer = new CheckpointFencer(mockWal);

      // async function that returns a plain value (auto-wrapped in Promise)
      const result = await fencer.fencedCheckpoint(async () => 'plain-value');

      expect(result).toBe('plain-value');
    });
  });
});

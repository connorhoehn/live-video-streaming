import { withOperationTimeout, OperationTimeoutError } from '../../../src/server/OperationTimeout';

describe('withOperationTimeout', () => {
  it('resolves when operation completes within timeout', async () => {
    const result = await withOperationTimeout(async () => 'done', 1000);
    expect(result).toBe('done');
  });

  it('rejects with OperationTimeoutError when timeout expires', async () => {
    await expect(
      withOperationTimeout(
        () => new Promise((resolve) => setTimeout(resolve, 500)),
        10,
      ),
    ).rejects.toThrow(OperationTimeoutError);
  });

  it('passes an AbortSignal to the function', async () => {
    let receivedSignal: AbortSignal | undefined;
    await withOperationTimeout(async (signal) => {
      receivedSignal = signal;
    }, 1000);
    expect(receivedSignal).toBeInstanceOf(AbortSignal);
    expect(receivedSignal!.aborted).toBe(false);
  });

  it('aborts the signal when timeout fires', async () => {
    let receivedSignal: AbortSignal | undefined;
    try {
      await withOperationTimeout(async (signal) => {
        receivedSignal = signal;
        await new Promise((resolve) => setTimeout(resolve, 500));
      }, 10);
    } catch {
      // expected
    }
    expect(receivedSignal!.aborted).toBe(true);
  });

  it('does not time out when timeoutMs is 0', async () => {
    const result = await withOperationTimeout(async () => 'fast', 0);
    expect(result).toBe('fast');
  });

  it('propagates errors from the operation', async () => {
    await expect(
      withOperationTimeout(async () => {
        throw new Error('oops');
      }, 1000),
    ).rejects.toThrow('oops');
  });
});

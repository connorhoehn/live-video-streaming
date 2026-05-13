import { quorumFanOut } from '../../../../src/cluster/quorum/quorumFanOut';
import type { Partition } from '../../../../src/cluster/partition';
import type { QuorumProtocol } from '../../../../src/cluster/quorum/QuorumProtocol';

const fakePartition = {} as Partition<unknown>;

function mockProtocol<TResp>(result: Promise<TResp>) {
  return { execute: jest.fn().mockReturnValue(result) } as unknown as QuorumProtocol<string, TResp>;
}

describe('quorumFanOut', () => {
  it('returns the protocol result', async () => {
    const protocol = mockProtocol(Promise.resolve('ok'));
    const fanOut = quorumFanOut(protocol);
    const result = await fanOut(fakePartition, 'ONE', 'req', new AbortController().signal);
    expect(result).toBe('ok');
  });

  it('passes partition, req, consistency, and default timeoutMs to execute', async () => {
    const protocol = mockProtocol(Promise.resolve('ok'));
    const fanOut = quorumFanOut(protocol);
    const signal = new AbortController().signal;
    await fanOut(fakePartition, 'QUORUM', 'my-req', signal);
    expect(protocol.execute).toHaveBeenCalledWith(fakePartition, 'my-req', 'QUORUM', 30_000);
  });

  it('forwards a custom timeoutMs option to execute', async () => {
    const protocol = mockProtocol(Promise.resolve('ok'));
    const fanOut = quorumFanOut(protocol, { timeoutMs: 5_000 });
    const signal = new AbortController().signal;
    await fanOut(fakePartition, 'ONE', 'req', signal);
    expect(protocol.execute).toHaveBeenCalledWith(fakePartition, 'req', 'ONE', 5_000);
  });

  it('throws AbortError immediately when signal is already aborted', async () => {
    const protocol = mockProtocol(Promise.resolve('ok'));
    const fanOut = quorumFanOut(protocol);
    const ac = new AbortController();
    ac.abort();
    await expect(fanOut(fakePartition, 'ONE', 'req', ac.signal))
      .rejects.toMatchObject({ name: 'AbortError' });
    expect(protocol.execute).not.toHaveBeenCalled();
  });

  it('rejects with AbortError when signal fires mid-flight', async () => {
    const ac = new AbortController();
    let resolveExecute!: (v: string) => void;
    const executeP = new Promise<string>(r => { resolveExecute = r; });
    const protocol = mockProtocol(executeP);
    const fanOut = quorumFanOut(protocol);
    const fanOutP = fanOut(fakePartition, 'ONE', 'req', ac.signal);
    ac.abort();
    await expect(fanOutP).rejects.toMatchObject({ name: 'AbortError' });
    resolveExecute('late'); // prevent unhandled rejection
  });
});

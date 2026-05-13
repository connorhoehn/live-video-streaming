/**
 * RaftGroup unit tests.
 *
 * RaftGroup is a thin typed facade over a RaftNode + IRaftStateMachine
 * pair. Tests use a fake RaftNode (eventemitter3 EventEmitter +
 * stubbed accessors) so we can verify forwarding and event re-emit
 * semantics without spinning up a real Raft cluster.
 */

import { EventEmitter } from 'eventemitter3';
import { RaftGroup } from '../../../../../src/cluster/raft/multi/RaftGroup';
import type { RaftNode } from '../../../../../src/cluster/raft/node/RaftNode';
import type { IRaftStateMachine } from '../../../../../src/cluster/raft/state/IRaftStateMachine';

// ---------------------------------------------------------------------------
// Fakes
// ---------------------------------------------------------------------------

type CounterCmd = { type: 'inc'; delta: number };

class FakeStateMachine implements IRaftStateMachine<CounterCmd, number> {
  private value = 0;
  lastAppliedIndex = 0;
  lastAppliedTerm = 0;
  clusterConfig = { members: ['n1', 'n2', 'n3'] };
  apply(): number {
    return ++this.value;
  }
  applyBatch(): void {
    /* not used */
  }
  exportSnapshot(): unknown {
    return { value: this.value };
  }
  importSnapshot(): void {
    /* not used */
  }
  getValue(): number {
    return this.value;
  }
}

class FakeRaftNode extends EventEmitter {
  proposeFn = jest.fn(async (_cmd: unknown, _deadlineMs?: number) => ({
    index: 42,
    result: 'ok' as unknown,
  }));
  readIndexFn = jest.fn(async () => 7);
  leaderId: string | null = 'n1';
  term = 3;
  commitIndex = 9;
  lastApplied = 8;
  role: 'follower' | 'candidate' | 'leader' = 'leader';

  propose(cmd: unknown, deadlineMs?: number) {
    return this.proposeFn(cmd, deadlineMs);
  }
  readIndex() {
    return this.readIndexFn();
  }
  isLeader() {
    return this.role === 'leader';
  }
  getLeaderId() {
    return this.leaderId;
  }
  getCurrentTerm() {
    return this.term;
  }
  getCommitIndex() {
    return this.commitIndex;
  }
  getLastApplied() {
    return this.lastApplied;
  }
  getRole() {
    return this.role;
  }
}

function makeGroup() {
  const node = new FakeRaftNode();
  const sm = new FakeStateMachine();
  const group = new RaftGroup<CounterCmd, number>(
    'g1',
    node as unknown as RaftNode,
    sm,
  );
  return { group, node, sm };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('RaftGroup', () => {
  it('exposes the configured groupId', () => {
    const { group } = makeGroup();
    expect(group.groupId).toBe('g1');
  });

  it('routes propose() to the underlying RaftNode and re-types the result', async () => {
    const { group, node } = makeGroup();
    node.proposeFn.mockResolvedValueOnce({ index: 11, result: 99 });
    const r = await group.propose({ type: 'inc', delta: 1 });
    expect(r).toEqual({ index: 11, result: 99 });
    expect(node.proposeFn).toHaveBeenCalledWith(
      { type: 'inc', delta: 1 },
      undefined,
    );
  });

  it('forwards the deadline argument', async () => {
    const { group, node } = makeGroup();
    await group.propose({ type: 'inc', delta: 2 }, 1234);
    expect(node.proposeFn).toHaveBeenCalledWith(
      { type: 'inc', delta: 2 },
      1234,
    );
  });

  it('readIndex() delegates to the RaftNode', async () => {
    const { group, node } = makeGroup();
    node.readIndexFn.mockResolvedValueOnce(123);
    await expect(group.readIndex()).resolves.toBe(123);
  });

  it('introspection accessors mirror the RaftNode', () => {
    const { group, node } = makeGroup();
    expect(group.isLeader()).toBe(true);
    expect(group.getLeaderId()).toBe('n1');
    expect(group.getCurrentTerm()).toBe(3);
    expect(group.getCommitIndex()).toBe(9);
    expect(group.getLastApplied()).toBe(8);
    expect(group.getRole()).toBe('leader');

    node.role = 'follower';
    node.leaderId = null;
    expect(group.isLeader()).toBe(false);
    expect(group.getLeaderId()).toBeNull();
    expect(group.getRole()).toBe('follower');
  });

  it('getStateMachine() returns the typed state machine instance', () => {
    const { group, sm } = makeGroup();
    expect(group.getStateMachine()).toBe(sm);
  });

  it('re-emits role-change events from the RaftNode', () => {
    const { group, node } = makeGroup();
    const seen: Array<{ role: string; term: number }> = [];
    group.on('role-change', (e) => seen.push(e));
    node.emit('role-change', { role: 'leader', term: 4 });
    node.emit('role-change', { role: 'follower', term: 5 });
    expect(seen).toEqual([
      { role: 'leader', term: 4 },
      { role: 'follower', term: 5 },
    ]);
  });

  it('re-emits leader-change events from the RaftNode', () => {
    const { group, node } = makeGroup();
    const seen: Array<{ leaderId: string | null; term: number }> = [];
    group.on('leader-change', (e) => seen.push(e));
    node.emit('leader-change', { leaderId: 'n2', term: 6 });
    node.emit('leader-change', { leaderId: null, term: 7 });
    expect(seen).toEqual([
      { leaderId: 'n2', term: 6 },
      { leaderId: null, term: 7 },
    ]);
  });

  it('re-emits commit-advanced and entry-applied events', () => {
    const { group, node } = makeGroup();
    const commits: number[] = [];
    const applied: Array<{ index: number; result: unknown }> = [];
    group.on('commit-advanced', (e) => commits.push(e.commitIndex));
    group.on('entry-applied', (e) => applied.push(e));
    node.emit('commit-advanced', { commitIndex: 10 });
    node.emit('commit-advanced', { commitIndex: 11 });
    node.emit('entry-applied', { index: 10, result: 'a' });
    expect(commits).toEqual([10, 11]);
    expect(applied).toEqual([{ index: 10, result: 'a' }]);
  });
});

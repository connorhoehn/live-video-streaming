/**
 * Unit tests for the ConsumerGroup state machine (T6b / library-expansion-3).
 *
 * Coverage:
 *   - join: adds member; sets pendingRebalance; alreadyMember on re-join
 *   - leave: removes member + assignment; idempotent for unknown
 *   - heartbeat: updates lastHeartbeatMs; stale on unknown member/group
 *   - heartbeat eviction: stale members swept when sessionTimeoutMs given;
 *     deterministic eviction order (sorted by memberId)
 *   - heartbeating member is never evicted by its own heartbeat
 *   - rebalance: installs assignment; bumps generation = entry.index;
 *     clears pendingRebalance; updates partitions + assignor name
 *   - fencing-token rule: generation = log index of cg-rebalance entry;
 *     monotonic across rebalances; survives Join-after-Leave-of-same-id
 *   - apply-and-replay determinism via snapshot round-trip
 *   - multi-group isolation
 *   - read accessors (getGroup / listGroups / getGeneration / getAssignment)
 *   - built-in commands ('config-change', 'noop') still work via base class
 */

import {
  ConsumerGroupStateMachine,
  type ConsumerGroupCommand,
  type ConsumerGroupApplyResult,
  type ConsumerGroupSnapshot,
} from '../../../../src/messaging/queue/ConsumerGroupStateMachine';
import type {
  RaftLogEntry,
  RaftClusterConfig,
  RaftBuiltinCommand,
} from '../../../../src/cluster/raft/types';

const cfg: RaftClusterConfig = { members: ['n1', 'n2', 'n3'] };

function entry<T extends ConsumerGroupCommand>(
  index: number,
  command: T,
  term = 1,
): RaftLogEntry<T> {
  return { index, term, command };
}

function newSM(): ConsumerGroupStateMachine {
  return new ConsumerGroupStateMachine({ ...cfg });
}

function applyAll(
  sm: ConsumerGroupStateMachine,
  commands: ReadonlyArray<ConsumerGroupCommand>,
  startIndex = 1,
): ConsumerGroupApplyResult[] {
  const results: ConsumerGroupApplyResult[] = [];
  for (let i = 0; i < commands.length; i++) {
    const result = sm.apply(entry(startIndex + i, commands[i])) as ConsumerGroupApplyResult;
    results.push(result);
  }
  return results;
}

describe('ConsumerGroupStateMachine — join / leave', () => {
  it('join adds the member and sets pendingRebalance', () => {
    const sm = newSM();
    const result = sm.apply(
      entry(1, {
        type: 'cg-join',
        groupId: 'g1',
        memberId: 'm-a',
        subscriptions: ['t1'],
        nowMs: 100,
      }),
    ) as ConsumerGroupApplyResult;
    expect(result.kind).toBe('joined');
    if (result.kind !== 'joined') return;
    expect(result.alreadyMember).toBe(false);
    expect(result.pendingRebalance).toBe(true);

    const snap = sm.getGroup('g1')!;
    expect(snap.members.length).toBe(1);
    expect(snap.members[0].memberId).toBe('m-a');
    expect(snap.members[0].joinedAtIndex).toBe(1);
    expect(snap.pendingRebalance).toBe(true);
    expect(snap.generation).toBe(0); // no rebalance yet
  });

  it('joining the same memberId twice refreshes subscriptions but does not re-add', () => {
    const sm = newSM();
    sm.apply(entry(1, {
      type: 'cg-join', groupId: 'g1', memberId: 'm-a',
      subscriptions: ['t1'], nowMs: 100,
    }));
    const re = sm.apply(entry(2, {
      type: 'cg-join', groupId: 'g1', memberId: 'm-a',
      subscriptions: ['t1', 't2'], nowMs: 200,
    })) as ConsumerGroupApplyResult;
    expect(re.kind).toBe('joined');
    if (re.kind !== 'joined') return;
    expect(re.alreadyMember).toBe(true);

    const snap = sm.getGroup('g1')!;
    expect(snap.members.length).toBe(1);
    expect(snap.members[0].subscriptions).toEqual(['t1', 't2']);
    expect(snap.members[0].lastHeartbeatMs).toBe(200);
    expect(snap.members[0].joinedAtIndex).toBe(1); // unchanged
  });

  it('leave removes member + assignment; idempotent for unknown', () => {
    const sm = newSM();
    sm.apply(entry(1, {
      type: 'cg-join', groupId: 'g1', memberId: 'm-a',
      subscriptions: [], nowMs: 100,
    }));
    sm.apply(entry(2, {
      type: 'cg-rebalance', groupId: 'g1',
      assignmentEntries: [['m-a', ['p0']]],
      partitionsKnown: ['p0'],
      assignorName: 'range', nowMs: 100,
    }));

    const r1 = sm.apply(entry(3, { type: 'cg-leave', groupId: 'g1', memberId: 'm-a' })) as ConsumerGroupApplyResult;
    expect(r1.kind).toBe('left');
    if (r1.kind === 'left') expect(r1.wasMember).toBe(true);
    expect(sm.getGroup('g1')!.members.length).toBe(0);
    expect(sm.getGroup('g1')!.assignment.length).toBe(0);

    const r2 = sm.apply(entry(4, { type: 'cg-leave', groupId: 'g1', memberId: 'ghost' })) as ConsumerGroupApplyResult;
    expect(r2.kind).toBe('left');
    if (r2.kind === 'left') expect(r2.wasMember).toBe(false);

    const r3 = sm.apply(entry(5, { type: 'cg-leave', groupId: 'unknown-group', memberId: 'm-x' })) as ConsumerGroupApplyResult;
    expect(r3.kind).toBe('left');
    if (r3.kind === 'left') expect(r3.wasMember).toBe(false);
  });
});

describe('ConsumerGroupStateMachine — heartbeat', () => {
  it('updates lastHeartbeatMs', () => {
    const sm = newSM();
    sm.apply(entry(1, {
      type: 'cg-join', groupId: 'g1', memberId: 'm-a',
      subscriptions: [], nowMs: 100,
    }));
    const r = sm.apply(entry(2, {
      type: 'cg-heartbeat', groupId: 'g1', memberId: 'm-a', nowMs: 500,
    })) as ConsumerGroupApplyResult;
    expect(r.kind).toBe('heartbeat-ok');
    if (r.kind !== 'heartbeat-ok') return;
    expect(r.evicted).toEqual([]);
    expect(sm.getGroup('g1')!.members[0].lastHeartbeatMs).toBe(500);
  });

  it('returns heartbeat-stale for unknown group / member', () => {
    const sm = newSM();
    const r1 = sm.apply(entry(1, {
      type: 'cg-heartbeat', groupId: 'ghost', memberId: 'm-x', nowMs: 100,
    })) as ConsumerGroupApplyResult;
    expect(r1.kind).toBe('heartbeat-stale');
    if (r1.kind === 'heartbeat-stale') expect(r1.reason).toBe('unknown-group');

    sm.apply(entry(2, {
      type: 'cg-join', groupId: 'g1', memberId: 'm-a',
      subscriptions: [], nowMs: 100,
    }));
    const r2 = sm.apply(entry(3, {
      type: 'cg-heartbeat', groupId: 'g1', memberId: 'm-x', nowMs: 200,
    })) as ConsumerGroupApplyResult;
    expect(r2.kind).toBe('heartbeat-stale');
    if (r2.kind === 'heartbeat-stale') expect(r2.reason).toBe('unknown-member');
  });

  it('evicts stale members deterministically when sessionTimeoutMs is supplied', () => {
    const sm = newSM();
    applyAll(sm, [
      { type: 'cg-join', groupId: 'g1', memberId: 'm-c', subscriptions: [], nowMs: 100 },
      { type: 'cg-join', groupId: 'g1', memberId: 'm-a', subscriptions: [], nowMs: 100 },
      { type: 'cg-join', groupId: 'g1', memberId: 'm-b', subscriptions: [], nowMs: 100 },
    ]);
    // m-a heartbeats at nowMs=200 with sessionTimeout=50 → cutoff=150;
    // m-b and m-c last heard at 100 → both evicted.
    const r = sm.apply(entry(10, {
      type: 'cg-heartbeat', groupId: 'g1', memberId: 'm-a',
      nowMs: 200, sessionTimeoutMs: 50,
    })) as ConsumerGroupApplyResult;
    expect(r.kind).toBe('heartbeat-ok');
    if (r.kind !== 'heartbeat-ok') return;
    // Eviction order is sorted ascending: m-b before m-c
    expect(r.evicted).toEqual(['m-b', 'm-c']);
    expect(r.pendingRebalance).toBe(true);
    expect(sm.getGroup('g1')!.members.map((m) => m.memberId)).toEqual(['m-a']);
  });

  it('never evicts the heartbeating member, even if its prior heartbeat is technically stale', () => {
    const sm = newSM();
    sm.apply(entry(1, { type: 'cg-join', groupId: 'g1', memberId: 'm-a',
      subscriptions: [], nowMs: 100 }));
    // The heartbeat itself updates m-a's lastHeartbeatMs first; even if the
    // sweep order saw m-a before update, the explicit guard skips it.
    const r = sm.apply(entry(2, {
      type: 'cg-heartbeat', groupId: 'g1', memberId: 'm-a',
      nowMs: 1_000, sessionTimeoutMs: 50,
    })) as ConsumerGroupApplyResult;
    expect(r.kind).toBe('heartbeat-ok');
    if (r.kind === 'heartbeat-ok') expect(r.evicted).toEqual([]);
    expect(sm.getGroup('g1')!.members.length).toBe(1);
  });
});

describe('ConsumerGroupStateMachine — rebalance + fencing token', () => {
  it('rebalance installs the assignment, clears pendingRebalance, and uses entry.index as the generation', () => {
    const sm = newSM();
    applyAll(sm, [
      { type: 'cg-join', groupId: 'g1', memberId: 'm-a', subscriptions: [], nowMs: 100 },
      { type: 'cg-join', groupId: 'g1', memberId: 'm-b', subscriptions: [], nowMs: 100 },
    ]);
    expect(sm.getGroup('g1')!.pendingRebalance).toBe(true);

    const r = sm.apply(entry(7, {
      type: 'cg-rebalance', groupId: 'g1',
      assignmentEntries: [['m-a', ['p0', 'p1']], ['m-b', ['p2']]],
      partitionsKnown: ['p0', 'p1', 'p2'],
      assignorName: 'range', nowMs: 500,
    })) as ConsumerGroupApplyResult;
    expect(r.kind).toBe('rebalanced');
    if (r.kind !== 'rebalanced') return;
    expect(r.generation).toBe(7); // fencing token = entry.index
    expect(r.assignedMembers).toBe(2);

    const snap = sm.getGroup('g1')!;
    expect(snap.generation).toBe(7);
    expect(snap.pendingRebalance).toBe(false);
    expect(snap.assignorName).toBe('range');
    expect(snap.partitions).toEqual(['p0', 'p1', 'p2']);
    expect(sm.getAssignment('g1', 'm-a')).toEqual(['p0', 'p1']);
    expect(sm.getAssignment('g1', 'm-b')).toEqual(['p2']);
  });

  it('generation is strictly monotonic across multiple rebalances within one term', () => {
    const sm = newSM();
    sm.apply(entry(1, { type: 'cg-join', groupId: 'g1', memberId: 'm-a',
      subscriptions: [], nowMs: 100 }));
    sm.apply(entry(2, {
      type: 'cg-rebalance', groupId: 'g1',
      assignmentEntries: [['m-a', ['p0']]],
      partitionsKnown: ['p0'], assignorName: 'range', nowMs: 200,
    }));
    expect(sm.getGeneration('g1')).toBe(2);

    sm.apply(entry(3, { type: 'cg-join', groupId: 'g1', memberId: 'm-b',
      subscriptions: [], nowMs: 200 }));
    sm.apply(entry(4, {
      type: 'cg-rebalance', groupId: 'g1',
      assignmentEntries: [['m-a', ['p0']], ['m-b', []]],
      partitionsKnown: ['p0'], assignorName: 'range', nowMs: 300,
    }));
    expect(sm.getGeneration('g1')).toBe(4);
  });

  it('fencing token strictly increases through Leave + Re-join of the same memberId', () => {
    const sm = newSM();
    sm.apply(entry(1, { type: 'cg-join', groupId: 'g1', memberId: 'm-a',
      subscriptions: [], nowMs: 100 }));
    sm.apply(entry(2, {
      type: 'cg-rebalance', groupId: 'g1',
      assignmentEntries: [['m-a', ['p0']]],
      partitionsKnown: ['p0'], assignorName: 'range', nowMs: 200,
    }));
    const fenceBefore = sm.getGeneration('g1')!;

    sm.apply(entry(3, { type: 'cg-leave', groupId: 'g1', memberId: 'm-a' }));
    sm.apply(entry(4, { type: 'cg-join', groupId: 'g1', memberId: 'm-a',
      subscriptions: [], nowMs: 300 }));
    sm.apply(entry(5, {
      type: 'cg-rebalance', groupId: 'g1',
      assignmentEntries: [['m-a', ['p0']]],
      partitionsKnown: ['p0'], assignorName: 'range', nowMs: 400,
    }));
    const fenceAfter = sm.getGeneration('g1')!;
    expect(fenceAfter).toBeGreaterThan(fenceBefore);
    expect(fenceAfter).toBe(5);
  });
});

describe('ConsumerGroupStateMachine — snapshot round-trip', () => {
  it('exports JSON-friendly state and re-imports identically', () => {
    const sm = newSM();
    applyAll(sm, [
      { type: 'cg-join', groupId: 'g1', memberId: 'm-a', subscriptions: ['t1'], nowMs: 100 },
      { type: 'cg-join', groupId: 'g1', memberId: 'm-b', subscriptions: ['t1'], nowMs: 100 },
      { type: 'cg-rebalance', groupId: 'g1',
        assignmentEntries: [['m-a', ['p0']], ['m-b', ['p1']]],
        partitionsKnown: ['p0', 'p1'], assignorName: 'range', nowMs: 200 },
      { type: 'cg-join', groupId: 'g2', memberId: 'm-x', subscriptions: ['t2'], nowMs: 300 },
    ]);

    const exported = sm.exportRaftSnapshot();
    // JSON-roundtrip simulates network or disk persistence
    const cycled = JSON.parse(JSON.stringify(exported));

    const restored = newSM();
    restored.importSnapshot(cycled);

    expect(restored.listGroups()).toEqual(['g1', 'g2']);
    expect(restored.getGroup('g1')).toEqual(sm.getGroup('g1'));
    expect(restored.getGroup('g2')).toEqual(sm.getGroup('g2'));
    expect(restored.lastAppliedIndex).toBe(sm.lastAppliedIndex);
    expect(restored.lastAppliedTerm).toBe(sm.lastAppliedTerm);
  });

  it('apply-and-replay yields identical state', () => {
    const a = newSM();
    const b = newSM();
    const sequence: ConsumerGroupCommand[] = [
      { type: 'cg-join', groupId: 'g1', memberId: 'm-a', subscriptions: [], nowMs: 100 },
      { type: 'cg-join', groupId: 'g1', memberId: 'm-b', subscriptions: [], nowMs: 100 },
      { type: 'cg-heartbeat', groupId: 'g1', memberId: 'm-a', nowMs: 200, sessionTimeoutMs: 1_000 },
      { type: 'cg-rebalance', groupId: 'g1',
        assignmentEntries: [['m-a', ['p0']], ['m-b', ['p1']]],
        partitionsKnown: ['p0', 'p1'], assignorName: 'round-robin', nowMs: 300 },
      { type: 'cg-leave', groupId: 'g1', memberId: 'm-b' },
    ];
    applyAll(a, sequence);
    applyAll(b, sequence);
    expect(b.getGroup('g1')).toEqual(a.getGroup('g1'));
    expect(b.lastAppliedIndex).toBe(a.lastAppliedIndex);
  });
});

describe('ConsumerGroupStateMachine — multi-group + read accessors', () => {
  it('groupId isolates state', () => {
    const sm = newSM();
    applyAll(sm, [
      { type: 'cg-join', groupId: 'g1', memberId: 'm-a', subscriptions: [], nowMs: 100 },
      { type: 'cg-join', groupId: 'g2', memberId: 'm-a', subscriptions: [], nowMs: 100 },
      { type: 'cg-rebalance', groupId: 'g1',
        assignmentEntries: [['m-a', ['p0']]],
        partitionsKnown: ['p0'], assignorName: 'range', nowMs: 200 },
    ]);
    expect(sm.getGeneration('g1')).toBe(3);
    expect(sm.getGeneration('g2')).toBe(0);
    expect(sm.getAssignment('g1', 'm-a')).toEqual(['p0']);
    expect(sm.getAssignment('g2', 'm-a')).toBeNull();
    expect(sm.listGroups()).toEqual(['g1', 'g2']);
  });

  it('read accessors return null for unknown group / member', () => {
    const sm = newSM();
    expect(sm.getGroup('ghost')).toBeNull();
    expect(sm.getGeneration('ghost')).toBeNull();
    expect(sm.getAssignment('ghost', 'm')).toBeNull();
  });
});

describe('ConsumerGroupStateMachine — built-in commands', () => {
  it('config-change updates clusterConfig without touching group state', () => {
    const sm = newSM();
    sm.apply(entry(1, { type: 'cg-join', groupId: 'g1', memberId: 'm-a',
      subscriptions: [], nowMs: 100 }));
    const before = sm.getGroup('g1');

    const cfgEntry: RaftLogEntry<RaftBuiltinCommand> = {
      index: 2, term: 1,
      command: { type: 'config-change', config: { members: ['n1', 'n2', 'n3', 'n4'] } },
    };
    // The base class accepts builtin via the union type; cast at the apply boundary.
    (sm as unknown as { apply: (e: RaftLogEntry<RaftBuiltinCommand>) => unknown }).apply(cfgEntry);

    expect(sm.clusterConfig.members).toEqual(['n1', 'n2', 'n3', 'n4']);
    expect(sm.getGroup('g1')).toEqual(before); // unchanged
    expect(sm.lastAppliedIndex).toBe(2);
  });

  it('noop advances lastAppliedIndex but leaves group state intact', () => {
    const sm = newSM();
    sm.apply(entry(1, { type: 'cg-join', groupId: 'g1', memberId: 'm-a',
      subscriptions: [], nowMs: 100 }));
    const before: ConsumerGroupSnapshot | null = sm.getGroup('g1');
    const noopEntry: RaftLogEntry<RaftBuiltinCommand> = {
      index: 5, term: 1,
      command: { type: 'noop' },
    };
    (sm as unknown as { apply: (e: RaftLogEntry<RaftBuiltinCommand>) => unknown }).apply(noopEntry);
    expect(sm.lastAppliedIndex).toBe(5);
    expect(sm.getGroup('g1')).toEqual(before);
  });
});

describe('ConsumerGroupStateMachine — F11 re-join with changed subscriptions', () => {
  it('re-joining the same memberId with the SAME subscription set does NOT set pendingRebalance', () => {
    const sm = newSM();
    applyAll(sm, [
      { type: 'cg-join', groupId: 'g1', memberId: 'm-a',
        subscriptions: ['orders', 'payments'], nowMs: 100 },
      { type: 'cg-rebalance', groupId: 'g1', assignmentEntries: [['m-a', ['p0']]],
        partitionsKnown: ['p0'], assignorName: 'range', nowMs: 200 },
    ]);
    expect(sm.getGroup('g1')!.pendingRebalance).toBe(false);
    const result = sm.apply(entry(3, {
      type: 'cg-join', groupId: 'g1', memberId: 'm-a',
      subscriptions: ['orders', 'payments'], nowMs: 300,
    })) as ConsumerGroupApplyResult;
    expect(result).toMatchObject({ kind: 'joined', alreadyMember: true, pendingRebalance: false });
    expect(sm.getGroup('g1')!.pendingRebalance).toBe(false);
  });

  it('re-joining the same memberId with a DIFFERENT subscription set sets pendingRebalance', () => {
    const sm = newSM();
    applyAll(sm, [
      { type: 'cg-join', groupId: 'g1', memberId: 'm-a',
        subscriptions: ['orders'], nowMs: 100 },
      { type: 'cg-rebalance', groupId: 'g1', assignmentEntries: [['m-a', ['p0']]],
        partitionsKnown: ['p0'], assignorName: 'range', nowMs: 200 },
    ]);
    expect(sm.getGroup('g1')!.pendingRebalance).toBe(false);
    const result = sm.apply(entry(3, {
      type: 'cg-join', groupId: 'g1', memberId: 'm-a',
      subscriptions: ['orders', 'payments'], nowMs: 300,
    })) as ConsumerGroupApplyResult;
    expect(result).toMatchObject({ kind: 'joined', alreadyMember: true, pendingRebalance: true });
    expect(sm.getGroup('g1')!.members[0].subscriptions).toEqual(['orders', 'payments']);
  });

  it('subscription comparison is order-insensitive', () => {
    const sm = newSM();
    applyAll(sm, [
      { type: 'cg-join', groupId: 'g1', memberId: 'm-a',
        subscriptions: ['orders', 'payments'], nowMs: 100 },
      { type: 'cg-rebalance', groupId: 'g1', assignmentEntries: [['m-a', ['p0']]],
        partitionsKnown: ['p0'], assignorName: 'range', nowMs: 200 },
    ]);
    const result = sm.apply(entry(3, {
      type: 'cg-join', groupId: 'g1', memberId: 'm-a',
      subscriptions: ['payments', 'orders'], nowMs: 300,
    })) as ConsumerGroupApplyResult;
    // Same set, different order → no rebalance.
    expect(result).toMatchObject({ pendingRebalance: false });
  });
});

describe('ConsumerGroupStateMachine — cg-drop-group', () => {
  it('drops a known group; subsequent reads return null', () => {
    const sm = newSM();
    applyAll(sm, [
      { type: 'cg-join', groupId: 'g1', memberId: 'm-a', subscriptions: [], nowMs: 100 },
      { type: 'cg-rebalance', groupId: 'g1', assignmentEntries: [['m-a', ['p0']]],
        partitionsKnown: ['p0'], assignorName: 'range', nowMs: 200 },
    ]);
    expect(sm.getGroup('g1')).not.toBeNull();
    const result = sm.apply(entry(3, { type: 'cg-drop-group', groupId: 'g1' })) as ConsumerGroupApplyResult;
    expect(result).toEqual({ kind: 'group-dropped', groupId: 'g1', wasPresent: true });
    expect(sm.getGroup('g1')).toBeNull();
    expect(sm.listGroups()).toEqual([]);
  });

  it('is a no-op for unknown groups (idempotent)', () => {
    const sm = newSM();
    const result = sm.apply(entry(1, { type: 'cg-drop-group', groupId: 'ghost' })) as ConsumerGroupApplyResult;
    expect(result).toEqual({ kind: 'group-dropped', groupId: 'ghost', wasPresent: false });
    expect(sm.getGroup('ghost')).toBeNull();
  });

  it('a join after drop creates a fresh group (generation resets to 0 until next rebalance)', () => {
    const sm = newSM();
    applyAll(sm, [
      { type: 'cg-join', groupId: 'g1', memberId: 'm-a', subscriptions: [], nowMs: 100 },
      { type: 'cg-rebalance', groupId: 'g1', assignmentEntries: [['m-a', ['p0']]],
        partitionsKnown: ['p0'], assignorName: 'range', nowMs: 200 },
      { type: 'cg-drop-group', groupId: 'g1' },
      { type: 'cg-join', groupId: 'g1', memberId: 'm-b', subscriptions: [], nowMs: 300 },
    ]);
    const snap = sm.getGroup('g1')!;
    expect(snap.generation).toBe(0);
    expect(snap.members.map((m) => m.memberId)).toEqual(['m-b']);
    expect(snap.pendingRebalance).toBe(true);
  });

  it('drop is byte-stable across replicas via snapshot round-trip', () => {
    const a = newSM();
    const b = newSM();
    const cmds: ConsumerGroupCommand[] = [
      { type: 'cg-join', groupId: 'gA', memberId: 'm-1', subscriptions: [], nowMs: 100 },
      { type: 'cg-join', groupId: 'gB', memberId: 'm-2', subscriptions: [], nowMs: 100 },
      { type: 'cg-drop-group', groupId: 'gA' },
    ];
    applyAll(a, cmds);
    applyAll(b, cmds);
    expect(a.exportSnapshot()).toEqual(b.exportSnapshot());
    expect(a.listGroups()).toEqual(['gB']);
  });
});

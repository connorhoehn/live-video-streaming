import { RaftStateMachineBase } from '../../../../../src/cluster/raft/state/RaftStateMachineBase';
import type {
  RaftLogEntry,
  RaftClusterConfig,
  RaftSnapshot,
} from '../../../../../src/cluster/raft/types';

type MyCommand =
  | { type: 'set'; key: string; value: number }
  | { type: 'delete'; key: string };

interface MyState {
  data: Record<string, number>;
}

class TestStateMachine extends RaftStateMachineBase<MyCommand, number | null> {
  data = new Map<string, number>();
  applyCalls: MyCommand[] = [];

  protected applyCommand(
    command: MyCommand,
    _entry: RaftLogEntry<MyCommand>,
  ): number | null {
    this.applyCalls.push(command);
    if (command.type === 'set') {
      this.data.set(command.key, command.value);
      return command.value;
    }
    if (command.type === 'delete') {
      const previous = this.data.get(command.key) ?? null;
      this.data.delete(command.key);
      return previous;
    }
    return null;
  }

  protected exportUserState(): MyState {
    return { data: Object.fromEntries(this.data) };
  }

  protected importUserState(state: unknown): void {
    const s = state as MyState;
    this.data.clear();
    for (const [k, v] of Object.entries(s.data)) {
      this.data.set(k, v);
    }
  }
}

const baseConfig: RaftClusterConfig = { members: ['n1', 'n2', 'n3'] };

function makeEntry<TCmd>(
  index: number,
  term: number,
  command: TCmd,
): RaftLogEntry<TCmd> {
  return { index, term, command };
}

describe('RaftStateMachineBase', () => {
  describe('built-in command handling', () => {
    it("'config-change' updates clusterConfig", () => {
      const sm = new TestStateMachine(baseConfig);
      sm.apply(
        makeEntry(1, 1, {
          type: 'config-change',
          config: { members: ['n1', 'n2', 'n3', 'n4'] },
        }),
      );
      expect(sm.clusterConfig.members).toEqual(['n1', 'n2', 'n3', 'n4']);
      expect(sm.applyCalls).toHaveLength(0);
    });

    it("'noop' advances lastAppliedIndex without side-effect", () => {
      const sm = new TestStateMachine(baseConfig);
      sm.apply(makeEntry(1, 1, { type: 'noop' }));
      expect(sm.lastAppliedIndex).toBe(1);
      expect(sm.lastAppliedTerm).toBe(1);
      expect(sm.applyCalls).toHaveLength(0);
      expect(sm.data.size).toBe(0);
    });

    it('does not route built-in commands to applyCommand', () => {
      const sm = new TestStateMachine(baseConfig);
      sm.apply(makeEntry(1, 1, { type: 'noop' }));
      sm.apply(
        makeEntry(2, 1, {
          type: 'config-change',
          config: { members: ['x'] },
        }),
      );
      expect(sm.applyCalls).toEqual([]);
    });
  });

  describe('user command routing', () => {
    it('routes user commands to applyCommand', () => {
      const sm = new TestStateMachine(baseConfig);
      const result = sm.apply(
        makeEntry(1, 1, { type: 'set', key: 'a', value: 42 }),
      );
      expect(result).toBe(42);
      expect(sm.data.get('a')).toBe(42);
      expect(sm.applyCalls).toEqual([{ type: 'set', key: 'a', value: 42 }]);
    });

    it('updates lastAppliedIndex and lastAppliedTerm', () => {
      const sm = new TestStateMachine(baseConfig);
      sm.apply(makeEntry(1, 1, { type: 'set', key: 'a', value: 1 }));
      sm.apply(makeEntry(2, 1, { type: 'set', key: 'b', value: 2 }));
      sm.apply(makeEntry(5, 3, { type: 'set', key: 'c', value: 3 }));
      expect(sm.lastAppliedIndex).toBe(5);
      expect(sm.lastAppliedTerm).toBe(3);
    });
  });

  describe('snapshot scaffolding', () => {
    it('exportSnapshot returns the user-defined state', () => {
      const sm = new TestStateMachine(baseConfig);
      sm.apply(makeEntry(1, 1, { type: 'set', key: 'a', value: 1 }));
      sm.apply(makeEntry(2, 1, { type: 'set', key: 'b', value: 2 }));

      const exported = sm.exportSnapshot() as MyState;
      expect(exported.data).toEqual({ a: 1, b: 2 });
    });

    it('exportRaftSnapshot wraps user state with Raft metadata', () => {
      const sm = new TestStateMachine(baseConfig);
      sm.apply(makeEntry(7, 4, { type: 'set', key: 'k', value: 9 }));

      const snap = sm.exportRaftSnapshot();
      expect(snap.lastIncludedIndex).toBe(7);
      expect(snap.lastIncludedTerm).toBe(4);
      expect(snap.clusterConfig).toEqual(baseConfig);
      expect(snap.sessions).toEqual({});
      expect(snap.state).toEqual({ data: { k: 9 } });
    });

    it('importSnapshot restores user state and Raft metadata', () => {
      const sm = new TestStateMachine(baseConfig);
      const snap: RaftSnapshot = {
        lastIncludedIndex: 99,
        lastIncludedTerm: 12,
        state: { data: { foo: 1, bar: 2 } } as unknown as RaftSnapshot['state'],
        clusterConfig: { members: ['x', 'y'] },
        sessions: {},
      };
      sm.importSnapshot(snap);
      expect(sm.lastAppliedIndex).toBe(99);
      expect(sm.lastAppliedTerm).toBe(12);
      expect(sm.clusterConfig.members).toEqual(['x', 'y']);
      expect(sm.data.get('foo')).toBe(1);
      expect(sm.data.get('bar')).toBe(2);
    });

    it('exportRaftSnapshot then importSnapshot is a roundtrip', () => {
      const sm = new TestStateMachine(baseConfig);
      sm.apply(makeEntry(1, 1, { type: 'set', key: 'a', value: 1 }));
      sm.apply(makeEntry(2, 1, { type: 'set', key: 'b', value: 2 }));

      const envelope = sm.exportRaftSnapshot();

      const sm2 = new TestStateMachine({ members: ['z'] });
      sm2.importSnapshot(envelope);

      expect(sm2.lastAppliedIndex).toBe(2);
      expect(sm2.lastAppliedTerm).toBe(1);
      expect(sm2.clusterConfig).toEqual(baseConfig);
      expect(sm2.data.get('a')).toBe(1);
      expect(sm2.data.get('b')).toBe(2);
    });
  });

  describe('applyBatch', () => {
    it('applies entries in order', () => {
      const sm = new TestStateMachine(baseConfig);
      sm.applyBatch([
        makeEntry(1, 1, { type: 'set', key: 'a', value: 1 }),
        makeEntry(2, 1, { type: 'set', key: 'b', value: 2 }),
        makeEntry(3, 1, { type: 'delete', key: 'a' }),
      ]);
      expect(sm.lastAppliedIndex).toBe(3);
      expect(sm.data.get('a')).toBeUndefined();
      expect(sm.data.get('b')).toBe(2);
      expect(sm.applyCalls.map((c) => c.type)).toEqual(['set', 'set', 'delete']);
    });

    it('handles a mix of built-in and user commands', () => {
      const sm = new TestStateMachine(baseConfig);
      sm.applyBatch([
        makeEntry(1, 1, { type: 'noop' }),
        makeEntry(2, 1, { type: 'set', key: 'a', value: 5 }),
        makeEntry(3, 1, {
          type: 'config-change',
          config: { members: ['n1', 'n2'] },
        }),
        makeEntry(4, 1, { type: 'set', key: 'b', value: 7 }),
      ]);
      expect(sm.lastAppliedIndex).toBe(4);
      expect(sm.data.get('a')).toBe(5);
      expect(sm.data.get('b')).toBe(7);
      expect(sm.clusterConfig.members).toEqual(['n1', 'n2']);
      expect(sm.applyCalls.map((c) => c.type)).toEqual(['set', 'set']);
    });
  });
});

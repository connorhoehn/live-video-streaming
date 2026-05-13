import { RaftStateMachineBase } from '../../../../../src/cluster/raft/state/RaftStateMachineBase';
import type {
  RaftLogEntry,
  RaftClusterConfig,
} from '../../../../../src/cluster/raft/types';

/**
 * Proves the F1 extension model: a user state machine plugs into the
 * Raft surface by subclassing {@link RaftStateMachineBase} with its own
 * command and result types.
 */
type CounterCmd =
  | { type: 'increment'; delta: number }
  | { type: 'reset' };

interface CounterState {
  value: number;
}

class CounterStateMachine extends RaftStateMachineBase<CounterCmd, number> {
  private value = 0;

  protected applyCommand(
    command: CounterCmd,
    _entry: RaftLogEntry<CounterCmd>,
  ): number {
    if (command.type === 'increment') {
      this.value += command.delta;
    } else if (command.type === 'reset') {
      this.value = 0;
    }
    return this.value;
  }

  protected exportUserState(): CounterState {
    return { value: this.value };
  }

  protected importUserState(state: unknown): void {
    this.value = (state as CounterState).value;
  }

  /** Read accessor for assertions. */
  getValue(): number {
    return this.value;
  }
}

const config: RaftClusterConfig = { members: ['a', 'b', 'c'] };

function entry(
  index: number,
  term: number,
  command: CounterCmd,
): RaftLogEntry<CounterCmd> {
  return { index, term, command };
}

describe('CounterStateMachine (custom RaftStateMachineBase subclass)', () => {
  it('applies user commands and tracks lastAppliedIndex', () => {
    const sm = new CounterStateMachine(config);
    sm.apply(entry(1, 1, { type: 'increment', delta: 5 }));
    sm.apply(entry(2, 1, { type: 'increment', delta: 7 }));
    expect(sm.getValue()).toBe(12);
    expect(sm.lastAppliedIndex).toBe(2);
  });

  it('returns the apply result through the interface', () => {
    const sm = new CounterStateMachine(config);
    const r1 = sm.apply(entry(1, 1, { type: 'increment', delta: 3 }));
    const r2 = sm.apply(entry(2, 1, { type: 'increment', delta: 4 }));
    const r3 = sm.apply(entry(3, 1, { type: 'reset' }));
    expect(r1).toBe(3);
    expect(r2).toBe(7);
    expect(r3).toBe(0);
  });

  it('built-in commands do not disturb user state', () => {
    const sm = new CounterStateMachine(config);
    sm.apply(entry(1, 1, { type: 'increment', delta: 10 }));
    sm.apply({ index: 2, term: 1, command: { type: 'noop' } } as never);
    sm.apply({
      index: 3,
      term: 1,
      command: { type: 'config-change', config: { members: ['x'] } },
    } as never);
    expect(sm.getValue()).toBe(10);
    expect(sm.clusterConfig.members).toEqual(['x']);
    expect(sm.lastAppliedIndex).toBe(3);
  });

  it('survives snapshot + restore', () => {
    const sm = new CounterStateMachine(config);
    sm.apply(entry(1, 1, { type: 'increment', delta: 5 }));
    sm.apply(entry(2, 2, { type: 'increment', delta: 6 }));
    sm.apply(entry(3, 2, { type: 'increment', delta: 7 }));

    const snap = sm.exportRaftSnapshot();

    const sm2 = new CounterStateMachine({ members: [] });
    sm2.importSnapshot(snap);
    expect(sm2.getValue()).toBe(18);
    expect(sm2.lastAppliedIndex).toBe(3);
    expect(sm2.lastAppliedTerm).toBe(2);
    expect(sm2.clusterConfig.members).toEqual(['a', 'b', 'c']);

    // Continue applying after restore.
    sm2.apply(entry(4, 2, { type: 'increment', delta: 100 }));
    expect(sm2.getValue()).toBe(118);
  });
});

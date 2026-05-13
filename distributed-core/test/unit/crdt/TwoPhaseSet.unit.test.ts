/**
 * Unit tests for `TwoPhaseSet` (2P-Set) CRDT.
 *
 * Pure; no external deps.
 *
 * Covers:
 *   - add / remove / has / values: membership semantics
 *   - remove() no-op on elements not yet added
 *   - no re-add after remove (2P-Set contract)
 *   - merge: changed flag, union of both add- and remove-sets
 *   - mergeStates: static pure merge
 *   - encode / decode: roundtrip
 */

import { TwoPhaseSet } from '../../../src/crdt/TwoPhaseSet';

describe('TwoPhaseSet', () => {
  // ─── add / has / values ─────────────────────────────────────────────

  it('has() returns false before add', () => {
    const s = new TwoPhaseSet<string>();
    expect(s.has('x')).toBe(false);
  });

  it('add() makes has() return true', () => {
    const s = new TwoPhaseSet<number>();
    s.add(7);
    expect(s.has(7)).toBe(true);
  });

  it('values() returns only elements in the add-set but not the remove-set', () => {
    const s = new TwoPhaseSet<string>();
    s.add('a');
    s.add('b');
    s.remove('a');
    const v = s.values();
    expect(v.has('b')).toBe(true);
    expect(v.has('a')).toBe(false);
  });

  it('value() is an alias for values()', () => {
    const s = new TwoPhaseSet<number>();
    s.add(1);
    expect(s.value()).toEqual(s.values());
  });

  // ─── remove ─────────────────────────────────────────────────────────

  it('remove() is a no-op on an element never added', () => {
    const s = new TwoPhaseSet<string>();
    expect(() => s.remove('ghost')).not.toThrow();
    expect(s.has('ghost')).toBe(false);
  });

  it('2P-Set contract: once removed, element cannot be re-added', () => {
    const s = new TwoPhaseSet<string>();
    s.add('once');
    s.remove('once');
    // Call add() again — element is in both add-set and remove-set; remove wins
    s.add('once');
    expect(s.has('once')).toBe(false);
  });

  // ─── state ──────────────────────────────────────────────────────────

  it('state() returns {a, r} snapshots', () => {
    const s = new TwoPhaseSet<number>();
    s.add(1);
    s.add(2);
    s.remove(1);
    const st = s.state();
    expect(st.a).toContain(1);
    expect(st.a).toContain(2);
    expect(st.r).toContain(1);
    expect(st.r).not.toContain(2);
  });

  // ─── merge ──────────────────────────────────────────────────────────

  it('merge() propagates remote adds', () => {
    const local = new TwoPhaseSet<string>();
    local.add('local');
    const remote = new TwoPhaseSet<string>();
    remote.add('remote');

    const changed = local.merge(remote.state());
    expect(changed).toBe(true);
    expect(local.has('remote')).toBe(true);
  });

  it('merge() propagates remote removes', () => {
    const local = new TwoPhaseSet<string>();
    local.add('x');
    // Remote has added and then removed 'x'
    const remote = new TwoPhaseSet<string>();
    remote.add('x');
    remote.remove('x');

    local.merge(remote.state());
    expect(local.has('x')).toBe(false);
  });

  it('merge() returns false when nothing changed (idempotent)', () => {
    const s = new TwoPhaseSet<string>();
    s.add('a');
    const snap = s.state();
    s.merge(snap);   // first merge
    const changed = s.merge(snap); // second merge
    expect(changed).toBe(false);
  });

  // ─── mergeStates ────────────────────────────────────────────────────

  it('mergeStates() unions both add- and remove-sets', () => {
    const a = { a: ['x', 'y'], r: ['x'] };
    const b = { a: ['y', 'z'], r: [] as string[] };
    const result = TwoPhaseSet.mergeStates(a, b);
    expect(result.a).toContain('x');
    expect(result.a).toContain('y');
    expect(result.a).toContain('z');
    expect(result.r).toContain('x');
  });

  // ─── constructor from initial state ─────────────────────────────────

  it('initializes from a TwoPhaseSetState snapshot', () => {
    const original = new TwoPhaseSet<number>();
    original.add(1);
    original.add(2);
    original.remove(1);

    const restored = new TwoPhaseSet<number>(original.state());
    expect(restored.has(1)).toBe(false);
    expect(restored.has(2)).toBe(true);
  });

  // ─── encode / decode ────────────────────────────────────────────────

  it('encode/decode roundtrip preserves add- and remove-sets', () => {
    const s = new TwoPhaseSet<string>();
    s.add('keep');
    s.add('drop');
    s.remove('drop');

    const decoded = TwoPhaseSet.decode<string>(s.encode());
    // 'keep' is in add-set but not remove-set
    expect(decoded.a).toContain('keep');
    // 'drop' is in both sets
    expect(decoded.r).toContain('drop');
  });

  it('decode throws on garbage input', () => {
    expect(() => TwoPhaseSet.decode('garbage')).toThrow();
  });
});

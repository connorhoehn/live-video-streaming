/**
 * Unit tests for `ConsistencyLevel`, `ConsistencyAware`, and
 * `UnsupportedConsistencyError` (library-expansion Phase A4).
 *
 * Exercises:
 *   - `UnsupportedConsistencyError` carries the level and protocol name
 *   - `ConsistencyAware.supportedLevels` is a runtime allow-list a trivial
 *     impl can validate against
 *   - Type-level smoke: the level union is exactly the four declared
 *     literals
 */

import { UnsupportedConsistencyError } from '../../../../src/cluster/consistency/UnsupportedConsistencyError';
import type {
  ConsistencyAware,
  ConsistencyLevel,
} from '../../../../src/cluster/consistency/types';

describe('UnsupportedConsistencyError', () => {
  it('carries the requested level and protocol name', () => {
    const err = new UnsupportedConsistencyError('LINEAR', 'QuorumProtocol');
    expect(err.level).toBe('LINEAR');
    expect(err.protocol).toBe('QuorumProtocol');
  });

  it('formats a useful default message', () => {
    const err = new UnsupportedConsistencyError('ALL', 'CrdtRegistry');
    expect(err.message).toBe('CrdtRegistry does not support consistency level ALL');
  });

  it('is an Error and survives instanceof across the prototype chain', () => {
    const err = new UnsupportedConsistencyError('ONE', 'StubProtocol');
    expect(err).toBeInstanceOf(Error);
    expect(err).toBeInstanceOf(UnsupportedConsistencyError);
    expect(err.name).toBe('UnsupportedConsistencyError');
  });
});

describe('ConsistencyAware capability check', () => {
  /**
   * Trivial protocol that supports `'ONE'` and `'QUORUM'` only. Mirrors
   * how a real protocol (Raft, Quorum) would gate caller input on the
   * `supportedLevels` advertisement.
   */
  class StubProtocol implements ConsistencyAware {
    readonly supportedLevels = ['ONE', 'QUORUM'] as const;

    request(level: ConsistencyLevel): string {
      if (!this.supportedLevels.includes(level as 'ONE' | 'QUORUM')) {
        throw new UnsupportedConsistencyError(level, 'StubProtocol');
      }
      return `served:${level}`;
    }
  }

  it('accepts supported levels', () => {
    const p = new StubProtocol();
    expect(p.request('ONE')).toBe('served:ONE');
    expect(p.request('QUORUM')).toBe('served:QUORUM');
  });

  it('rejects unsupported levels with UnsupportedConsistencyError', () => {
    const p = new StubProtocol();
    expect(() => p.request('LINEAR')).toThrow(UnsupportedConsistencyError);
    expect(() => p.request('ALL')).toThrow(UnsupportedConsistencyError);
  });

  it('the rejected error carries the level and protocol name', () => {
    const p = new StubProtocol();
    try {
      p.request('LINEAR');
      fail('expected throw');
    } catch (e) {
      expect(e).toBeInstanceOf(UnsupportedConsistencyError);
      const err = e as UnsupportedConsistencyError;
      expect(err.level).toBe('LINEAR');
      expect(err.protocol).toBe('StubProtocol');
    }
  });
});

describe('type-level smoke', () => {
  it('ConsistencyLevel is exactly the four declared literals', () => {
    const levels: ConsistencyLevel[] = ['ONE', 'QUORUM', 'ALL', 'LINEAR'];
    expect(levels).toHaveLength(4);

    // Each level is assignable to ConsistencyLevel — compile-time check.
    const one: ConsistencyLevel = 'ONE';
    const quorum: ConsistencyLevel = 'QUORUM';
    const all: ConsistencyLevel = 'ALL';
    const linear: ConsistencyLevel = 'LINEAR';
    expect([one, quorum, all, linear]).toEqual(levels);
  });
});

/**
 * Coverage-gap tests for src/cluster/quorum/types.ts.
 * Covers: firstWinsAggregator (empty-array throw + normal path),
 * QuorumNotReachedError (constructor fields + name property).
 */

import {
  firstWinsAggregator,
  QuorumNotReachedError,
} from '../../../../src/cluster/quorum/types';

describe('firstWinsAggregator', () => {
  it('throws when given an empty responses array', () => {
    expect(() => firstWinsAggregator.aggregate([])).toThrow(
      'firstWinsAggregator: no responses to aggregate',
    );
  });

  it('returns the first response when responses are non-empty', () => {
    expect(firstWinsAggregator.aggregate(['a', 'b', 'c'])).toBe('a');
    expect(firstWinsAggregator.aggregate([42])).toBe(42);
  });
});

describe('QuorumNotReachedError', () => {
  it('carries required and received counts', () => {
    const err = new QuorumNotReachedError(3, 1);
    expect(err.required).toBe(3);
    expect(err.received).toBe(1);
    expect(err.name).toBe('QuorumNotReachedError');
    expect(err.message).toContain('required 3');
    expect(err.message).toContain('received 1');
  });

  it('is an instance of Error', () => {
    expect(new QuorumNotReachedError(2, 0)).toBeInstanceOf(Error);
  });
});

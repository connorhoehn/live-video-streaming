/**
 * Unit tests for wire-format versioning utilities.
 *
 * Pure functions; no external deps (metrics arg is optional/nullable).
 *
 * Covers:
 *   - resolveWireVersion(): null/undefined envelope, missing v, explicit v
 *   - assertWireVersion(): accepted versions pass, unsupported throws WireFormatVersionError
 *   - assertWireVersion(): increments counter on rejection when metrics provided
 *   - isWireVersionSupported(): true for accepted, false (no throw) for unsupported
 *   - isWireVersionSupported(): increments counter on rejection when metrics provided
 *   - LIBRARY_WIRE_VERSION and SUPPORTED_WIRE_VERSIONS exported constants
 */

import {
  resolveWireVersion,
  assertWireVersion,
  isWireVersionSupported,
  LIBRARY_WIRE_VERSION,
  SUPPORTED_WIRE_VERSIONS,
} from '../../../src/common/wireFormat';
import { WireFormatVersionError } from '../../../src/common/errors';

// ─── resolveWireVersion() ────────────────────────────────────────────────────

describe('resolveWireVersion()', () => {
  it('returns 1 for null', () => {
    expect(resolveWireVersion(null)).toBe(1);
  });

  it('returns 1 for undefined', () => {
    expect(resolveWireVersion(undefined)).toBe(1);
  });

  it('returns 1 when v is missing from envelope', () => {
    expect(resolveWireVersion({})).toBe(1);
  });

  it('returns 1 when v is null on envelope', () => {
    expect(resolveWireVersion({ v: null as any })).toBe(1);
  });

  it('returns the explicit v value when present', () => {
    expect(resolveWireVersion({ v: 2 })).toBe(2);
  });

  it('returns the explicit v value for v=1', () => {
    expect(resolveWireVersion({ v: 1 })).toBe(1);
  });
});

// ─── assertWireVersion() ─────────────────────────────────────────────────────

describe('assertWireVersion()', () => {
  it('returns the version when it is supported', () => {
    const result = assertWireVersion('Envelope', { v: LIBRARY_WIRE_VERSION });
    expect(result).toBe(LIBRARY_WIRE_VERSION);
  });

  it('accepts v=1 (backwards compat)', () => {
    expect(assertWireVersion('Envelope', { v: 1 })).toBe(1);
  });

  it('accepts a missing v (treated as v=1)', () => {
    expect(assertWireVersion('Envelope', {})).toBe(1);
  });

  it('throws WireFormatVersionError for an unsupported version', () => {
    expect(() => assertWireVersion('TestShape', { v: 99 })).toThrow(WireFormatVersionError);
  });

  it('WireFormatVersionError carries shape, expected, and received', () => {
    let err: WireFormatVersionError | null = null;
    try {
      assertWireVersion('MyShape', { v: 99 });
    } catch (e) {
      err = e as WireFormatVersionError;
    }
    expect(err).not.toBeNull();
    expect(err!.shape).toBe('MyShape');
    expect(err!.received).toBe(99);
    expect(err!.expected).toEqual(expect.arrayContaining([1, LIBRARY_WIRE_VERSION]));
  });

  it('increments a metrics counter when metrics are provided and version is rejected', () => {
    const inc = jest.fn();
    const counter = jest.fn(() => ({ inc }));
    const metrics = { counter } as any;

    expect(() => assertWireVersion('ShapeX', { v: 99 }, metrics)).toThrow(WireFormatVersionError);
    expect(counter).toHaveBeenCalledWith('wire_format.unsupported_version.count', { shape: 'ShapeX' });
    expect(inc).toHaveBeenCalledTimes(1);
  });

  it('does not call metrics counter when version is accepted', () => {
    const inc = jest.fn();
    const counter = jest.fn(() => ({ inc }));
    const metrics = { counter } as any;

    assertWireVersion('ShapeX', { v: 1 }, metrics);
    expect(inc).not.toHaveBeenCalled();
  });
});

// ─── isWireVersionSupported() ────────────────────────────────────────────────

describe('isWireVersionSupported()', () => {
  it('returns true for a supported version', () => {
    expect(isWireVersionSupported('Envelope', { v: LIBRARY_WIRE_VERSION })).toBe(true);
  });

  it('returns true for v=1', () => {
    expect(isWireVersionSupported('Envelope', { v: 1 })).toBe(true);
  });

  it('returns false for an unsupported version without throwing', () => {
    expect(isWireVersionSupported('Envelope', { v: 99 })).toBe(false);
  });

  it('increments metrics counter when version is unsupported', () => {
    const inc = jest.fn();
    const counter = jest.fn(() => ({ inc }));
    const metrics = { counter } as any;

    isWireVersionSupported('ShapeY', { v: 99 }, metrics);
    expect(counter).toHaveBeenCalledWith('wire_format.unsupported_version.count', { shape: 'ShapeY' });
    expect(inc).toHaveBeenCalledTimes(1);
  });
});

// ─── constants ───────────────────────────────────────────────────────────────

describe('wire-format constants', () => {
  it('LIBRARY_WIRE_VERSION is a positive integer', () => {
    expect(Number.isInteger(LIBRARY_WIRE_VERSION)).toBe(true);
    expect(LIBRARY_WIRE_VERSION).toBeGreaterThan(0);
  });

  it('SUPPORTED_WIRE_VERSIONS includes LIBRARY_WIRE_VERSION', () => {
    expect(SUPPORTED_WIRE_VERSIONS).toContain(LIBRARY_WIRE_VERSION);
  });

  it('SUPPORTED_WIRE_VERSIONS includes v=1 for backwards compat', () => {
    expect(SUPPORTED_WIRE_VERSIONS).toContain(1);
  });
});

import { describe, it, expect } from 'vitest';
import { selectedSourceKind, isPermissionDenied, arnTail } from './media';

describe('selectedSourceKind', () => {
  it('cam + audio=false → "cam"', () => {
    expect(selectedSourceKind('cam', false)).toBe('cam');
  });

  it('cam + audio=true → "cam-mic"', () => {
    expect(selectedSourceKind('cam', true)).toBe('cam-mic');
  });

  it('screen + audio=false → "screen"', () => {
    expect(selectedSourceKind('screen', false)).toBe('screen');
  });

  it('screen + audio=true → "screen-mic"', () => {
    expect(selectedSourceKind('screen', true)).toBe('screen-mic');
  });
});

describe('isPermissionDenied', () => {
  it('returns false for falsy input', () => {
    expect(isPermissionDenied(null)).toBe(false);
    expect(isPermissionDenied(undefined)).toBe(false);
    expect(isPermissionDenied('')).toBe(false);
  });

  it('returns true for NotAllowedError by name', () => {
    expect(isPermissionDenied({ name: 'NotAllowedError' })).toBe(true);
  });

  it('returns true for PermissionDeniedError by name', () => {
    expect(isPermissionDenied({ name: 'PermissionDeniedError' })).toBe(true);
  });

  it('returns true when message contains "denied"', () => {
    expect(isPermissionDenied({ message: 'Permission denied by user' })).toBe(true);
  });

  it('returns true when message contains "permission" (case-insensitive)', () => {
    expect(isPermissionDenied({ message: 'No Permission granted' })).toBe(true);
  });

  it('returns false for an unrelated error', () => {
    expect(isPermissionDenied({ name: 'NotFoundError', message: 'device not found' })).toBe(false);
  });

  it('returns false for an empty object', () => {
    expect(isPermissionDenied({})).toBe(false);
  });
});

describe('arnTail', () => {
  it('returns "" for an empty string', () => {
    expect(arnTail('')).toBe('');
  });

  it('returns the whole tail when it is ≤ 18 chars', () => {
    // "arn:short/abc123" → tail is "abc123" (6 chars ≤ 18)
    expect(arnTail('arn:short/abc123')).toBe('abc123');
  });

  it('truncates a tail longer than 18 chars with an ellipsis', () => {
    const longTail = 'a'.repeat(10) + 'b'.repeat(10); // 20 chars > 18
    const arn = `prefix/${longTail}`;
    const result = arnTail(arn);
    // implementation: slice(0,8) + '…' + slice(-8)
    expect(result).toBe('aaaaaaaa' + '…' + 'bbbbbbbb');
    expect(result).toContain('…');
  });

  it('uses the last path segment when multiple slashes are present', () => {
    expect(arnTail('arn:aws:ivs:us-east-1:123:channel/my-channel')).toBe('my-channel');
  });

  it('returns the full string when there is no slash', () => {
    // no slash → split('/').pop() === the original string
    expect(arnTail('no-slash-here')).toBe('no-slash-here');
  });

  it('exactly 18 chars: returned without truncation', () => {
    const tail = 'x'.repeat(18);
    expect(arnTail(`prefix/${tail}`)).toBe(tail);
    expect(arnTail(`prefix/${tail}`)).not.toContain('…');
  });

  it('exactly 19 chars: truncated', () => {
    const tail = 'x'.repeat(19);
    const result = arnTail(`prefix/${tail}`);
    expect(result).toContain('…');
    // 8 from start + ellipsis + 8 from end
    expect(result).toBe('x'.repeat(8) + '…' + 'x'.repeat(8));
  });
});

import { createId, delay, isValidAddress, shuffleArray } from '../../../src/common/utils';

describe('createId', () => {
  it('returns a 32-character lowercase hex string', () => {
    const id = createId();
    expect(id).toMatch(/^[0-9a-f]{32}$/);
  });

  it('produces distinct values across consecutive calls', () => {
    const ids = new Set(Array.from({ length: 20 }, createId));
    expect(ids.size).toBe(20);
  });
});

describe('delay', () => {
  it('resolves (does not reject or hang)', async () => {
    await expect(delay(1)).resolves.toBeUndefined();
  });
});

describe('isValidAddress', () => {
  it('accepts a valid IPv4 address', () => {
    expect(isValidAddress('192.168.1.1')).toBe(true);
    expect(isValidAddress('0.0.0.0')).toBe(true);
    expect(isValidAddress('255.255.255.255')).toBe(true);
  });

  it('rejects an IPv4 address with an octet out of range', () => {
    expect(isValidAddress('256.0.0.1')).toBe(false);
    expect(isValidAddress('192.168.1.300')).toBe(false);
  });

  it('accepts valid hostnames', () => {
    expect(isValidAddress('localhost')).toBe(true);
    expect(isValidAddress('my-host.example.com')).toBe(true);
  });

  it('rejects an empty string', () => {
    expect(isValidAddress('')).toBe(false);
  });

  it('rejects strings with invalid hostname characters', () => {
    expect(isValidAddress('host name')).toBe(false); // space
    expect(isValidAddress('host@domain')).toBe(false); // @ sign
  });
});

describe('shuffleArray', () => {
  it('returns an array with the same elements as the input', () => {
    const input = [1, 2, 3, 4, 5];
    const result = shuffleArray(input);
    expect(result).toHaveLength(input.length);
    expect(result.sort()).toEqual([...input].sort());
  });

  it('does not mutate the original array', () => {
    const input = [1, 2, 3, 4, 5];
    const snapshot = [...input];
    shuffleArray(input);
    expect(input).toEqual(snapshot);
  });
});

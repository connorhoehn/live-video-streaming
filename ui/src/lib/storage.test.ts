import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  getTheme, setTheme,
  getToken, setToken, clearToken,
  saveKey, getKey, deleteKey,
  loadRecent, pushRecent,
} from './storage';

// happy-dom localStorage is a broken stub — provide a full implementation.
let lsStore: Record<string, string> = {};
const localStorageMock = {
  getItem:    (key: string)               => lsStore[key] ?? null,
  setItem:    (key: string, val: string)  => { lsStore[key] = val; },
  removeItem: (key: string)               => { delete lsStore[key]; },
};

beforeEach(() => {
  lsStore = {};
  vi.stubGlobal('localStorage', localStorageMock);
});
afterEach(() => {
  vi.unstubAllGlobals();
});

describe('getTheme / setTheme', () => {
  it('defaults to "dark" when nothing is stored', () => {
    expect(getTheme()).toBe('dark');
  });

  it('returns "light" after setTheme("light")', () => {
    setTheme('light');
    expect(getTheme()).toBe('light');
  });

  it('returns "dark" after setTheme("dark")', () => {
    setTheme('light');
    setTheme('dark');
    expect(getTheme()).toBe('dark');
  });

  it('defaults to "dark" for any unrecognised stored value', () => {
    lsStore['admin-theme'] = 'banana';
    expect(getTheme()).toBe('dark');
  });
});

describe('getToken / setToken / clearToken', () => {
  it('is empty when nothing is stored (there is no default token)', () => {
    expect(getToken()).toBe('');
  });

  it('returns the stored token after setToken()', () => {
    setToken('my-secret');
    expect(getToken()).toBe('my-secret');
  });

  it('is empty again after clearToken()', () => {
    setToken('tok');
    clearToken();
    expect(getToken()).toBe('');
  });
});

describe('saveKey / getKey / deleteKey', () => {
  it('getKey returns null for an unknown ARN', () => {
    expect(getKey('arn:unknown')).toBeNull();
  });

  it('saveKey persists and getKey retrieves per-channel key', () => {
    saveKey('arn:1', 'key-a');
    expect(getKey('arn:1')).toBe('key-a');
  });

  it('multiple keys coexist in the same blob', () => {
    saveKey('arn:1', 'key-a');
    saveKey('arn:2', 'key-b');
    expect(getKey('arn:1')).toBe('key-a');
    expect(getKey('arn:2')).toBe('key-b');
  });

  it('saveKey overwrites an existing key for the same ARN', () => {
    saveKey('arn:1', 'old');
    saveKey('arn:1', 'new');
    expect(getKey('arn:1')).toBe('new');
  });

  it('deleteKey removes the ARN and leaves others intact', () => {
    saveKey('arn:1', 'a');
    saveKey('arn:2', 'b');
    deleteKey('arn:1');
    expect(getKey('arn:1')).toBeNull();
    expect(getKey('arn:2')).toBe('b');
  });
});

describe('loadRecent / pushRecent', () => {
  it('loadRecent returns [] when nothing stored', () => {
    expect(loadRecent()).toEqual([]);
  });

  it('loadRecent returns [] on invalid JSON', () => {
    lsStore['admin-channel-recent'] = '{not json}';
    expect(loadRecent()).toEqual([]);
  });

  it('loadRecent returns [] when stored value is not an array', () => {
    lsStore['admin-channel-recent'] = '"just-a-string"';
    expect(loadRecent()).toEqual([]);
  });

  it('loadRecent filters out non-string entries', () => {
    lsStore['admin-channel-recent'] = JSON.stringify(['a', 1, null, 'b']);
    expect(loadRecent()).toEqual(['a', 'b']);
  });

  it('pushRecent prepends a new ARN', () => {
    pushRecent('arn:1');
    expect(loadRecent()).toEqual(['arn:1']);
  });

  it('pushRecent moves a duplicate to the front', () => {
    pushRecent('arn:1');
    pushRecent('arn:2');
    pushRecent('arn:1');
    expect(loadRecent()).toEqual(['arn:1', 'arn:2']);
  });

  it('pushRecent caps the list at 5 entries', () => {
    ['a', 'b', 'c', 'd', 'e', 'f'].forEach(a => pushRecent(a));
    const recent = loadRecent();
    expect(recent).toHaveLength(5);
    // 'f' was last pushed → front; 'a' (oldest) should be dropped
    expect(recent[0]).toBe('f');
    expect(recent).not.toContain('a');
  });

  it('pushRecent ignores empty string', () => {
    pushRecent('');
    expect(loadRecent()).toEqual([]);
  });
});

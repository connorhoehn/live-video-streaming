import { printTable, printJson, printSuccess, printError, printWarning, printInfo } from '../../../src/cli/output';

let logSpy: jest.SpyInstance;
let errorSpy: jest.SpyInstance;
let warnSpy: jest.SpyInstance;

beforeEach(() => {
  logSpy = jest.spyOn(console, 'log').mockImplementation(() => undefined);
  errorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
  warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe('printTable', () => {
  it('prints header row and separator', () => {
    printTable(['ID', 'Status'], [['node-1', 'alive']]);

    const calls = logSpy.mock.calls.map(c => c[0] as string);
    expect(calls.some(s => s.includes('ID'))).toBe(true);
    expect(calls.some(s => s.includes('Status'))).toBe(true);
    expect(calls.some(s => /^[-+]+$/.test(s))).toBe(true);
  });

  it('pads columns to the widest value in each column', () => {
    printTable(['Col'], [['short'], ['a-much-longer-value']]);

    const calls = logSpy.mock.calls.map(c => c[0] as string);
    // Both header and data rows should be padded to the longest value's width
    const shortRow = calls.find(s => s.includes('short'));
    const longRow = calls.find(s => s.includes('a-much-longer-value'));
    expect(shortRow).toBeDefined();
    expect(longRow).toBeDefined();
    // Both rows should be the same raw length because columns are padded equally
    expect(shortRow!.length).toBe(longRow!.length);
  });

  it('handles empty rows without throwing', () => {
    expect(() => printTable(['A', 'B'], [])).not.toThrow();
    expect(logSpy).toHaveBeenCalled();
  });

  it('handles missing cells in a row', () => {
    expect(() => printTable(['A', 'B', 'C'], [['only-one']])).not.toThrow();
  });
});

describe('printJson', () => {
  it('outputs valid indented JSON', () => {
    printJson({ key: 'value', num: 42 });

    const out = logSpy.mock.calls[0]![0] as string;
    const parsed = JSON.parse(out);
    expect(parsed).toEqual({ key: 'value', num: 42 });
    expect(out).toContain('\n');
  });

  it('handles arrays and nested objects', () => {
    printJson([{ a: 1 }, { b: [2, 3] }]);
    const out = logSpy.mock.calls[0]![0] as string;
    expect(JSON.parse(out)).toEqual([{ a: 1 }, { b: [2, 3] }]);
  });
});

describe('printSuccess', () => {
  it('writes to console.log with ANSI green prefix', () => {
    printSuccess('Operation complete');
    expect(logSpy).toHaveBeenCalledTimes(1);
    const out = logSpy.mock.calls[0]![0] as string;
    expect(out).toContain('Operation complete');
    expect(out).toContain('\x1b[32m');
  });
});

describe('printError', () => {
  it('writes to console.error with "Error:" prefix and ANSI red', () => {
    printError('something went wrong');
    expect(errorSpy).toHaveBeenCalledTimes(1);
    const out = errorSpy.mock.calls[0]![0] as string;
    expect(out).toContain('Error:');
    expect(out).toContain('something went wrong');
    expect(out).toContain('\x1b[31m');
  });
});

describe('printWarning', () => {
  it('writes to console.warn with "Warning:" prefix and ANSI yellow', () => {
    printWarning('check your config');
    expect(warnSpy).toHaveBeenCalledTimes(1);
    const out = warnSpy.mock.calls[0]![0] as string;
    expect(out).toContain('Warning:');
    expect(out).toContain('check your config');
    expect(out).toContain('\x1b[33m');
  });
});

describe('printInfo', () => {
  it('writes to console.log with ANSI cyan prefix', () => {
    printInfo('Cluster Health');
    expect(logSpy).toHaveBeenCalledTimes(1);
    const out = logSpy.mock.calls[0]![0] as string;
    expect(out).toContain('Cluster Health');
    expect(out).toContain('\x1b[36m');
  });
});

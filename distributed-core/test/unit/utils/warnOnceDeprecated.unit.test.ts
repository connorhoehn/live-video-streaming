import { warnOnceDeprecated } from '../../../src/utils/warnOnceDeprecated';

describe('warnOnceDeprecated', () => {
  let stderrSpy: jest.SpyInstance;

  beforeEach(() => {
    stderrSpy = jest.spyOn(process.stderr, 'write').mockImplementation(() => true);
  });

  afterEach(() => {
    stderrSpy.mockRestore();
  });

  it('writes to stderr on the first call for a symbol', () => {
    warnOnceDeprecated(`test-sym-${Date.now()}-a`);
    expect(stderrSpy).toHaveBeenCalledTimes(1);
  });

  it('does not write to stderr on a second call for the same symbol', () => {
    const sym = `test-sym-${Date.now()}-b`;
    warnOnceDeprecated(sym);
    warnOnceDeprecated(sym);
    expect(stderrSpy).toHaveBeenCalledTimes(1);
  });

  it('different symbols each emit exactly once', () => {
    const ts = Date.now();
    const symA = `test-sym-${ts}-c1`;
    const symB = `test-sym-${ts}-c2`;
    warnOnceDeprecated(symA);
    warnOnceDeprecated(symA); // duplicate — suppressed
    warnOnceDeprecated(symB);
    expect(stderrSpy).toHaveBeenCalledTimes(2);
  });

  it('the emitted message contains the symbol name', () => {
    const sym = `test-sym-${Date.now()}-d`;
    warnOnceDeprecated(sym);
    const written = stderrSpy.mock.calls[0][0] as string;
    expect(written).toContain(sym);
  });

  it('the emitted message contains the optional hint', () => {
    const sym = `test-sym-${Date.now()}-e`;
    warnOnceDeprecated(sym, 'Use NewAPI instead.');
    const written = stderrSpy.mock.calls[0][0] as string;
    expect(written).toContain('Use NewAPI instead.');
  });

  it('no hint produces a message without undefined in it', () => {
    const sym = `test-sym-${Date.now()}-f`;
    warnOnceDeprecated(sym);
    const written = stderrSpy.mock.calls[0][0] as string;
    expect(written).not.toContain('undefined');
  });
});

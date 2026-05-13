import { FrameworkLogger, createLogger, IS_TEST_ENV } from '../../../src/common/logger';

describe('IS_TEST_ENV', () => {
  it('is true when running under Jest (JEST_WORKER_ID is set)', () => {
    // This assertion always passes since we ARE running under Jest
    expect(IS_TEST_ENV).toBe(true);
  });
});

describe('FrameworkLogger', () => {
  let logSpy: jest.SpyInstance;
  let errorSpy: jest.SpyInstance;
  let warnSpy: jest.SpyInstance;
  let debugSpy: jest.SpyInstance;

  beforeEach(() => {
    logSpy = jest.spyOn(console, 'log').mockImplementation(() => undefined);
    errorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    debugSpy = jest.spyOn(console, 'debug').mockImplementation(() => undefined);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe('auto-detection of test mode', () => {
    it('detects test mode automatically when JEST_WORKER_ID is set', () => {
      const logger = new FrameworkLogger({ enableFrameworkLogs: true });
      // Should be in test mode → no output even with enableFrameworkLogs
      logger.framework('hello');
      expect(logSpy).not.toHaveBeenCalled();
    });

    it('respects explicit enableTestMode: false override', () => {
      const logger = new FrameworkLogger({ enableFrameworkLogs: true, enableTestMode: false });
      logger.framework('hello');
      expect(logSpy).toHaveBeenCalledWith('[FRAMEWORK] hello');
    });
  });

  describe('framework()', () => {
    it('logs with [FRAMEWORK] prefix when enableFrameworkLogs and not test mode', () => {
      const logger = new FrameworkLogger({ enableFrameworkLogs: true, enableTestMode: false });
      logger.framework('msg', 'arg1');
      expect(logSpy).toHaveBeenCalledWith('[FRAMEWORK] msg', 'arg1');
    });

    it('is silent when enableFrameworkLogs is false', () => {
      const logger = new FrameworkLogger({ enableFrameworkLogs: false, enableTestMode: false });
      logger.framework('msg');
      expect(logSpy).not.toHaveBeenCalled();
    });

    it('is silent in test mode even when enableFrameworkLogs is true', () => {
      const logger = new FrameworkLogger({ enableFrameworkLogs: true, enableTestMode: true });
      logger.framework('msg');
      expect(logSpy).not.toHaveBeenCalled();
    });
  });

  describe('coordinator()', () => {
    it('logs with [COORDINATOR] prefix when enabled and not test mode', () => {
      const logger = new FrameworkLogger({ enableCoordinatorLogs: true, enableTestMode: false });
      logger.coordinator('syncing');
      expect(logSpy).toHaveBeenCalledWith('[COORDINATOR] syncing');
    });

    it('is silent when enableCoordinatorLogs is false', () => {
      const logger = new FrameworkLogger({ enableCoordinatorLogs: false, enableTestMode: false });
      logger.coordinator('msg');
      expect(logSpy).not.toHaveBeenCalled();
    });
  });

  describe('cluster()', () => {
    it('logs with [CLUSTER] prefix when enabled and not test mode', () => {
      const logger = new FrameworkLogger({ enableClusterLogs: true, enableTestMode: false });
      logger.cluster('node joined');
      expect(logSpy).toHaveBeenCalledWith('[CLUSTER] node joined');
    });

    it('is silent when enableClusterLogs is false', () => {
      const logger = new FrameworkLogger({ enableClusterLogs: false, enableTestMode: false });
      logger.cluster('msg');
      expect(logSpy).not.toHaveBeenCalled();
    });
  });

  describe('error()', () => {
    it('logs to console.error with [ERROR] prefix when not in test mode', () => {
      const logger = new FrameworkLogger({ enableTestMode: false });
      logger.error('bad thing', { code: 500 });
      expect(errorSpy).toHaveBeenCalledWith('[ERROR] bad thing', { code: 500 });
    });

    it('is silent in test mode', () => {
      const logger = new FrameworkLogger({ enableTestMode: true });
      logger.error('bad thing');
      expect(errorSpy).not.toHaveBeenCalled();
    });
  });

  describe('warn()', () => {
    it('logs to console.warn with [WARN] prefix when not in test mode', () => {
      const logger = new FrameworkLogger({ enableTestMode: false });
      logger.warn('watch out');
      expect(warnSpy).toHaveBeenCalledWith('[WARN] watch out');
    });

    it('is silent in test mode', () => {
      const logger = new FrameworkLogger({ enableTestMode: true });
      logger.warn('watch out');
      expect(warnSpy).not.toHaveBeenCalled();
    });
  });

  describe('debug()', () => {
    const originalNodeEnv = process.env['NODE_ENV'];

    afterEach(() => {
      process.env['NODE_ENV'] = originalNodeEnv;
    });

    it('logs to console.debug in development mode when not in test mode', () => {
      process.env['NODE_ENV'] = 'development';
      const logger = new FrameworkLogger({ enableTestMode: false });
      logger.debug('trace info');
      expect(debugSpy).toHaveBeenCalledWith('[DEBUG] trace info');
    });

    it('is silent when NODE_ENV is not development', () => {
      process.env['NODE_ENV'] = 'production';
      const logger = new FrameworkLogger({ enableTestMode: false });
      logger.debug('trace info');
      expect(debugSpy).not.toHaveBeenCalled();
    });

    it('is silent even in development when in test mode', () => {
      process.env['NODE_ENV'] = 'development';
      const logger = new FrameworkLogger({ enableTestMode: true });
      logger.debug('trace info');
      expect(debugSpy).not.toHaveBeenCalled();
    });
  });
});

describe('createLogger', () => {
  it('returns a FrameworkLogger instance', () => {
    expect(createLogger()).toBeInstanceOf(FrameworkLogger);
  });

  it('passes config to the logger', () => {
    const logSpy = jest.spyOn(console, 'log').mockImplementation(() => undefined);
    const logger = createLogger({ enableFrameworkLogs: true, enableTestMode: false });
    logger.framework('from factory');
    expect(logSpy).toHaveBeenCalledWith('[FRAMEWORK] from factory');
    logSpy.mockRestore();
  });
});

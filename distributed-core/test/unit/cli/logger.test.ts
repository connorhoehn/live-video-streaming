import { PassThrough } from 'stream';
import { CLILogger, createCLILogger } from '../../../src/cli/logger';

describe('CLILogger', () => {
  let output: PassThrough;

  beforeEach(() => {
    output = new PassThrough();
  });

  // ── Text format ─────────────────────────────────────────────────────

  describe('text format', () => {
    it('includes ISO timestamp, level label, [dcore], and message', () => {
      const logger = new CLILogger({ level: 'debug', format: 'text', output });
      logger.info('hello world');

      const line = output.read()?.toString().trim();
      expect(line).toBeDefined();

      // ISO timestamp pattern: 2024-01-01T00:00:00.000Z
      expect(line).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}.\d{3}Z/);
      expect(line).toContain('INFO ');
      expect(line).toContain('[dcore]');
      expect(line).toContain('hello world');
    });

    it('appends JSON data when provided', () => {
      const logger = new CLILogger({ level: 'debug', format: 'text', output });
      logger.warn('with data', { key: 'value', num: 42 });

      const line = output.read()?.toString().trim();
      expect(line).toContain('with data');
      expect(line).toContain('{"key":"value","num":42}');
    });
  });

  // ── JSON format ─────────────────────────────────────────────────────

  describe('JSON format', () => {
    it('produces valid JSON with ts, level, component, msg fields', () => {
      const logger = new CLILogger({ level: 'debug', format: 'json', output });
      logger.error('something broke');

      const raw = output.read()?.toString().trim();
      expect(raw).toBeDefined();

      const parsed = JSON.parse(raw!);
      expect(parsed.ts).toMatch(/^\d{4}-\d{2}-\d{2}T/);
      expect(parsed.level).toBe('error');
      expect(parsed.component).toBe('dcore');
      expect(parsed.msg).toBe('something broke');
    });

    it('includes additional data fields', () => {
      const logger = new CLILogger({ level: 'debug', format: 'json', output });
      logger.info('with extras', { reqId: 'abc', latency: 123 });

      const parsed = JSON.parse(output.read()!.toString().trim());
      expect(parsed.reqId).toBe('abc');
      expect(parsed.latency).toBe(123);
      expect(parsed.msg).toBe('with extras');
    });
  });

  // ── Level filtering ─────────────────────────────────────────────────

  describe('level filtering', () => {
    it('suppresses debug messages at info level', () => {
      const logger = new CLILogger({ level: 'info', format: 'text', output });
      logger.debug('should be suppressed');

      const result = output.read();
      expect(result).toBeNull();
    });

    it('passes error messages at info level', () => {
      const logger = new CLILogger({ level: 'info', format: 'text', output });
      logger.error('critical failure');

      const line = output.read()?.toString().trim();
      expect(line).toContain('ERROR');
      expect(line).toContain('critical failure');
    });
  });

  // ── setLevel ────────────────────────────────────────────────────────

  describe('setLevel', () => {
    it('changes the minimum level at runtime', () => {
      const logger = new CLILogger({ level: 'error', format: 'text', output });

      // At error level, warn should be suppressed.
      logger.warn('suppressed');
      expect(output.read()).toBeNull();

      // Lower to debug — warn should now pass.
      logger.setLevel('debug');
      logger.warn('now visible');

      const line = output.read()?.toString().trim();
      expect(line).toContain('now visible');
    });
  });

  // ── Output stream ───────────────────────────────────────────────────

  describe('output stream', () => {
    it('writes to the provided stream', () => {
      const logger = new CLILogger({ level: 'debug', format: 'text', output });
      logger.info('stream test');

      const data = output.read()?.toString();
      expect(data).toBeDefined();
      expect(data).toContain('stream test');
    });
  });

  // ── File output ─────────────────────────────────────────────────────
  // (removed in hub#1514 — file logging replaced by cluster log aggregation)

  // ── createCLILogger factory ─────────────────────────────────────────

  describe('createCLILogger', () => {
    it('creates a working logger with default options', () => {
      // createCLILogger defaults to process.stderr; we verify it returns
      // a CLILogger instance that can log without throwing.
      const logger = createCLILogger({});
      expect(logger).toBeInstanceOf(CLILogger);

      // Should not throw when invoked.
      expect(() => logger.info('factory test')).not.toThrow();
    });
  });
});

import {
  resolveConfig,
  DEFAULTS,
  CLIFlags,
  _loadEnvConfig,
  _loadCLIConfig,
  _mergeConfigs,
  _validatePort,
  ResolvedConfig,
} from '../../../src/cli/config';

describe('CLI Config Resolution', () => {
  const originalEnv = { ...process.env };

  afterEach(() => {
    // Restore environment after each test
    process.env = { ...originalEnv };
  });

  describe('DEFAULTS', () => {
    it('should have correct default values', () => {
      expect(DEFAULTS.port).toBe(8080);
      expect(DEFAULTS.host).toBe('0.0.0.0');
      expect(DEFAULTS.transport).toBe('websocket');
      expect(DEFAULTS.coordinator).toBe('gossip');
      expect(DEFAULTS.seedNodes).toEqual([]);
      expect(DEFAULTS.enableLogging).toBe(false);
      expect(DEFAULTS.outputJson).toBe(false);
    });
  });

  describe('resolveConfig with no overrides', () => {
    it('should return defaults when no flags, env, or yaml are set', async () => {
      // Clear DCORE_ env vars
      delete process.env.DCORE_PORT;
      delete process.env.DCORE_HOST;
      delete process.env.DCORE_TRANSPORT;
      delete process.env.DCORE_COORDINATOR;
      delete process.env.DCORE_SEED;
      delete process.env.DCORE_NODE_ID;
      delete process.env.DCORE_REGION;
      delete process.env.DCORE_ZONE;
      delete process.env.DCORE_ROLE;

      const config = await resolveConfig({});
      expect(config.port).toBe(8080);
      expect(config.host).toBe('0.0.0.0');
      expect(config.transport).toBe('websocket');
      expect(config.coordinator).toBe('gossip');
      expect(config.seedNodes).toEqual([]);
      expect(config.enableLogging).toBe(false);
      expect(config.outputJson).toBe(false);
    });
  });

  describe('CLI flags override defaults', () => {
    it('should apply CLI flags on top of defaults', async () => {
      delete process.env.DCORE_PORT;
      delete process.env.DCORE_HOST;
      delete process.env.DCORE_TRANSPORT;
      delete process.env.DCORE_COORDINATOR;
      delete process.env.DCORE_SEED;
      delete process.env.DCORE_NODE_ID;
      delete process.env.DCORE_REGION;
      delete process.env.DCORE_ZONE;
      delete process.env.DCORE_ROLE;

      const flags: CLIFlags = {
        port: '9090',
        host: '127.0.0.1',
        transport: 'tcp',
        coordinator: 'gossip',
        seed: 'a:1,b:2',
        'node-id': 'my-node',
        log: true,
        json: true,
        region: 'us-east-1',
        zone: 'az-a',
        role: 'worker',
      };

      const config = await resolveConfig(flags);
      expect(config.port).toBe(9090);
      expect(config.host).toBe('127.0.0.1');
      expect(config.transport).toBe('tcp');
      expect(config.coordinator).toBe('gossip');
      expect(config.seedNodes).toEqual(['a:1', 'b:2']);
      expect(config.nodeId).toBe('my-node');
      expect(config.enableLogging).toBe(true);
      expect(config.outputJson).toBe(true);
      expect(config.region).toBe('us-east-1');
      expect(config.zone).toBe('az-a');
      expect(config.role).toBe('worker');
    });
  });

  describe('environment variables override defaults', () => {
    it('should apply env vars on top of defaults', async () => {
      process.env.DCORE_PORT = '3000';
      process.env.DCORE_HOST = '10.0.0.1';
      process.env.DCORE_TRANSPORT = 'udp';
      process.env.DCORE_COORDINATOR = 'in-memory';
      process.env.DCORE_SEED = 'seed1:8080,seed2:8080';
      process.env.DCORE_NODE_ID = 'env-node';
      process.env.DCORE_REGION = 'eu-west-1';
      process.env.DCORE_ZONE = 'az-b';
      process.env.DCORE_ROLE = 'coordinator';

      const config = await resolveConfig({});
      expect(config.port).toBe(3000);
      expect(config.host).toBe('10.0.0.1');
      expect(config.transport).toBe('udp');
      expect(config.coordinator).toBe('in-memory');
      expect(config.seedNodes).toEqual(['seed1:8080', 'seed2:8080']);
      expect(config.nodeId).toBe('env-node');
      expect(config.region).toBe('eu-west-1');
      expect(config.zone).toBe('az-b');
      expect(config.role).toBe('coordinator');
    });
  });

  describe('CLI flags beat environment variables', () => {
    it('should let CLI flags win over env vars', async () => {
      process.env.DCORE_PORT = '3000';
      process.env.DCORE_HOST = '10.0.0.1';
      process.env.DCORE_TRANSPORT = 'udp';

      const flags: CLIFlags = {
        port: '4000',
        host: '192.168.1.1',
        transport: 'http',
      };

      const config = await resolveConfig(flags);
      expect(config.port).toBe(4000);
      expect(config.host).toBe('192.168.1.1');
      expect(config.transport).toBe('http');
    });
  });

  describe('DCORE_SEED parsing', () => {
    it('should parse comma-separated seed strings', () => {
      process.env.DCORE_SEED = 'host1:8080, host2:8081, host3:8082';
      const partial = _loadEnvConfig();
      expect(partial.seedNodes).toEqual(['host1:8080', 'host2:8081', 'host3:8082']);
    });

    it('should handle single seed', () => {
      process.env.DCORE_SEED = 'host1:8080';
      const partial = _loadEnvConfig();
      expect(partial.seedNodes).toEqual(['host1:8080']);
    });

    it('should filter empty entries from trailing commas', () => {
      process.env.DCORE_SEED = 'host1:8080,,host2:8081,';
      const partial = _loadEnvConfig();
      expect(partial.seedNodes).toEqual(['host1:8080', 'host2:8081']);
    });
  });

  describe('missing config file handling', () => {
    it('should not throw when --config points to a nonexistent file', async () => {
      delete process.env.DCORE_PORT;
      delete process.env.DCORE_HOST;
      delete process.env.DCORE_TRANSPORT;
      delete process.env.DCORE_COORDINATOR;
      delete process.env.DCORE_SEED;
      delete process.env.DCORE_NODE_ID;
      delete process.env.DCORE_REGION;
      delete process.env.DCORE_ZONE;
      delete process.env.DCORE_ROLE;

      const config = await resolveConfig({ config: '/nonexistent/path/dcore.yaml' });
      // Should still return defaults without error
      expect(config.port).toBe(8080);
      expect(config.host).toBe('0.0.0.0');
    });
  });

  describe('_loadCLIConfig', () => {
    it('should ignore invalid transport values', () => {
      const partial = _loadCLIConfig({ transport: 'invalid-transport' });
      expect(partial.transport).toBeUndefined();
    });

    it('should ignore invalid coordinator values', () => {
      const partial = _loadCLIConfig({ coordinator: 'invalid-coordinator' });
      expect(partial.coordinator).toBeUndefined();
    });

    it('should ignore NaN port values', () => {
      const partial = _loadCLIConfig({ port: 'not-a-number' });
      expect(partial.port).toBeUndefined();
    });
  });

  describe('_mergeConfigs', () => {
    it('should only overwrite defined values', () => {
      const base: ResolvedConfig = { ...DEFAULTS };
      const override: Partial<ResolvedConfig> = { port: 9999 };
      const merged = _mergeConfigs(base, override);
      expect(merged.port).toBe(9999);
      expect(merged.host).toBe('0.0.0.0'); // unchanged
      expect(merged.transport).toBe('websocket'); // unchanged
    });
  });

  describe('DEFAULTS for new daemon fields', () => {
    it('should have correct daemon defaults', () => {
      expect(DEFAULTS.logFormat).toBe('text');
      expect(DEFAULTS.drainTimeout).toBe(30_000);
      expect(DEFAULTS.maxShutdownWait).toBe(10_000);
      expect(DEFAULTS.pidFile).toBeUndefined();
      expect(DEFAULTS.healthPort).toBeUndefined();
      expect(DEFAULTS.identityFile).toBeUndefined();
      expect(DEFAULTS.metricsPort).toBeUndefined();
    });
  });

  describe('_validatePort', () => {
    it('should accept valid ports', () => {
      expect(_validatePort(1, 'port')).toBe(1);
      expect(_validatePort(80, 'port')).toBe(80);
      expect(_validatePort(8080, 'port')).toBe(8080);
      expect(_validatePort(65535, 'port')).toBe(65535);
    });

    it('should reject port 0', () => {
      expect(() => _validatePort(0, 'port')).toThrow('Invalid port');
    });

    it('should reject negative ports', () => {
      expect(() => _validatePort(-1, 'port')).toThrow('Invalid port');
    });

    it('should reject ports above 65535', () => {
      expect(() => _validatePort(65536, 'port')).toThrow('Invalid port');
    });

    it('should reject non-integer ports', () => {
      expect(() => _validatePort(80.5, 'port')).toThrow('Invalid port');
    });

    it('should include the field name in the error', () => {
      expect(() => _validatePort(0, 'health-port')).toThrow('health-port');
    });
  });

  describe('daemon env vars', () => {
    it('should parse DCORE_PID_FILE', () => {
      process.env.DCORE_PID_FILE = '/var/run/dcore.pid';
      const partial = _loadEnvConfig();
      expect(partial.pidFile).toBe('/var/run/dcore.pid');
    });

    it('should parse DCORE_HEALTH_PORT', () => {
      process.env.DCORE_HEALTH_PORT = '8081';
      const partial = _loadEnvConfig();
      expect(partial.healthPort).toBe(8081);
    });

    it('should parse DCORE_IDENTITY_FILE', () => {
      process.env.DCORE_IDENTITY_FILE = '/var/lib/dcore/node-id';
      const partial = _loadEnvConfig();
      expect(partial.identityFile).toBe('/var/lib/dcore/node-id');
    });

    it('should parse DCORE_LOG_FORMAT', () => {
      process.env.DCORE_LOG_FORMAT = 'json';
      const partial = _loadEnvConfig();
      expect(partial.logFormat).toBe('json');
    });

    it('should ignore invalid DCORE_LOG_FORMAT', () => {
      process.env.DCORE_LOG_FORMAT = 'xml';
      const partial = _loadEnvConfig();
      expect(partial.logFormat).toBeUndefined();
    });

    // DCORE_LOG_FILE removed in hub#1514 — cluster log aggregation replaced file logging

    it('should parse DCORE_METRICS_PORT', () => {
      process.env.DCORE_METRICS_PORT = '9464';
      const partial = _loadEnvConfig();
      expect(partial.metricsPort).toBe(9464);
    });

    it('should parse DCORE_DRAIN_TIMEOUT', () => {
      process.env.DCORE_DRAIN_TIMEOUT = '60000';
      const partial = _loadEnvConfig();
      expect(partial.drainTimeout).toBe(60000);
    });

    it('should parse DCORE_MAX_SHUTDOWN_WAIT', () => {
      process.env.DCORE_MAX_SHUTDOWN_WAIT = '15000';
      const partial = _loadEnvConfig();
      expect(partial.maxShutdownWait).toBe(15000);
    });
  });

  describe('daemon CLI flags', () => {
    it('should parse all daemon flags', () => {
      const partial = _loadCLIConfig({
        'pid-file': '/tmp/dcore.pid',
        'health-port': '8081',
        'identity-file': '/tmp/node-id',
        'log-format': 'json',
        'metrics-port': '9464',
        'drain-timeout': '60000',
        'max-shutdown-wait': '15000',
      });
      expect(partial.pidFile).toBe('/tmp/dcore.pid');
      expect(partial.healthPort).toBe(8081);
      expect(partial.identityFile).toBe('/tmp/node-id');
      expect(partial.logFormat).toBe('json');
      expect(partial.metricsPort).toBe(9464);
      expect(partial.drainTimeout).toBe(60000);
      expect(partial.maxShutdownWait).toBe(15000);
    });

    it('should ignore invalid log-format values', () => {
      const partial = _loadCLIConfig({ 'log-format': 'xml' });
      expect(partial.logFormat).toBeUndefined();
    });

    it('should ignore NaN health-port values', () => {
      const partial = _loadCLIConfig({ 'health-port': 'abc' });
      expect(partial.healthPort).toBeUndefined();
    });
  });

  describe('port validation in resolveConfig', () => {
    it('should reject invalid port via CLI flag', async () => {
      delete process.env.DCORE_PORT;
      await expect(resolveConfig({ port: '0' })).rejects.toThrow('Invalid port');
    });

    it('should reject invalid health-port', async () => {
      delete process.env.DCORE_HEALTH_PORT;
      await expect(resolveConfig({ 'health-port': '99999' })).rejects.toThrow('Invalid health-port');
    });
  });
});

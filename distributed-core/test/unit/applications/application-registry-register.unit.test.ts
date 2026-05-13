import { jest, describe, beforeEach, afterEach, test, expect } from '@jest/globals';
import { ApplicationRegistry } from '../../../src/applications/ApplicationRegistry';
import {
  ApplicationModule,
  ApplicationModuleConfig,
  ApplicationModuleContext,
  ModuleState,
  ApplicationModuleMetrics,
  ApplicationModuleDashboardData,
  ScalingStrategy,
} from '../../../src/applications/types';
import { ResourceMetadata } from '../../../src/cluster/resources/types';

// ---------------------------------------------------------------------------
// Mock dependencies (same pattern as ApplicationRegistry.simple.test.ts)
// ---------------------------------------------------------------------------

const mockClusterManager = {
  getNodeId: () => 'test-node-1',
  isLeader: () => true,
} as any;

const mockResourceRegistry = {
  getAllResources: () => [],
} as any;

const mockTopologyManager = {
  getTopology: () => ({ nodes: [], resources: [] }),
} as any;

// ---------------------------------------------------------------------------
// Simple mock ApplicationModule that implements the interface from types.ts
// ---------------------------------------------------------------------------

class MockModule implements ApplicationModule {
  moduleId: string;
  moduleName: string;
  moduleState: ModuleState = ModuleState.UNINITIALIZED;
  managedResourceTypes: string[];
  private config: ApplicationModuleConfig;

  // Spies callers can inspect
  initializeSpy = jest.fn<(ctx: ApplicationModuleContext) => Promise<void>>();
  startSpy = jest.fn<() => Promise<void>>();
  stopSpy = jest.fn<() => Promise<void>>();
  updateConfigSpy = jest.fn<(cfg: Partial<ApplicationModuleConfig>) => Promise<void>>();

  capturedContext: ApplicationModuleContext | undefined;

  constructor(
    moduleId: string,
    moduleName: string,
    resourceTypes: string[] = [],
    extraConfig: Partial<ApplicationModuleConfig> = {},
  ) {
    this.moduleId = moduleId;
    this.moduleName = moduleName;
    this.managedResourceTypes = resourceTypes;
    this.config = {
      moduleId,
      moduleName,
      version: '1.0.0',
      resourceTypes,
      dependencies: [],
      configuration: {},
      ...extraConfig,
    };
  }

  async initialize(context: ApplicationModuleContext): Promise<void> {
    this.capturedContext = context;
    this.moduleState = ModuleState.RUNNING;
    await this.initializeSpy(context);
  }

  async start(): Promise<void> {
    this.moduleState = ModuleState.RUNNING;
    await this.startSpy();
  }

  async stop(): Promise<void> {
    this.moduleState = ModuleState.STOPPED;
    await this.stopSpy();
  }

  async createResource(metadata: Partial<ResourceMetadata>): Promise<ResourceMetadata> {
    return {
      resourceId: 'r-1',
      resourceType: 'test',
      nodeId: 'n-1',
      timestamp: Date.now(),
      capacity: { current: 0, maximum: 100, unit: 'items' },
      performance: { latency: 0, throughput: 0, errorRate: 0 },
      distribution: {},
      applicationData: {},
      state: 'ACTIVE' as any,
      health: 'HEALTHY' as any,
    };
  }

  async scaleResource(_id: string, _s: ScalingStrategy): Promise<void> {}
  async deleteResource(_id: string): Promise<void> {}

  async getMetrics(): Promise<ApplicationModuleMetrics> {
    return {
      moduleId: this.moduleId,
      timestamp: Date.now(),
      state: this.moduleState,
      resourceCounts: {},
      performance: {
        requestsPerSecond: 0,
        averageLatency: 0,
        errorRate: 0,
        uptime: 0,
      },
    };
  }

  async getDashboardData(): Promise<ApplicationModuleDashboardData> {
    return {
      moduleId: this.moduleId,
      moduleName: this.moduleName,
      state: this.moduleState,
      summary: { totalResources: 0, healthyResources: 0, activeConnections: 0, throughput: 0 },
      charts: [],
    };
  }

  async healthCheck(): Promise<{ healthy: boolean; details?: any }> {
    return { healthy: true };
  }

  getConfiguration(): ApplicationModuleConfig {
    return { ...this.config };
  }

  async updateConfiguration(newConfig: Partial<ApplicationModuleConfig>): Promise<void> {
    this.config = { ...this.config, ...newConfig } as ApplicationModuleConfig;
    await this.updateConfigSpy(newConfig);
  }
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('ApplicationRegistry.register() — auto-context helper', () => {
  let registry: ApplicationRegistry;

  beforeEach(async () => {
    registry = new ApplicationRegistry(
      mockClusterManager,
      mockResourceRegistry,
      mockTopologyManager,
      { globalSetting: 'test-value' },
    );
    await registry.start();
  });

  afterEach(async () => {
    await registry.stop();
  });

  // ---------- 1. Initializes the module ----------

  test('calls module.initialize() with an auto-wired context', async () => {
    const mod = new MockModule('m1', 'Module 1');
    await registry.register(mod);

    expect(mod.initializeSpy).toHaveBeenCalledTimes(1);
    expect(mod.capturedContext).toBeDefined();
    expect(mod.capturedContext!.clusterManager).toBe(mockClusterManager);
    expect(mod.capturedContext!.resourceRegistry).toBe(mockResourceRegistry);
    expect(mod.capturedContext!.topologyManager).toBe(mockTopologyManager);
    expect(mod.capturedContext!.moduleRegistry).toBe(registry);
    expect(typeof mod.capturedContext!.logger.info).toBe('function');
  });

  // ---------- 2. Starts the module ----------

  test('calls module.start() after successful initialization', async () => {
    const mod = new MockModule('m2', 'Module 2');
    await registry.register(mod);

    expect(mod.startSpy).toHaveBeenCalledTimes(1);
  });

  // ---------- 3. Tracks module in registry ----------

  test('module is tracked and retrievable by ID', async () => {
    const mod = new MockModule('m3', 'Module 3', ['res-type']);
    await registry.register(mod);

    expect(registry.getModule('m3')).toBe(mod);
    expect(registry.getModuleState('m3')).toBe(ModuleState.RUNNING);
    expect(registry.getAllModules()).toContain(mod);
  });

  // ---------- 4. Merges configOverrides ----------

  test('merges configOverrides on top of module config', async () => {
    const mod = new MockModule('m4', 'Module 4', ['type-a'], {
      configuration: { baseKey: 'base' },
    });

    await registry.register(mod, {
      configuration: { overrideKey: 'override' },
    });

    // The module should have been called with merged config via updateConfiguration
    expect(mod.updateConfigSpy).toHaveBeenCalledTimes(1);
    const pushedConfig = mod.updateConfigSpy.mock.calls[0][0] as ApplicationModuleConfig;
    expect(pushedConfig.configuration.baseKey).toBe('base');
    expect(pushedConfig.configuration.overrideKey).toBe('override');

    // The registry's stored config should also reflect the merge
    const storedConfig = registry.getModuleConfig('m4');
    expect(storedConfig!.configuration.baseKey).toBe('base');
    expect(storedConfig!.configuration.overrideKey).toBe('override');
  });

  // ---------- 5. Module is retrievable after registration ----------

  test('registered module appears in getModulesByResourceType', async () => {
    const mod = new MockModule('m5', 'Module 5', ['widget']);
    await registry.register(mod);

    const found = registry.getModulesByResourceType('widget');
    expect(found).toHaveLength(1);
    expect(found[0]).toBe(mod);
  });

  // ---------- 6. Throws if registry is not started ----------

  test('throws if registry has not been started', async () => {
    const unstartedRegistry = new ApplicationRegistry(
      mockClusterManager,
      mockResourceRegistry,
      mockTopologyManager,
    );
    const mod = new MockModule('m6', 'Module 6');

    await expect(unstartedRegistry.register(mod)).rejects.toThrow(
      'ApplicationRegistry is not started',
    );
  });

  // ---------- 7. Throws on duplicate module ----------

  test('throws if a module with the same ID is already registered', async () => {
    const mod1 = new MockModule('dup', 'Dup 1');
    const mod2 = new MockModule('dup', 'Dup 2');

    await registry.register(mod1);

    await expect(registry.register(mod2)).rejects.toThrow(
      "Module 'dup' is already registered",
    );
  });

  // ---------- 8. Context configuration merges global + module config ----------

  test('auto-wired context merges globalConfiguration with module configuration', async () => {
    const mod = new MockModule('m8', 'Module 8', [], {
      configuration: { moduleKey: 'moduleValue' },
    });

    await registry.register(mod);

    expect(mod.capturedContext!.configuration.globalSetting).toBe('test-value');
    expect(mod.capturedContext!.configuration.moduleKey).toBe('moduleValue');
  });

  // ---------- 9. No updateConfiguration when no overrides ----------

  test('does not call updateConfiguration when no overrides are provided', async () => {
    const mod = new MockModule('m9', 'Module 9');
    await registry.register(mod);

    expect(mod.updateConfigSpy).not.toHaveBeenCalled();
  });

  // ---------- 10. Validates dependencies ----------

  test('throws when a dependency is missing', async () => {
    const mod = new MockModule('m10', 'Module 10', [], {
      dependencies: ['non-existent'],
    });

    await expect(registry.register(mod)).rejects.toThrow(
      "Module 'm10' depends on unregistered module 'non-existent'",
    );
  });
});

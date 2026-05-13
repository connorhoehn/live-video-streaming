import { EventEmitter } from 'events';
import { ApplicationModule, ApplicationModuleConfig, ApplicationModuleContext, ModuleState } from './types';
import { ClusterManager } from '../cluster/ClusterManager';
import { ResourceRegistry } from '../cluster/resources/ResourceRegistry';
import { ResourceTopologyManager } from '../cluster/topology/ResourceTopologyManager';
import { IS_TEST_ENV, defaultLogger } from '../common/logger';
import { NotStartedError } from '../common/errors';

/**
 * ApplicationRegistry - Central registry for all application modules
 * 
 * Manages the lifecycle, dependencies, and interactions between different
 * application modules in the distributed cluster system.
 */
export class ApplicationRegistry extends EventEmitter {
  private modules = new Map<string, ApplicationModule>();
  private moduleConfigs = new Map<string, ApplicationModuleConfig>();
  private moduleStates = new Map<string, ModuleState>();
  private dependencies = new Map<string, string[]>(); // moduleId -> dependencies
  private isStarted = false;

  private clusterManager: ClusterManager;
  private resourceRegistry: ResourceRegistry;
  private topologyManager: ResourceTopologyManager;
  private globalConfiguration: Record<string, unknown>;

  constructor(
    clusterManager: ClusterManager,
    resourceRegistry: ResourceRegistry,
    topologyManager: ResourceTopologyManager,
    globalConfiguration: Record<string, unknown> = {}
  ) {
    super();
    this.clusterManager = clusterManager;
    this.resourceRegistry = resourceRegistry;
    this.topologyManager = topologyManager;
    this.globalConfiguration = globalConfiguration;
  }

  async start(): Promise<void> {
    if (this.isStarted) return;

    this.isStarted = true;
    this.emit('registry:started');
  }

  async stop(): Promise<void> {
    if (!this.isStarted) return;

    // Stop all modules in reverse dependency order
    const stopOrder = this.calculateStopOrder();
    for (const moduleId of stopOrder) {
      const module = this.modules.get(moduleId);
      if (module && this.moduleStates.get(moduleId) === ModuleState.RUNNING) {
        try {
          await module.stop();
          this.moduleStates.set(moduleId, ModuleState.STOPPED);
        } catch (error: unknown) {
          this.emit('registry:module-stop-error', { moduleId, error });
        }
      }
    }

    this.isStarted = false;
    this.emit('registry:stopped');
  }

  /**
   * Register a new application module
   */
  async registerModule(module: ApplicationModule): Promise<void> {
    if (!this.isStarted) {
      throw new NotStartedError('ApplicationRegistry');
    }

    const moduleId = module.moduleId;
    const config = module.getConfiguration();

    if (this.modules.has(moduleId)) {
      throw new Error(`Module '${moduleId}' is already registered`);
    }

    // Validate dependencies
    for (const depId of config.dependencies || []) {
      if (!this.modules.has(depId)) {
        throw new Error(`Module '${moduleId}' depends on unregistered module '${depId}'`);
      }
    }

    // Register the module
    this.modules.set(moduleId, module);
    this.moduleConfigs.set(moduleId, config);
    this.moduleStates.set(moduleId, ModuleState.UNINITIALIZED);
    this.dependencies.set(moduleId, config.dependencies || []);

    // Create application context
    const context = this.createModuleContext(config);

    try {
      // Initialize the module
      await module.initialize(context);
      this.moduleStates.set(moduleId, ModuleState.RUNNING);

      // Start the module if dependencies are satisfied
      if (this.areDependenciesSatisfied(moduleId)) {
        await module.start();
      }

      this.emit('registry:module-registered', { moduleId, config });
    } catch (error: unknown) {
      this.moduleStates.set(moduleId, ModuleState.ERROR);
      this.emit('registry:module-error', { moduleId, error });
      throw error;
    }
  }

  /**
   * Unregister an application module
   */
  async unregisterModule(moduleId: string): Promise<void> {
    const module = this.modules.get(moduleId);
    if (!module) {
      throw new Error(`Module '${moduleId}' is not registered`);
    }

    // Check if other modules depend on this one
    const dependents = this.getDependentModules(moduleId);
    if (dependents.length > 0) {
      throw new Error(`Cannot unregister module '${moduleId}'. Dependent modules: ${dependents.join(', ')}`);
    }

    try {
      // Stop the module if running
      if (this.moduleStates.get(moduleId) === ModuleState.RUNNING) {
        await module.stop();
      }

      // Remove from registry
      this.modules.delete(moduleId);
      this.moduleConfigs.delete(moduleId);
      this.moduleStates.delete(moduleId);
      this.dependencies.delete(moduleId);

      this.emit('registry:module-unregistered', { moduleId });
    } catch (error: unknown) {
      this.emit('registry:module-error', { moduleId, error });
      throw error;
    }
  }

  /**
   * Get a registered module by ID
   */
  getModule(moduleId: string): ApplicationModule | undefined {
    return this.modules.get(moduleId);
  }

  /**
   * Get all registered modules
   */
  getAllModules(): ApplicationModule[] {
    return Array.from(this.modules.values());
  }

  /**
   * Get modules that manage a specific resource type
   */
  getModulesByResourceType(resourceType: string): ApplicationModule[] {
    return Array.from(this.modules.values()).filter(module =>
      module.managedResourceTypes.includes(resourceType)
    );
  }

  /**
   * Get module configuration
   */
  getModuleConfig(moduleId: string): ApplicationModuleConfig | undefined {
    return this.moduleConfigs.get(moduleId);
  }

  /**
   * Get module state
   */
  getModuleState(moduleId: string): ModuleState | undefined {
    return this.moduleStates.get(moduleId);
  }

  /**
   * Get all module states
   */
  getAllModuleStates(): Map<string, ModuleState> {
    return new Map(this.moduleStates);
  }

  /**
   * Check if all modules are healthy
   */
  async isHealthy(): Promise<boolean> {
    for (const module of this.modules.values()) {
      const health = await module.healthCheck();
      if (!health.healthy) {
        return false;
      }
    }
    return true;
  }

  /**
   * Get comprehensive health status of all modules
   */
  async getHealthStatus(): Promise<{
    overall: boolean;
    modules: Record<string, { healthy: boolean; details?: unknown }>;
  }> {
    const modules: Record<string, { healthy: boolean; details?: unknown }> = {};
    let overall = true;

    for (const [moduleId, module] of this.modules) {
      const health = await module.healthCheck();
      modules[moduleId] = health;
      if (!health.healthy) {
        overall = false;
      }
    }

    return { overall, modules };
  }

  /**
   * Update global configuration
   */
  async updateGlobalConfiguration(newConfig: Record<string, unknown>): Promise<void> {
    this.globalConfiguration = { ...this.globalConfiguration, ...newConfig };
    
    // Notify all modules of configuration update
    for (const [moduleId, module] of this.modules) {
      try {
        const moduleConfig = this.moduleConfigs.get(moduleId)!;
        const updatedConfig = {
          ...moduleConfig,
          configuration: { ...moduleConfig.configuration, ...newConfig }
        };
        await module.updateConfiguration(updatedConfig);
        this.moduleConfigs.set(moduleId, updatedConfig);
      } catch (error: unknown) {
        this.emit('registry:configuration-update-error', { moduleId, error });
      }
    }

    this.emit('registry:configuration-updated', newConfig);
  }

  /**
   * Register and start an application module with auto-wired context and
   * optional configuration overrides.
   *
   * Unlike {@link registerModule}, which reads the module's own configuration
   * as-is, `register()` accepts a partial config that is **merged on top** of
   * the module's built-in config before the context is created.  This lets
   * callers override individual fields (e.g. `configuration`, `dependencies`)
   * without constructing a full `ApplicationModuleConfig` themselves.
   *
   * The merged config is also pushed back to the module via
   * `updateConfiguration` so the module and the registry stay in sync.
   *
   * @param module       The application module to register.
   * @param configOverrides  Optional partial config merged on top of the
   *                         module's own `getConfiguration()`.
   */
  async register(
    module: ApplicationModule,
    configOverrides?: Partial<ApplicationModuleConfig>,
  ): Promise<void> {
    if (!this.isStarted) {
      throw new NotStartedError('ApplicationRegistry');
    }

    const moduleId = module.moduleId;

    if (this.modules.has(moduleId)) {
      throw new Error(`Module '${moduleId}' is already registered`);
    }

    // Merge the module's built-in config with any caller-supplied overrides.
    const baseConfig = module.getConfiguration();
    const mergedConfig: ApplicationModuleConfig = configOverrides
      ? {
          ...baseConfig,
          ...configOverrides,
          // Deep-merge the `configuration` bag so callers can add keys
          // without wiping the module's defaults.
          configuration: {
            ...baseConfig.configuration,
            ...(configOverrides.configuration ?? {}),
          },
        }
      : baseConfig;

    // Validate dependencies
    for (const depId of mergedConfig.dependencies || []) {
      if (!this.modules.has(depId)) {
        throw new Error(
          `Module '${moduleId}' depends on unregistered module '${depId}'`,
        );
      }
    }

    // If the caller supplied overrides, push the merged config back to the
    // module so it stays in sync.
    if (configOverrides) {
      await module.updateConfiguration(mergedConfig);
    }

    // Track the module in the registry.
    this.modules.set(moduleId, module);
    this.moduleConfigs.set(moduleId, mergedConfig);
    this.moduleStates.set(moduleId, ModuleState.UNINITIALIZED);
    this.dependencies.set(moduleId, mergedConfig.dependencies || []);

    // Build auto-wired context from the registry's internal state.
    const context = this.createModuleContext(mergedConfig);

    try {
      await module.initialize(context);
      this.moduleStates.set(moduleId, ModuleState.RUNNING);

      if (this.areDependenciesSatisfied(moduleId)) {
        await module.start();
      }

      this.emit('registry:module-registered', {
        moduleId,
        config: mergedConfig,
      });
    } catch (error: unknown) {
      this.moduleStates.set(moduleId, ModuleState.ERROR);
      this.emit('registry:module-error', { moduleId, error });
      throw error;
    }
  }

  // === PRIVATE METHODS ===

  private createModuleContext(config: ApplicationModuleConfig): ApplicationModuleContext {
    // techdebt 1.4 — honor IS_TEST_ENV here, matching the convention from
    // FrameworkLogger / transport adapters. In test runs, the inline logger
    // becomes a no-op so consumers don't have to bypass register() solely
    // to silence stdout chatter (saves the gateway's ~40-LOC fastTimers
    // workaround in bootstrap.ts).
    const logger = IS_TEST_ENV
      ? {

          info: () => { /* noop */ },

          warn: () => { /* noop */ },

          error: () => { /* noop */ },

          debug: () => { /* noop */ },
        }
      : {
          info: (message: string, _meta?: unknown) => {
            defaultLogger.framework(`[${config.moduleId}] ${message}`);
          },
          warn: (message: string, _meta?: unknown) => {
            defaultLogger.warn(`[${config.moduleId}] ${message}`);
          },
          error: (message: string, _meta?: unknown) => {
            defaultLogger.error(`[${config.moduleId}] ${message}`);
          },
          debug: (message: string, _meta?: unknown) => {
            defaultLogger.debug(`[${config.moduleId}] ${message}`);
          },
        };

    return {
      clusterManager: this.clusterManager,
      resourceRegistry: this.resourceRegistry,
      topologyManager: this.topologyManager,
      moduleRegistry: this,
      configuration: { ...this.globalConfiguration, ...config.configuration },
      logger,
    };
  }

  private areDependenciesSatisfied(moduleId: string): boolean {
    const dependencies = this.dependencies.get(moduleId) || [];
    return dependencies.every(depId => {
      const depState = this.moduleStates.get(depId);
      return depState === ModuleState.RUNNING;
    });
  }

  private getDependentModules(moduleId: string): string[] {
    const dependents: string[] = [];
    for (const [id, deps] of this.dependencies) {
      if (deps.includes(moduleId)) {
        dependents.push(id);
      }
    }
    return dependents;
  }

  private calculateStopOrder(): string[] {
    // Reverse topological sort to stop modules in proper order
    const visited = new Set<string>();
    const order: string[] = [];

    const visit = (moduleId: string) => {
      if (visited.has(moduleId)) return;
      visited.add(moduleId);

      // Visit dependents first
      const dependents = this.getDependentModules(moduleId);
      for (const dependent of dependents) {
        visit(dependent);
      }

      order.push(moduleId);
    };

    for (const moduleId of this.modules.keys()) {
      visit(moduleId);
    }

    return order.reverse();
  }
}

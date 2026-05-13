// Front Door API — ergonomic entrypoints for distributed-core

// Factory functions
export { createNode } from './createNode';
export { createCluster } from './createCluster';
export { createAgent } from './createAgent';

// Handle classes
export { NodeHandle } from './NodeHandle';
export { ClusterHandle } from './ClusterHandle';
export { AgentHandle } from './AgentHandle';

// Types — `*Config` is the preferred form (M3 audit). The legacy `*Options`
// names remain canonical exports with a soft @deprecated tag; the `*Config`
// aliases are functionally identical.
export type {
  NodeOptions,
  ClusterOptions,
  AgentOptions,
  NodeConfig,
  ClusterFactoryConfig,
  AgentConfig,
  TlsConfig,
} from './types';

// Defaults (for advanced users who want to customize)
export { DEFAULT_NODE_OPTIONS, createTransport, resolveBootstrapConfig } from './defaults';

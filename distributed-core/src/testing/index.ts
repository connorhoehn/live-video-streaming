// src/testing/index.ts
//
// Public surface of the `distributed-core/testing` subpath export.
// Test-only fixtures consumers can pull in via:
//
//   import { FixtureCluster, FixtureEventBus, FixtureLLMClient }
//     from 'distributed-core/testing';
//
// These primitives take shortcuts that production code must not — they
// exist solely to make jest suites in consuming packages (websocket-gateway,
// pipeline integrators) cheaper to write and faster to run.

export { FixtureCluster } from './FixtureCluster';
export type { FixtureClusterOptions } from './FixtureCluster';

export { FixtureEventBus } from './FixtureEventBus';
export type { FixtureEventBusOptions } from './FixtureEventBus';

// FixtureLLMClient already lives inside the pipeline application module —
// re-exported here so test code can pull every fixture from one path.
export { FixtureLLMClient } from '../applications/pipeline/LLMClient';

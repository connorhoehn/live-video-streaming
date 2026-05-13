/**
 * run.ts — Multi-process cluster example
 *
 * Boots a single node configured from environment variables and joins it to
 * a cluster via the seed list. Run two copies of this script in separate
 * shells (or via the wrapper in `start-cluster.sh`) to form a real two-process
 * cluster over a network transport.
 *
 * Environment variables:
 *   NODE_ID            — required-ish. Path to a file that holds this node's
 *                        stable identity. The id persists across restarts so
 *                        the same node can rejoin the cluster after a crash.
 *                        Default: ./.node-id-<pid>
 *   CLUSTER_PORT       — port to bind the transport on. Default: 9101
 *   CLUSTER_TRANSPORT  — 'tcp' | 'websocket'. Default: 'tcp'
 *   CLUSTER_SEEDS      — comma-separated host:port list of seed nodes.
 *                        Empty for the first node, or '127.0.0.1:9101' for
 *                        the second. Default: '' (act as a seed)
 *   CLUSTER_ID         — shared cluster name. Default: 'multinode-demo'
 *
 * Run two terminals:
 *
 *   # Terminal A — first node, acts as the seed
 *   NODE_ID=./.node-a-id CLUSTER_PORT=9101 \
 *     npx ts-node examples/cluster-multinode/run.ts
 *
 *   # Terminal B — second node, joins via the seed
 *   NODE_ID=./.node-b-id CLUSTER_PORT=9102 \
 *     CLUSTER_SEEDS=127.0.0.1:9101 \
 *     npx ts-node examples/cluster-multinode/run.ts
 *
 * Kill terminal B with Ctrl+C and restart it with the same NODE_ID file —
 * the cluster will see the same node id reappear.
 */

import * as path from 'path';
import { createNode } from '../../src/frontdoor/createNode';
import { NodeHandle } from '../../src/frontdoor/NodeHandle';
import { loadOrCreateNodeId } from '../../src/identity/NodeIdentity';

// ---------------------------------------------------------------------------
// Logging helpers — every line is timestamped so you can correlate two
// terminals during the demo.
// ---------------------------------------------------------------------------

const T0 = Date.now();
function ts(): string {
  return `[+${((Date.now() - T0) / 1000).toFixed(2)}s]`;
}
function log(msg: string): void {
  process.stdout.write(`${ts()} ${msg}\n`);
}

// ---------------------------------------------------------------------------
// Env parsing
// ---------------------------------------------------------------------------

interface Config {
  identityFile: string;
  port: number;
  transport: 'tcp' | 'websocket';
  seedNodes: string[];
  clusterId: string;
}

function readConfig(): Config {
  const identityFile = process.env.NODE_ID
    ?? path.resolve(process.cwd(), `.node-id-${process.pid}`);

  const port = parseInt(process.env.CLUSTER_PORT ?? '9101', 10);
  if (Number.isNaN(port) || port <= 0) {
    throw new Error(`Invalid CLUSTER_PORT: ${process.env.CLUSTER_PORT}`);
  }

  const transportEnv = (process.env.CLUSTER_TRANSPORT ?? 'tcp').toLowerCase();
  if (transportEnv !== 'tcp' && transportEnv !== 'websocket') {
    throw new Error(
      `Unsupported CLUSTER_TRANSPORT: ${transportEnv} (expected 'tcp' or 'websocket')`,
    );
  }

  const seedRaw = (process.env.CLUSTER_SEEDS ?? '').trim();
  const seedNodes = seedRaw === ''
    ? []
    : seedRaw.split(',').map(s => s.trim()).filter(s => s.length > 0);

  const clusterId = process.env.CLUSTER_ID ?? 'multinode-demo';

  return {
    identityFile,
    port,
    transport: transportEnv as 'tcp' | 'websocket',
    seedNodes,
    clusterId,
  };
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  const cfg = readConfig();

  // Resolve a stable id from disk. Fresh on first boot, identical thereafter.
  // This is the key piece: restart the process with the same NODE_ID file and
  // the cluster recognizes it as the same node id rejoining.
  const id = await loadOrCreateNodeId(cfg.identityFile);

  log(`config: id=${id} port=${cfg.port} transport=${cfg.transport} ` +
      `seeds=[${cfg.seedNodes.join(', ')}] cluster=${cfg.clusterId} ` +
      `identityFile=${cfg.identityFile}`);

  const handle: NodeHandle = await createNode({
    id,
    address: '127.0.0.1',
    port: cfg.port,
    transport: cfg.transport,
    seedNodes: cfg.seedNodes,
    clusterId: cfg.clusterId,
    metrics: true,
    logging: false,
  });

  // Subscribe to membership events BEFORE start, so the seed node sees the
  // join event from peer arrival.
  handle.on('member:joined', (info: { id: string }) => {
    log(`member:joined  ${info.id}`);
  });
  handle.on('member:left', (peerId: string) => {
    log(`member:left    ${peerId}`);
  });
  handle.on('member:updated', (info: { id: string; status: string }) => {
    log(`member:updated ${info.id} status=${info.status}`);
  });

  await handle.start();
  log(`node started; local member count = ${handle.getMemberCount()}`);

  // Periodic membership snapshot so the operator can watch convergence.
  const snapshotTimer = setInterval(() => {
    const m = handle.getMembership();
    const summary = Array.from(m.values())
      .map((entry: any) => `${entry.id}=${entry.status}`)
      .join(', ');
    log(`membership[${m.size}]: ${summary}`);
  }, 2000);

  // Graceful shutdown on SIGINT / SIGTERM.
  const shutdown = async (signal: string): Promise<void> => {
    log(`received ${signal}, stopping node…`);
    clearInterval(snapshotTimer);
    try {
      await handle.stop();
      log('node stopped cleanly');
    } catch (err) {
      log(`stop failed: ${(err as Error).message}`);
    } finally {
      process.exit(0);
    }
  };

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

main().catch(err => {
  process.stderr.write(`startup failed: ${err?.stack ?? err}\n`);
  process.exit(1);
});

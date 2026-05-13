/**
 * join command - Join an existing distributed-core cluster
 *
 * Same as start, but validates that seed nodes are provided so the
 * node can discover and join an existing cluster.
 */

import { ResolvedConfig, CLIFlags } from '../config';
import { CLILogger } from '../logger';
import { runNode } from './_runNode';

export async function joinCommand(config: ResolvedConfig, logger?: CLILogger, flags?: CLIFlags): Promise<void> {
  return runNode(config, {
    requireSeeds: true,
    eventName: 'joined',
    errorPrefix: 'join cluster',
    logger,
    originalFlags: flags,
  });
}

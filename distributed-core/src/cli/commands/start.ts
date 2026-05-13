/**
 * start command - Start a distributed-core node
 */

import { ResolvedConfig, CLIFlags } from '../config';
import { CLILogger } from '../logger';
import { runNode } from './_runNode';

export async function startCommand(config: ResolvedConfig, logger?: CLILogger, flags?: CLIFlags): Promise<void> {
  return runNode(config, {
    requireSeeds: false,
    eventName: 'started',
    errorPrefix: 'start node',
    logger,
    originalFlags: flags,
  });
}

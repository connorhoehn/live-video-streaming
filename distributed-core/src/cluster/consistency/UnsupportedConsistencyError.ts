/**
 * Thrown when a caller requests a {@link ConsistencyLevel} that the target
 * protocol does not support (Phase A4).
 *
 * Carries both the requested level and the protocol name so callers and
 * error-handling middleware can render a useful message without parsing
 * the error string.
 */

import type { ConsistencyLevel } from './types';
import { CoreError } from '../../common/errors';

export class UnsupportedConsistencyError extends CoreError {
  constructor(
    public readonly level: ConsistencyLevel,
    public readonly protocol: string,
  ) {
    super('unsupported-consistency', `${protocol} does not support consistency level ${level}`);
  }
}

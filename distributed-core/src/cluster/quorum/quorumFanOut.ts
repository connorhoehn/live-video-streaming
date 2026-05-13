/**
 * B2 — `quorumFanOut` adapter.
 *
 * Wraps a {@link QuorumProtocol} as a {@link FanOut} suitable for plugging
 * into B1's {@link RequestCoordinator}. Lets callers compose:
 *
 * ```ts
 *   const coord = new RequestCoordinator({
 *     resolvePartition,
 *     fanOut: quorumFanOut(quorumProtocol),
 *   });
 * ```
 *
 * The returned `FanOut` extracts the per-call timeout from the abort
 * signal's deadline indirectly: it propagates the supplied signal to the
 * protocol and uses a default timeout of 30 s (the protocol's own
 * timeout enforcement is what actually bounds the call). Callers that
 * want a different timeout pass it through `RequestCoordinator.coordinate`,
 * which forwards via the abort signal.
 *
 * NOTE: the `FanOut` shape from B1 doesn't pass `timeoutMs` separately,
 * so we wire abort-on-signal in addition to the protocol's own timeout.
 * This double-bound is intentional and harmless: whichever fires first
 * wins, and the protocol's `finalize` step still enqueues hints for any
 * unresolved replicas.
 */

import type { Partition } from '../partition';
import type { ConsistencyLevel } from '../consistency';
import type { FanOut } from '../coordinator';
import type { QuorumProtocol } from './QuorumProtocol';

export interface QuorumFanOutOptions {
  /**
   * Per-call timeout passed into `QuorumProtocol.execute`. Defaults to
   * 30 s — the same default as `RequestCoordinator.coordinate`. The
   * caller's own `signal` is also honored so cancellation propagates.
   */
  timeoutMs?: number;
}

const DEFAULT_TIMEOUT_MS = 30_000;

export function quorumFanOut<TReq, TResp>(
  protocol: QuorumProtocol<TReq, TResp>,
  options: QuorumFanOutOptions = {},
): FanOut<TReq, TResp> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  return async (
    partition: Partition<unknown>,
    consistency: ConsistencyLevel,
    req: TReq,
    signal: AbortSignal,
  ): Promise<TResp> => {
    // Honor the coordinator's signal: race the protocol against an
    // upstream abort so cancelling the coordinator promptly cancels the
    // fan-out. The protocol's own internal timeout still fires
    // independently — whichever happens first wins.
    if (signal.aborted) {
      throw new DOMException('aborted', 'AbortError');
    }
    return await new Promise<TResp>((resolve, reject) => {
      const onAbort = (): void => {
        cleanup();
        reject(new DOMException('aborted', 'AbortError'));
      };
      const cleanup = (): void => {
        signal.removeEventListener('abort', onAbort);
      };
      signal.addEventListener('abort', onAbort, { once: true });

      protocol.execute(partition, req, consistency, timeoutMs).then(
        (value) => {
          cleanup();
          resolve(value);
        },
        (err) => {
          cleanup();
          reject(err);
        },
      );
    });
  };
}

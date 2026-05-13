import { WireFormatVersionError } from './errors';
import { defaultLogger } from './logger';
import type { MetricsRegistry } from '../monitoring/metrics/MetricsRegistry';

/**
 * Library-owned wire-format version. Stamped on every outbound envelope the
 * library produces. See `docs/specs/v0.4-wire-format-versioning.md` and
 * `docs/WIRE-VERSIONS.md`.
 *
 * Bumped on incompatible changes to any library-owned wire shape — see the
 * RFC §5.2 for the bump rules.
 *
 * v=2 (F2b, v0.9.0-rc): additive — every Raft RPC request/response gained an
 * optional `groupId?: string` field for multi-Raft demultiplexing. Missing
 * `groupId` defaults to `'default'` on the receiver, so v=1 senders remain
 * fully compatible. New peers (v=2) always send the field.
 */
export const LIBRARY_WIRE_VERSION = 2;

/**
 * Versions this receiver accepts on inbound envelopes. Per the RFC §6.1,
 * the receiver accepts the current version and exactly one minor back. v=2
 * is additive over v=1 (Raft RPCs gained an optional `groupId`), so we
 * accept both.
 *
 * Per RFC §6.2, a missing `v` on inbound is treated as `v: 1` for the
 * v0.3.x → v0.4.x transition.
 */
export const SUPPORTED_WIRE_VERSIONS: readonly number[] = [1, LIBRARY_WIRE_VERSION];

/**
 * Identifies a versioned envelope. All library-owned wire shapes carry an
 * optional `v?: number`; missing means `v: 1` (v0.3.x backwards compat).
 */
export interface WireVersioned {
  v?: number;
}

/**
 * Resolve the wire-format version on an inbound envelope, applying the
 * v0.3.x backwards-compat rule: missing `v` -> 1 (per RFC §6.2). This is
 * intentionally NOT `LIBRARY_WIRE_VERSION`: a missing `v` means the sender
 * predates wire versioning, which is v=1 by definition.
 */
export function resolveWireVersion(envelope: WireVersioned | null | undefined): number {
  if (envelope == null) return 1;
  const v = envelope.v;
  if (v === undefined || v === null) return 1;
  return v;
}

/**
 * Validate the wire-format version on an inbound envelope. If the version
 * falls outside `SUPPORTED_WIRE_VERSIONS`, increment
 * `wire_format.unsupported_version.count{shape}`, log via `defaultLogger`,
 * and throw `WireFormatVersionError`.
 *
 * `metrics` is optional — receivers without a registry simply log + throw.
 */
export function assertWireVersion(
  shape: string,
  envelope: WireVersioned | null | undefined,
  metrics?: MetricsRegistry | null,
): number {
  const received = resolveWireVersion(envelope);
  if (!SUPPORTED_WIRE_VERSIONS.includes(received)) {
    metrics?.counter('wire_format.unsupported_version.count', { shape }).inc();
    defaultLogger.error(
      `[wire-format] dropped ${shape} with v=${received} (this node supports v=[${SUPPORTED_WIRE_VERSIONS.join(', ')}])`,
    );
    throw new WireFormatVersionError(shape, [...SUPPORTED_WIRE_VERSIONS], received);
  }
  return received;
}

/**
 * Non-throwing variant: returns `true` when the envelope is acceptable, or
 * `false` after recording the metric + log when it is not. Useful at framing
 * layers (e.g. `Transport.onMessage`) where the receiver wants to drop the
 * message rather than propagate an exception up the listener chain.
 */
export function isWireVersionSupported(
  shape: string,
  envelope: WireVersioned | null | undefined,
  metrics?: MetricsRegistry | null,
): boolean {
  const received = resolveWireVersion(envelope);
  if (SUPPORTED_WIRE_VERSIONS.includes(received)) return true;
  metrics?.counter('wire_format.unsupported_version.count', { shape }).inc();
  defaultLogger.error(
    `[wire-format] dropped ${shape} with v=${received} (this node supports v=[${SUPPORTED_WIRE_VERSIONS.join(', ')}])`,
  );
  return false;
}

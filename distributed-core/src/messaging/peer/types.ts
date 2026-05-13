/**
 * Type definitions for peer-addressed delivery (v0.4.3).
 *
 * See `docs/specs/v0.4-peer-addressed-delivery.md` for the full RFC.
 *
 * The envelope rides inside a `Message` with `type: MessageType.CUSTOM`. The
 * `v` field is the peer-delivery layer's own version (not the wire-format
 * version handled by v0.4.2). v0.4.3 only emits `v: 1`; readers tolerate
 * missing `v` (treated as 1) per the coordination assumption that
 * `Message.v` may or may not exist.
 */

/**
 * Kind of peer envelope on the wire.
 *
 * - `msg` — fire-and-forget application message.
 * - `req` — request expecting a `res` or `err` reply.
 * - `res` — successful response to a `req`.
 * - `err` — error response to a `req`.
 */
export type PeerEnvelopeKind = 'msg' | 'req' | 'res' | 'err' | 'ack';

/**
 * Wire envelope for peer-addressed delivery. Lives inside `Message.data` when
 * the outer `Message.type === MessageType.CUSTOM`.
 *
 * Fields named per RFC §4. We deliberately keep `v` widened to `number` so
 * future readers can safely compare without a TS cast.
 */
export interface PeerEnvelope<T = unknown> {
  /** Layer version. v0.4.3 emits 1; receivers tolerate `undefined` as 1. */
  v: number;
  /** Per-envelope unique id. */
  id: string;
  /** Kind of envelope: msg / req / res / err. */
  kind: PeerEnvelopeKind;
  /** Application-level topic, e.g. 'gw.room.event'. */
  topic: string;
  /** Sender's nodeId. */
  from: string;
  /** Intended recipient nodeId. */
  to: string;
  /** Creation timestamp, ms since epoch. */
  ts: number;
  /** Application payload. Opaque to the dispatcher. */
  payload: T;

  /** Set on `req`; the same id receivers use as `inReplyTo` on the response. */
  correlationId?: string;
  /** Set on `req`: where to direct the response (typically the sender's id). */
  replyTo?: string;
  /** Optional time-to-live in ms; receivers may drop expired envelopes. */
  ttl?: number;

  /** Set on `res` / `err`: the request envelope's `correlationId`. */
  inReplyTo?: string;

  /** Set on `err`: stable error code (CoreError.code if available). */
  errorCode?: string;
  /** Set on `err`: human-readable message. */
  errorMessage?: string;

  /** Retry attempt number (1-based). Only set when deliverySemantics='at-least-once'. */
  attempt?: number;
  /** Receiver-honoured deadline (ms since epoch). Receiver drops if Date.now() > deadline. */
  deadline?: number;
}

/** Backpressure modes per RFC §8. `block` is explicitly forbidden. */
export type PeerBackpressureMode = 'fail-fast' | 'drop-oldest';

/**
 * Send-side options for `sendToPeer`.
 */
export interface SendOptions {
  /** Per-call timeout in ms. Default: 5000. */
  timeoutMs?: number;
  /** Backpressure mode. Default: `'fail-fast'`. */
  overflow?: PeerBackpressureMode;
  /** Allow delivery to a `LEAVING` peer. Default: false. */
  allowLeaving?: boolean;
  /** Optional correlation/trace id (auto-generated if absent). */
  traceId?: string;
  /** Delivery guarantee. Default: 'at-most-once' (fire-and-forget). */
  deliverySemantics?: 'at-most-once' | 'at-least-once';
  /** Max retries when at-least-once. Default: 3. */
  retries?: number;
  /** Serialize sends per (peer, topic) pair — only one in-flight at a time. Default: false. */
  fifo?: boolean;
}

/**
 * Request-side options for `requestPeer`. Mostly inherits send options; the
 * `timeoutMs` budget covers transport + remote handler combined.
 */
export interface RequestOptions extends SendOptions {
  /** Total request budget. Default: 5000ms. */
  timeoutMs?: number;
}

/**
 * Configuration for a `PeerMessaging` instance.
 */
export interface PeerMessagingConfig {
  /** Per-peer outbound queue cap. Default: 1000. */
  maxQueueSize?: number;
  /** Default backpressure mode. Default: `'fail-fast'`. */
  defaultOverflow?: PeerBackpressureMode;
  /** Default request/send timeout in ms. Default: 5000. */
  defaultTimeoutMs?: number;
  /**
   * Whether to enable verbose debug logging (emitted via 'log:warn' events)
   * for envelope decode errors. Default: false.
   */
  enableLogging?: boolean;
  /**
   * Optional metrics registry for observability counters and histograms.
   * When omitted, all instrumentation is a no-op (zero overhead).
   */
  metrics?: import('../../monitoring/metrics/MetricsRegistry').MetricsRegistry;
  /** Default delivery semantics. Default: 'at-most-once'. */
  defaultDeliverySemantics?: 'at-most-once' | 'at-least-once';
  /** Default max retries for at-least-once. Default: 3. */
  defaultRetries?: number;
  /** Dedup cache TTL in ms. Default: 60000 (60s). */
  dedupTtlMs?: number;
  /** Default FIFO mode for all sends. Default: false. */
  defaultFifo?: boolean;
  /** Max transport buffer bytes per peer before triggering backpressure. Default: 1_048_576 (1 MiB). */
  maxTransportBufferBytes?: number;
  /**
   * Optional hinted-handoff queue (Phase F4 / v0.9.0). When provided,
   * `sendToPeer` failures to a peer that is in the MembershipTable but not
   * ALIVE result in the message being durably enqueued as a "hint" instead
   * of being dropped. The caller is responsible for draining hints on
   * `'node-recovered'` events.
   */
  hintedHandoff?: import('../handoff/HintedHandoffQueue').HintedHandoffQueue;
}

/**
 * Context passed to `onPeerMessage` / `onPeerRequest` handlers.
 */
export interface PeerMessageContext<T = unknown> {
  /** Sender nodeId. */
  from: string;
  /** Topic the envelope was dispatched on. */
  topic: string;
  /** Application payload. */
  payload: T;
  /** Full envelope (advanced use; tracing, replay, etc.). */
  envelope: PeerEnvelope<T>;
}

/**
 * Handler signature for `onPeerMessage`. Errors thrown synchronously or via
 * a rejected promise are caught by the dispatcher and surfaced via the
 * `peer-handler-error` event. They are NOT propagated back to the sender —
 * `onPeerMessage` is fire-and-forget.
 */
export type PeerMessageHandler<T = unknown> = (
  ctx: PeerMessageContext<T>,
) => void | Promise<void>;

/**
 * Handler signature for `onPeerRequest`. The return value (or the resolved
 * value of the returned promise) is serialised into a `res` envelope and
 * delivered back to the requester. A thrown error or rejected promise is
 * serialised as an `err` envelope; the requester re-throws it as a
 * {@link import('../../common/errors').PeerHandlerError}.
 */
export type PeerRequestHandler<TReq = unknown, TRes = unknown> = (
  ctx: PeerMessageContext<TReq>,
) => TRes | Promise<TRes>;

/** Returned by `onPeerMessage` / `onPeerRequest`; call to remove the handler. */
export type Unsubscribe = () => void;

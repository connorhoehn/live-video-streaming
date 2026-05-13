import { EventEmitter } from 'events';
import { randomUUID } from 'crypto';
import { Transport } from '../../transport/Transport';
import { ClusterManager } from '../../cluster/ClusterManager';
import { Message, MessageType, NodeId } from '../../types';
import {
  PeerEnvelope,
  PeerEnvelopeKind,
  PeerMessagingConfig,
  PeerMessageHandler,
  PeerRequestHandler,
  PeerMessageContext,
  RequestOptions,
  SendOptions,
  Unsubscribe,
} from './types';
import {
  PeerNotFoundError,
  PeerNotAliveError,
  PeerBackpressureError,
  PeerRequestTimeoutError,
  PeerSendTimeoutError,
  PeerHandlerError,
  PeerDisconnectedError,
  CoreError,
} from '../../common/errors';
import { MessageCache } from '../../transport/MessageCache';
import type { MetricsRegistry } from '../../monitoring/metrics/MetricsRegistry';
import type { HintedHandoffQueue } from '../handoff/HintedHandoffQueue';

/**
 * Peer-addressed delivery dispatcher (v0.4.3).
 *
 * Wraps a `Transport` and a `ClusterManager` to provide:
 *   - `sendToPeer(peerId, topic, payload, opts?)`: fire-and-forget delivery.
 *   - `requestPeer(peerId, topic, payload, opts?)`: request/response with
 *     correlation-id matching.
 *   - `onPeerMessage(topic, handler)` and `onPeerRequest(topic, handler)`:
 *     receive-side topic dispatch.
 *
 * Envelopes ride inside `Message.data` with `Message.type === CUSTOM`. The
 * dispatcher is membership-aware: it consults `cluster.membership` before
 * every send and rejects pending requests when peers depart mid-flight.
 *
 * See `docs/specs/v0.4-peer-addressed-delivery.md`.
 */
export class PeerMessaging extends EventEmitter {
  private readonly transport: Transport;
  private readonly cluster: ClusterManager;
  private readonly localNodeId: string;
  private readonly metrics: MetricsRegistry | null;
  private readonly hintedHandoff: HintedHandoffQueue | null;
  private readonly config: Required<Omit<PeerMessagingConfig, 'enableLogging' | 'metrics' | 'hintedHandoff'>> & {
    enableLogging: boolean;
  };

  private readonly messageHandlers = new Map<string, Set<PeerMessageHandler<any>>>();
  private readonly requestHandlers = new Map<string, PeerRequestHandler<any, any>>();

  /** Per-peer outbound queues — used for backpressure accounting. */
  private readonly outboundQueues = new Map<string, PeerEnvelope[]>();

  /** Pending requests waiting for `res` / `err` envelopes. */
  private readonly pendingRequests = new Map<string, PendingRequest>();

  /** Pending ack waiters keyed by envelope id. */
  private readonly pendingAcks = new Map<string, {
    resolve: () => void;
    reject: (err: Error) => void;
    timer: NodeJS.Timeout;
  }>();

  /** Receiver-side dedup cache for at-least-once envelopes. */
  private readonly dedupCache: MessageCache;

  /** Tracks whether a (peerId, topic) pair currently has an in-flight send. */
  private readonly fifoInFlight = new Set<string>();
  /** Per-(peerId,topic) queue of waiters blocked behind a FIFO send. */
  private readonly fifoWaiters = new Map<string, Array<{ resolve: () => void }>>();

  /** Bound listener so we can detach it cleanly in stop(). */
  private readonly _boundOnTransportMessage: (message: Message) => void;
  private readonly _boundOnMemberLeft: (nodeId: string) => void;
  private readonly _boundOnMemberUpdated: (nodeInfo: { id: string; status?: string }) => void;

  private _started = false;

  constructor(localNodeId: string, transport: Transport, cluster: ClusterManager, config?: PeerMessagingConfig) {
    super();
    this.localNodeId = localNodeId;
    this.transport = transport;
    this.cluster = cluster;
    this.metrics = config?.metrics ?? null;
    this.hintedHandoff = config?.hintedHandoff ?? null;
    this.config = {
      maxQueueSize: config?.maxQueueSize ?? 1000,
      defaultOverflow: config?.defaultOverflow ?? 'fail-fast',
      defaultTimeoutMs: config?.defaultTimeoutMs ?? 5000,
      enableLogging: config?.enableLogging ?? false,
      defaultDeliverySemantics: config?.defaultDeliverySemantics ?? 'at-most-once',
      defaultRetries: config?.defaultRetries ?? 3,
      dedupTtlMs: config?.dedupTtlMs ?? 60_000,
      defaultFifo: config?.defaultFifo ?? false,
      maxTransportBufferBytes: config?.maxTransportBufferBytes ?? 1_048_576,
    };

    this.dedupCache = new MessageCache({
      ttlMs: this.config.dedupTtlMs,
      maxSize: 100_000,
      sweepIntervalMs: 30_000,
    });

    this._boundOnTransportMessage = (message: Message) => this._onTransportMessage(message);
    this._boundOnMemberLeft = (nodeId: string) => this._onPeerDeparted(nodeId);
    this._boundOnMemberUpdated = (nodeInfo: { id: string; status?: string }) => {
      // Treat a transition into DEAD/LEAVING as a departure for pending requests.
      if (nodeInfo.status === 'DEAD' || nodeInfo.status === 'LEAVING') {
        this._onPeerDeparted(nodeInfo.id);
      }
    };
  }

  /** Wire transport + cluster listeners. Call after both are constructed. */
  start(): void {
    if (this._started) return;
    this._started = true;
    this.transport.onMessage(this._boundOnTransportMessage);
    this.cluster.on('member-left', this._boundOnMemberLeft);
    this.cluster.on('member:updated', this._boundOnMemberUpdated);
  }

  /** Detach listeners and reject all pending requests. */
  stop(): void {
    if (!this._started) return;
    this._started = false;
    try {
      this.transport.removeMessageListener(this._boundOnTransportMessage);
    } catch {
      /* transport may already be stopped */
    }
    this.cluster.off('member-left', this._boundOnMemberLeft);
    this.cluster.off('member:updated', this._boundOnMemberUpdated);

    // Reject all pending requests so callers don't hang forever.
    for (const [id, pending] of this.pendingRequests) {
      pending.reject(new PeerDisconnectedError(pending.peerId));
      if (pending.timer) clearTimeout(pending.timer);
      this.pendingRequests.delete(id);
    }

    // Reject all pending ack waiters.
    for (const [id, ack] of this.pendingAcks) {
      clearTimeout(ack.timer);
      ack.reject(new PeerDisconnectedError('stopped'));
      this.pendingAcks.delete(id);
    }
    this.dedupCache.destroy();

    // Release all FIFO waiters.
    this.fifoInFlight.clear();
    for (const [, waiters] of this.fifoWaiters) {
      for (const w of waiters) w.resolve();
    }
    this.fifoWaiters.clear();

    this.outboundQueues.clear();
  }

  isStarted(): boolean {
    return this._started;
  }

  /**
   * Fire-and-forget delivery to a single peer.
   *
   * Throws on:
   *   - `PeerNotFoundError`  — peer is not in the membership table.
   *   - `PeerNotAliveError`  — peer is DEAD, or LEAVING without `allowLeaving`.
   *   - `PeerBackpressureError` — outbound queue is full and overflow is `'fail-fast'`.
   */
  async sendToPeer<T = unknown>(
    peerId: string,
    topic: string,
    payload: T,
    opts?: SendOptions,
  ): Promise<void> {
    // Pre-flight membership check. If hinted-handoff is wired, transitions
    // here turn "throw PeerNotAliveError" into "enqueue durable hint".
    try {
      this._assertPeerSendable(peerId, opts);
    } catch (err: unknown) {
      if (
        this.hintedHandoff &&
        err instanceof PeerNotAliveError &&
        peerId !== this.localNodeId
      ) {
        await this._enqueueHint(peerId, topic, payload);
        return;
      }
      throw err;
    }

    const envelope: PeerEnvelope<T> = {
      v: 1,
      id: opts?.traceId ?? this._newId(),
      kind: 'msg',
      topic,
      from: this.localNodeId,
      to: peerId,
      ts: Date.now(),
      payload,
    };

    const semantics = opts?.deliverySemantics ?? this.config.defaultDeliverySemantics;
    const retries = opts?.retries ?? this.config.defaultRetries;
    const fifo = opts?.fifo ?? this.config.defaultFifo;

    try {
      await this._enqueueAndSend(peerId, envelope, opts?.overflow, semantics, retries, fifo);
    } catch (err: unknown) {
      // If the send failed AND the peer is in the membership table but not
      // ALIVE, we durably stash the hint instead of bubbling the error.
      if (this.hintedHandoff && peerId !== this.localNodeId) {
        const member = this.cluster.membership.getMember(peerId);
        if (member && String(member.status) !== 'ALIVE') {
          await this._enqueueHint(peerId, topic, payload);
          return;
        }
      }
      throw err;
    }
  }

  /**
   * Encode a hint payload and durably enqueue it for `peerId`. Wraps the
   * application payload in a small JSON header so the drainer can replay
   * it via `sendToPeer(topic, payload)`.
   */
  private async _enqueueHint<T>(peerId: string, topic: string, payload: T): Promise<void> {
    if (!this.hintedHandoff) return;
    const wrapped = JSON.stringify({ topic, payload });
    const hintId = await this.hintedHandoff.enqueue(peerId, Buffer.from(wrapped, 'utf8'));
    this.metrics?.counter('peer.hint.enqueued.count', { topic }).inc();
    this.emit('peer-hint-enqueued', { peerId, topic, hintId });
  }

  /**
   * Drain the hinted-handoff queue for a recovered peer and replay each
   * hint via `sendToPeer`. Intended to be called from a
   * `FailureDetector.on('node-recovered', …)` handler — the Cluster facade
   * wires this automatically when `ClusterConfig.hintedHandoff` is set.
   *
   * Each hint is decoded back into `{ topic, payload }`, replayed with
   * `sendToPeer`, and ack'd on success / nack'd on failure (so transient
   * failures keep the hint for the next drain pass).
   *
   * No-op if hinted handoff is not configured.
   *
   * Added in v0.10.0 to close the gap where {@link HintedHandoffQueue}
   * was shipped in v0.9.0 but had no automatic replay path through the
   * facade (techdebt 1.3 from the gateway integration review).
   */
  async drainHintsFor(peerId: string): Promise<void> {
    if (!this.hintedHandoff) return;
    if (peerId === this.localNodeId) return;

    for await (const hint of this.hintedHandoff.drain(peerId)) {
      try {
        const decoded = JSON.parse(hint.payload.toString('utf8')) as {
          topic: string;
          payload: unknown;
        };
        await this.sendToPeer(peerId, decoded.topic, decoded.payload);
        await this.hintedHandoff.ack(hint.id);
        this.metrics?.counter('peer.hint.replayed.count', { topic: decoded.topic, outcome: 'ok' }).inc();
      } catch (err: unknown) {
        await this.hintedHandoff.nack(hint.id);
        this.metrics?.counter('peer.hint.replayed.count', { outcome: 'error' }).inc();
        this.emit('peer-hint-replay-failed', { peerId, hintId: hint.id, err });
        // Don't keep iterating once a hint fails — the peer is likely back
        // to non-ALIVE; let the next 'node-recovered' event drive another
        // drain pass.
        break;
      }
    }
  }

  /**
   * Request/response delivery. Returns the value the remote
   * `onPeerRequest(topic, handler)` returned (or rejects with
   * `PeerHandlerError` if the remote handler threw).
   */
  async requestPeer<TReq = unknown, TRes = unknown>(
    peerId: string,
    topic: string,
    payload: TReq,
    opts?: RequestOptions,
  ): Promise<TRes> {
    this._assertPeerSendable(peerId, opts);

    const correlationId = this._newId();
    const timeoutMs = opts?.timeoutMs ?? this.config.defaultTimeoutMs;

    const envelope: PeerEnvelope<TReq> = {
      v: 1,
      id: this._newId(),
      kind: 'req',
      topic,
      from: this.localNodeId,
      to: peerId,
      ts: Date.now(),
      payload,
      correlationId,
      replyTo: this.localNodeId,
    };

    return new Promise<TRes>((resolve, reject) => {
      const startTs = Date.now();
      const timer = setTimeout(() => {
        this.pendingRequests.delete(correlationId);
        this.metrics?.counter('peer.request.count', { topic, outcome: 'timeout' }).inc();
        reject(new PeerRequestTimeoutError(peerId, topic, timeoutMs));
      }, timeoutMs);
      timer.unref?.();

      this.pendingRequests.set(correlationId, {
        peerId,
        topic,
        resolve: (value: unknown) => resolve(value as TRes),
        reject,
        timer,
        startTs,
      });

      const fifo = opts?.fifo ?? this.config.defaultFifo;
      this._enqueueAndSend(peerId, envelope, opts?.overflow, undefined, undefined, fifo).catch((err) => {
        // Send-time error short-circuits the pending entry.
        const pending = this.pendingRequests.get(correlationId);
        if (pending) {
          this.pendingRequests.delete(correlationId);
          if (pending.timer) clearTimeout(pending.timer);
          reject(err);
        }
      });
    });
  }

  /**
   * Subscribe to inbound `msg` envelopes for a topic. Returns an
   * `Unsubscribe` function. Multiple handlers per topic are supported and
   * fire in registration order.
   */
  onPeerMessage<T = unknown>(topic: string, handler: PeerMessageHandler<T>): Unsubscribe {
    let bucket = this.messageHandlers.get(topic);
    if (!bucket) {
      bucket = new Set();
      this.messageHandlers.set(topic, bucket);
    }
    bucket.add(handler);
    return () => {
      const b = this.messageHandlers.get(topic);
      if (b) {
        b.delete(handler);
        if (b.size === 0) this.messageHandlers.delete(topic);
      }
    };
  }

  /**
   * Subscribe to inbound `req` envelopes for a topic. Only one handler may
   * be registered per topic — a second registration overwrites the first
   * and the new {@link Unsubscribe} returns the original.
   */
  onPeerRequest<TReq = unknown, TRes = unknown>(
    topic: string,
    handler: PeerRequestHandler<TReq, TRes>,
  ): Unsubscribe {
    this.requestHandlers.set(topic, handler as PeerRequestHandler<any, any>);
    return () => {
      // Only remove if it's still the same handler.
      if (this.requestHandlers.get(topic) === handler) {
        this.requestHandlers.delete(topic);
      }
    };
  }

  /**
   * Current outbound queue depth for a peer. Useful for diagnostics + tests.
   */
  getOutboundQueueDepth(peerId: string): number {
    return this.outboundQueues.get(peerId)?.length ?? 0;
  }

  // -------------------------------------------------------------------------
  // Internals
  // -------------------------------------------------------------------------

  /**
   * Membership pre-flight. Mirrors RFC §7:
   *   undefined → PeerNotFoundError
   *   DEAD      → PeerNotAliveError
   *   LEAVING   → PeerNotAliveError unless allowLeaving
   *   SUSPECT/ALIVE → proceed
   */
  private _assertPeerSendable(peerId: string, opts?: SendOptions): void {
    // Self-send is allowed (loopback).
    if (peerId === this.localNodeId) return;

    const member = this.cluster.membership.getMember(peerId);
    if (!member) {
      throw new PeerNotFoundError(peerId);
    }
    const status = String(member.status);
    if (status === 'DEAD') {
      throw new PeerNotAliveError(peerId, status);
    }
    if (status === 'LEAVING' && !opts?.allowLeaving) {
      throw new PeerNotAliveError(peerId, status);
    }
    // SUSPECT/SUSPECTED/ALIVE/DRAINING → proceed (best-effort).
  }

  /**
   * Enqueue + send. Honours per-peer cap and backpressure mode.
   */
  private async _enqueueAndSend(
    peerId: string,
    envelope: PeerEnvelope,
    overflowMode?: 'fail-fast' | 'drop-oldest',
    semantics: 'at-most-once' | 'at-least-once' = 'at-most-once',
    retries = 3,
    fifo = false,
  ): Promise<void> {
    const mode = overflowMode ?? this.config.defaultOverflow;
    let queue = this.outboundQueues.get(peerId);
    if (!queue) {
      queue = [];
      this.outboundQueues.set(peerId, queue);
    }

    if (queue.length >= this.config.maxQueueSize) {
      if (mode === 'fail-fast') {
        this.metrics?.counter('peer.backpressure.count', { mode: 'fail-fast' }).inc();
        this.emit('peer-backpressure', { peerId, mode, queueDepth: queue.length });
        throw new PeerBackpressureError(peerId, queue.length);
      }
      // drop-oldest
      this.metrics?.counter('peer.backpressure.count', { mode: 'drop-oldest' }).inc();
      const dropped = queue.shift();
      this.emit('peer-backpressure', {
        peerId,
        mode,
        queueDepth: queue.length,
        droppedId: dropped?.id,
      });
    }

    // Transport-level backpressure check (RFC §3.3).
    if (this.transport.supportsPeerBackpressure()) {
      const member = this.cluster.membership.getMember(peerId);
      if (member) {
        const targetNodeId: NodeId = {
          id: peerId,
          address: member?.metadata?.address ?? '',
          port: member?.metadata?.port ?? 0,
        };
        const buffered = this.transport.getOutboundBufferSize(targetNodeId);
        if (buffered !== undefined && buffered >= this.config.maxTransportBufferBytes) {
          if (mode === 'fail-fast') {
            this.metrics?.counter('peer.backpressure.count', { mode: 'fail-fast', source: 'transport' }).inc();
            this.emit('peer-backpressure', { peerId, mode, source: 'transport', bufferBytes: buffered });
            throw new PeerBackpressureError(peerId, queue.length);
          }
          // drop-oldest for transport pressure
          this.metrics?.counter('peer.backpressure.count', { mode: 'drop-oldest', source: 'transport' }).inc();
          const dropped = queue.shift();
          this.emit('peer-backpressure', {
            peerId,
            mode,
            source: 'transport',
            bufferBytes: buffered,
            droppedId: dropped?.id,
          });
        }
      }
    }

    queue.push(envelope);
    this.metrics?.counter('peer.message.sent.count', { topic: envelope.topic }).inc();
    this.emit('peer-message-sent', {
      peerId,
      topic: envelope.topic,
      envelopeId: envelope.id,
      kind: envelope.kind,
    });

    // FIFO gate: serialize sends per (peerId, topic).
    if (fifo) {
      const key = this._fifoKey(peerId, envelope.topic);
      if (this.fifoInFlight.has(key)) {
        // Wait for the current in-flight message to complete.
        await new Promise<void>((resolve) => {
          let waiters = this.fifoWaiters.get(key);
          if (!waiters) {
            waiters = [];
            this.fifoWaiters.set(key, waiters);
          }
          waiters.push({ resolve });
        });
      }
      this.fifoInFlight.add(key);
    }

    try {
      if (semantics === 'at-least-once') {
        await this._sendWithRetry(peerId, envelope, retries);
      } else {
        await this._dispatchToTransport(peerId, envelope);
      }
    } finally {
      const idx = queue.indexOf(envelope);
      if (idx !== -1) queue.splice(idx, 1);
      if (queue.length === 0) this.outboundQueues.delete(peerId);

      // Release FIFO slot and wake next waiter.
      if (fifo) {
        const key = this._fifoKey(peerId, envelope.topic);
        this.fifoInFlight.delete(key);
        const waiters = this.fifoWaiters.get(key);
        if (waiters && waiters.length > 0) {
          const next = waiters.shift()!;
          if (waiters.length === 0) this.fifoWaiters.delete(key);
          next.resolve();
        }
      }
    }
  }

  private async _dispatchToTransport(peerId: string, envelope: PeerEnvelope): Promise<void> {
    const member = this.cluster.membership.getMember(peerId);
    const targetNodeId: NodeId = {
      id: peerId,
      address: member?.metadata?.address ?? '',
      port: member?.metadata?.port ?? 0,
    };

    const transportMessage: Message = {
      id: envelope.id,
      type: MessageType.CUSTOM,
      data: envelope,
      sender: { id: this.localNodeId, address: '', port: 0 },
      timestamp: envelope.ts,
    };

    await this.transport.send(transportMessage, targetNodeId);
  }

  private async _sendWithRetry(
    peerId: string,
    envelope: PeerEnvelope,
    maxRetries: number,
  ): Promise<void> {
    const perAttemptTimeout = this.config.defaultTimeoutMs;
    const deadline = Date.now() + perAttemptTimeout * (maxRetries + 1);

    for (let attempt = 1; attempt <= maxRetries + 1; attempt++) {
      const attemptEnvelope = { ...envelope, attempt, deadline };

      try {
        await this._dispatchAndAwaitAck(peerId, attemptEnvelope, perAttemptTimeout);
        this.metrics?.counter('peer.send.retry.count', { topic: envelope.topic, outcome: 'ok' }).inc();
        return; // Success
      } catch {
        if (attempt > maxRetries) {
          this.metrics?.counter('peer.send.retry.count', { topic: envelope.topic, outcome: 'exhausted' }).inc();
          throw new PeerSendTimeoutError(peerId, envelope.topic, perAttemptTimeout);
        }
        // Exponential backoff: 500ms, 1000ms, 2000ms...
        const backoff = Math.min(500 * Math.pow(2, attempt - 1), 10_000);
        await new Promise<void>(r => { const t = setTimeout(r, backoff); t.unref?.(); });
      }
    }
  }

  private _dispatchAndAwaitAck(
    peerId: string,
    envelope: PeerEnvelope,
    timeoutMs: number,
  ): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingAcks.delete(envelope.id);
        reject(new Error('ack-timeout'));
      }, timeoutMs);
      timer.unref?.();

      this.pendingAcks.set(envelope.id, { resolve, reject, timer });

      this._dispatchToTransport(peerId, envelope).catch(err => {
        const pending = this.pendingAcks.get(envelope.id);
        if (pending) {
          this.pendingAcks.delete(envelope.id);
          clearTimeout(pending.timer);
          reject(err);
        }
      });
    });
  }

  private async _sendAck(peerId: string, envelopeId: string, topic: string): Promise<void> {
    const ack: PeerEnvelope = {
      v: 1,
      id: this._newId(),
      kind: 'ack',
      topic,
      from: this.localNodeId,
      to: peerId,
      ts: Date.now(),
      payload: null,
      inReplyTo: envelopeId,
    };
    try {
      await this._dispatchToTransport(peerId, ack);
    } catch {
      // Best-effort ack; sender will retry
    }
  }

  private _dispatchAck(envelope: PeerEnvelope): void {
    const correlationId = envelope.inReplyTo;
    if (!correlationId) return;
    const pending = this.pendingAcks.get(correlationId);
    if (pending) {
      this.pendingAcks.delete(correlationId);
      clearTimeout(pending.timer);
      pending.resolve();
    }
  }

  /**
   * Inbound transport message — only acts on CUSTOM envelopes carrying a
   * peer-delivery payload. Anything else is ignored (other ClusterManager
   * subscribers see the same message via their own listener).
   */
  private _onTransportMessage(message: Message): void {
    if (message.type !== MessageType.CUSTOM) return;

    const envelope = message.data as PeerEnvelope | undefined;
    if (!envelope || typeof envelope !== 'object') return;
    const raw = envelope as unknown as Record<string, unknown>;
    if (typeof raw.topic !== 'string') return;
    if (typeof raw.kind !== 'string') return;

    // Defensive default for the peer-layer version (RFC coordination note).
    const v = (raw.v as number | undefined) ?? 1;
    if (v !== 1) {
      // Unknown major — ignore. We do not surface a typed error to the sender
      // (RFC §14: don't leak "almost got through" info).
      this.metrics?.counter('peer.envelope.decode.error.count').inc();
      this.emit('peer-envelope-decode-error', { from: envelope.from, reason: 'unsupported-version', v });
      if (this.config.enableLogging) {
        this.emit('log:warn', { component: 'PeerMessaging', message: `dropped envelope with unknown v=${v}` });
      }
      return;
    }

    switch (envelope.kind as PeerEnvelopeKind) {
      case 'msg':
        this._dispatchMessage(envelope);
        break;
      case 'req':
        this._dispatchRequest(envelope);
        break;
      case 'res':
      case 'err':
        this._dispatchResponse(envelope);
        break;
      case 'ack':
        this._dispatchAck(envelope);
        break;
      default:
        // Unknown kind — drop.
        this.metrics?.counter('peer.envelope.decode.error.count').inc();
        this.emit('peer-envelope-decode-error', { from: envelope.from, reason: 'unknown-kind', kind: envelope.kind });
    }
  }

  private _dispatchMessage(envelope: PeerEnvelope): void {
    // Dedup check for at-least-once re-deliveries
    if (this.dedupCache.has(envelope.id)) {
      this.metrics?.counter('peer.message.dedup.count', { topic: envelope.topic }).inc();
      // Still ack so sender stops retrying
      if (envelope.attempt !== undefined) {
        void this._sendAck(envelope.from, envelope.id, envelope.topic);
      }
      return;
    }
    this.dedupCache.add(envelope.id);

    // Deadline check
    if (envelope.deadline && Date.now() > envelope.deadline) {
      this.metrics?.counter('peer.message.expired.count', { topic: envelope.topic }).inc();
      return;
    }

    this.metrics?.counter('peer.message.received.count', { topic: envelope.topic }).inc();
    this.emit('peer-message-received', {
      from: envelope.from,
      topic: envelope.topic,
      envelopeId: envelope.id,
    });
    const handlers = this.messageHandlers.get(envelope.topic);
    if (!handlers || handlers.size === 0) {
      // Auto-ack even if no handler, so sender stops retrying
      if (envelope.attempt !== undefined) {
        void this._sendAck(envelope.from, envelope.id, envelope.topic);
      }
      return;
    }

    const ctx: PeerMessageContext = {
      from: envelope.from,
      topic: envelope.topic,
      payload: envelope.payload,
      envelope,
    };

    for (const handler of handlers) {
      try {
        const ret = handler(ctx);
        if (ret && typeof (ret as Promise<void>).then === 'function') {
          (ret as Promise<void>).catch((err) => {
            this.metrics?.counter('peer.handler.error.count', { topic: envelope.topic }).inc();
            this.emit('peer-handler-error', {
              from: envelope.from,
              topic: envelope.topic,
              envelopeId: envelope.id,
              errorCode: err instanceof CoreError ? err.code : 'handler-error',
              error: err,
            });
          });
        }
      } catch (err: unknown) {
        this.metrics?.counter('peer.handler.error.count', { topic: envelope.topic }).inc();
        this.emit('peer-handler-error', {
          from: envelope.from,
          topic: envelope.topic,
          envelopeId: envelope.id,
          errorCode: err instanceof CoreError ? err.code : 'handler-error',
          error: err,
        });
      }
    }

    // Auto-ack for at-least-once envelopes (after successful handler dispatch)
    if (envelope.attempt !== undefined) {
      void this._sendAck(envelope.from, envelope.id, envelope.topic);
    }
  }

  private _dispatchRequest(envelope: PeerEnvelope): void {
    const handler = this.requestHandlers.get(envelope.topic);
    const replyTo = envelope.replyTo ?? envelope.from;
    const correlationId = envelope.correlationId ?? envelope.id;

    const ctx: PeerMessageContext = {
      from: envelope.from,
      topic: envelope.topic,
      payload: envelope.payload,
      envelope,
    };

    if (!handler) {
      // No handler registered — return an err envelope so the requester
      // doesn't hang on its timeout.
      void this._sendResponse(replyTo, envelope.topic, correlationId, 'err', undefined, {
        code: 'no-handler',
        message: `No onPeerRequest handler registered for topic "${envelope.topic}"`,
      });
      return;
    }

    Promise.resolve()
      .then(() => handler(ctx))
      .then((result) => {
        void this._sendResponse(replyTo, envelope.topic, correlationId, 'res', result);
      })
      .catch((err: unknown) => {
        const code = err instanceof CoreError ? err.code : 'handler-error';
        const message = err instanceof Error ? err.message : String(err);
        this.metrics?.counter('peer.handler.error.count', { topic: envelope.topic }).inc();
        this.emit('peer-handler-error', {
          from: envelope.from,
          topic: envelope.topic,
          envelopeId: envelope.id,
          errorCode: code,
          error: err,
        });
        void this._sendResponse(replyTo, envelope.topic, correlationId, 'err', undefined, {
          code,
          message,
        });
      });
  }

  private async _sendResponse(
    peerId: string,
    topic: string,
    correlationId: string,
    kind: 'res' | 'err',
    payload?: unknown,
    error?: { code: string; message: string },
  ): Promise<void> {
    const envelope: PeerEnvelope = {
      v: 1,
      id: this._newId(),
      kind,
      topic,
      from: this.localNodeId,
      to: peerId,
      ts: Date.now(),
      payload: payload ?? null,
      inReplyTo: correlationId,
      ...(error ? { errorCode: error.code, errorMessage: error.message } : {}),
    };

    // Self-replies (e.g. local loopback) shortcut directly to dispatch.
    if (peerId === this.localNodeId) {
      this._dispatchResponse(envelope);
      return;
    }

    try {
      await this._dispatchToTransport(peerId, envelope);
    } catch (err: unknown) {
      // Best effort — if the response can't be sent, the requester will
      // time out. Surface for diagnostics.
      this.emit('peer-response-send-failed', {
        peerId,
        topic,
        correlationId,
        error: err,
      });
    }
  }

  private _dispatchResponse(envelope: PeerEnvelope): void {
    const correlationId = envelope.inReplyTo;
    if (!correlationId) {
      this.emit('peer-envelope-decode-error', { from: envelope.from, reason: 'missing-inReplyTo' });
      return;
    }
    const pending = this.pendingRequests.get(correlationId);
    if (!pending) {
      // Late / unknown — drop.
      return;
    }
    this.pendingRequests.delete(correlationId);
    if (pending.timer) clearTimeout(pending.timer);

    const durationMs = Date.now() - pending.startTs;

    if (envelope.kind === 'res') {
      this.metrics?.counter('peer.request.count', { topic: pending.topic, outcome: 'ok' }).inc();
      this.metrics?.histogram('peer.request.duration_ms', { topic: pending.topic }).observe(durationMs);
      pending.resolve(envelope.payload);
      this.emit('peer-request-completed', {
        peerId: pending.peerId,
        topic: pending.topic,
        envelopeId: envelope.id,
      });
    } else {
      this.metrics?.counter('peer.request.count', { topic: pending.topic, outcome: 'error' }).inc();
      this.metrics?.histogram('peer.request.duration_ms', { topic: pending.topic }).observe(durationMs);
      const code = envelope.errorCode ?? 'peer-handler-error';
      const message = envelope.errorMessage ?? 'Remote handler failed';
      pending.reject(new PeerHandlerError(code, message, envelope.topic));
    }
  }

  /**
   * A peer departed (DEAD or LEAVING) — reject all pending requests
   * targeting it with `PeerDisconnectedError`.
   */
  private _onPeerDeparted(peerId: string): void {
    let count = 0;
    for (const [id, pending] of this.pendingRequests) {
      if (pending.peerId === peerId) {
        if (pending.timer) clearTimeout(pending.timer);
        this.metrics?.counter('peer.request.count', { topic: pending.topic, outcome: 'disconnected' }).inc();
        pending.reject(new PeerDisconnectedError(peerId));
        this.pendingRequests.delete(id);
        count++;
      }
    }
    if (count > 0) {
      this.emit('peer-disconnected-flush', { peerId, pendingCount: count });
    }
    this.outboundQueues.delete(peerId);
  }

  private _newId(): string {
    return randomUUID();
  }

  private _fifoKey(peerId: string, topic: string): string {
    return `${peerId}\0${topic}`;
  }
}

/** Internal pending-request bookkeeping. */
interface PendingRequest {
  peerId: string;
  topic: string;
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer?: NodeJS.Timeout;
  /** Timestamp at creation for request-duration histogram. */
  startTs: number;
}

import { EventEmitter } from 'events';
import { NodeId, Message } from '../types';
import { isWireVersionSupported, LIBRARY_WIRE_VERSION } from '../common/wireFormat';
import type { MetricsRegistry } from '../monitoring/metrics/MetricsRegistry';

/**
 * Base transport class for network communication
 */
export abstract class Transport extends EventEmitter {
  constructor() {
    super();
  }

  abstract start(): Promise<void>;
  abstract stop(): Promise<void>;
  abstract send(message: Message, target: NodeId): Promise<void>;

  /**
   * Register a callback to handle incoming messages
   */
  abstract onMessage(callback: (message: Message) => void): void;

  /**
   * Framing-layer wire-format-version gate. Adapters call this from their
   * inbound message dispatch path to drop envelopes that carry an
   * unsupported `Message.v`. Returns `true` when the message is acceptable
   * (or carries no `v` — RFC §6.2 backwards compat treats missing as v=1).
   *
   * Adapters that wish to record the drop on their own metrics registry
   * can pass it in. The default behaviour logs via `defaultLogger.error`
   * and increments `wire_format.unsupported_version.count{shape: 'Message'}`
   * when a registry is supplied.
   *
   * See `docs/specs/v0.4-wire-format-versioning.md` §7.
   */
  protected static acceptWireVersion(
    message: Message | null | undefined,
    metrics?: MetricsRegistry | null,
  ): boolean {
    return isWireVersionSupported('Message', message, metrics);
  }

  /**
   * Sender-side helper: stamps `v: LIBRARY_WIRE_VERSION` on an outbound
   * `Message` envelope when the caller did not already set one. Returns
   * the (possibly cloned) message. Adapters call this from `send()` so
   * every message put on the wire carries the version field. See RFC §6.3.
   *
   * `LIBRARY_WIRE_VERSION` was bumped from 1 to 2 in v0.9.0-rc (F2b) when
   * Raft RPCs gained an optional `groupId?: string` field for multi-Raft
   * demultiplexing — additive, so v=1 peers remain compatible.
   */
  protected static stampWireVersion(message: Message): Message {
    if (message.v !== undefined) return message;
    return { ...message, v: LIBRARY_WIRE_VERSION };
  }

  /**
   * Remove a message listener
   */
  abstract removeMessageListener(callback: (message: Message) => void): void;

  /**
   * Get currently connected nodes
   */
  abstract getConnectedNodes(): NodeId[];

  /**
   * Get local node information
   */
  abstract getLocalNodeInfo(): NodeId;

  /**
   * Whether this transport can report per-peer outbound buffer depth.
   * When true, PeerMessaging consults getOutboundBufferSize() alongside
   * its in-memory queue for backpressure decisions. Default: false.
   */
  supportsPeerBackpressure(): boolean {
    return false;
  }

  /**
   * Bytes currently buffered for `target` in the transport layer.
   * Returns undefined when unknown or unsupported. Default: undefined.
   */
  getOutboundBufferSize(_target: NodeId): number | undefined {
    return undefined;
  }
}

/**
 * PeerMessageDispatcher — typed handler registry over PeerMessaging.
 *
 * PeerMessaging provides the transport envelope (send/receive between peers
 * by topic). This dispatcher adds a single-point registration API so
 * consumers don't scatter `onPeerMessage` / `onPeerRequest` calls across
 * their codebase. Instead, register all handlers in one place and call
 * `start()` to wire them all at once.
 *
 * Usage:
 *   const dispatcher = new PeerMessageDispatcher({ peerMessaging });
 *   dispatcher.handle('MUTATION_REQUEST', async (payload, from) => { ... });
 *   dispatcher.handleRequest('DIGEST_REQUEST', async (payload, from) => response);
 *   dispatcher.start();
 *
 * Calling `stop()` unsubscribes all handlers cleanly.
 */

import type { PeerMessaging } from './PeerMessaging';
import type { Unsubscribe } from './types';

export type MessageHandler<T = unknown> = (
  payload: T,
  from: string,
  topic: string,
) => void | Promise<void>;

export type RequestHandler<TReq = unknown, TRes = unknown> = (
  payload: TReq,
  from: string,
  topic: string,
) => TRes | Promise<TRes>;

export interface PeerMessageDispatcherOptions {
  peerMessaging: PeerMessaging;
}

export class PeerMessageDispatcher {
  private readonly peer: PeerMessaging;
  private readonly messageHandlers = new Map<string, MessageHandler>();
  private readonly requestHandlers = new Map<string, RequestHandler>();
  private subscriptions: Unsubscribe[] = [];
  private started = false;

  constructor(opts: PeerMessageDispatcherOptions) {
    this.peer = opts.peerMessaging;
  }

  /**
   * Register a fire-and-forget message handler for the given topic.
   * Only one handler per topic — last registration wins.
   */
  handle<T = unknown>(topic: string, handler: MessageHandler<T>): this {
    this.messageHandlers.set(topic, handler as MessageHandler);
    return this;
  }

  /**
   * Register a request/response handler for the given topic.
   * The handler's return value is sent back to the requester.
   * Only one handler per topic — last registration wins.
   */
  handleRequest<TReq = unknown, TRes = unknown>(
    topic: string,
    handler: RequestHandler<TReq, TRes>,
  ): this {
    this.requestHandlers.set(topic, handler as RequestHandler);
    return this;
  }

  /** Remove a previously registered handler (message or request). */
  removeHandler(topic: string): boolean {
    return this.messageHandlers.delete(topic) || this.requestHandlers.delete(topic);
  }

  /** Returns all registered topic names (messages + requests). */
  getRegisteredTopics(): string[] {
    return [
      ...this.messageHandlers.keys(),
      ...this.requestHandlers.keys(),
    ];
  }

  /**
   * Start listening. Subscribes to PeerMessaging for all registered topics.
   * Call after all handlers are registered. Idempotent.
   */
  start(): void {
    if (this.started) return;
    this.started = true;

    for (const [topic, handler] of this.messageHandlers) {
      const unsub = this.peer.onPeerMessage(topic, (ctx) => {
        handler(ctx.payload, ctx.from, ctx.topic);
      });
      this.subscriptions.push(unsub);
    }

    for (const [topic, handler] of this.requestHandlers) {
      const unsub = this.peer.onPeerRequest(topic, async (ctx) => {
        return handler(ctx.payload, ctx.from, ctx.topic);
      });
      this.subscriptions.push(unsub);
    }
  }

  /** Stop listening and unsubscribe from all topics. */
  stop(): void {
    if (!this.started) return;
    this.started = false;
    for (const unsub of this.subscriptions) {
      unsub();
    }
    this.subscriptions = [];
  }
}

// IVS Chat-compatible hub. Per-channel fan-out to local WebSocket
// subscribers; cross-pod fan-out via Redis pub/sub when the channel has
// at least one local subscriber. Recent-message history persists to
// `chat:<arn>:messages` (Redis list, capped at HISTORY_CAP).

const crypto = require('crypto');
const log = require('../log').child({ subsystem: 'chat-hub' });
const {
  ChatLimitError,
  ChatSendLimiter,
  VERDICT_SLOW_MODE,
  errorFrame,
  readChatLimits,
  validateDeleteInput,
  validateSendInput,
} = require('./chatLimits');
const {
  MessageReviewer,
  REVIEW_DENY,
  parseStoredConfig,
  readReviewLimits,
  reviewHandlerKey,
} = require('./messageReview');
const { ModerationLog, normalizeActor } = require('./moderationLog');
const { closeChatSocket } = require('./wsClose');

const { incChatLimitViolation } = require('../observability/metrics');

const HISTORY_CAP = 100;
const BUS_NAMESPACE = 'chat-bus:'; // bus channel = `chat-bus:<arn>`
const BUS_DEDUP_TTL_MS = 60_000;

// Field added to every frame this pod publishes on the chat bus. Each
// publish gets a fresh nonce, so the dedup that drops our own echo cannot
// swallow a different frame that happens to share an `Id` (a
// MESSAGE_DELETED reuses the deleted message's Id). Stripped before the
// frame is broadcast to clients.
const BUS_NONCE_FIELD = '_busNonce';

// WebSocket close codes sent to chat clients.
const CLOSE_DISCONNECTED_BY_ADMIN = 4001;
const CLOSE_BANNED = 4003;
// Closed because the same user opened more sockets on this channel than
// CHAT_MAX_CONNECTIONS_PER_USER allows; the newest socket stays open.
// Clients should not auto-reconnect on this code.
const CLOSE_TOO_MANY_CONNECTIONS = 4029;

// Token capabilities that make a user a moderator: exempt from slow mode,
// and allowed to pin messages over HTTP with their chat token.
const MODERATOR_CAPABILITIES = ['DELETE_MESSAGE', 'DISCONNECT_USER'];

// A sender's messages are delivered in the order they passed the send
// limits (the review handler call is async). This many may wait behind one
// another per (channel, sender) on a pod; more is refused with 429.
const MAX_QUEUED_PER_SENDER = 32;

// IVS's generic EVENT frame (the SendEvent shape) carries pin changes.
const EVENT_PINNED = 'chat:pinned';
const EVENT_UNPINNED = 'chat:unpinned';

function busChannelFor(arn) {
  return BUS_NAMESPACE + arn;
}

function pinKey(arn) {
  return `chat:{${arn}}:pin`;
}

function stringifyAttr(v) {
  try { return JSON.stringify(v === undefined ? {} : v); } catch (_) { return '{}'; }
}

/** The EVENT frame announcing `pin` ({ EventId, PinTime, Message }). */
function pinnedEventFrame(pin) {
  const m = pin.Message || {};
  const sender = m.Sender || {};
  return {
    Type: 'EVENT',
    Id: pin.EventId,
    EventName: EVENT_PINNED,
    // IVS event attributes are a string-to-string map, so the message's own
    // attribute objects travel as JSON strings.
    Attributes: {
      MessageId: String(m.Id || ''),
      Content: typeof m.Content === 'string' ? m.Content : '',
      SenderUserId: String(sender.UserId || ''),
      SenderAttributes: stringifyAttr(sender.Attributes),
      MessageAttributes: stringifyAttr(m.Attributes),
      MessageSendTime: String(m.SendTime || ''),
      PinTime: String(pin.PinTime || ''),
    },
    SendTime: pin.PinTime,
  };
}

class ChatHub {
  /**
   * @param {object} [opts]
   * @param {object} [opts.redisMesh]
   * @param {object} [opts.limits]   readChatLimits() shape
   * @param {object} [opts.review]   MessageReviewer options (lookup,
   *   allowedHosts, getSecret, httpPost, targetCacheMs, reviewLimits) — tests
   * @param {number} [opts.moderationLogMax]
   */
  constructor({ redisMesh, limits, review, moderationLogMax } = {}) {
    this.redisMesh = redisMesh;
    this.limits = limits || readChatLimits();
    this.sendLimiter = new ChatSendLimiter({ getRedis: () => this.redisMesh, limits: this.limits });
    const reviewOpts = review || {};
    this.reviewer = new MessageReviewer({
      ...reviewOpts,
      reviewLimits: reviewOpts.reviewLimits || readReviewLimits(),
      chatLimits: this.limits,
    });
    this.moderationLog = new ModerationLog({ getRedis: () => this.redisMesh, maxEntries: moderationLogMax });
    this.channels = new Map(); // arn -> Set<{ws, userInfo}>
    this._busSubscriber = null;
    this._busSubArns = new Set();           // arns we've SUBSCRIBE'd on the bus
    this._recentBusNonces = new Map();      // nonce -> expiresAtMs (own-echo dedup)
    this._recentBusGcAt = 0;
    this._localReviewConfig = new Map();    // arn -> config (no-Redis mode, and last-known copy)
    this._senderQueues = new Map();         // `${arn}\0${userId}` -> { tail, depth }
  }

  _arnKey(arn) {
    return `chat:${arn}:messages`;
  }

  /** The connected mesh, or null. */
  _connectedMesh() {
    const m = this.redisMesh;
    return m && m.connected && m.client ? m : null;
  }

  /**
   * The mesh for a configuration write: null when the process has no Redis
   * at all (single pod: keep it in memory); throws 503 when a mesh exists
   * but is disconnected, because a per-pod setting would apply to some
   * users only.
   */
  _meshForWrite(what) {
    const m = this.redisMesh;
    if (!m) return null;
    if (!m.connected || !m.client) {
      throw new ChatLimitError(`chat store unavailable; ${what} not changed`, { errorCode: 503, violation: 'invalid_field' });
    }
    return m;
  }

  _set(arn) {
    let s = this.channels.get(arn);
    if (!s) {
      s = new Set();
      this.channels.set(arn, s);
    }
    return s;
  }

  async subscribe(arn, ws, userInfo) {
    const userId = (userInfo && userInfo.userId) || null;
    // Check if user is banned before allowing subscription (hub#799)
    if (userId && this.redisMesh && this.redisMesh.connected) {
      const { isUserBanned } = require('../api/channels/chatBans');
      const banned = await isUserBanned(this.redisMesh.client, arn, userId);
      if (banned) {
        const err = new Error('User is banned from this channel');
        err.code = 'USER_BANNED';
        throw err;
      }
    }
    // Connection cap: the oldest socket goes, the new one stays. With no
    // server-side heartbeat a dropped network leaves half-open sockets that
    // linger until TCP gives up; refusing the newest would lock a user out
    // of their own reconnect for that long. Counted per pod: the cap guards
    // this pod's memory and file descriptors, and message allowance is
    // bounded cluster-wide by the send limiter, not by socket count.
    if (userId) this._evictOldestUserSockets(arn, userId, this.limits.maxConnectionsPerUser - 1);
    const entry = { ws, userInfo: userInfo || {} };
    this._set(arn).add(entry);
    ws._chatEntry = entry;
    ws._chatArn = arn;
    // Fire-and-forget: lazily SUBSCRIBE on the Redis bus for this arn so
    // peer pods' messages arrive here. Errors are logged once per arn.
    this._ensureBusSubscription(arn).catch((e) => {
      if (!this._busSubscribeWarned) {
        log.warn({ err: e && e.message }, 'bus subscribe failed');
        this._busSubscribeWarned = true;
      }
    });
    return entry;
  }

  unsubscribe(arn, ws) {
    const s = this.channels.get(arn);
    if (!s) return;
    if (ws._chatEntry) s.delete(ws._chatEntry);
    if (s.size === 0) this.channels.delete(arn);
  }

  _broadcast(arn, payload) {
    const s = this.channels.get(arn);
    if (!s) return 0;
    const data = JSON.stringify(payload);
    let sent = 0;
    for (const { ws } of s) {
      if (ws.readyState === 1) {
        try { ws.send(data); sent++; } catch (_) {}
      }
    }
    return sent;
  }

  /** Garbage-collect dedup nonces older than 60s. Called opportunistically. */
  _gcRecentBus(now) {
    if (now - this._recentBusGcAt < 30_000) return;
    this._recentBusGcAt = now;
    for (const [nonce, exp] of this._recentBusNonces) {
      if (exp <= now) this._recentBusNonces.delete(nonce);
    }
  }

  /**
   * Close every local socket `userId` holds on `arn` and drop its
   * subscription. Returns the number of sockets closed.
   */
  _closeUserSockets(arn, userId, code, reason) {
    const s = this.channels.get(arn);
    if (!s || !userId) return 0;
    let closed = 0;
    for (const entry of Array.from(s)) {
      if (entry.userInfo && entry.userInfo.userId === userId) {
        // `reason` can be a moderator's (cross-pod USER_DISCONNECTED), longer
        // than a close frame holds; closeChatSocket truncates it and
        // terminates the socket if the close still fails.
        closeChatSocket(entry.ws, code, reason);
        s.delete(entry);
        closed++;
      }
    }
    if (s.size === 0) this.channels.delete(arn);
    return closed;
  }

  /**
   * Close `userId`'s oldest local sockets on `arn` until at most `keep`
   * remain. Each closed socket gets an ERROR frame first, then close code
   * 4029. Returns the number closed.
   */
  _evictOldestUserSockets(arn, userId, keep) {
    if (!Number.isFinite(keep)) return 0;
    const s = this.channels.get(arn);
    if (!s) return 0;
    const mine = [];
    for (const entry of s) {
      if (entry.userInfo && entry.userInfo.userId === userId) mine.push(entry);
    }
    const excess = mine.length - Math.max(0, keep);
    if (excess <= 0) return 0;
    const frame = JSON.stringify(errorFrame({
      errorCode: 429,
      errorMessage: `connection limit of ${this.limits.maxConnectionsPerUser} per user reached; closed in favour of a newer connection`,
    }));
    for (const entry of mine.slice(0, excess)) {
      try { if (entry.ws.readyState === 1) entry.ws.send(frame); } catch (_) {}
      closeChatSocket(entry.ws, CLOSE_TOO_MANY_CONNECTIONS, 'too many connections');
      s.delete(entry);
    }
    log.debug({ arn, userId, closed: excess, violation: 'connections' }, 'chat connection cap: closed oldest sockets');
    incChatLimitViolation('connections', excess);
    return excess;
  }

  /**
   * Disconnect a banned user's local sockets with close code 4003. Sends
   * nothing to the rest of the channel — the ban (and its reason) is
   * moderator-only. Called by the ban API on the pod that handled the
   * request and by every pod on the bus `user.banned` frame.
   */
  kickBannedUser(arn, userId) {
    return this._closeUserSockets(arn, userId, CLOSE_BANNED, 'banned');
  }

  /**
   * Lazily SUBSCRIBE on the Redis bus for `arn`. Idempotent. Falls through
   * cleanly when redisMesh is missing or not yet connected (single-pod /
   * tests).
   */
  async _ensureBusSubscription(arn) {
    if (!this.redisMesh || !this.redisMesh.connected) return;
    if (typeof this.redisMesh.duplicateForPubSub !== 'function') return;
    if (this._busSubArns.has(arn)) return;

    if (!this._busSubscriber) {
      const sub = this.redisMesh.duplicateForPubSub();
      // redis@5: duplicate() returns a new RedisClientType requiring connect.
      if (typeof sub.connect === 'function' && !sub.isOpen) {
        try { await sub.connect(); }
        catch (err) {
          throw new Error(`bus subscriber connect failed: ${err.message}`);
        }
      }
      this._busSubscriber = sub;
    }

    const channel = busChannelFor(arn);
    await this._busSubscriber.subscribe(channel, (raw) => this._onBusMessage(arn, raw));
    this._busSubArns.add(arn);
  }

  _onBusMessage(arn, raw) {
    let payload;
    try { payload = JSON.parse(raw); }
    catch (_) { return; }
    if (!payload || typeof payload !== 'object') return;

    // Internal moderation frames from src/api/channels/chatBans.js (lowercase
    // `type`). Never forwarded to clients: the ban frame carries the
    // moderator's reason.
    if (payload.type === 'user.banned') {
      if (typeof payload.userId === 'string') this.kickBannedUser(arn, payload.userId);
      return;
    }
    if (payload.type === 'user.unbanned') return;

    // Dedup: if WE published this frame, skip. The local broadcast already
    // fired. Keyed on the per-publish nonce, not the IVS `Id`.
    const now = Date.now();
    this._gcRecentBus(now);
    const nonce = payload[BUS_NONCE_FIELD];
    if (nonce !== undefined) {
      if (this._recentBusNonces.has(nonce)) return;
      delete payload[BUS_NONCE_FIELD];
    }

    this._broadcast(arn, payload);

    // For USER_DISCONNECTED, also close any local sockets for that user
    // (mirrors the locally-originated path).
    if (payload.Type === 'USER_DISCONNECTED' && payload.UserId) {
      this._closeUserSockets(arn, payload.UserId, CLOSE_DISCONNECTED_BY_ADMIN, payload.Reason || 'disconnected by admin');
    }
  }

  /**
   * Fan a payload out across the cluster. Tags the bus frame with a fresh
   * nonce and records it in the dedup window so the bus echo we'll see for
   * our own publish doesn't double-broadcast.
   */
  async _publishCluster(arn, payload) {
    if (!this.redisMesh || !this.redisMesh.connected) return;
    const nonce = crypto.randomBytes(12).toString('hex');
    this._recentBusNonces.set(nonce, Date.now() + BUS_DEDUP_TTL_MS);
    try {
      await this.redisMesh.client.publish(
        busChannelFor(arn),
        JSON.stringify({ ...payload, [BUS_NONCE_FIELD]: nonce })
      );
    } catch (e) {
      // Bus publish failed; local broadcast already happened. The other pods
      // miss the message — better than throwing into the WS path.
      log.warn({ arn, err: e && e.message }, 'bus publish failed');
    }
  }

  async _persist(arn, message) {
    if (!this.redisMesh || !this.redisMesh.connected) return;
    try {
      const key = this._arnKey(arn);
      await this.redisMesh.client.rPush(key, JSON.stringify(message));
      await this.redisMesh.client.lTrim(key, -HISTORY_CAP, -1);
    } catch (e) {
      log.warn({ arn, err: e.message }, 'persist failed');
    }
  }

  async getHistory(arn, limit = 50) {
    if (!this.redisMesh || !this.redisMesh.connected) return [];
    try {
      const key = this._arnKey(arn);
      const n = Math.max(1, Math.min(HISTORY_CAP, limit));
      const items = await this.redisMesh.client.lRange(key, -n, -1);
      return items.map(s => { try { return JSON.parse(s); } catch { return null; } }).filter(Boolean);
    } catch (e) {
      log.warn({ arn, err: e.message }, 'history failed');
      return [];
    }
  }

  /**
   * Throw a ChatLimitError when `userId` may not send on `arn` now (token
   * bucket or slow mode). Moderators are exempt from slow mode only.
   */
  async _enforceSendLimits(arn, userId, userInfo) {
    const caps = (userInfo && Array.isArray(userInfo.capabilities)) ? userInfo.capabilities : [];
    const exemptSlowMode = MODERATOR_CAPABILITIES.some((c) => caps.includes(c));
    const r = await this.sendLimiter.check({ arn, userId, exemptSlowMode });
    if (r.allowed) return;
    if (r.verdict === VERDICT_SLOW_MODE) {
      throw new ChatLimitError('slow mode is on; wait before sending again', {
        errorCode: 429, violation: 'slow_mode', retryAfterMs: r.retryAfterMs,
      });
    }
    throw new ChatLimitError('message rate limit exceeded', {
      errorCode: 429, violation: 'rate', retryAfterMs: r.retryAfterMs,
    });
  }

  /**
   * Set (seconds > 0) or clear (0) slow mode on `arn`: the minimum interval
   * between two messages from the same non-moderator user. Persisted in
   * Redis so every pod enforces it from the next send.
   * Resolves { arn, intervalSeconds, persisted }.
   */
  async setSlowMode(arn, intervalSeconds, { actor } = {}) {
    const r = await this.sendLimiter.setSlowMode(arn, intervalSeconds);
    await this.recordModerationAction(arn, {
      action: intervalSeconds === 0 ? 'CLEAR_SLOW_MODE' : 'SET_SLOW_MODE',
      actor,
      details: { intervalSeconds },
    });
    return r;
  }

  async clearSlowMode(arn, { actor } = {}) {
    const r = await this.sendLimiter.setSlowMode(arn, 0);
    await this.recordModerationAction(arn, { action: 'CLEAR_SLOW_MODE', actor });
    return r;
  }

  /** Slow-mode interval for `arn` in seconds; 0 when off. */
  getSlowMode(arn) {
    return this.sendLimiter.getSlowMode(arn);
  }

  async sendMessage({ arn, userInfo, content, attributes, requestId }) {
    if (!arn) throw new Error('arn required');
    validateSendInput({ content, attributes, requestId }, this.limits);
    const userId = (userInfo && userInfo.userId) || null;
    // Check if user is banned before allowing message send (hub#799)
    if (userId && this.redisMesh && this.redisMesh.connected) {
      const { isUserBanned } = require('../api/channels/chatBans');
      const banned = await isUserBanned(this.redisMesh.client, arn, userId);
      if (banned) {
        const err = new Error('User is banned from this channel');
        err.code = 'USER_BANNED';
        throw err;
      }
    }
    // Server-originated messages (no user) are not rate limited. Limits are
    // decided before the review handler is consulted, so a slow handler
    // cannot be used to send more than the limits allow.
    if (userId) await this._enforceSendLimits(arn, userId, userInfo);
    const id = crypto.randomBytes(12).toString('hex');
    const sender = {
      UserId: userId || 'server',
      Attributes: (userInfo && userInfo.attributes) || {}
    };
    // Review, persist and broadcast one message at a time per sender, so a
    // sender's messages arrive in the order they were accepted even when the
    // review handler answers them out of order.
    return this._runInSenderOrder(arn, sender.UserId, () => this._reviewAndDeliver(arn, {
      id, sender, content, attributes, requestId,
    }));
  }

  _runInSenderOrder(arn, senderId, task) {
    const key = `${arn}\u0000${senderId}`;
    let q = this._senderQueues.get(key);
    if (!q) {
      q = { tail: Promise.resolve(), depth: 0 };
      this._senderQueues.set(key, q);
    }
    if (q.depth >= MAX_QUEUED_PER_SENDER) {
      return Promise.reject(new ChatLimitError('too many messages awaiting delivery', { errorCode: 429, violation: 'rate' }));
    }
    q.depth += 1;
    const run = q.tail.then(task);
    q.tail = run.catch(() => {}).then(() => {
      q.depth -= 1;
      if (q.depth === 0 && this._senderQueues.get(key) === q) this._senderQueues.delete(key);
    });
    return run;
  }

  async _reviewAndDeliver(arn, { id, sender, content, attributes, requestId }) {
    let deliverContent = content;
    let deliverAttributes = attributes || {};
    const review = await this.getReviewHandler(arn);
    if (review) {
      const verdict = await this.reviewer.review(arn, review, {
        messageId: id, content, attributes: deliverAttributes, sender,
      });
      if (verdict.result === REVIEW_DENY) {
        // Nothing is persisted or delivered; only the sender is told.
        log.debug({ arn, userId: sender.UserId, source: verdict.source, reason: verdict.reason }, 'message denied by review');
        throw new ChatLimitError('message rejected by review handler', { errorCode: 406, violation: 'review_denied' });
      }
      deliverContent = verdict.content;
      deliverAttributes = verdict.attributes || {};
    }
    const message = {
      Type: 'MESSAGE',
      Id: id,
      RequestId: requestId,
      Sender: sender,
      Content: deliverContent,
      Attributes: deliverAttributes,
      SendTime: new Date().toISOString()
    };
    await this._persist(arn, message);
    const sent = this._broadcast(arn, message);
    // Cross-pod fan-out (no-op when single-pod / no redis).
    this._publishCluster(arn, message).catch(() => {});
    return { id, sent, message };
  }

  /**
   * Remove the stored copy of `messageId` from the history list so late
   * joiners are not replayed a deleted message. Best-effort, like _persist.
   */
  async _unpersist(arn, messageId) {
    if (!messageId || !this.redisMesh || !this.redisMesh.connected) return;
    try {
      const key = this._arnKey(arn);
      const items = await this.redisMesh.client.lRange(key, 0, -1);
      for (const raw of items) {
        let m;
        try { m = JSON.parse(raw); } catch { continue; }
        if (m && m.Id === messageId) {
          // LREM matches the exact stored string, so pass it back verbatim.
          await this.redisMesh.client.lRem(key, 0, raw);
        }
      }
    } catch (e) {
      log.warn({ arn, err: e.message }, 'history delete failed');
    }
  }

  /**
   * Delete a message for everyone (WS DELETE_MESSAGE and HTTP DeleteMessage).
   * `actor` ({ userId, credential }) is written to the moderation log.
   * Deleting the pinned message unpins it.
   */
  async deleteMessage({ arn, messageId, reason, actor }) {
    await this._unpersist(arn, messageId);
    const payload = {
      Type: 'MESSAGE_DELETED',
      Id: messageId,
      Reason: reason || '',
      DeleteTime: new Date().toISOString()
    };
    const sent = this._broadcast(arn, payload);
    this._publishCluster(arn, payload).catch(() => {});
    await this.recordModerationAction(arn, {
      action: 'DELETE_MESSAGE', actor, target: { messageId }, reason,
    });
    try {
      const pin = await this.getPinnedMessage(arn);
      if (pin && pin.Message && pin.Message.Id === messageId) {
        await this.unpinMessage(arn, { actor, reason: 'MESSAGE_DELETED' });
      }
    } catch (e) {
      log.warn({ arn, err: e && e.message }, 'unpin of deleted message failed');
    }
    return sent;
  }

  /**
   * Disconnect a user for everyone (WS DISCONNECT_USER and HTTP
   * DisconnectUser). Like IVS, any holder of DISCONNECT_USER may disconnect
   * any user, including another moderator.
   */
  async disconnectUser({ arn, userId, reason, actor }) {
    const payload = {
      Type: 'USER_DISCONNECTED',
      UserId: userId,
      Reason: reason || '',
      DisconnectTime: new Date().toISOString()
    };
    const sent = this._broadcast(arn, payload);
    this._closeUserSockets(arn, userId, CLOSE_DISCONNECTED_BY_ADMIN, 'disconnected by admin');
    this._publishCluster(arn, payload).catch(() => {});
    await this.recordModerationAction(arn, {
      action: 'DISCONNECT_USER', actor, target: { userId }, reason,
    });
    return sent;
  }

  // ── Moderation log ──────────────────────────────────────────────────

  /**
   * Append a moderation action to the channel's audit trail. Never
   * rejects; resolves the stored entry or null. Entry:
   *   { action, actor: { userId, credential }, target: { messageId?, userId? },
   *     reason?, details? }
   */
  recordModerationAction(arn, entry) {
    return this.moderationLog.record(arn, entry || {}).catch(() => null);
  }

  /** One page of the moderation log, newest first: { entries, nextToken? }. */
  listModerationLog(arn, { maxResults, nextToken } = {}) {
    return this.moderationLog.list(arn, { maxResults, nextToken });
  }

  // ── Message review handler ──────────────────────────────────────────

  /**
   * Configure the review handler for `arn`: { uri, fallbackResult, timeoutMs }.
   * The uri is checked against internal addresses now and again before
   * every call. Persisted in Redis so every pod enforces it.
   * Resolves the stored config; throws ChatLimitError (400 / 503).
   */
  async setReviewHandler(arn, input, { actor } = {}) {
    if (!arn || typeof arn !== 'string') throw new ChatLimitError('arn required', { violation: 'invalid_field' });
    const config = await this.reviewer.validateConfig(input);
    const mesh = this._meshForWrite('review handler');
    if (mesh) await mesh.client.set(reviewHandlerKey(arn), JSON.stringify(config));
    this._localReviewConfig.set(arn, config);
    this.reviewer.reset(arn);
    await this.recordModerationAction(arn, { action: 'SET_REVIEW_HANDLER', actor, details: config });
    return config;
  }

  /** Remove the review handler for `arn`. Resolves true when one was set. */
  async clearReviewHandler(arn, { actor } = {}) {
    if (!arn || typeof arn !== 'string') throw new ChatLimitError('arn required', { violation: 'invalid_field' });
    const mesh = this._meshForWrite('review handler');
    let existed = this._localReviewConfig.has(arn);
    if (mesh) existed = Number(await mesh.client.del(reviewHandlerKey(arn))) > 0;
    this._localReviewConfig.delete(arn);
    this.reviewer.reset(arn);
    if (existed) await this.recordModerationAction(arn, { action: 'CLEAR_REVIEW_HANDLER', actor });
    return existed;
  }

  /**
   * The review handler for `arn`, or null. Read from Redis on every call so
   * a change on one pod applies on all of them from the next message; when
   * the read fails this pod's last-known copy is used.
   */
  async getReviewHandler(arn) {
    const mesh = this._connectedMesh();
    if (mesh) {
      try {
        const config = parseStoredConfig(await mesh.client.get(reviewHandlerKey(arn)));
        if (config) this._localReviewConfig.set(arn, config);
        else this._localReviewConfig.delete(arn);
        return config;
      } catch (e) {
        log.warn({ arn, err: e && e.message }, "review handler read failed; using this pod's copy");
      }
    }
    return this._localReviewConfig.get(arn) || null;
  }

  // ── Pinned message ──────────────────────────────────────────────────

  /**
   * Pin `messageId`, which must be in the channel's history. One pin per
   * channel: a new pin replaces the old one. The pinned message is copied
   * into the pin so it outlives history rollover. Every connected client
   * gets an EVENT `chat:pinned` frame. Resolves the stored pin
   * { EventId, PinTime, PinnedBy, Message }; throws ChatLimitError
   * (400 bad id, 404 not in history, 503 store unavailable).
   */
  async pinMessage(arn, messageId, { actor } = {}) {
    validateDeleteInput({ messageId }, this.limits);
    const mesh = this._meshForWrite('pin');
    if (!mesh) {
      throw new ChatLimitError('pinning needs the chat history store (Redis), which is not configured', { errorCode: 503, violation: 'invalid_field' });
    }
    const history = await this.getHistory(arn, HISTORY_CAP);
    const message = history.find((m) => m && m.Type === 'MESSAGE' && m.Id === messageId);
    if (!message) throw new ChatLimitError('message not found in chat history', { errorCode: 404, violation: 'invalid_field' });
    const previous = await this.getPinnedMessage(arn).catch(() => null);
    const pin = {
      EventId: crypto.randomBytes(12).toString('hex'),
      PinTime: new Date().toISOString(),
      PinnedBy: normalizeActor(actor),
      Message: message,
    };
    await mesh.client.set(pinKey(arn), JSON.stringify(pin));
    const frame = pinnedEventFrame(pin);
    this._broadcast(arn, frame);
    this._publishCluster(arn, frame).catch(() => {});
    const details = previous && previous.Message && previous.Message.Id !== messageId
      ? { replacedMessageId: previous.Message.Id } : undefined;
    await this.recordModerationAction(arn, { action: 'PIN_MESSAGE', actor, target: { messageId, userId: message.Sender && message.Sender.UserId }, details });
    return pin;
  }

  /**
   * Remove the pin. `reason` is 'UNPINNED' (default) or 'MESSAGE_DELETED'.
   * Resolves the removed pin, or null when nothing was pinned.
   */
  async unpinMessage(arn, { actor, reason = 'UNPINNED' } = {}) {
    const mesh = this._meshForWrite('pin');
    if (!mesh) return null;
    const pin = await this.getPinnedMessage(arn);
    if (!pin) return null;
    await mesh.client.del(pinKey(arn));
    const messageId = pin.Message && pin.Message.Id ? String(pin.Message.Id) : '';
    const frame = {
      Type: 'EVENT',
      Id: crypto.randomBytes(12).toString('hex'),
      EventName: EVENT_UNPINNED,
      Attributes: { MessageId: messageId, Reason: reason },
      SendTime: new Date().toISOString(),
    };
    this._broadcast(arn, frame);
    this._publishCluster(arn, frame).catch(() => {});
    await this.recordModerationAction(arn, {
      action: 'UNPIN_MESSAGE', actor, target: { messageId },
      reason: reason === 'MESSAGE_DELETED' ? 'message deleted' : undefined,
    });
    return pin;
  }

  /** The current pin ({ EventId, PinTime, PinnedBy, Message }) or null. */
  async getPinnedMessage(arn) {
    const mesh = this._connectedMesh();
    if (!mesh) {
      if (this.redisMesh) throw new ChatLimitError('chat store unavailable', { errorCode: 503, violation: 'invalid_field' });
      return null;
    }
    const raw = await mesh.client.get(pinKey(arn));
    if (raw === null || raw === undefined) return null;
    try {
      const pin = JSON.parse(raw);
      return pin && pin.Message ? pin : null;
    } catch (_) {
      return null;
    }
  }

  /** The EVENT frame a newly connected client gets for the current pin, or null. */
  async getPinnedEventFrame(arn) {
    const pin = await this.getPinnedMessage(arn);
    return pin ? pinnedEventFrame(pin) : null;
  }

  /**
   * Delete everything chat stores for a deleted channel: the message
   * history, the slow-mode setting (Redis and this pod's copy), the ban
   * list, the review-handler configuration, the pin and the moderation
   * log. Per-user send-rate state expires on its own. Local sockets are
   * left to the channel teardown. Throws when the chat store is configured
   * but unreachable, so the caller can log that the keys were left behind.
   */
  async purgeChannel(arn) {
    if (!arn || typeof arn !== 'string') throw new Error('arn required');
    this._localReviewConfig.delete(arn);
    this.reviewer.reset(arn);
    this.moderationLog.clearLocal(arn);
    const mesh = this.redisMesh;
    if (mesh && mesh.connected && mesh.client) {
      const client = mesh.client;
      const keys = [
        this._arnKey(arn), `chatbans:${arn}`, `chatbans:${arn}:timed`,
        reviewHandlerKey(arn), pinKey(arn), ...this.moderationLog.keys(arn),
      ];
      const banned = await client.sMembers(`chatbans:${arn}`);
      for (const userId of banned || []) keys.push(`chatban:${arn}:${userId}`);
      await client.del(keys);
    }
    // Clears the slow-mode key in Redis and this pod's in-memory copy; throws
    // (503) when a mesh exists but is disconnected.
    await this.sendLimiter.setSlowMode(arn, 0);
  }

  closeAll() {
    for (const [, s] of this.channels) {
      for (const { ws } of s) {
        try { ws.close(); } catch (_) {}
      }
    }
    this.channels.clear();
    if (this._busSubscriber) {
      try { this._busSubscriber.quit(); } catch (_) {}
      this._busSubscriber = null;
      this._busSubArns.clear();
    }
  }
}

module.exports = ChatHub;
// @private — BUS_NAMESPACE is an internal prefix; use busChannelFor() for the
// public channel name. Removing the raw export avoids callers hardcoding the
// prefix instead of going through the helper.
module.exports.busChannelFor = busChannelFor;
module.exports.CLOSE_BANNED = CLOSE_BANNED;
module.exports.CLOSE_TOO_MANY_CONNECTIONS = CLOSE_TOO_MANY_CONNECTIONS;
module.exports.CLOSE_DISCONNECTED_BY_ADMIN = CLOSE_DISCONNECTED_BY_ADMIN;
module.exports.MODERATOR_CAPABILITIES = MODERATOR_CAPABILITIES;
module.exports.MAX_QUEUED_PER_SENDER = MAX_QUEUED_PER_SENDER;
module.exports.EVENT_PINNED = EVENT_PINNED;
module.exports.EVENT_UNPINNED = EVENT_UNPINNED;
module.exports.pinKey = pinKey;

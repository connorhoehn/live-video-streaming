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
  validateSendInput,
} = require('./chatLimits');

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

// Token capabilities that make a user a moderator: exempt from slow mode.
const MODERATOR_CAPABILITIES = ['DELETE_MESSAGE', 'DISCONNECT_USER'];

function busChannelFor(arn) {
  return BUS_NAMESPACE + arn;
}

class ChatHub {
  constructor({ redisMesh, limits } = {}) {
    this.redisMesh = redisMesh;
    this.limits = limits || readChatLimits();
    this.sendLimiter = new ChatSendLimiter({ getRedis: () => this.redisMesh, limits: this.limits });
    this.channels = new Map(); // arn -> Set<{ws, userInfo}>
    this._busSubscriber = null;
    this._busSubArns = new Set();           // arns we've SUBSCRIBE'd on the bus
    this._recentBusNonces = new Map();      // nonce -> expiresAtMs (own-echo dedup)
    this._recentBusGcAt = 0;
  }

  _arnKey(arn) {
    return `chat:${arn}:messages`;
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
        try { entry.ws.close(code, reason); } catch (_) {}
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
      try { entry.ws.close(CLOSE_TOO_MANY_CONNECTIONS, 'too many connections'); } catch (_) {}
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
  setSlowMode(arn, intervalSeconds) {
    return this.sendLimiter.setSlowMode(arn, intervalSeconds);
  }

  clearSlowMode(arn) {
    return this.sendLimiter.setSlowMode(arn, 0);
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
    // Server-originated messages (no user) are not rate limited.
    if (userId) await this._enforceSendLimits(arn, userId, userInfo);
    const id = crypto.randomBytes(12).toString('hex');
    const message = {
      Type: 'MESSAGE',
      Id: id,
      RequestId: requestId,
      Sender: {
        UserId: userId || 'server',
        Attributes: (userInfo && userInfo.attributes) || {}
      },
      Content: content,
      Attributes: attributes || {},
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

  async deleteMessage({ arn, messageId, reason }) {
    await this._unpersist(arn, messageId);
    const payload = {
      Type: 'MESSAGE_DELETED',
      Id: messageId,
      Reason: reason || '',
      DeleteTime: new Date().toISOString()
    };
    const sent = this._broadcast(arn, payload);
    this._publishCluster(arn, payload).catch(() => {});
    return sent;
  }

  async disconnectUser({ arn, userId, reason }) {
    const payload = {
      Type: 'USER_DISCONNECTED',
      UserId: userId,
      Reason: reason || '',
      DisconnectTime: new Date().toISOString()
    };
    const sent = this._broadcast(arn, payload);
    this._closeUserSockets(arn, userId, CLOSE_DISCONNECTED_BY_ADMIN, 'disconnected by admin');
    this._publishCluster(arn, payload).catch(() => {});
    return sent;
  }

  /**
   * Delete everything chat stores for a deleted channel: the message
   * history, the slow-mode setting (Redis and this pod's copy) and the ban
   * list. Per-user send-rate state expires on its own. Local sockets are
   * left to the channel teardown. Throws when the chat store is configured
   * but unreachable, so the caller can log that the keys were left behind.
   */
  async purgeChannel(arn) {
    if (!arn || typeof arn !== 'string') throw new Error('arn required');
    const mesh = this.redisMesh;
    if (mesh && mesh.connected && mesh.client) {
      const client = mesh.client;
      const keys = [this._arnKey(arn), `chatbans:${arn}`, `chatbans:${arn}:timed`];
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

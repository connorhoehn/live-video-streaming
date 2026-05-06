// IVS Chat-compatible hub. Per-channel fan-out to local WebSocket
// subscribers; cross-pod fan-out via Redis pub/sub when the channel has
// at least one local subscriber. Recent-message history persists to
// `chat:<arn>:messages` (Redis list, capped at HISTORY_CAP).

const crypto = require('crypto');
const log = require('../log').child({ subsystem: 'chat-hub' });

const HISTORY_CAP = 100;
const BUS_NAMESPACE = 'chat-bus:'; // bus channel = `chat-bus:<arn>`

function busChannelFor(arn) {
  return BUS_NAMESPACE + arn;
}

class ChatHub {
  constructor({ redisMesh } = {}) {
    this.redisMesh = redisMesh;
    this.channels = new Map(); // arn -> Set<{ws, userInfo}>
    this._busSubscriber = null;
    this._busSubArns = new Set();           // arns we've SUBSCRIBE'd on the bus
    this._recentBusIds = new Map();         // id -> expiresAtMs (dedup window)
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

  /** Garbage-collect dedup ids older than 60s. Called opportunistically. */
  _gcRecentBus(now) {
    if (now - this._recentBusGcAt < 30_000) return;
    this._recentBusGcAt = now;
    for (const [id, exp] of this._recentBusIds) {
      if (exp <= now) this._recentBusIds.delete(id);
    }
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

    // Dedup: if WE published this id, skip. The local broadcast already fired.
    const now = Date.now();
    this._gcRecentBus(now);
    if (payload.Id && this._recentBusIds.has(payload.Id)) return;

    this._broadcast(arn, payload);

    // For USER_DISCONNECTED, also close any local sockets for that user
    // (mirrors the locally-originated path).
    if (payload.Type === 'USER_DISCONNECTED' && payload.UserId) {
      const s = this.channels.get(arn);
      if (s) {
        for (const entry of Array.from(s)) {
          if (entry.userInfo && entry.userInfo.userId === payload.UserId) {
            try { entry.ws.close(4001, payload.Reason || 'disconnected by admin'); } catch (_) {}
            s.delete(entry);
          }
        }
        if (s.size === 0) this.channels.delete(arn);
      }
    }
  }

  /**
   * Fan a payload out across the cluster. Records the payload's id in the
   * dedup window so the bus echo we'll see for our own publish doesn't
   * double-broadcast.
   */
  async _publishCluster(arn, payload) {
    if (!this.redisMesh || !this.redisMesh.connected) return;
    const id = payload && payload.Id;
    if (id) this._recentBusIds.set(id, Date.now() + 60_000);
    try {
      await this.redisMesh.client.publish(busChannelFor(arn), JSON.stringify(payload));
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

  async sendMessage({ arn, userInfo, content, attributes, requestId }) {
    if (!arn || typeof content !== 'string') throw new Error('arn and content required');
    const userId = (userInfo && userInfo.userId) || null;
    // Text moderation pre-fanout
    const { moderate, BACKEND: MOD_BACKEND } = require('./textModerator');
    if (MOD_BACKEND !== 'none') {
      const redis = this.redisMesh && this.redisMesh.connected ? this.redisMesh.client : null;
      const modResult = await moderate(redis, { arn, userId, content, messageId: null, chatHub: this }).catch(() => ({ allow: true }));
      if (!modResult.allow) {
        const err = new Error('Message blocked by moderation');
        err.code = 'CONTENT_MODERATED';
        throw err;
      }
    }
    // Check if user is banned before allowing message send (hub#799)
    if (userId && this.redisMesh && this.redisMesh.connected) {
      const { isUserBanned } = require('../api/channels/chatBans');
      const banned = await isUserBanned(this.redisMesh.client, arn, userId);
      if (banned) {
        const err = new Error('User is banned from this channel');
        err.code = 'USER_BANNED';
        throw err;
      }
      // Session-owner block list: look up owner for this channel ARN
      const ownerKey = `chan:${arn}:owner`;
      const ownerId = await this.redisMesh.client.get(ownerKey).catch(() => null);
      if (ownerId && ownerId !== userId) {
        const { isBlocked } = require('../services/blockListService');
        const blocked = await isBlocked(this.redisMesh.client, ownerId, userId);
        if (blocked) {
          const err = new Error('User is blocked by the session owner');
          err.code = 'USER_BLOCKED';
          throw err;
        }
      }
    }
    // Resolve custom emoji tokens pre-broadcast
    const { resolveEmojis } = require('./emojiResolver');
    const resolvedContent = (this.redisMesh && this.redisMesh.connected)
      ? await resolveEmojis(this.redisMesh.client, arn, content).catch(() => content)
      : content;

    const id = crypto.randomBytes(12).toString('hex');
    const message = {
      Type: 'MESSAGE',
      Id: id,
      RequestId: requestId,
      Sender: {
        UserId: userId || 'server',
        Attributes: (userInfo && userInfo.attributes) || {}
      },
      Content: resolvedContent,
      Attributes: attributes || {},
      SendTime: new Date().toISOString()
    };
    await this._persist(arn, message);
    const sent = this._broadcast(arn, message);
    // Cross-pod fan-out (no-op when single-pod / no redis).
    this._publishCluster(arn, message).catch(() => {});
    return { id, sent, message };
  }

  async deleteMessage({ arn, messageId, reason }) {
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
    const s = this.channels.get(arn);
    if (s) {
      for (const entry of Array.from(s)) {
        if (entry.userInfo && entry.userInfo.userId === userId) {
          try { entry.ws.close(4001, 'disconnected by admin'); } catch (_) {}
          s.delete(entry);
        }
      }
      if (s.size === 0) this.channels.delete(arn);
    }
    this._publishCluster(arn, payload).catch(() => {});
    return sent;
  }

  // Broadcast a system-generated event to all channel subscribers.
  // Bypasses moderation, ban checks, and emoji resolution — internal use only.
  async sendSystemMessage(arn, payload) {
    const event = { Type: 'EVENT', SendTime: new Date().toISOString(), ...payload };
    const sent = this._broadcast(arn, event);
    this._publishCluster(arn, event).catch(() => {});
    return sent;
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
module.exports.BUS_NAMESPACE = BUS_NAMESPACE;
module.exports.busChannelFor = busChannelFor;

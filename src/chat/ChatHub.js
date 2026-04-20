// IVS Chat-compatible hub. Per-channel pubsub backed by Redis list (capped 100).
const crypto = require('crypto');

const HISTORY_CAP = 100;

class ChatHub {
  constructor({ redisMesh } = {}) {
    this.redisMesh = redisMesh;
    this.channels = new Map(); // arn -> Set<{ws, userInfo}>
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

  subscribe(arn, ws, userInfo) {
    const entry = { ws, userInfo: userInfo || {} };
    this._set(arn).add(entry);
    ws._chatEntry = entry;
    ws._chatArn = arn;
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

  async _persist(arn, message) {
    if (!this.redisMesh || !this.redisMesh.connected) return;
    try {
      const key = this._arnKey(arn);
      await this.redisMesh.client.rPush(key, JSON.stringify(message));
      await this.redisMesh.client.lTrim(key, -HISTORY_CAP, -1);
    } catch (e) {
      console.warn('⚠️ [CHAT] persist failed:', e.message);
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
      console.warn('⚠️ [CHAT] history failed:', e.message);
      return [];
    }
  }

  async sendMessage({ arn, userInfo, content, attributes, requestId }) {
    if (!arn || typeof content !== 'string') throw new Error('arn and content required');
    const id = crypto.randomBytes(12).toString('hex');
    const message = {
      Type: 'MESSAGE',
      Id: id,
      RequestId: requestId,
      Sender: {
        UserId: (userInfo && userInfo.userId) || 'server',
        Attributes: (userInfo && userInfo.attributes) || {}
      },
      Content: content,
      Attributes: attributes || {},
      SendTime: new Date().toISOString()
    };
    await this._persist(arn, message);
    const sent = this._broadcast(arn, message);
    return { id, sent, message };
  }

  async deleteMessage({ arn, messageId, reason }) {
    const payload = {
      Type: 'MESSAGE_DELETED',
      Id: messageId,
      Reason: reason || '',
      DeleteTime: new Date().toISOString()
    };
    return this._broadcast(arn, payload);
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
    return sent;
  }

  closeAll() {
    for (const [, s] of this.channels) {
      for (const { ws } of s) {
        try { ws.close(); } catch (_) {}
      }
    }
    this.channels.clear();
  }
}

module.exports = ChatHub;

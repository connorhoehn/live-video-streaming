// Per-channel realtime push hub.
// Mirrors webhookDispatcher emission points but pushes over an existing
// socket.io connection instead of POSTing — used by clients that want
// participant.joined/left + producer.added/removed without polling.
//
// eventType ∈ 'producer.added' | 'producer.removed' | 'participant.joined' | 'participant.left'

class StreamEventsHub {
  constructor() {
    // arn -> Set<socket>
    this.subs = new Map();
  }

  subscribe(arn, socket) {
    if (!arn || !socket) return;
    let set = this.subs.get(arn);
    if (!set) { set = new Set(); this.subs.set(arn, set); }
    set.add(socket);
  }

  unsubscribe(arn, socket) {
    const set = this.subs.get(arn);
    if (!set) return;
    set.delete(socket);
    if (set.size === 0) this.subs.delete(arn);
  }

  // Remove socket from every channel — used on disconnect.
  unsubscribeAll(socket) {
    for (const [arn, set] of this.subs) {
      set.delete(socket);
      if (set.size === 0) this.subs.delete(arn);
    }
  }

  emit(arn, eventType, payload) {
    const set = this.subs.get(arn);
    if (!set || set.size === 0) return;
    const msg = {
      type: eventType,
      channelArn: arn,
      occurredAt: new Date().toISOString(),
      data: payload || {}
    };
    for (const sock of set) {
      try { sock.emit('stream-event', msg); } catch (_) {}
    }
  }

  subscriberCount(arn) {
    const set = this.subs.get(arn);
    return set ? set.size : 0;
  }
}

module.exports = StreamEventsHub;

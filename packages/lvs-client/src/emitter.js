/**
 * Tiny typed event emitter. Listeners are called synchronously in
 * registration order; a throwing listener does not break peers.
 */
export class TypedEmitter {
  constructor() {
    this._listeners = new Map();
  }

  on(event, handler) {
    if (typeof handler !== 'function') return this;
    let set = this._listeners.get(event);
    if (!set) {
      set = new Set();
      this._listeners.set(event, set);
    }
    set.add(handler);
    return this;
  }

  off(event, handler) {
    const set = this._listeners.get(event);
    if (set) set.delete(handler);
    return this;
  }

  once(event, handler) {
    const wrap = (...args) => {
      this.off(event, wrap);
      handler(...args);
    };
    return this.on(event, wrap);
  }

  removeAllListeners(event) {
    if (event === undefined) {
      this._listeners.clear();
    } else {
      this._listeners.delete(event);
    }
    return this;
  }

  listenerCount(event) {
    const set = this._listeners.get(event);
    return set ? set.size : 0;
  }

  emit(event, ...args) {
    const set = this._listeners.get(event);
    if (!set || set.size === 0) return false;
    for (const handler of [...set]) {
      try {
        handler(...args);
      } catch (err) {
        if (event !== 'error') {
          this._safeEmitError(err, event);
        } else {
          // eslint-disable-next-line no-console
          console.error('[lvs-client] error-listener threw:', err);
        }
      }
    }
    return true;
  }

  _safeEmitError(err, sourceEvent) {
    const set = this._listeners.get('error');
    if (!set || set.size === 0) {
      // eslint-disable-next-line no-console
      console.error(`[lvs-client] listener for "${sourceEvent}" threw:`, err);
      return;
    }
    for (const handler of [...set]) {
      try { handler(err); } catch (_e) { /* swallow */ }
    }
  }
}

// @local-ivs/player
// A browser-side SDK that mirrors the surface of AWS's @amazon-ivs/player.
// Backed by hls.js (peer dep) on browsers with MSE, and native HLS on Safari.

/**
 * String enum of player states. Matches the AWS IVS Player PlayerState shape.
 */
export const PlayerState = Object.freeze({
  IDLE: 'IDLE',
  READY: 'READY',
  BUFFERING: 'BUFFERING',
  PLAYING: 'PLAYING',
  ENDED: 'ENDED',
});

/**
 * Player event type constants.
 */
export const PlayerEventType = Object.freeze({
  PLAYING: 'Player.PLAYING',
  IDLE: 'Player.IDLE',
  READY: 'Player.READY',
  BUFFERING: 'Player.BUFFERING',
  ENDED: 'Player.ENDED',
  ERROR: 'Player.ERROR',
  STATE_CHANGED: 'PlayerState.STATE_CHANGED',
  QUALITY_CHANGED: 'Player.QUALITY_CHANGED',
});

/**
 * Error type constants.
 */
export const ErrorType = Object.freeze({
  ERROR_NOT_AVAILABLE: 'ERROR_NOT_AVAILABLE',
  ERROR_NETWORK: 'ERROR_NETWORK',
  ERROR_MEDIA: 'ERROR_MEDIA',
  ERROR_AUTHORIZATION: 'ERROR_AUTHORIZATION',
  ERROR_INTERNAL: 'ERROR_INTERNAL',
  ERROR_UNKNOWN: 'ERROR_UNKNOWN',
});

// Resolve hls.js dynamically. Users install it as a peer dep. Available either
// on `globalThis.Hls` (UMD) or via dynamic ESM import.
async function loadHlsCtor() {
  if (typeof globalThis !== 'undefined' && globalThis.Hls) {
    return globalThis.Hls;
  }
  try {
    const mod = await import('hls.js');
    return mod.default || mod.Hls || mod;
  } catch (_err) {
    return null;
  }
}

function isMseSupported() {
  return typeof window !== 'undefined' &&
    (typeof window.MediaSource !== 'undefined' ||
      typeof window.WebKitMediaSource !== 'undefined');
}

function nativeHlsSupported(videoEl) {
  if (!videoEl || typeof videoEl.canPlayType !== 'function') return false;
  return Boolean(
    videoEl.canPlayType('application/vnd.apple.mpegurl') ||
      videoEl.canPlayType('audio/mpegurl')
  );
}

/**
 * MediaPlayer mirrors the AWS @amazon-ivs/player MediaPlayer surface.
 *
 * Usage:
 *   const player = new MediaPlayer();
 *   player.attachHTMLVideoElement(videoEl);
 *   player.load('http://localhost:3001/api/channels/<arn>/hls/playlist.m3u8');
 *   player.play();
 */
export class MediaPlayer {
  constructor(options = {}) {
    this._options = options;
    this._video = null;
    this._hls = null;
    this._url = null;
    this._state = PlayerState.IDLE;
    this._listeners = new Map(); // type -> Set<handler>
    this._videoListeners = []; // [{type, handler}] for cleanup
    this._qualities = [];
    this._currentQuality = null;
    this._useNative = false;
  }

  /**
   * Static-ish capability flag. AWS exposes `MediaPlayer.isPlayerSupported`.
   * Returns true if either MSE (hls.js) or native HLS is available in this env.
   */
  static get isPlayerSupported() {
    if (typeof window === 'undefined') return false;
    if (isMseSupported()) return true;
    try {
      const v = document.createElement('video');
      return nativeHlsSupported(v);
    } catch {
      return false;
    }
  }

  // ---------------------------------------------------------------------------
  // EventTarget-style API
  // ---------------------------------------------------------------------------

  addEventListener(type, handler) {
    if (typeof handler !== 'function') return;
    let set = this._listeners.get(type);
    if (!set) {
      set = new Set();
      this._listeners.set(type, set);
    }
    set.add(handler);
  }

  removeEventListener(type, handler) {
    const set = this._listeners.get(type);
    if (!set) return;
    set.delete(handler);
    if (set.size === 0) this._listeners.delete(type);
  }

  _emit(type, payload) {
    const set = this._listeners.get(type);
    if (!set) return;
    // Iterate over a copy so handlers can safely remove themselves.
    for (const h of Array.from(set)) {
      try {
        h(payload);
      } catch (err) {
        // Surface listener exceptions to the console but don't break playback.
        // eslint-disable-next-line no-console
        console.error('[@local-ivs/player] listener error', err);
      }
    }
  }

  _setState(next) {
    if (this._state === next) return;
    const previous = this._state;
    this._state = next;
    this._emit(PlayerEventType.STATE_CHANGED, { state: next, previous });
    switch (next) {
      case PlayerState.PLAYING:
        this._emit(PlayerEventType.PLAYING);
        break;
      case PlayerState.IDLE:
        this._emit(PlayerEventType.IDLE);
        break;
      case PlayerState.READY:
        this._emit(PlayerEventType.READY);
        break;
      case PlayerState.BUFFERING:
        this._emit(PlayerEventType.BUFFERING);
        break;
      case PlayerState.ENDED:
        this._emit(PlayerEventType.ENDED);
        break;
      default:
        break;
    }
  }

  _emitError(type, code, message, fatal = true) {
    this._emit(PlayerEventType.ERROR, { type, code, message, fatal });
  }

  // ---------------------------------------------------------------------------
  // Video element wiring
  // ---------------------------------------------------------------------------

  attachHTMLVideoElement(videoEl) {
    if (!videoEl || videoEl.tagName !== 'VIDEO') {
      throw new Error('attachHTMLVideoElement: expected an HTMLVideoElement');
    }
    this._detachVideoListeners();
    this._video = videoEl;

    const on = (type, handler) => {
      videoEl.addEventListener(type, handler);
      this._videoListeners.push({ type, handler });
    };

    on('playing', () => this._setState(PlayerState.PLAYING));
    on('pause', () => {
      if (this._state !== PlayerState.ENDED) this._setState(PlayerState.READY);
    });
    on('waiting', () => this._setState(PlayerState.BUFFERING));
    on('canplay', () => {
      if (this._state === PlayerState.IDLE || this._state === PlayerState.BUFFERING) {
        this._setState(PlayerState.READY);
      }
    });
    on('ended', () => this._setState(PlayerState.ENDED));
    on('error', () => {
      const mediaErr = videoEl.error;
      this._emitError(
        ErrorType.ERROR_MEDIA,
        mediaErr ? mediaErr.code : 0,
        mediaErr ? mediaErr.message || 'Media element error' : 'Media element error'
      );
    });
  }

  _detachVideoListeners() {
    if (!this._video) return;
    for (const { type, handler } of this._videoListeners) {
      this._video.removeEventListener(type, handler);
    }
    this._videoListeners = [];
  }

  // ---------------------------------------------------------------------------
  // Loading
  // ---------------------------------------------------------------------------

  async load(url) {
    if (!this._video) {
      throw new Error('load(): attachHTMLVideoElement must be called first');
    }
    if (typeof url !== 'string' || url.length === 0) {
      throw new Error('load(): url must be a non-empty string');
    }

    // Tear down any prior session.
    this._teardownHls();
    this._url = url;
    this._qualities = [];
    this._currentQuality = null;
    this._setState(PlayerState.IDLE);

    const HlsCtor = await loadHlsCtor();
    const canUseHlsJs = HlsCtor && typeof HlsCtor.isSupported === 'function' && HlsCtor.isSupported();

    if (canUseHlsJs) {
      this._useNative = false;
      this._loadWithHlsJs(HlsCtor, url);
      return;
    }

    if (nativeHlsSupported(this._video)) {
      this._useNative = true;
      this._loadNative(url);
      return;
    }

    this._emitError(
      ErrorType.ERROR_NOT_AVAILABLE,
      0,
      'No HLS playback support: install hls.js or use a browser with native HLS (Safari).'
    );
  }

  _loadWithHlsJs(HlsCtor, url) {
    const hls = new HlsCtor({
      enableWorker: true,
      lowLatencyMode: true,
    });
    this._hls = hls;

    hls.on(HlsCtor.Events.MANIFEST_PARSED, (_evt, data) => {
      this._qualities = (data.levels || []).map((lvl, idx) => ({
        name: lvl.name || `${lvl.height || lvl.bitrate}p`,
        codecs: lvl.codecSet || lvl.attrs?.CODECS || '',
        bitrate: lvl.bitrate || 0,
        height: lvl.height || 0,
        width: lvl.width || 0,
        framerate: lvl.frameRate || 0,
        index: idx,
      }));
      this._setState(PlayerState.READY);
    });

    hls.on(HlsCtor.Events.LEVEL_SWITCHED, (_evt, data) => {
      const q = this._qualities[data.level] || null;
      this._currentQuality = q;
      this._emit(PlayerEventType.QUALITY_CHANGED, q);
    });

    hls.on(HlsCtor.Events.ERROR, (_evt, data) => {
      if (!data) return;
      let type = ErrorType.ERROR_UNKNOWN;
      switch (data.type) {
        case HlsCtor.ErrorTypes.NETWORK_ERROR:
          type = ErrorType.ERROR_NETWORK;
          break;
        case HlsCtor.ErrorTypes.MEDIA_ERROR:
          type = ErrorType.ERROR_MEDIA;
          break;
        case HlsCtor.ErrorTypes.OTHER_ERROR:
          type = ErrorType.ERROR_INTERNAL;
          break;
        default:
          type = ErrorType.ERROR_UNKNOWN;
      }
      this._emitError(
        type,
        data.response?.code || 0,
        data.details || data.reason || 'hls.js error',
        Boolean(data.fatal)
      );

      if (data.fatal) {
        switch (data.type) {
          case HlsCtor.ErrorTypes.NETWORK_ERROR:
            try { hls.startLoad(); } catch { /* noop */ }
            break;
          case HlsCtor.ErrorTypes.MEDIA_ERROR:
            try { hls.recoverMediaError(); } catch { /* noop */ }
            break;
          default:
            this._teardownHls();
            this._setState(PlayerState.IDLE);
        }
      }
    });

    hls.attachMedia(this._video);
    hls.loadSource(url);
  }

  _loadNative(url) {
    this._video.src = url;
    // canplay listener (set up in attach) will move us to READY.
  }

  // ---------------------------------------------------------------------------
  // Playback controls
  // ---------------------------------------------------------------------------

  play() {
    if (!this._video) return Promise.reject(new Error('No video element attached'));
    const p = this._video.play();
    return p && typeof p.then === 'function' ? p : Promise.resolve();
  }

  pause() {
    if (!this._video) return;
    this._video.pause();
  }

  // ---------------------------------------------------------------------------
  // Volume / mute
  // ---------------------------------------------------------------------------

  setVolume(v) {
    if (!this._video) return;
    const clamped = Math.max(0, Math.min(1, Number(v)));
    this._video.volume = clamped;
  }

  getVolume() {
    return this._video ? this._video.volume : 1;
  }

  setMuted(b) {
    if (!this._video) return;
    this._video.muted = Boolean(b);
  }

  isMuted() {
    return this._video ? Boolean(this._video.muted) : false;
  }

  // ---------------------------------------------------------------------------
  // Quality / renditions
  // ---------------------------------------------------------------------------

  getQualities() {
    return this._qualities.slice();
  }

  /**
   * Switch to a specific rendition.
   * @param {object|number|string} q  A quality object from getQualities(), or
   *                                  its `index`, or its `name`. Pass `null`
   *                                  / -1 / 'auto' to re-enable ABR.
   */
  setQuality(q) {
    if (!this._hls) return; // native HLS doesn't expose levels
    if (q === null || q === undefined || q === -1 || q === 'auto') {
      this._hls.currentLevel = -1;
      return;
    }
    let idx = -1;
    if (typeof q === 'number') {
      idx = q;
    } else if (typeof q === 'string') {
      const found = this._qualities.find((x) => x.name === q);
      idx = found ? found.index : -1;
    } else if (q && typeof q === 'object' && Number.isInteger(q.index)) {
      idx = q.index;
    }
    if (idx >= 0 && idx < this._qualities.length) {
      this._hls.currentLevel = idx;
    }
  }

  // ---------------------------------------------------------------------------
  // Teardown
  // ---------------------------------------------------------------------------

  _teardownHls() {
    if (this._hls) {
      try { this._hls.destroy(); } catch { /* noop */ }
      this._hls = null;
    }
    if (this._video && this._useNative) {
      try { this._video.removeAttribute('src'); this._video.load(); } catch { /* noop */ }
    }
    this._useNative = false;
  }

  delete() {
    this._teardownHls();
    this._detachVideoListeners();
    this._listeners.clear();
    this._video = null;
    this._setState(PlayerState.IDLE);
  }
}

/**
 * Convenience factory. AWS exposes `create()`; we keep parity.
 */
export function create(options) {
  return new MediaPlayer(options);
}

export default {
  MediaPlayer,
  PlayerState,
  PlayerEventType,
  ErrorType,
  create,
};

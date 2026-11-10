/**
 * LvsParticipant — typed wrapper for a peer in the channel.
 *
 * For screen-share tracks, the SFU wire protocol currently uses a
 * `<basePid>:screen` participant id (see memory/orphan_whip_js.md). The SDK
 * surfaces a single LvsParticipant per HUMAN identity and exposes the
 * screen-share track as `participant.tracks.find(t => t.kind === 'screen')`.
 * The `:screen` suffix never appears on the SDK surface; it is normalized
 * away by `normalizeParticipantId`.
 */
export class LvsParticipant {
  /**
   * @param {object} opts
   * @param {string} opts.id              Stable participant id (no :screen suffix).
   * @param {boolean} opts.isLocal
   * @param {object} [opts.attributes]    The participant token's attributes (local: from the
   *                                      JWT; remote: from producer.added), plus the
   *                                      server-stamped displayName / userId of a remote.
   * @param {string|null} [opts.channelArn]
   */
  constructor(opts) {
    this.id = opts.id;
    this.isLocal = !!opts.isLocal;
    this.attributes = opts.attributes || {};
    this.channelArn = opts.channelArn || null;
    this.tracks = [];
    this.audioLevel = 0;
    this.connectionQuality = 'unknown';
    // LVS revoked this participant's publishing (stage frame
    // participant.publish-revoked) and has not granted it back.
    this.publishRevoked = false;
  }

  get hasScreenShare() {
    return this.tracks.some((t) => t.kind === 'screen');
  }

  getTrack(kind) {
    return this.tracks.find((t) => t.kind === kind) || null;
  }

  _addTrack(track) {
    if (!this.tracks.includes(track)) this.tracks.push(track);
  }

  _removeTrack(track) {
    const i = this.tracks.indexOf(track);
    if (i >= 0) this.tracks.splice(i, 1);
  }
}

/**
 * Strip a trailing `:screen` from a participant id, returning the base
 * identity. Returns the input unchanged when no suffix is present.
 */
export function normalizeParticipantId(rawId) {
  if (typeof rawId !== 'string') return rawId;
  return rawId.endsWith(':screen') ? rawId.slice(0, -':screen'.length) : rawId;
}

/**
 * `true` when the raw participant id carries the SFU's `:screen` sub-pid
 * suffix.
 */
export function isScreenSuffix(rawId) {
  return typeof rawId === 'string' && rawId.endsWith(':screen');
}

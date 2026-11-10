// The local participant's publish permission as useLVSHangout reports it,
// folded from lvs-client's `publishRevoked` / `publishGranted` events (LVS
// stage frames `participant.publish-revoked` / `participant.publish-granted`,
// or a WHIP refused with `publish_revoked`). Pure, so the policy is testable
// without React.

export const EMPTY_PUBLISH_STATE = Object.freeze({
  canPublish: true,
  publishRevoked: false,
  reason: null,
});

/**
 * Actions: { type: 'reset', canPublish?, publishRevoked? } (a new client:
 * its own reading of the token) | { type: 'revoked', reason? } |
 * { type: 'granted' }. Returns the same object when nothing changes.
 *
 * @param {typeof EMPTY_PUBLISH_STATE} state
 * @param {object} action
 */
export function reducePublishState(state, action) {
  switch (action && action.type) {
    case 'reset': {
      const publishRevoked = action.publishRevoked === true;
      const canPublish = action.canPublish !== false && !publishRevoked;
      if (state.canPublish === canPublish && state.publishRevoked === publishRevoked && state.reason === null) return state;
      return { canPublish, publishRevoked, reason: null };
    }
    case 'revoked': {
      const reason = typeof action.reason === 'string' && action.reason ? action.reason : null;
      if (state.publishRevoked && !state.canPublish && (reason === null || state.reason === reason)) return state;
      return { canPublish: false, publishRevoked: true, reason: reason ?? state.reason };
    }
    case 'granted':
      if (state.canPublish && !state.publishRevoked && state.reason === null) return state;
      return { canPublish: true, publishRevoked: false, reason: null };
    default:
      return state;
  }
}

/** The rejection of a publish LVS refused because publishing is revoked. */
export function isPublishRevokedError(err) {
  return Boolean(err && typeof err === 'object' && err.code === 'LVS_PUBLISH_REVOKED');
}

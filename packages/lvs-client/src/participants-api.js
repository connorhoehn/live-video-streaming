import { normalizeHttpOrigin } from './sdp.js';
import { decodeJwtClaims } from './jwt.js';
import { validateParticipantAttributes } from './attributes.js';

/**
 * LvsParticipantsClient — the channel's participant resource (AWS IVS
 * ListParticipants / GetParticipant), publish control (revoke publishing
 * without a kick, grant it back) and participant-token minting.
 *
 *   GET  /api/channels/:arn/participants[?filterByState&filterByUserId&filterByPublished&maxResults&nextToken]
 *   GET  /api/channels/:arn/participants/:participantId
 *   POST /api/channels/:arn/participants/:participantId/revoke-publish  { reason? }
 *   POST /api/channels/:arn/participants/:participantId/grant-publish   { reason? }
 *   POST /api/channels/:arn/participant-tokens  { role, participantId?, displayName?, attributes?, ttlSeconds? }
 *
 * The credential is whatever the caller is: `token`, or `getAuthToken()`
 * called before every request — the same two options as LvsClient. Which
 * routes answer depends on it (server-side, src/api/channels/participants.js):
 * the admin token, the service token or the channel's stream key may do
 * everything and read the owner-level view; a participant token of the
 * channel may list and read (reduced view: no publishRevoked,
 * publishPermission, credential, identities, connections or client fields)
 * and gets 403 for revoke / grant; minting takes the stream key. Keep owner
 * credentials on a server: a browser should hold only its participant token.
 *
 * Failures reject with LvsRequestError (`code` from the HTTP status, `status`,
 * the server's `error` text); arguments the server would refuse are refused
 * locally with `code: 'LVS_INVALID_ARGUMENT'` (or LvsAttributesError).
 */

/** Largest page the server serves (pagination.js MAX_PAGE_SIZE). */
export const PARTICIPANTS_MAX_PAGE_SIZE = 100;
/** Longest revoke / grant reason the server accepts (participants.js). */
export const PUBLISH_REASON_MAX_LENGTH = 256;

const STATUS_CODES = Object.freeze({
  400: 'LVS_BAD_REQUEST',
  401: 'LVS_UNAUTHORIZED',
  403: 'LVS_FORBIDDEN',
  404: 'LVS_NOT_FOUND',
  409: 'LVS_CONFLICT',
  429: 'LVS_RATE_LIMITED',
  503: 'LVS_UNAVAILABLE',
});

/**
 * An LVS control-plane request failed: refused by the server (`status` set)
 * or refused locally before sending (`local: true`, code
 * 'LVS_INVALID_ARGUMENT').
 */
export class LvsRequestError extends Error {
  /**
   * @param {string} code
   * @param {string} message
   * @param {{ status?: number|null, serverError?: string|null, body?: unknown, local?: boolean }} [fields]
   */
  constructor(code, message, fields = {}) {
    super(message);
    this.name = 'LvsRequestError';
    this.code = code;
    this.status = typeof fields.status === 'number' ? fields.status : null;
    this.serverError = typeof fields.serverError === 'string' ? fields.serverError : null;
    this.body = fields.body === undefined ? null : fields.body;
    this.local = fields.local === true;
  }
}

/** LvsRequestError code for an HTTP status. */
export function requestErrorCode(status) {
  return STATUS_CODES[status] || 'LVS_HTTP_ERROR';
}

function invalid(message) {
  return new LvsRequestError('LVS_INVALID_ARGUMENT', message, { local: true });
}

function checkParticipantId(participantId) {
  if (typeof participantId !== 'string' || !participantId.trim()) {
    throw invalid('participantId must be a non-empty string');
  }
}

function checkReason(reason) {
  if (reason === undefined || reason === null) return;
  if (typeof reason !== 'string' || reason.length > PUBLISH_REASON_MAX_LENGTH) {
    throw invalid(`reason must be a string of at most ${PUBLISH_REASON_MAX_LENGTH} characters`);
  }
}

/**
 * Query string for ListParticipants, checked as the server checks it.
 * Always paginated: without `maxResults` the SDK asks for the largest page,
 * so the answer is the `{ participants, nextToken }` envelope (the bare
 * array the server sends otherwise reports truncation only in headers that
 * a cross-origin browser cannot read).
 */
export function participantsQuery(opts = {}) {
  const q = new URLSearchParams();
  if (opts.filterByState !== undefined && opts.filterByState !== null) {
    const s = typeof opts.filterByState === 'string' ? opts.filterByState.trim().toUpperCase() : '';
    if (s !== 'CONNECTED' && s !== 'DISCONNECTED') throw invalid('filterByState must be CONNECTED or DISCONNECTED');
    q.set('filterByState', s);
  }
  if (opts.filterByUserId !== undefined && opts.filterByUserId !== null) {
    const u = opts.filterByUserId;
    if (typeof u !== 'string' || !u || u.length > 256) throw invalid('filterByUserId must be a non-empty string of at most 256 characters');
    q.set('filterByUserId', u);
  }
  if (opts.filterByPublished !== undefined && opts.filterByPublished !== null) {
    if (typeof opts.filterByPublished !== 'boolean') throw invalid('filterByPublished must be a boolean');
    q.set('filterByPublished', String(opts.filterByPublished));
  }
  const max = opts.maxResults === undefined || opts.maxResults === null ? PARTICIPANTS_MAX_PAGE_SIZE : opts.maxResults;
  if (!Number.isInteger(max) || max < 1 || max > PARTICIPANTS_MAX_PAGE_SIZE) {
    throw invalid(`maxResults must be an integer from 1 to ${PARTICIPANTS_MAX_PAGE_SIZE}`);
  }
  q.set('maxResults', String(max));
  if (opts.nextToken !== undefined && opts.nextToken !== null) {
    if (typeof opts.nextToken !== 'string' || !opts.nextToken) throw invalid('nextToken must be a non-empty string');
    q.set('nextToken', opts.nextToken);
  }
  return q.toString();
}

export class LvsParticipantsClient {
  /**
   * @param {object} opts
   * @param {string} opts.endpoint                         Cluster origin.
   * @param {string} [opts.channelArn]                     Defaults to the token's `arn` claim.
   * @param {string} [opts.token]                          Admin / service token, stream key or participant JWT.
   * @param {() => string | Promise<string>} [opts.getAuthToken]  Called before every request.
   * @param {typeof fetch} [opts.fetchImpl]
   */
  constructor(opts) {
    if (!opts || typeof opts !== 'object') throw new Error('LvsParticipantsClient requires an options object');
    if (!opts.endpoint) throw new Error('LvsParticipantsClient requires options.endpoint');
    if (!opts.token && typeof opts.getAuthToken !== 'function') {
      throw new Error('LvsParticipantsClient requires options.token or options.getAuthToken');
    }
    this._httpOrigin = normalizeHttpOrigin(opts.endpoint);
    this._token = typeof opts.token === 'string' && opts.token ? opts.token : null;
    this._getAuthToken = typeof opts.getAuthToken === 'function' ? opts.getAuthToken : null;
    const claims = this._token ? decodeJwtClaims(this._token) : null;
    this._channelArn = opts.channelArn
      || (claims && (claims.channelArn || claims.stageArn || claims.arn))
      || null;
    if (!this._channelArn) {
      throw new Error('LvsParticipantsClient could not resolve channelArn; pass options.channelArn');
    }
    this._fetch = opts.fetchImpl || globalThis.fetch.bind(globalThis);
  }

  get channelArn() { return this._channelArn; }

  /**
   * One page of the channel's participants, oldest join first.
   * @returns {Promise<{ participants: object[], nextToken: string|null, storeTruncated: boolean }>}
   *   `storeTruncated`: the server could not store a join because the
   *   channel's participant store was full (X-LVS-Participants-Truncated;
   *   only readable same-origin or outside a browser).
   */
  async listParticipants(opts = {}) {
    const qs = participantsQuery(opts);
    const { body, headers } = await this._request('GET', `/participants?${qs}`);
    const list = Array.isArray(body) ? body : (body && Array.isArray(body.participants) ? body.participants : []);
    const next = body && !Array.isArray(body) && typeof body.nextToken === 'string' && body.nextToken ? body.nextToken : null;
    return {
      participants: list,
      nextToken: next,
      storeTruncated: headerValue(headers, 'X-LVS-Participants-Truncated') === 'true',
    };
  }

  /** One participant; rejects with code 'LVS_NOT_FOUND' when unknown. */
  async getParticipant(participantId) {
    checkParticipantId(participantId);
    const { body } = await this._request('GET', `/participants/${encodeURIComponent(participantId)}`);
    return body;
  }

  /**
   * Revoke publishing (no kick): LVS closes the participant's publisher
   * transports on every pod and refuses its WHIPs until granted back; its
   * viewing and stage socket stay up.
   * @returns {Promise<{ participantId: string, channelArn: string, changed: boolean, publishRevoked: boolean, publishPermission: object|null, participant: object|null }>}
   */
  revokePublish(participantId, opts = {}) {
    return this._setPublish('revoke-publish', participantId, opts);
  }

  /** Grant publishing back (also the promote path for a session subscriber). */
  grantPublish(participantId, opts = {}) {
    return this._setPublish('grant-publish', participantId, opts);
  }

  async _setPublish(action, participantId, opts) {
    checkParticipantId(participantId);
    const reason = opts && opts.reason;
    checkReason(reason);
    const body = reason === undefined || reason === null ? {} : { reason };
    const res = await this._request('POST', `/participants/${encodeURIComponent(participantId)}/${action}`, body);
    return res.body;
  }

  /**
   * Mint a participant token (`POST /:arn/participant-tokens`, stream key).
   * `attributes` are checked against the server's bounds first.
   * @param {{ role?: 'publisher'|'subscriber', participantId?: string, displayName?: string, attributes?: Record<string,string>, ttlSeconds?: number }} [opts]
   */
  async createParticipantToken(opts = {}) {
    const role = opts.role === undefined ? 'subscriber' : opts.role;
    if (role !== 'publisher' && role !== 'subscriber') throw invalid("role must be 'publisher' or 'subscriber'");
    const attributes = validateParticipantAttributes(opts.attributes);
    if (opts.ttlSeconds !== undefined && (!Number.isInteger(opts.ttlSeconds) || opts.ttlSeconds <= 0)) {
      throw invalid('ttlSeconds must be a positive integer');
    }
    if (opts.participantId !== undefined && (typeof opts.participantId !== 'string' || !opts.participantId.trim())) {
      throw invalid('participantId must be a non-empty string');
    }
    const body = { role };
    if (opts.participantId !== undefined) body.participantId = opts.participantId;
    if (typeof opts.displayName === 'string' && opts.displayName.trim()) body.displayName = opts.displayName;
    if (attributes) body.attributes = attributes;
    if (opts.ttlSeconds !== undefined) body.ttlSeconds = opts.ttlSeconds;
    const res = await this._request('POST', '/participant-tokens', body);
    return res.body;
  }

  async _resolveToken() {
    if (!this._getAuthToken) return this._token;
    const t = await this._getAuthToken();
    if (typeof t !== 'string' || !t) throw new Error('LvsParticipantsClient: getAuthToken returned an empty token');
    return t;
  }

  async _request(method, path, body) {
    const token = await this._resolveToken();
    const headers = { Authorization: `Bearer ${token}` };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const url = `${this._httpOrigin}/api/channels/${encodeURIComponent(this._channelArn)}${path}`;
    const res = await this._fetch(url, {
      method,
      headers,
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    // text + parse: works with any fetch that returns a partial Response.
    const raw = typeof res.text === 'function' ? await res.text().catch(() => '') : '';
    let parsed = null;
    if (raw) {
      try { parsed = JSON.parse(raw); } catch (_e) { parsed = raw; }
    }
    if (!res.ok) {
      const serverError = parsed && typeof parsed === 'object' && typeof parsed.error === 'string' ? parsed.error : null;
      throw new LvsRequestError(requestErrorCode(res.status),
        `${method} ${path.split('?')[0]} failed: ${res.status}${serverError ? ` ${serverError}` : ''}`,
        { status: res.status, serverError, body: parsed });
    }
    return { body: parsed, headers: res.headers };
  }
}

function headerValue(headers, name) {
  if (!headers || typeof headers.get !== 'function') return null;
  try { return headers.get(name); } catch (_e) { return null; }
}

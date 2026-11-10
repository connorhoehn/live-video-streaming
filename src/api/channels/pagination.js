'use strict';

// Cursor pagination for list endpoints, in the IVS style: the request may
// carry `maxResults` and `nextToken` query parameters; a response that has
// more items carries a `nextToken` to pass back.
//
// Backward compatibility: these endpoints returned a bare JSON array before
// pagination existed, and callers in this repo and its siblings still read
// it that way. So:
//   - With neither `maxResults` nor `nextToken`, the response is the bare
//     array as before, capped at UNPAGINATED_LIMIT items. When the cap cuts
//     it short the response carries `X-LVS-Truncated: true` and
//     `X-LVS-Next-Token: <token>` (pass it as `nextToken` to continue).
//   - With either parameter, the response is an envelope
//     `{ <resource>: [...], nextToken? }`; `nextToken` is present only when
//     there are more items.
//
// Tokens are opaque to clients (base64url JSON naming the resource and a
// position key) and are only valid for the resource that issued them. Each
// resource documents its own ordering and consistency guarantee where it
// builds its cursor.

const UNPAGINATED_LIMIT = 1000;
const MAX_PAGE_SIZE = 100;
const DEFAULT_PAGE_SIZE = 50;
const TOKEN_VERSION = 1;

function encodeNextToken(resource, position) {
  return Buffer.from(JSON.stringify({ v: TOKEN_VERSION, r: resource, p: position }), 'utf8').toString('base64url');
}

function decodeNextToken(resource, token) {
  if (typeof token !== 'string' || token.length === 0 || token.length > 2048) return null;
  try {
    const parsed = JSON.parse(Buffer.from(token, 'base64url').toString('utf8'));
    if (!parsed || parsed.v !== TOKEN_VERSION || parsed.r !== resource) return null;
    if (!parsed.p || typeof parsed.p !== 'object' || Array.isArray(parsed.p)) return null;
    return parsed.p;
  } catch (_) {
    return null;
  }
}

/**
 * Read `maxResults` / `nextToken` from a request's query string.
 *
 * @param {object} query  req.query
 * @param {string} resource  the envelope key and token scope, e.g. 'channels'
 * @param {{ defaultPageSize?: number, validatePosition?: (p: object) => boolean }} [opts]
 * @returns {{ ok: true, paginated: boolean, maxResults: number, position: object|null }
 *          | { ok: false, error: string }}
 */
function parsePageRequest(query, resource, opts = {}) {
  const q = query || {};
  const hasMax = q.maxResults !== undefined;
  const hasToken = q.nextToken !== undefined;
  if (!hasMax && !hasToken) {
    return { ok: true, paginated: false, maxResults: UNPAGINATED_LIMIT, position: null };
  }
  let maxResults = opts.defaultPageSize || DEFAULT_PAGE_SIZE;
  if (hasMax) {
    const raw = q.maxResults;
    if (typeof raw !== 'string' || !/^\d+$/.test(raw)) {
      return { ok: false, error: `maxResults must be an integer from 1 to ${MAX_PAGE_SIZE}` };
    }
    maxResults = Number(raw);
    if (maxResults < 1 || maxResults > MAX_PAGE_SIZE) {
      return { ok: false, error: `maxResults must be an integer from 1 to ${MAX_PAGE_SIZE}` };
    }
  }
  let position = null;
  if (hasToken) {
    position = decodeNextToken(resource, q.nextToken);
    if (!position || (opts.validatePosition && !opts.validatePosition(position))) {
      return { ok: false, error: 'invalid nextToken' };
    }
  }
  return { ok: true, paginated: true, maxResults, position };
}

/**
 * Send one page in the shape the request asked for (see the header comment).
 *
 * @param {import('express').Response} res
 * @param {string} resource
 * @param {{ paginated: boolean }} request  the parsePageRequest result
 * @param {any[]} items
 * @param {object|null} nextPosition  where the next page starts, or null
 */
function sendPage(res, resource, request, items, nextPosition) {
  const nextToken = nextPosition ? encodeNextToken(resource, nextPosition) : null;
  if (!request.paginated) {
    if (nextToken) {
      res.setHeader('X-LVS-Truncated', 'true');
      res.setHeader('X-LVS-Next-Token', nextToken);
    }
    return res.json(items);
  }
  const body = { [resource]: items };
  if (nextToken) body.nextToken = nextToken;
  return res.json(body);
}

/**
 * Page an in-memory list that is already in its walk order, using a key that
 * never changes for an item and increases strictly along that order.
 * Returns the items after `afterKey` (all items when null).
 *
 * @param {any[]} sorted
 * @param {(item: any) => any} keyOf
 * @param {(a: any, b: any) => number} compareKeys
 * @param {any} afterKey
 * @param {number} maxResults
 * @returns {{ items: any[], lastKey: any, more: boolean }}
 */
function pageSortedByKey(sorted, keyOf, compareKeys, afterKey, maxResults) {
  const start = afterKey == null ? 0 : sorted.findIndex((it) => compareKeys(keyOf(it), afterKey) > 0);
  const rest = start < 0 ? [] : sorted.slice(start);
  const items = rest.slice(0, maxResults);
  return {
    items,
    lastKey: items.length ? keyOf(items[items.length - 1]) : null,
    more: rest.length > maxResults,
  };
}

const compareStrings = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

module.exports = {
  UNPAGINATED_LIMIT,
  MAX_PAGE_SIZE,
  DEFAULT_PAGE_SIZE,
  parsePageRequest,
  sendPage,
  pageSortedByKey,
  compareStrings,
  encodeNextToken,
  decodeNextToken,
};

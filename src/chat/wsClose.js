// Closing a chat socket with a caller-supplied reason.
//
// A WebSocket close frame carries at most 125 bytes of payload: a 2-byte
// code and up to 123 bytes of UTF-8 reason. The `ws` package throws a
// RangeError for a longer reason (and for a reason that is not valid UTF-8)
// after it has already moved the socket to CLOSING, so a swallowed throw
// leaves a socket that is no longer broadcast to but still delivers the
// client's frames. Every close with a reason that did not come from a
// constant goes through closeChatSocket().

const MAX_CLOSE_REASON_BYTES = 123;

/**
 * `reason` cut to at most MAX_CLOSE_REASON_BYTES bytes of UTF-8, ending on a
 * whole character. Lone surrogates (not encodable as UTF-8) are dropped.
 * Anything that is not a string becomes ''.
 *
 * @param {unknown} reason
 * @returns {string}
 */
function truncateCloseReason(reason) {
  if (typeof reason !== 'string' || reason === '') return '';
  // Fast path: ASCII-only and short enough. Every UTF-16 unit is at most 3
  // bytes, so a short string is checked only when it might be over.
  if (reason.length <= MAX_CLOSE_REASON_BYTES / 3 && reason.isWellFormed()) return reason;
  let out = '';
  let bytes = 0;
  for (const ch of reason) {
    const cp = ch.codePointAt(0);
    if (cp >= 0xd800 && cp <= 0xdfff) continue; // lone surrogate
    const n = cp < 0x80 ? 1 : cp < 0x800 ? 2 : cp < 0x10000 ? 3 : 4;
    if (bytes + n > MAX_CLOSE_REASON_BYTES) break;
    out += ch;
    bytes += n;
  }
  return out;
}

/**
 * Close `ws` with `code` and `reason` (truncated to fit). If close() throws
 * anyway, the socket is terminated so the client cannot keep sending on a
 * socket the server has stopped serving.
 *
 * @param {import('ws').WebSocket} ws
 * @param {number} code
 * @param {unknown} [reason]
 */
function closeChatSocket(ws, code, reason) {
  try {
    ws.close(code, truncateCloseReason(reason));
  } catch (_) {
    try { ws.terminate(); } catch (_e) { /* already gone */ }
  }
}

module.exports = { MAX_CLOSE_REASON_BYTES, truncateCloseReason, closeChatSocket };

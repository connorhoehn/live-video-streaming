'use strict';
/**
 * Constant-time string comparison for shared secrets (admin / ops / service
 * tokens). Both sides are hashed first so inputs of different lengths still
 * compare in constant time and timingSafeEqual never throws.
 */
const crypto = require('crypto');

function safeEqual(presented, expected) {
  if (typeof presented !== 'string' || typeof expected !== 'string' || !expected) return false;
  const a = crypto.createHash('sha256').update(presented).digest();
  const b = crypto.createHash('sha256').update(expected).digest();
  return crypto.timingSafeEqual(a, b);
}

module.exports = { safeEqual };

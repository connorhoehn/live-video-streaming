'use strict';

/**
 * Unit tests for src/event-declarations.js (hub#72, self-driven).
 *
 * Covers:
 *   - declarations array structural invariants (all 19 events)
 *   - registerWithCatalog() — no-url, non-2xx, network-error, success branches
 */

const assert = require('assert');
const { declarations, registerWithCatalog, SFU_PRODUCER } = require('../src/event-declarations');

async function runTest(name, fn) {
  try {
    await fn();
    console.log(`PASS  ${name}`);
    return true;
  } catch (err) {
    console.error(`FAIL  ${name}: ${err && err.message}`);
    if (err && err.stack) console.error(err.stack);
    return false;
  }
}

function makeLogger() {
  const calls = { info: [], warn: [] };
  return {
    calls,
    info: (...args) => calls.info.push(args),
    warn: (...args) => calls.warn.push(args),
  };
}

async function main() {
  const results = [];

  // ── declarations array ──────────────────────────────────────────────

  results.push(await runTest('declarations is a non-empty array', async () => {
    assert.ok(Array.isArray(declarations));
    assert.ok(declarations.length > 0);
  }));

  results.push(await runTest('declarations count is exactly 19', async () => {
    assert.strictEqual(declarations.length, 19,
      `expected 19 declarations, got ${declarations.length} — update this test if new events are added`);
  }));

  results.push(await runTest('all declarations have required base fields', async () => {
    for (const d of declarations) {
      assert.strictEqual(typeof d.namespace, 'string', `${d.name}: namespace must be string`);
      assert.strictEqual(typeof d.name, 'string', 'entry missing name');
      assert.ok(['durable', 'signal'].includes(d.transport),
        `${d.name}: transport must be durable|signal, got ${d.transport}`);
      assert.strictEqual(d.producer, SFU_PRODUCER, `${d.name}: producer must be SFU_PRODUCER`);
      assert.strictEqual(typeof d.description, 'string', `${d.name}: description must be string`);
      assert.ok(Array.isArray(d.tags) && d.tags.length > 0, `${d.name}: tags must be non-empty array`);
      assert.ok(d.schema && typeof d.schema === 'object', `${d.name}: schema must be object`);
    }
  }));

  results.push(await runTest('all names are prefixed with "sfu."', async () => {
    for (const d of declarations) {
      assert.ok(d.name.startsWith('sfu.'), `${d.name}: must start with "sfu."`);
    }
  }));

  results.push(await runTest('all names are unique', async () => {
    const names = declarations.map(d => d.name);
    const unique = new Set(names);
    assert.strictEqual(unique.size, names.length, 'duplicate event name detected');
  }));

  results.push(await runTest('all namespaces are "sfu"', async () => {
    for (const d of declarations) {
      assert.strictEqual(d.namespace, 'sfu', `${d.name}: namespace must be "sfu"`);
    }
  }));

  results.push(await runTest('durable events have queue and positive retention', async () => {
    for (const d of declarations) {
      if (d.transport !== 'durable') continue;
      assert.strictEqual(typeof d.queue, 'string', `${d.name}: durable event must have queue`);
      assert.ok(d.queue.length > 0, `${d.name}: queue must not be empty`);
      assert.strictEqual(typeof d.retention, 'number', `${d.name}: durable event must have numeric retention`);
      assert.ok(d.retention > 0, `${d.name}: retention must be positive`);
    }
  }));

  results.push(await runTest('signal events do not have queue or retention', async () => {
    for (const d of declarations) {
      if (d.transport !== 'signal') continue;
      assert.strictEqual(d.queue, undefined, `${d.name}: signal event must not have queue`);
      assert.strictEqual(d.retention, undefined, `${d.name}: signal event must not have retention`);
    }
  }));

  results.push(await runTest('all schemas have type:object with properties and required', async () => {
    for (const d of declarations) {
      assert.strictEqual(d.schema.type, 'object', `${d.name}: schema.type must be "object"`);
      assert.ok(d.schema.properties && typeof d.schema.properties === 'object',
        `${d.name}: schema must have properties`);
      assert.ok(Array.isArray(d.schema.required) && d.schema.required.length > 0,
        `${d.name}: schema.required must be non-empty array`);
    }
  }));

  // ── registerWithCatalog() ───────────────────────────────────────────

  results.push(await runTest('no-op and logs info when catalogUrl is falsy', async () => {
    let fetchCalled = false;
    const origFetch = global.fetch;
    global.fetch = async () => { fetchCalled = true; };
    try {
      const logger = makeLogger();
      await registerWithCatalog(undefined, logger);
      assert.ok(!fetchCalled, 'fetch must not be called');
      assert.strictEqual(logger.calls.warn.length, 0, 'no warn expected');
      assert.strictEqual(logger.calls.info.length, 1, 'one info line expected');
      assert.ok(logger.calls.info[0].join(' ').includes('not set'),
        'info message should mention URL not set');
    } finally {
      global.fetch = origFetch;
    }
  }));

  results.push(await runTest('warns and returns (no throw) on non-2xx response', async () => {
    const origFetch = global.fetch;
    global.fetch = async () => ({
      ok: false,
      status: 503,
      text: async () => 'service unavailable',
    });
    try {
      const logger = makeLogger();
      await registerWithCatalog('http://catalog:3010', logger);
      assert.strictEqual(logger.calls.warn.length, 1, 'should log one warn');
      assert.ok(logger.calls.warn[0][0] && logger.calls.warn[0][0].status === 503,
        'warn ctx should include status 503');
      assert.strictEqual(logger.calls.info.length, 0, 'no info on failure');
    } finally {
      global.fetch = origFetch;
    }
  }));

  results.push(await runTest('warns and returns (no throw) on network error', async () => {
    const origFetch = global.fetch;
    global.fetch = async () => { throw new Error('ECONNREFUSED'); };
    try {
      const logger = makeLogger();
      await registerWithCatalog('http://catalog:3010', logger);
      assert.strictEqual(logger.calls.warn.length, 1, 'should log one warn');
      assert.ok(logger.calls.warn[0][0] && logger.calls.warn[0][0].err === 'ECONNREFUSED',
        'warn ctx should include err message');
      assert.strictEqual(logger.calls.info.length, 0, 'no info on network error');
    } finally {
      global.fetch = origFetch;
    }
  }));

  results.push(await runTest('logs info with count and POSTs all declarations on success', async () => {
    let capturedUrl;
    let capturedBody;
    const origFetch = global.fetch;
    global.fetch = async (url, opts) => {
      capturedUrl = url;
      capturedBody = JSON.parse(opts.body);
      return { ok: true, json: async () => ({ count: 19 }) };
    };
    try {
      const logger = makeLogger();
      await registerWithCatalog('http://catalog:3010/', logger);
      assert.strictEqual(logger.calls.info.length, 1, 'should log one info on success');
      assert.ok(logger.calls.info[0][0] && logger.calls.info[0][0].count === 19,
        'info ctx should include count');
      assert.ok(typeof logger.calls.info[0][1] === 'string' &&
        logger.calls.info[0][1].includes('complete'),
        'info message should say complete');
      assert.strictEqual(capturedBody.serviceName, SFU_PRODUCER,
        'POST body must include serviceName');
      assert.ok(Array.isArray(capturedBody.events), 'POST body must include events array');
      assert.strictEqual(capturedBody.events.length, declarations.length,
        'must POST all declarations');
      assert.ok(capturedUrl.endsWith('/api/events/bulk'),
        `URL must end with /api/events/bulk, got: ${capturedUrl}`);
      assert.ok(!capturedUrl.includes('//api'),
        `URL must not have double slash, got: ${capturedUrl}`);
    } finally {
      global.fetch = origFetch;
    }
  }));

  // ── Summary ─────────────────────────────────────────────────────────

  const passed = results.filter(Boolean).length;
  const failed = results.length - passed;
  console.log(`\n${results.length} tests: ${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error('Unexpected error:', err);
  process.exit(1);
});

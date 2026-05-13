/**
 * Test: Quota enforcement middleware (hub#892)
 *
 * Verifies Express middleware correctly enforces stream/viewer quotas,
 * returns appropriate 429 responses, and fails open on errors.
 */

const assert = require('assert');
const { checkStreamQuota, checkViewerQuota, resolveQuotaAccount } = require('../../src/middleware/quotaMiddleware');

// Mock Express request object
function mockRequest(arn) {
  return { params: { arn } };
}

// Mock Express response object
function mockResponse() {
  const res = {
    statusCode: null,
    headers: {},
    contentType: null,
    body: null
  };

  res.status = function(code) {
    res.statusCode = code;
    return res;
  };

  res.set = function(header, value) {
    res.headers[header] = value;
    return res;
  };

  res.type = function(type) {
    res.contentType = type;
    return res;
  };

  res.send = function(body) {
    res.body = body;
  };

  return res;
}

// Test: checkStreamQuota allows when under limit
async function testStreamQuotaAllowed() {
  console.log('🔍 Testing: checkStreamQuota allows when under limit');

  const deps = {
    quotaEnforcer: {
      checkConcurrentStreams: async (account) => {
        assert.strictEqual(account, 'default');
        return { allowed: true, current: 10, limit: 50 };
      }
    }
  };

  const req = mockRequest('arn:test:channel:123');
  const res = mockResponse();
  let nextCalled = false;
  const next = () => { nextCalled = true; };

  const middleware = checkStreamQuota(deps);
  await middleware(req, res, next);

  assert.strictEqual(nextCalled, true, 'next() should be called');
  assert.strictEqual(req.quotaAccount, 'default', 'quotaAccount should be attached');
  assert.strictEqual(res.statusCode, null, 'no response should be sent');

  console.log('✅ checkStreamQuota allow works');
}

// Test: checkStreamQuota returns 429 when quota exceeded
async function testStreamQuotaExceeded() {
  console.log('🔍 Testing: checkStreamQuota returns 429 when quota exceeded');

  const deps = {
    quotaEnforcer: {
      checkConcurrentStreams: async () => {
        return { allowed: false, current: 50, limit: 50 };
      }
    }
  };

  const req = mockRequest('arn:test:channel:123');
  const res = mockResponse();
  let nextCalled = false;
  const next = () => { nextCalled = true; };

  const middleware = checkStreamQuota(deps);
  await middleware(req, res, next);

  assert.strictEqual(nextCalled, false, 'next() should not be called');
  assert.strictEqual(res.statusCode, 429, 'status should be 429');
  assert.strictEqual(res.headers['Retry-After'], '60', 'Retry-After should be 60');
  assert.strictEqual(res.contentType, 'text/plain', 'content type should be text/plain');
  assert.strictEqual(res.body, 'Concurrent stream limit exceeded (50/50)');

  console.log('✅ checkStreamQuota 429 works');
}

// Test: checkStreamQuota passes through when quotaEnforcer missing
async function testStreamQuotaMissingEnforcer() {
  console.log('🔍 Testing: checkStreamQuota passes through when quotaEnforcer missing');

  const deps = {}; // no quotaEnforcer

  const req = mockRequest('arn:test:channel:123');
  const res = mockResponse();
  let nextCalled = false;
  const next = () => { nextCalled = true; };

  const middleware = checkStreamQuota(deps);
  await middleware(req, res, next);

  assert.strictEqual(nextCalled, true, 'next() should be called');
  assert.strictEqual(res.statusCode, null, 'no response should be sent');

  console.log('✅ checkStreamQuota missing enforcer works');
}

// Test: checkStreamQuota fails open on exception
async function testStreamQuotaFailOpen() {
  console.log('🔍 Testing: checkStreamQuota fails open on exception');

  const deps = {
    quotaEnforcer: {
      checkConcurrentStreams: async () => {
        throw new Error('Redis connection failed');
      }
    }
  };

  const req = mockRequest('arn:test:channel:123');
  const res = mockResponse();
  let nextCalled = false;
  const next = () => { nextCalled = true; };

  const middleware = checkStreamQuota(deps);
  await middleware(req, res, next);

  assert.strictEqual(nextCalled, true, 'next() should be called on error (fail open)');
  assert.strictEqual(res.statusCode, null, 'no response should be sent');

  console.log('✅ checkStreamQuota fail-open works');
}

// Test: checkStreamQuota decodes URL-encoded ARN
async function testStreamQuotaUrlDecoding() {
  console.log('🔍 Testing: checkStreamQuota decodes URL-encoded ARN');

  const deps = {
    quotaEnforcer: {
      checkConcurrentStreams: async () => {
        return { allowed: true, current: 1, limit: 50 };
      }
    }
  };

  const req = mockRequest('arn%3Atest%3Achannel%3A456');
  const res = mockResponse();
  let nextCalled = false;
  const next = () => { nextCalled = true; };

  const middleware = checkStreamQuota(deps);
  await middleware(req, res, next);

  assert.strictEqual(nextCalled, true, 'next() should be called');

  console.log('✅ checkStreamQuota URL decoding works');
}

// Test: checkViewerQuota allows when under limit
async function testViewerQuotaAllowed() {
  console.log('🔍 Testing: checkViewerQuota allows when under limit');

  const deps = {
    quotaEnforcer: {
      checkViewerLimit: async (arn, account) => {
        assert.strictEqual(arn, 'arn:test:channel:789');
        assert.strictEqual(account, 'default');
        return { allowed: true, current: 500, limit: 10000 };
      }
    }
  };

  const req = mockRequest('arn:test:channel:789');
  const res = mockResponse();
  let nextCalled = false;
  const next = () => { nextCalled = true; };

  const middleware = checkViewerQuota(deps);
  await middleware(req, res, next);

  assert.strictEqual(nextCalled, true, 'next() should be called');
  assert.strictEqual(req.quotaAccount, 'default', 'quotaAccount should be attached');
  assert.strictEqual(res.statusCode, null, 'no response should be sent');

  console.log('✅ checkViewerQuota allow works');
}

// Test: checkViewerQuota returns 429 when quota exceeded
async function testViewerQuotaExceeded() {
  console.log('🔍 Testing: checkViewerQuota returns 429 when quota exceeded');

  const deps = {
    quotaEnforcer: {
      checkViewerLimit: async () => {
        return { allowed: false, current: 10000, limit: 10000 };
      }
    }
  };

  const req = mockRequest('arn:test:channel:789');
  const res = mockResponse();
  let nextCalled = false;
  const next = () => { nextCalled = true; };

  const middleware = checkViewerQuota(deps);
  await middleware(req, res, next);

  assert.strictEqual(nextCalled, false, 'next() should not be called');
  assert.strictEqual(res.statusCode, 429, 'status should be 429');
  assert.strictEqual(res.headers['Retry-After'], '30', 'Retry-After should be 30');
  assert.strictEqual(res.contentType, 'text/plain', 'content type should be text/plain');
  assert.strictEqual(res.body, 'Viewer limit exceeded for this channel (10000/10000)');

  console.log('✅ checkViewerQuota 429 works');
}

// Test: checkViewerQuota passes through when quotaEnforcer missing
async function testViewerQuotaMissingEnforcer() {
  console.log('🔍 Testing: checkViewerQuota passes through when quotaEnforcer missing');

  const deps = {}; // no quotaEnforcer

  const req = mockRequest('arn:test:channel:789');
  const res = mockResponse();
  let nextCalled = false;
  const next = () => { nextCalled = true; };

  const middleware = checkViewerQuota(deps);
  await middleware(req, res, next);

  assert.strictEqual(nextCalled, true, 'next() should be called');
  assert.strictEqual(res.statusCode, null, 'no response should be sent');

  console.log('✅ checkViewerQuota missing enforcer works');
}

// Test: checkViewerQuota fails open on exception
async function testViewerQuotaFailOpen() {
  console.log('🔍 Testing: checkViewerQuota fails open on exception');

  const deps = {
    quotaEnforcer: {
      checkViewerLimit: async () => {
        throw new Error('Redis timeout');
      }
    }
  };

  const req = mockRequest('arn:test:channel:789');
  const res = mockResponse();
  let nextCalled = false;
  const next = () => { nextCalled = true; };

  const middleware = checkViewerQuota(deps);
  await middleware(req, res, next);

  assert.strictEqual(nextCalled, true, 'next() should be called on error (fail open)');
  assert.strictEqual(res.statusCode, null, 'no response should be sent');

  console.log('✅ checkViewerQuota fail-open works');
}

// Test: checkViewerQuota decodes URL-encoded ARN
async function testViewerQuotaUrlDecoding() {
  console.log('🔍 Testing: checkViewerQuota decodes URL-encoded ARN');

  const deps = {
    quotaEnforcer: {
      checkViewerLimit: async (arn) => {
        assert.strictEqual(arn, 'arn:test:channel:999', 'ARN should be decoded');
        return { allowed: true, current: 10, limit: 10000 };
      }
    }
  };

  const req = mockRequest('arn%3Atest%3Achannel%3A999');
  const res = mockResponse();
  let nextCalled = false;
  const next = () => { nextCalled = true; };

  const middleware = checkViewerQuota(deps);
  await middleware(req, res, next);

  assert.strictEqual(nextCalled, true, 'next() should be called');

  console.log('✅ checkViewerQuota URL decoding works');
}

// Account resolution priority: channel.accountId > req.token.accountId > 'default'
async function testResolveAccountFromChannel() {
  console.log('🔍 Testing: resolveQuotaAccount prefers channel.accountId');
  const channelStore = { get: async (arn) => ({ arn, accountId: 'tenant-1' }) };
  const req = { token: { accountId: 'jwt-tenant' } };
  const account = await resolveQuotaAccount(req, channelStore, 'arn:x');
  assert.strictEqual(account, 'tenant-1');
  console.log('✅ resolveQuotaAccount prefers channel');
}

async function testResolveAccountFromJwt() {
  console.log('🔍 Testing: resolveQuotaAccount falls back to req.token.accountId');
  const channelStore = { get: async () => ({ arn: 'arn:x' }) }; // no accountId
  const req = { token: { accountId: 'jwt-tenant' } };
  const account = await resolveQuotaAccount(req, channelStore, 'arn:x');
  assert.strictEqual(account, 'jwt-tenant');
  console.log('✅ resolveQuotaAccount falls back to JWT');
}

async function testResolveAccountDefault() {
  console.log('🔍 Testing: resolveQuotaAccount returns default when nothing set');
  const channelStore = { get: async () => null };
  const req = {};
  const account = await resolveQuotaAccount(req, channelStore, 'arn:x');
  assert.strictEqual(account, 'default');
  console.log('✅ resolveQuotaAccount defaults');
}

async function testResolveAccountChannelLookupError() {
  console.log('🔍 Testing: resolveQuotaAccount tolerates channelStore errors');
  const channelStore = { get: async () => { throw new Error('redis down'); } };
  const req = { token: { accountId: 'jwt-tenant' } };
  const account = await resolveQuotaAccount(req, channelStore, 'arn:x');
  assert.strictEqual(account, 'jwt-tenant', 'should fall through to JWT on channel lookup error');
  console.log('✅ resolveQuotaAccount tolerates channel errors');
}

// Run all tests
async function main() {
  console.log('🧪 Quota Middleware Tests\n');

  try {
    await testStreamQuotaAllowed();
    await testStreamQuotaExceeded();
    await testStreamQuotaMissingEnforcer();
    await testStreamQuotaFailOpen();
    await testStreamQuotaUrlDecoding();
    await testViewerQuotaAllowed();
    await testViewerQuotaExceeded();
    await testViewerQuotaMissingEnforcer();
    await testViewerQuotaFailOpen();
    await testViewerQuotaUrlDecoding();
    await testResolveAccountFromChannel();
    await testResolveAccountFromJwt();
    await testResolveAccountDefault();
    await testResolveAccountChannelLookupError();

    console.log('\n📊 All tests passed');
    process.exit(0);
  } catch (err) {
    console.error('\n❌ Test failed:', err.message);
    console.error(err.stack);
    process.exit(1);
  }
}

if (require.main === module) {
  main();
}

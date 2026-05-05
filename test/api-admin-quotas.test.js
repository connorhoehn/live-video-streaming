const { describe, it, beforeEach } = require('node:test');
const assert = require('node:assert');

describe('Admin quota endpoints', () => {
  let mockReq;
  let mockRes;
  let responseData;
  let responseStatus;

  beforeEach(() => {
    mockReq = { query: {}, body: {} };
    responseData = null;
    responseStatus = 200;
    mockRes = {
      status: (code) => {
        responseStatus = code;
        return mockRes;
      },
      json: (data) => {
        responseData = data;
        return mockRes;
      }
    };
  });

  describe('GET /api/admin/quotas', () => {
    it('returns 503 when quotaEnforcer is not available', async () => {
      const { getQuotas } = require('../src/api/admin/quotas');
      const handler = getQuotas({});

      await handler(mockReq, mockRes);

      assert.strictEqual(responseStatus, 503);
      assert.deepStrictEqual(responseData, { error: 'Quota enforcer not available' });
    });

    it('returns usage for default account when no account specified', async () => {
      const mockQuotaEnforcer = {
        getUsage: async (account) => {
          assert.strictEqual(account, 'default');
          return {
            account: 'default',
            usage: { streams: 5, viewers: 100 },
            limits: { MAX_CONCURRENT_STREAMS: 10, MAX_VIEWERS_PER_CHANNEL: 200 }
          };
        }
      };

      const { getQuotas } = require('../src/api/admin/quotas');
      const handler = getQuotas({ quotaEnforcer: mockQuotaEnforcer });

      await handler(mockReq, mockRes);

      assert.strictEqual(responseStatus, 200);
      assert.strictEqual(responseData.account, 'default');
      assert.deepStrictEqual(responseData.usage, { streams: 5, viewers: 100 });
    });

    it('returns usage for specified account from query params', async () => {
      mockReq.query.account = 'acme-corp';

      const mockQuotaEnforcer = {
        getUsage: async (account) => {
          assert.strictEqual(account, 'acme-corp');
          return {
            account: 'acme-corp',
            usage: { streams: 20, viewers: 500 },
            limits: { MAX_CONCURRENT_STREAMS: 50, MAX_VIEWERS_PER_CHANNEL: 1000 }
          };
        }
      };

      const { getQuotas } = require('../src/api/admin/quotas');
      const handler = getQuotas({ quotaEnforcer: mockQuotaEnforcer });

      await handler(mockReq, mockRes);

      assert.strictEqual(responseStatus, 200);
      assert.strictEqual(responseData.account, 'acme-corp');
      assert.strictEqual(responseData.usage.streams, 20);
    });

    it('returns 500 when getUsage throws', async () => {
      const mockQuotaEnforcer = {
        getUsage: async () => {
          throw new Error('Database connection failed');
        }
      };

      const { getQuotas } = require('../src/api/admin/quotas');
      const handler = getQuotas({ quotaEnforcer: mockQuotaEnforcer });

      await handler(mockReq, mockRes);

      assert.strictEqual(responseStatus, 500);
      assert.strictEqual(responseData.error, 'Database connection failed');
    });
  });

  describe('PUT /api/admin/quotas', () => {
    it('returns 503 when quotaEnforcer is not available', async () => {
      const { setQuotas } = require('../src/api/admin/quotas');
      const handler = setQuotas({});

      await handler(mockReq, mockRes);

      assert.strictEqual(responseStatus, 503);
      assert.deepStrictEqual(responseData, { error: 'Quota enforcer not available' });
    });

    it('returns 400 when account is missing', async () => {
      mockReq.body = { limits: { MAX_CONCURRENT_STREAMS: 10 } };

      const { setQuotas } = require('../src/api/admin/quotas');
      const handler = setQuotas({ quotaEnforcer: {} });

      await handler(mockReq, mockRes);

      assert.strictEqual(responseStatus, 400);
      assert.deepStrictEqual(responseData, { error: 'account and limits required' });
    });

    it('returns 400 when limits is missing', async () => {
      mockReq.body = { account: 'test-account' };

      const { setQuotas } = require('../src/api/admin/quotas');
      const handler = setQuotas({ quotaEnforcer: {} });

      await handler(mockReq, mockRes);

      assert.strictEqual(responseStatus, 400);
      assert.deepStrictEqual(responseData, { error: 'account and limits required' });
    });

    it('returns 400 when body is undefined', async () => {
      mockReq.body = undefined;

      const { setQuotas } = require('../src/api/admin/quotas');
      const handler = setQuotas({ quotaEnforcer: {} });

      await handler(mockReq, mockRes);

      assert.strictEqual(responseStatus, 400);
      assert.deepStrictEqual(responseData, { error: 'account and limits required' });
    });

    it('sets quota limits and returns success', async () => {
      mockReq.body = {
        account: 'test-account',
        limits: { MAX_CONCURRENT_STREAMS: 20, MAX_VIEWERS_PER_CHANNEL: 500 }
      };

      let calledWith = null;
      const mockQuotaEnforcer = {
        setAccountQuota: (account, limits) => {
          calledWith = { account, limits };
        }
      };

      const { setQuotas } = require('../src/api/admin/quotas');
      const handler = setQuotas({ quotaEnforcer: mockQuotaEnforcer });

      await handler(mockReq, mockRes);

      assert.strictEqual(responseStatus, 200);
      assert.deepStrictEqual(responseData, {
        ok: true,
        account: 'test-account',
        limits: { MAX_CONCURRENT_STREAMS: 20, MAX_VIEWERS_PER_CHANNEL: 500 }
      });
      assert.deepStrictEqual(calledWith, {
        account: 'test-account',
        limits: { MAX_CONCURRENT_STREAMS: 20, MAX_VIEWERS_PER_CHANNEL: 500 }
      });
    });

    it('returns 500 when setAccountQuota throws', async () => {
      mockReq.body = {
        account: 'test-account',
        limits: { MAX_CONCURRENT_STREAMS: 10 }
      };

      const mockQuotaEnforcer = {
        setAccountQuota: () => {
          throw new Error('Redis connection failed');
        }
      };

      const { setQuotas } = require('../src/api/admin/quotas');
      const handler = setQuotas({ quotaEnforcer: mockQuotaEnforcer });

      await handler(mockReq, mockRes);

      assert.strictEqual(responseStatus, 500);
      assert.strictEqual(responseData.error, 'Redis connection failed');
    });
  });
});

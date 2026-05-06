'use strict';

const { randomUUID } = require('crypto');
const log = require('../log').child({ subsystem: 'pool-replenish' });

const DEFAULTS = {
  POOL_MIN_CHANNELS: 3,
  POOL_MIN_STAGES: 3,
  POOL_MIN_ROOMS: 5,
  POOL_INTERVAL_MS: 5 * 60 * 1000,
};

class PoolReplenishWorker {
  constructor({ poolService, channelStore, targets, intervalMs } = {}) {
    this.poolService = poolService;
    this.channelStore = channelStore;
    this.targets = {
      CHANNEL: targets && targets.CHANNEL != null ? targets.CHANNEL : (parseInt(process.env.POOL_MIN_CHANNELS) || DEFAULTS.POOL_MIN_CHANNELS),
      STAGE:   targets && targets.STAGE   != null ? targets.STAGE   : (parseInt(process.env.POOL_MIN_STAGES)   || DEFAULTS.POOL_MIN_STAGES),
      ROOM:    targets && targets.ROOM    != null ? targets.ROOM    : (parseInt(process.env.POOL_MIN_ROOMS)    || DEFAULTS.POOL_MIN_ROOMS),
    };
    this._intervalMs = intervalMs != null ? intervalMs : (parseInt(process.env.POOL_INTERVAL_MS) || DEFAULTS.POOL_INTERVAL_MS);
    this._timer = null;
  }

  async run() {
    try {
      const { poolService, channelStore } = this;
      const results = {};

      results.CHANNEL = await poolService.replenish('CHANNEL', this.targets.CHANNEL, async () => {
        const ch = await channelStore.create({ name: `pool-${Date.now()}` });
        return ch.arn;
      });

      results.STAGE = await poolService.replenish('STAGE', this.targets.STAGE, async () => {
        return `stage_${randomUUID()}`;
      });

      results.ROOM = await poolService.replenish('ROOM', this.targets.ROOM, async () => {
        return `room_${randomUUID()}`;
      });

      const depths = await poolService.allDepths().catch(() => ({}));
      log.info({ added: results, depths }, 'pool replenishment cycle done');
      return { added: results, depths };
    } catch (err) {
      log.error({ err: err.message }, 'pool replenishment failed');
      return {};
    }
  }

  start() {
    this.run().catch(() => {});
    this._timer = setInterval(() => this.run(), this._intervalMs);
    log.info({ intervalMs: this._intervalMs, targets: this.targets }, 'pool replenish worker started');
    return this;
  }

  stop() {
    if (this._timer) {
      clearInterval(this._timer);
      this._timer = null;
    }
  }
}

module.exports = PoolReplenishWorker;

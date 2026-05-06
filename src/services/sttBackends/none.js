'use strict';
// No-op STT backend — use when STT_BACKEND=none (default).
class NoneBackend {
  get name() { return 'none'; }
  async start() {}
  async stop() {}
  async transcribe() { return null; }
}
module.exports = NoneBackend;

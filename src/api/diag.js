module.exports = (dependencies) => async (req, res) => {
  const tm = dependencies.transportManager;
  const entries = [];
  for (const [id, info] of tm.transports) {
    const t = info.transport;
    const consumers = [];
    const producers = [];

    const producerMap = (t.appData && t.appData.producers) || new Map();
    const consumerMap = (t.appData && t.appData.consumers) || new Map();

    for (const p of producerMap.values()) {
      producers.push({ id: p.id, kind: p.kind, paused: p.paused });
    }
    for (const c of consumerMap.values()) {
      consumers.push({ id: c.id, kind: c.kind, paused: c.paused, producerPaused: c.producerPaused });
    }

    let stats = null;
    try { stats = await t.getStats(); } catch (_) {}
    entries.push({
      id,
      type: info.type,
      iceState: t.iceState,
      dtlsState: t.dtlsState,
      producerCount: producers.length,
      consumerCount: consumers.length,
      producers,
      consumers,
      bytesRecv: stats?.[0]?.bytesReceived,
      bytesSent: stats?.[0]?.bytesSent
    });
  }
  res.json(entries);
};

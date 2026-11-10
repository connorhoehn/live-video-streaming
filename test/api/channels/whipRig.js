'use strict';
/**
 * Inert media layer for WHIP route tests: a TransportManager stand-in that
 * keeps the same transport-map contract as src/managers/TransportManager.js
 * (entries keyed by transport id, removed by the transport's close observer)
 * plus the real RoomManager. No mediasoup.
 */

const { EventEmitter } = require('node:events');
const RoomManager = require('../../../src/managers/RoomManager');

const OFFER = `v=0
o=- 123 123 IN IP4 0.0.0.0
s=-
t=0 0
a=group:BUNDLE 0 1
a=msid-semantic: WMS fixture
a=ice-ufrag:fixture
a=ice-pwd:fixturepassword1234567890
a=fingerprint:sha-256 AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99
a=setup:actpass
m=audio 9 UDP/TLS/RTP/SAVPF 111
c=IN IP4 0.0.0.0
a=mid:0
a=sendonly
a=rtcp-mux
a=rtpmap:111 opus/48000/2
a=ssrc:1000 cname:fixture
m=video 9 UDP/TLS/RTP/SAVPF 96
c=IN IP4 0.0.0.0
a=mid:1
a=sendonly
a=rtcp-mux
a=rtpmap:96 VP8/90000
a=ssrc:2000 cname:fixture
`;

function makeWhipRig(arn) {
  let serial = 0;
  let current = new RoomManager();
  const transports = new Map();
  const producers = new Map();
  const deferred = [];

  const rig = {
    // When true, transport.close() queues its close observer instead of
    // firing it synchronously (real mediasoup may fire it later).
    deferClose: false,
    flushDeferredCloses() { while (deferred.length) deferred.shift()(); },
    reset() {
      current = new RoomManager();
      transports.clear();
      producers.clear();
      deferred.length = 0;
      rig.deferClose = false;
    },
    roomManager: new Proxy({}, {
      get(_, key) {
        const v = current[key];
        return typeof v === 'function' ? v.bind(current) : v;
      },
    }),
    transportManager: {
      transports,
      async createProducerTransport({ roomId, participantId }) {
        const id = `transport-${++serial}`;
        const observer = new EventEmitter();
        const transport = {
          id, observer, closed: false, dtlsState: 'connected', appData: { producers: new Map() },
          close() {
            if (this.closed) return;
            this.closed = true;
            // As in mediasoup, closing a transport closes its producers.
            for (const p of this.appData.producers.values()) p.close();
            const fire = () => observer.emit('close');
            if (rig.deferClose) deferred.push(fire); else fire();
          },
        };
        // createdAt is strictly increasing so "newest session" is
        // deterministic even when two publishes land in the same millisecond.
        transports.set(id, { transport, type: 'producer', roomId, participantId, createdAt: new Date(Date.now() + serial) });
        observer.once('close', () => transports.delete(id));
        return {
          id,
          iceParameters: { usernameFragment: 'fixture', password: 'fixturepassword' },
          iceCandidates: [{ foundation: 'udp', priority: 1, ip: '127.0.0.1', port: 20000, type: 'host', protocol: 'udp' }],
          dtlsParameters: { role: 'auto', fingerprints: [{ algorithm: 'sha-256', value: 'AA:BB:CC' }] },
          transport,
        };
      },
      async connectTransport() {},
      async createProducer(transportId, data) {
        const producer = {
          id: `producer-${++serial}`, ...data, closed: false, transportId,
          observer: new EventEmitter(), on() {}, off() {}, async enableTraceEvent() {},
          close() { if (!this.closed) { this.closed = true; this.observer.emit('close'); } },
        };
        producers.set(producer.id, producer);
        const entry = transports.get(transportId);
        if (entry) entry.transport.appData.producers.set(producer.id, producer);
        return producer;
      },
      getProducer(id) { return producers.get(id); },
      getTransport(id) { return transports.get(id); },
      getTransportForProducer(producerId) {
        const p = producers.get(producerId);
        return (p && transports.get(p.transportId)) || null;
      },
      getTransportsByParticipant() {
        const out = {};
        for (const [id, e] of transports) {
          if (!e.participantId) continue;
          (out[e.participantId] = out[e.participantId] || []).push({ id, type: e.type, roomId: e.roomId });
        }
        return out;
      },
      async closeTransport(id) {
        const e = transports.get(id);
        if (!e) return false;
        e.transport.close();
        return true;
      },
    },
  };
  void arn;
  return rig;
}

module.exports = { makeWhipRig, OFFER };

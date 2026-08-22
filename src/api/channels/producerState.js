// Producer-state primitive — server-authoritative track state propagation.
//
// Generic state envelope on each producer; PATCH endpoint to update it;
// stage-WS `producer.state-changed` frame fans out the change so every
// subscriber re-renders. Initial state replays alongside `producer.added`
// for late-joiners.
//
// Whitelist is intentionally narrow at v1 (`muted: boolean`). The schema
// is forward-compatible — new fields go on the same envelope, the same
// PATCH endpoint, the same stage-WS frame. Consumers that don't know a
// field ignore it.

'use strict';

// Defensive metrics require — boot-order safe (mirrors auth/participantTokens.js).
let _metrics;
function metrics() {
  if (_metrics !== undefined) return _metrics;
  try { _metrics = require('../../observability/metrics'); }
  catch (_) { _metrics = null; }
  return _metrics;
}
function obs(o) {
  const m = metrics();
  if (m && typeof m.observeProducerStatePatch === 'function') {
    try { m.observeProducerStatePatch(o); } catch (_) { /* */ }
  }
}

// Whitelist of patchable state fields and their validators. Unknown fields
// → 400. Field-level validators return either {ok: true, value} or
// {ok: false, error}.
const PATCH_FIELDS = {
  muted: {
    validate(v) {
      return typeof v === 'boolean'
        ? { ok: true, value: v }
        : { ok: false, error: 'muted must be a boolean' };
    },
  },
};

// Initial state every producer starts in. Fields added here MUST also be
// added to PATCH_FIELDS if they should be runtime-mutable.
function defaultState() {
  return { muted: false };
}

// Find { producer, participantId, kind } given the arn + producerId via
// roomManager (the canonical owner index). Returns null if the producer
// doesn't live on this pod.
function lookupProducer(deps, arn, producerId) {
  const room = deps.roomManager && deps.roomManager.getRoom && deps.roomManager.getRoom(arn);
  if (!room) return null;
  for (const [pid, participant] of room.participants.entries()) {
    if (!participant.producers || !participant.producers.has(producerId)) continue;
    const entry = participant.producers.get(producerId);
    const producer = deps.transportManager
      && deps.transportManager.getProducer
      && deps.transportManager.getProducer(producerId);
    if (!producer) return null;
    return { producer, participantId: pid, kind: entry && entry.kind };
  }
  return null;
}

// Token claim → caller's canonical participant identity. Wave 5 prefers
// `mid`; legacy tokens fall back to `participantId`. Either matches the
// producer owner's `participantId` (set at WHIP-create time) since the
// server-side `participantId` IS the `mid` post-Wave-5.
function callerIdentity(reqToken) {
  if (!reqToken) return null;
  return reqToken.mid || reqToken.participantId || null;
}

// Read the current state envelope; supplies defaults for producers that
// pre-date the state primitive (defensive — newly-spawned producers will
// always carry `appData.state` from the WHIP path).
function readState(producer) {
  if (!producer || !producer.appData) return defaultState();
  if (!producer.appData.state) producer.appData.state = defaultState();
  return producer.appData.state;
}

// Compute the diff between current and patched state. Returns the list of
// keys that actually changed. Idempotent: patching the same value is a
// no-op (no stage-WS emit).
function diffKeys(current, patch) {
  const changed = [];
  for (const k of Object.keys(patch)) {
    if (current[k] !== patch[k]) changed.push(k);
  }
  return changed;
}

// Apply side effects driven by state changes. Currently: `muted` true →
// producer.pause(), false → producer.resume(). Mediasoup propagates the
// pause to all consumers automatically, but we still emit a stage-WS
// frame so the UI updates without round-tripping the consumer pause.
async function applySideEffects(producer, changedKeys, newState, deps) {
  for (const k of changedKeys) {
    if (k === 'muted') {
      if (newState.muted) {
        if (typeof producer.pause === 'function' && !producer.paused) {
          await producer.pause();
        }
      } else {
        if (typeof producer.resume === 'function' && producer.paused) {
          await producer.resume();
        }
        // Camera back ON: paused-then-resumed video consumers sit on a
        // dead decoder until a NEW keyframe arrives — mediasoup does not
        // request one on producer.resume(), so the peer's re-mounted
        // <video> stayed at videoWidth 0 forever (camera-off → on left
        // remote tiles blank). Mirror RecordingManager's pattern:
        // immediate PLI + staggered retries for slow encoders.
        if (producer.kind === 'video') {
          requestConsumersKeyFrame(deps, producer.id);
        }
      }
    }
  }
}

// Walk every live transport's consumer map and PLI the ones consuming
// this producer. Fire-and-forget with staggered retries (the publisher's
// encoder may need a beat to restart after track re-enable).
function requestConsumersKeyFrame(deps, producerId) {
  const tm = deps && deps.transportManager;
  if (!tm || !tm.transports) return;
  const kick = () => {
    for (const [, info] of tm.transports) {
      const consumers = info && info.transport && info.transport.appData
        && info.transport.appData.consumers;
      if (!consumers) continue;
      for (const [, consumer] of consumers) {
        if (consumer.producerId !== producerId) continue;
        try {
          if (typeof consumer.requestKeyFrame === 'function') consumer.requestKeyFrame();
        } catch (_) { /* best-effort */ }
      }
    }
  };
  kick();
  setTimeout(kick, 700);
  setTimeout(kick, 1500);
}

// PATCH /api/channels/:arn/producers/:producerId/state
//
// Body: subset of PATCH_FIELDS keys. Owner-only (JWT mid/participantId
// must match producer owner). Idempotent. Returns the full current
// state envelope.
function patchProducerState(deps) {
  return async function handler(req, res) {
    const t0 = process.hrtime.bigint();
    const dur = () => Number(process.hrtime.bigint() - t0) / 1e9;
    const arn = decodeURIComponent(req.params.arn);
    const producerId = req.params.producerId;
    const caller = callerIdentity(req.token);
    if (!caller && req.authMode !== 'admin') {
      obs({ outcome: 'denied', durationSec: dur() });
      return res.status(401).json({ error: 'missing token claim' });
    }

    const found = lookupProducer(deps, arn, producerId);
    if (!found) {
      // 404 with X-SFU-Node hint mirrors the disconnect-session shape so
      // the caller can re-route to the owning pod.
      if (deps.nodeId) res.setHeader('X-SFU-Node', deps.nodeId);
      obs({ outcome: 'not_found', durationSec: dur() });
      return res.status(404).json({ error: 'producer not found on this pod', producerId });
    }
    // Admin tokens (req.authMode === 'admin', arn === '*') bypass the
    // owner check — useful for moderator-driven force-mute. JWT
    // participant tokens must match the producer's owner.
    if (req.authMode !== 'admin' && found.participantId !== caller) {
      obs({ outcome: 'denied', durationSec: dur() });
      return res.status(403).json({
        error: 'producer not owned by caller',
        producerId,
      });
    }

    const body = req.body || {};
    const patch = {};
    for (const [field, value] of Object.entries(body)) {
      const def = PATCH_FIELDS[field];
      if (!def) {
        obs({ field, outcome: 'validation_error', durationSec: dur() });
        return res.status(400).json({ error: `unknown state field: ${field}` });
      }
      const v = def.validate(value);
      if (!v.ok) {
        obs({ field, outcome: 'validation_error', durationSec: dur() });
        return res.status(400).json({ error: v.error });
      }
      patch[field] = v.value;
    }

    const current = readState(found.producer);
    const changed = diffKeys(current, patch);
    const merged = { ...current, ...patch };

    if (changed.length > 0) {
      try {
        await applySideEffects(found.producer, changed, merged, deps);
      } catch (err) {
        obs({ field: changed[0], outcome: 'error', durationSec: dur() });
        return res.status(500).json({ error: `apply failed: ${err && err.message}` });
      }
      found.producer.appData.state = merged;

      if (deps.streamEventsHub && typeof deps.streamEventsHub.emit === 'function') {
        deps.streamEventsHub.emit(arn, 'producer.state-changed', {
          producerId,
          participantId: found.participantId,
          kind: found.kind || null,
          state: merged,
        });
      }
      // One observation per PATCH; emit-side fanout-by-kind counter is
      // tracked inside observeProducerStatePatch when outcome === 'changed'.
      for (const f of changed) {
        obs({ field: f, outcome: 'changed', kind: found.kind, durationSec: dur() });
      }
    } else {
      // No-op patch — still record so dashboards can see idempotency rate.
      const onlyField = Object.keys(patch)[0] || 'unknown';
      obs({ field: onlyField, outcome: 'idempotent', durationSec: dur() });
    }

    return res.status(200).json({
      producerId,
      participantId: found.participantId,
      kind: found.kind || null,
      state: merged,
      changed: changed.length > 0,
    });
  };
}

module.exports = {
  patchProducerState,
  defaultState,
  // exported for tests
  _internals: { lookupProducer, readState, diffKeys, PATCH_FIELDS },
};

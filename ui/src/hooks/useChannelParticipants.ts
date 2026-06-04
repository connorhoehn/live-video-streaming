// useChannelParticipants — discovers all producers in a channel and opens
// one targeted WHEP RTCPeerConnection per participantId, returning a list
// of MediaStream-backed participant entries suitable for HangoutLayout.
//
// Design notes:
//   - Discovery: GET /api/channels/:arn/producers every 3s while arn is set.
//     Cheap polling beats wiring a WebSocket for the studio MVP; we move to
//     event-driven discovery when this hook is reused on more surfaces.
//   - One WHEP per participant (not per producer-kind). The SFU's WHEP
//     handler accepts `?participantId=X` and returns BOTH the audio and
//     video producers of that participant in a single SDP. One PC, one
//     MediaStream — simpler lifecycle than per-kind connections.
//   - Lifecycle:
//       * new participant in list → open WHEP, register stream
//       * existing participant → no-op (stream already attached)
//       * disappeared participant → close PC, drop stream
//     Strict cleanup on unmount or arn change so we don't leak peer
//     connections across navigation.

import { useEffect, useRef, useState } from 'react';
import { api, whepPublish, whepTeardown } from '../lib/api';
import { pickEndpoint } from '../lib/endpoints';

export interface RemoteParticipant {
  id: string;
  stream: MediaStream | null;
  hasAudio: boolean;
  hasVideo: boolean;
  /** v3.1 — tile-level connection state. `live` means WHEP completed
   *  and tracks are flowing. `connecting` means we've seen the
   *  participant in /producers but the WHEP is still in flight
   *  (likely retrying 425). `reconnecting` is a future state for
   *  ICE-flip recovery. The HangoutRoom tile renders a "Connecting
   *  Bob…" overlay for non-live entries instead of showing a black
   *  square. */
  state: 'connecting' | 'live' | 'reconnecting' | 'failed';
}

interface ParticipantSubscription {
  pc: RTCPeerConnection;
  stream: MediaStream;
  resourceUrl: string | null;
}

const POLL_INTERVAL_MS = 3000;

export function useChannelParticipants(
  arn: string,
  excludeParticipantId?: string,
): RemoteParticipant[] {
  const [participants, setParticipants] = useState<RemoteParticipant[]>([]);

  // Mutable index of live subscriptions. Kept in a ref so the polling
  // callback can compare-and-modify across renders without re-creating
  // the subscription map.
  const subsRef = useRef<Map<string, ParticipantSubscription>>(new Map());

  // Monotonic poll-tick counter. Every poll captures the value at its
  // start; before writing state, it checks the current value matches.
  // Stops a slow tick (blocked on N WHEP handshakes that each take
  // seconds to time out) from overwriting a faster subsequent tick
  // that already saw the producer list go empty — the user-facing bug
  // was: close 5 publishers, open a fresh tab, see 5 stuck "Connecting"
  // tiles for ~25s because old polls still resolved with stale presentIds.
  const tickIdRef = useRef(0);

  useEffect(() => {
    if (!arn) {
      // Tear down all on arn clear.
      for (const [, sub] of subsRef.current) closeSubscription(sub);
      subsRef.current.clear();
      setParticipants([]);
      return;
    }

    let cancelled = false;

    async function openWhepFor(participantId: string): Promise<ParticipantSubscription | null> {
      const stream = new MediaStream();
      const pc = new RTCPeerConnection({ iceServers: [] });
      pc.addTransceiver('video', { direction: 'recvonly' });
      pc.addTransceiver('audio', { direction: 'recvonly' });
      pc.addEventListener('track', (ev) => { stream.addTrack(ev.track); });

      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);

      // Wait briefly for ICE to gather a few candidates; non-trickle WHEP.
      await new Promise<void>((resolve) => {
        if (pc.iceGatheringState === 'complete') return resolve();
        const t = setTimeout(resolve, 1500);
        pc.addEventListener('icegatheringstatechange', () => {
          if (pc.iceGatheringState === 'complete') { clearTimeout(t); resolve(); }
        });
      });

      // Resolve endpoint (same logic as useWhep). The participantId query
      // routes the SFU's WHEP handler at this pod to return tracks for
      // exactly one publisher.
      const pick = await pickEndpoint().catch(() => null);
      const base = pick && !pick.self && pick.url && pick.url !== window.location.origin ? pick.url : '';
      const enc = encodeURIComponent(arn);
      const partEnc = encodeURIComponent(participantId);
      const url = `${base}/api/channels/${enc}/whep?participantId=${partEnc}`;

      const sdp = pc.localDescription?.sdp;
      if (!sdp) { try { pc.close(); } catch { /* ignore */ } return null; }

      try {
        const { answerSdp, location } = await whepPublish(url, sdp);
        await pc.setRemoteDescription({ type: 'answer', sdp: answerSdp });
        return { pc, stream, resourceUrl: location };
      } catch {
        try { pc.close(); } catch { /* ignore */ }
        return null;
      }
    }

    async function poll() {
      if (cancelled) return;
      // Stamp THIS tick. Any setParticipants below first checks the
      // ref is still ours — late-resolving slow polls become no-ops
      // so they can't overwrite a faster newer tick's empty-list result.
      const myTickId = ++tickIdRef.current;
      const safeSetParticipants = (next: RemoteParticipant[]) => {
        if (cancelled) return;
        if (tickIdRef.current !== myTickId) return; // a newer tick already wrote
        setParticipants(next);
      };
      let producers;
      try {
        const r = await api.listChannelProducers(arn);
        producers = r.producers;
      } catch { return; }
      if (cancelled) return;

      // Aggregate producers into a set of participantIds present in the
      // channel, excluding the caller's own id when supplied.
      const presentIds = new Set<string>();
      const kindsByPart = new Map<string, Set<string>>();
      for (const p of producers) {
        if (excludeParticipantId && p.participantId === excludeParticipantId) continue;
        presentIds.add(p.participantId);
        const set = kindsByPart.get(p.participantId) ?? new Set<string>();
        set.add(p.kind);
        kindsByPart.set(p.participantId, set);
      }

      // Publish a "connecting" snapshot FIRST so the UI shows a tile
      // for the participant the moment we know they exist — even while
      // the WHEP handshake is in flight (425 retries can take seconds
      // under saturated dev-ICE). Without this the user sees nothing
      // for the participant for up to 5s; with it, the tile renders
      // "Connecting Bob…" immediately and swaps to the live stream
      // when WHEP completes.
      const connectingSnapshot = (): RemoteParticipant[] => {
        const out: RemoteParticipant[] = [];
        for (const id of presentIds) {
          const kinds = kindsByPart.get(id) ?? new Set<string>();
          const sub = subsRef.current.get(id);
          out.push({
            id,
            stream: sub ? sub.stream : null,
            hasAudio: kinds.has('audio'),
            hasVideo: kinds.has('video'),
            state: sub ? 'live' : 'connecting',
          });
        }
        return out;
      };
      // Emit before we await any WHEP — so a fresh participant shows
      // up in the grid as "connecting" within the current tick.
      safeSetParticipants(connectingSnapshot());

      // Add new participants.
      for (const id of presentIds) {
        if (subsRef.current.has(id)) continue;
        // eslint-disable-next-line no-await-in-loop
        const sub = await openWhepFor(id);
        if (cancelled) { if (sub) closeSubscription(sub); return; }
        if (sub) {
          subsRef.current.set(id, sub);
          // Re-emit so the tile flips from connecting → live as each
          // WHEP completes, instead of waiting for the whole batch.
          safeSetParticipants(connectingSnapshot());
        }
      }

      // Drop departed participants.
      for (const [id, sub] of subsRef.current) {
        if (presentIds.has(id)) continue;
        closeSubscription(sub);
        subsRef.current.delete(id);
      }

      // Final snapshot of the tick — building from scratch is cheap
      // (N≤16) and keeps the rendered list strictly in sync with the
      // live subs map.
      safeSetParticipants(connectingSnapshot());
    }

    void poll();
    const timer = window.setInterval(() => { void poll(); }, POLL_INTERVAL_MS);

    return () => {
      cancelled = true;
      window.clearInterval(timer);
      for (const [, sub] of subsRef.current) closeSubscription(sub);
      subsRef.current.clear();
    };
  }, [arn, excludeParticipantId]);

  return participants;
}

function closeSubscription(sub: ParticipantSubscription): void {
  if (sub.resourceUrl) void whepTeardown(sub.resourceUrl);
  try { sub.pc.close(); } catch { /* ignore */ }
  for (const track of sub.stream.getTracks()) { try { track.stop(); } catch { /* ignore */ } }
}

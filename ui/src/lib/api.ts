// Thin fetch wrapper + typed endpoint helpers. Mirrors the contract from
// public/admin/shared/api.js so we can swap the vanilla Studio for this SPA
// without server-side changes.

import { getToken, clearToken } from './storage';

export class ApiError extends Error {
  /**
   * Parsed response body when the server returned application/json (e.g.
   * 409 from /compose returns `{ composeJobId, status }` so the caller can
   * recover the in-flight job instead of re-POSTing). Falls back to the
   * raw text snippet otherwise. `null` for network failures.
   */
  public body?: unknown;
  constructor(public msg: string, public status: number, public path: string, body?: unknown) {
    super(`${msg} @ ${path} (${status})`);
    this.body = body;
  }
}


interface CallOpts extends Omit<RequestInit, 'body'> {
  body?: unknown;
}

async function call<T = unknown>(path: string, opts: CallOpts = {}, auth?: string): Promise<T> {
  const headers = new Headers(opts.headers);
  // No stored token means no bearer at all (never a default): the server
  // answers 401 and the dashboard shows its sign-in state.
  const bearer = auth ?? getToken();
  if (bearer) headers.set('Authorization', `Bearer ${bearer}`);
  let body: BodyInit | undefined;
  if (opts.body !== undefined) {
    if (typeof opts.body === 'string' || opts.body instanceof FormData || opts.body instanceof Blob) {
      body = opts.body as BodyInit;
    } else {
      headers.set('Content-Type', 'application/json');
      body = JSON.stringify(opts.body);
    }
  }
  let r: Response;
  try { r = await fetch(path, { ...opts, headers, body }); }
  catch (e) { throw new ApiError(`Network error: ${(e as Error).message}`, 0, path); }
  // A stored token the server refuses is dropped, which brings the sign-in
  // state back; there is no fallback token to retry with.
  if (r.status === 401 && !auth && bearer) clearToken();
  if (!r.ok) {
    const text = await r.text().catch(() => '');
    let parsed: unknown = undefined;
    const ct = r.headers.get('content-type') || '';
    if (ct.includes('application/json') && text) {
      try { parsed = JSON.parse(text); } catch { /* fall through to text */ }
    }
    throw new ApiError(
      `${r.status} ${r.statusText}`.trim() + (text ? ` — ${text.slice(0, 200)}` : ''),
      r.status,
      path,
      parsed ?? (text || undefined),
    );
  }
  if (r.status === 204) return null as T;
  const ct = r.headers.get('content-type') || '';
  return (ct.includes('application/json') ? r.json() : r.text()) as Promise<T>;
}

// Stream-key auth variant — for endpoints scoped to a channel where the
// caller proves possession of the channel's stream key (e.g. webhook config,
// recording config, taps). Falls back to admin token when no key is cached.
import { getKey } from './storage';
async function streamKeyCall<T = unknown>(arn: string, path: string, opts: CallOpts = {}): Promise<T> {
  const k = getKey(arn);
  return call<T>(path, opts, k || undefined);
}

// ---- typed endpoints ----

export interface Channel {
  arn: string;
  name: string;
  streamKey?: string;
  ingestEndpoint?: string;
  playbackUrl?: string;
  webhookUrl?: string;
  recordingConfiguration?: {
    enabled: boolean;
    destination: string;
    s3?: { bucket: string; region: string };
  };
  thumbnailConfig?: { enabled: boolean; intervalSeconds: number };
  concurrent_viewers?: number;
  _optimistic?: boolean;
  _error?: boolean;
}

export interface Endpoint {
  nodeId: string;
  url: string;
  connections?: number;
  cpu?: number;
  healthy: boolean;
  self?: boolean;
}

export interface IceConfig {
  iceServers: RTCIceServer[];
  iceTransportPolicy?: RTCIceTransportPolicy;
}

export interface Producer {
  id: string;
  kind: string;
  roomId: string;
  participantId: string;
  nodeId: string;
}

/** Shape returned by `GET /api/channels/:arn/producers`. */
export interface ChannelProducer {
  id: string;
  kind: 'audio' | 'video' | string;
  participantId: string;
  label: string | null;
  isPiped: boolean;
  /** v3.1 — DTLS state of the publisher's transport. `connected` means
   *  consumable; `new` / `connecting` are mid-handshake. */
  dtlsState?: 'new' | 'connecting' | 'connected' | 'closed' | 'failed';
}

/** Shape returned by `GET /api/channels/:arn/ready`. The green room
 *  uses this to render "N people are in this call" and to know whether
 *  to immediately enable the Join button (`ready`) or show a brief
 *  "Connecting peers…" hint (`pending`). */
export interface ChannelReady {
  state: 'empty' | 'pending' | 'ready';
  totalProducers: number;
  readyProducers: number;
  participants: Array<{
    participantId: string;
    kinds: string[];
    ready: boolean;
  }>;
}

export interface Tap {
  id?: string;
  tapId?: string;
  destination?: { type: string; target?: string; url?: string };
}

export interface RecordingSegment {
  url: string;
  size?: number;
}
export interface ComposedSegment {
  key?: string;
  url?: string;
  size?: number;
  legCount?: number;
  composedAt?: string;
}
/**
 * Final compose job status — matches GET
 * `/api/channels/:arn/recordings/:recordingId/compose/:composeJobId`.
 * `queued` / `running` are polling states; `ok` / `failed` are terminal.
 */
export interface ComposeJobStatus {
  composeJobId: string;
  status: 'queued' | 'running' | 'ok' | 'failed';
  progressPct?: number | null;
  composedSegment?: ComposedSegment;
  error?: string;
  stderrTail?: string;
  report?: {
    inputs: Array<{ legId: string; kept: boolean; reason?: string }>;
    gridCols?: number;
    gridRows?: number;
    ffmpegExitCode?: number;
    wallMs?: number;
    outputBytes?: number;
    outputProbedDurationMs?: number;
    repairedLegIds?: string[];
  };
}
/** Body returned by POST /compose (202). When a job is already in flight
 *  for this (arn, recordingId) the server returns the existing jobId, so
 *  duplicate clicks dedupe. */
export interface ComposeJobAccepted {
  composeJobId: string;
  status: 'queued' | 'running';
  pollUrl?: string;
}
export interface Recording {
  id?: string;
  recordingId?: string;
  startedAt?: string;
  endedAt?: string;
  createdAt?: string;
  durationMs?: number;
  sizeBytes?: number;
  destination?: string;
  url?: string;
  path?: string;
  location?: string;
  segments?: RecordingSegment[];
  /** Per-peer leg files (R2 multi-leg flow). */
  tracks?: RecordingTrack[];
  /** Grid composite — present only when N>=2 legs were composed. */
  composedSegment?: ComposedSegment;
  /** Latest compose stage outcome (server-side hint). */
  composeStatus?: 'queued' | 'running' | 'ok' | 'failed';
}

export interface RecordingTrack {
  legId?: string;
  participantId?: string;
  file?: string;
  key?: string;
  url?: string;
  sizeBytes?: number;
  size?: number;
  kind?: string;
  durationMs?: number;
}

export interface NodeInfo {
  id?: string;
  nodeId?: string;
  host?: string;
  address?: string;
  port?: number;
  self?: boolean;
}

export interface NodeHealth {
  nodeId?: string;
  status?: string;
  cpu?: number | string;
  memory?: number | string;
  transports?: { producers?: number; consumers?: number; transports?: number };
}

export interface ClusterSnapshotMember {
  nodeId: string;
  status: 'ALIVE' | 'SUSPECT' | 'DEAD' | string;
}
export interface IntegrationHealth {
  whipSuccessRate: number;
  fanoutSkewMax: number;
  recordingFinalizeP95Sec: number;
  admissionGateUtilization: number;
  composeQueueDepth?: number;
  screenSharePublishersActive?: number;
}
export interface ClusterSnapshot {
  members: ClusterSnapshotMember[];
  ownedLocally: number;
  orphanedTotal: number;
  duplicateClaimTotal: number;
  lockHeldLocally: number;
  integrationHealth?: IntegrationHealth;
  source: 'kernel' | 'redis' | 'none';
  ts: string;
}

export interface CleanupReport {
  stale_nodes?: { removed: { nodeId: string; ageSec: number }[]; kept: unknown[] };
  nodes?: { removed: { nodeId: string }[] };
  orphan_recordings?: { arn?: string; recordingId?: string }[];
  recordings?: { removed: { arn?: string; recordingId?: string }[] };
}

export interface DebugStatePipe {
  id: string;
  type: 'pipe';
  direction: string | null;
  localIp: string | null;
  localPort: number | null;
  sourceNode: string | null;
  destinationNode: string | null;
}

export interface DebugStateMesh {
  pipes: Record<string, { transportId?: string; failures?: number }>;
  pipedProducers: Array<{
    id: string;
    kind: string;
    roomId: string;
    sourceNode: string;
    originalProducerId: string;
  }>;
}

export interface DebugState {
  nodeId: string;
  uptime: number;
  rooms: Record<string, { participants: Array<{ id: string; producers: Array<{ id: string; kind: string; closed: boolean }> }> }>;
  transports: {
    total: number;
    byState: Record<string, number>;
    webrtc: unknown[];
    pipe: DebugStatePipe[];
  };
  producers: { total: number; alive: number; closed: number; list: unknown[] };
  consumers: { total: number; alive: number; paused: number; closed: number };
  mesh: DebugStateMesh;
  hls: { activeSessions: string[] };
}

export const api = {
  listChannels:   ()             => call<Channel[]>('/api/channels'),
  getChannel:     (arn: string)  => call<Channel>(`/api/channels/${encodeURIComponent(arn)}`),
  createChannel:  (name?: string, opts?: Pick<Channel, 'recordingConfiguration' | 'thumbnailConfig' | 'webhookUrl'>) =>
                    call<Channel>('/api/channels', { method: 'POST', body: { name, ...opts } }),
  deleteChannel:  (arn: string)  => call<unknown>(`/api/channels/${encodeURIComponent(arn)}`, { method: 'DELETE' }),
  rotateKey:      (arn: string)  => call<Channel>(`/api/channels/${encodeURIComponent(arn)}/keys/rotate`, { method: 'POST' }),
  listEndpoints:  ()             => call<Endpoint[]>('/api/endpoints'),
  iceServers:     ()             => call<IceConfig>('/api/ice-servers'),
  health:         ()             => call<{ nodeId: string; status: string }>('/api/health'),
  getChannelViewers: (arn: string) =>
    call<{ concurrent_viewers: number }>(`/api/channels/${encodeURIComponent(arn)}/viewers`),
  listChannelProducers: (arn: string) =>
    call<{ producers: ChannelProducer[] }>(`/api/channels/${encodeURIComponent(arn)}/producers`),
  // v3.1 — green-room readiness. Drives the pre-join "N people are in
  // this call" + Join-button gating. Returns 'empty' / 'pending' / 'ready'.
  channelReady: (arn: string) =>
    call<ChannelReady>(`/api/channels/${encodeURIComponent(arn)}/ready`),

  // Hangout participant join — mints a stage token (JWT with arn +
  // participantId claims) the FE feeds to useLVSHangout. In dev the
  // POST is unauthenticated (LVS_AUTH_BYPASS=true bypasses cognito);
  // in production a real cognito session would be required (and the
  // FE would not call this directly — platform-api would mint).
  joinHangout: (arn: string, body: { userId: string; displayName?: string; role?: 'publisher' | 'subscriber' }) =>
    call<{ token: string; participantId: string; websocketUrl?: string; expiresAt?: number; role?: string; displayName?: string }>(
      `/api/sessions/${encodeURIComponent(arn)}/join`,
      { method: 'POST', body },
    ),

  // dashboard-only
  listProducers:  ()             => call<Producer[]>('/api/producers'),
  listTaps:       (arn: string)  => call<Tap[]>(`/api/channels/${encodeURIComponent(arn)}/taps`),
  listRecordings: (arn: string)  => call<Recording[]>(`/api/channels/${encodeURIComponent(arn)}/recordings`),
  // Short-lived playback token for one channel. Recording media URLs carry it
  // as ?token= because <video src> / <img src> cannot send a Bearer header.
  mintPlaybackToken: (arn: string) =>
    call<{ token: string; expiresAt: string }>(
      `/api/channels/${encodeURIComponent(arn)}/playback-tokens`,
      { method: 'POST', body: { ttlSeconds: 3600 } },
    ),
  // POST /compose — returns 202 with the new (or existing in-flight) job.
  // Callers poll `getComposeJob` on the returned jobId until status is
  // 'ok' or 'failed'. Optional body lets the caller force a recompose
  // or filter which leg IDs go into the grid.
  composeRecording: (arn: string, recordingId: string, body?: { force?: boolean; include?: string[]; minLegDurationMs?: number }) =>
    call<ComposeJobAccepted>(
      `/api/channels/${encodeURIComponent(arn)}/recordings/${encodeURIComponent(recordingId)}/compose`,
      { method: 'POST', body: body ?? {} },
    ),
  getComposeJob: (arn: string, recordingId: string, composeJobId: string) =>
    call<ComposeJobStatus>(
      `/api/channels/${encodeURIComponent(arn)}/recordings/${encodeURIComponent(recordingId)}/compose/${encodeURIComponent(composeJobId)}`,
    ),
  listNodes:      ()             => call<NodeInfo[]>('/api/nodes'),
  probeNode:      (nodeId: string) => call<{ port: number; source: string }>(`/api/nodes/probe?nodeId=${encodeURIComponent(nodeId)}`),
  registerSfu:    (nodeId: string, port: number) => call<unknown>('/api/register-sfu', {
    method: 'POST',
    body: { nodeId, port, capabilities: {} },
  }),
  clusterSnapshot:()             => call<ClusterSnapshot>('/api/cluster/snapshot'),
  debugState:     ()             => call<DebugState>('/api/debug/state'),
  cleanupDryRun:  ()             => call<CleanupReport>('/api/admin/cleanup/dry-run'),
  cleanupAll:     ()             => call<CleanupReport>('/api/admin/cleanup/all', { method: 'POST' }),

  // Channel-scoped (stream-key auth)
  saveWebhook:    (arn: string, url: string) =>
    streamKeyCall<unknown>(arn, `/api/channels/${encodeURIComponent(arn)}/webhook`, { method: 'PUT', body: { url } }),
  saveRecordingConfig: (arn: string, body: { enabled: boolean; destination: string; s3?: { bucket: string; region: string } }) =>
    streamKeyCall<unknown>(arn, `/api/channels/${encodeURIComponent(arn)}/recording-config`, { method: 'PUT', body }),
  saveThumbnailConfig: (arn: string, body: { enabled: boolean; intervalSeconds: number }) =>
    streamKeyCall<unknown>(arn, `/api/channels/${encodeURIComponent(arn)}/thumbnail-config`, { method: 'PUT', body }),
  addTap:         (arn: string, destination: { type: string; target?: string; url?: string }) =>
    streamKeyCall<Tap>(arn, `/api/channels/${encodeURIComponent(arn)}/taps`, { method: 'POST', body: { destination } }),
  // The admin token, never a saved stream key: a stream key may delete only
  // the taps a stream key made, and this list shows operator taps too.
  deleteTap:      (arn: string, tapId: string) =>
    call<unknown>(`/api/channels/${encodeURIComponent(arn)}/taps/${encodeURIComponent(tapId)}`, { method: 'DELETE' }),
};

// Mesh proxy fetcher — pod IPs are not browser-reachable, so we proxy through
// the SFU we're already connected to.
export async function proxyFetch<T>(nodeId: string, path: string): Promise<T | null> {
  try {
    const r = await fetch(`/api/proxy/${encodeURIComponent(nodeId)}${path}`, {
      headers: { Authorization: `Bearer ${getToken()}` },
    });
    if (!r.ok) return null;
    return r.json() as Promise<T>;
  } catch { return null; }
}

// WHIP — raw fetch because Content-Type must be application/sdp and the
// response body is the answer SDP (text), not JSON.
export async function whipPublish(arn: string, offerSdp: string, streamKey?: string) {
  const url = `/api/channels/${encodeURIComponent(arn)}/whip`;
  const r = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/sdp',
      Authorization: `Bearer ${streamKey ?? getToken()}`,
    },
    body: offerSdp,
  });
  if (!r.ok) throw new ApiError(`${r.status}: ${(await r.text()).slice(0, 240)}`, r.status, url);
  return { answerSdp: await r.text(), location: r.headers.get('Location') };
}

export async function whipTeardown(resourceUrl: string, streamKey?: string) {
  await fetch(resourceUrl, {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${streamKey ?? getToken()}` },
  });
}

// WHEP — receive-only counterpart to WHIP. The viewer POSTs an offer SDP
// (with two recvonly transceivers) and gets the answer SDP back as text.
// We allow the caller to pass an explicit URL because /api/endpoints may
// pin viewers to a specific pod (different origin) — see lib/endpoints.ts.
//
// In local-dev multi-pod mode (host port 3911/3921/... = sfu-1/sfu-2/...
// via Tilt's staggered port-forwards), we send `X-SFU-Direct: 1`. That
// tells the SFU to handle the WHEP locally using its piped producer
// instead of proxying the request to the channel owner. Without this,
// opening http://localhost:3911/.../watch would still land the consumer
// on sfu-0 because the signaling-proxy bounces to the owner — defeating
// the point of the multi-pod test setup.
function isMultiPodLocalPort(): boolean {
  if (typeof window === 'undefined') return false;
  const h = window.location.hostname;
  if (h !== 'localhost' && h !== '127.0.0.1') return false;
  const port = parseInt(window.location.port || '0', 10);
  return port >= 3911 && port <= 3990;
}

export async function whepPublish(url: string, offerSdp: string): Promise<{ answerSdp: string; location: string | null; sfuNode: string | null }> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/sdp',
    Authorization: `Bearer ${getToken()}`,
  };
  if (isMultiPodLocalPort()) headers['X-SFU-Direct'] = '1';
  // v3.1 — retry 425 Too Early up to 3 times. The server emits 425
  // when the target publisher's PeerConnection exists but its DTLS
  // handshake hasn't completed (transient race, common when a late
  // joiner subscribes to a peer whose ICE backlog is still draining).
  // Honors Retry-After (server defaults to 1s); caps total wait at
  // 5s so a permanently-stuck publisher doesn't tie up the join flow.
  // 409 stays terminal — that's "channel empty" — and the caller
  // (useChannelParticipants) re-issues on its next poll tick.
  let r: Response;
  let attempts = 0;
  let totalWaitMs = 0;
  const MAX_ATTEMPTS = 4; // 1 initial + 3 retries
  const MAX_TOTAL_WAIT_MS = 5000;
  // eslint-disable-next-line no-constant-condition
  while (true) {
    r = await fetch(url, {
      method: 'POST',
      headers,
      body: offerSdp,
      redirect: 'follow',
    });
    attempts += 1;
    if (r.status !== 425 || attempts >= MAX_ATTEMPTS || totalWaitMs >= MAX_TOTAL_WAIT_MS) break;
    const retryAfter = parseFloat(r.headers.get('Retry-After') || '1');
    const delayMs = Math.max(250, Math.min(2000, retryAfter * 1000));
    totalWaitMs += delayMs;
    await new Promise<void>((resolve) => setTimeout(resolve, delayMs));
  }
  if (!r.ok) {
    const body = await r.text().catch(() => '');
    throw new ApiError(`${r.status} ${r.statusText}`.trim() + (body ? ` — ${body.slice(0, 200)}` : ''), r.status, url);
  }
  return { answerSdp: await r.text(), location: r.headers.get('Location'), sfuNode: r.headers.get('X-SFU-Node') };
}

export async function whepTeardown(resourceUrl: string): Promise<void> {
  try {
    await fetch(resourceUrl, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${getToken()}` },
    });
  } catch { /* swallow — teardown is best-effort */ }
}

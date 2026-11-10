// Cluster page — real-time cluster state via WebSocket events + polling fallback.
// Shows: node membership, pipe topology, resource ownership, and live event log.

import { useCallback } from 'react';
import {
  DashboardPage,
  PageFrame,
  DataTable,
  Button,
  StatusPill,
  Text,
  LoadingState,
  ErrorState,
  type DashboardPanel,
  type StatusPillTone,
} from '@connorhoehn/ui-components/shared';
import { api, type ClusterSnapshot, type ClusterSnapshotMember, type DebugState } from '../../lib/api';
import { usePolling } from '../../hooks/usePolling';
import { useClusterEvents, type ClusterEvent } from '../../hooks/useClusterEvents';
import { ClusterEventLog } from '../../components/ClusterEventLog';
import { IntegrationHealth } from './IntegrationHealth';

const MEMBER_TONE: Record<string, StatusPillTone> = {
  ALIVE: 'success',
  SUSPECT: 'warning',
  DEAD: 'danger',
};

interface ClusterData {
  snapshot: ClusterSnapshot | null;
  debugState: DebugState | null;
}

interface PipeRow {
  remoteId: string;
  transportId?: string;
  failures?: number;
}

type PipedProducer = DebugState['mesh']['pipedProducers'][number];

async function fetchClusterData(): Promise<ClusterData> {
  const [snapshot, debugState] = await Promise.all([
    api.clusterSnapshot().catch(() => null),
    api.debugState().catch(() => null),
  ]);
  return { snapshot, debugState };
}

export function Cluster() {
  const fetcher = useCallback(() => fetchClusterData(), []);
  const { data, error, loading, refresh } = usePolling<ClusterData>(fetcher, 5000, []);
  const { events, connected } = useClusterEvents();

  const snapshot = data?.snapshot;
  const debugState = data?.debugState;

  if (loading && !data) {
    return (
      <PageFrame title="Cluster">
        <LoadingState label="Loading cluster state..." />
      </PageFrame>
    );
  }
  if (error && !data) {
    return (
      <PageFrame title="Cluster">
        <ErrorState
          title="Cluster state unavailable"
          body={error.message}
          actionLabel="Retry"
          onAction={() => { void refresh(); }}
        />
      </PageFrame>
    );
  }

  const members: ClusterSnapshotMember[] = snapshot?.members || [];
  const sortedMembers = [...members].sort((a, b) => a.nodeId.localeCompare(b.nodeId));

  const pipeRows: PipeRow[] = Object.entries(debugState?.mesh?.pipes || {})
    .map(([remoteId, info]) => ({ remoteId, ...info }));
  const pipedProducers = debugState?.mesh?.pipedProducers || [];
  const localNode = debugState?.nodeId || '?';

  // Resource ownership: derive from cluster events (ownership.claimed / released).
  const ownershipEvents = events
    .filter(e => e.type === 'ownership.claimed' || e.type === 'ownership.released')
    .slice(0, 20);

  const description = [
    `source: ${snapshot?.source || 'unknown'}`,
    snapshot?.ts ? `polled ${new Date(snapshot.ts).toLocaleTimeString()}` : null,
  ].filter(Boolean).join(' · ');

  const panels: DashboardPanel[] = [
    {
      id: 'integration-health',
      title: 'Integration Health',
      span: 3,
      content: <IntegrationHealth health={snapshot?.integrationHealth ?? null} />,
    },
    {
      id: 'nodes',
      title: 'Nodes',
      content: (
        <DataTable<ClusterSnapshotMember>
          frameless
          size="sm"
          aria-label="Cluster members"
          staticRows="Membership is a status readout; node pages live under Nodes."
          data={sortedMembers}
          keyField={(m) => m.nodeId}
          emptyMessage={snapshot?.source === 'none'
            ? 'No coordination backend (single-pod dev).'
            : 'No members reported.'}
          columns={[
            { key: 'node', header: 'Node', render: (m) => <Text tabular>{m.nodeId}</Text> },
            {
              key: 'status',
              header: 'Status',
              render: (m) => <StatusPill tone={MEMBER_TONE[m.status] ?? 'neutral'} label={m.status} />,
            },
          ]}
        />
      ),
    },
    {
      id: 'pipes',
      title: 'Pipe Topology',
      span: 2,
      content: (
        <DataTable<PipeRow>
          frameless
          size="sm"
          aria-label="Pipe transports"
          staticRows="Pipe transports are read-only readouts."
          data={pipeRows}
          keyField={(p) => p.remoteId}
          emptyMessage="No active pipe transports."
          columns={[
            { key: 'route', header: 'Remote Node', render: (p) => `${localNode} → ${p.remoteId}` },
            {
              key: 'transport',
              header: 'Transport',
              render: (p) => <Text tone="secondary" tabular>{p.transportId ? p.transportId.slice(0, 8) + '...' : '-'}</Text>,
            },
            {
              key: 'failures',
              header: 'Failures',
              numeric: true,
              render: (p) => (
                <Text tone={p.failures && p.failures > 0 ? 'danger' : 'secondary'}>{p.failures ?? 0}</Text>
              ),
            },
          ]}
        />
      ),
    },
    {
      id: 'piped-producers',
      title: `Piped Producers (${pipedProducers.length})`,
      span: 3,
      content: (
        <DataTable<PipedProducer>
          frameless
          size="sm"
          aria-label="Piped producers"
          staticRows="Piped producers are read-only readouts."
          data={pipedProducers}
          keyField={(p) => p.id}
          emptyMessage="No piped producers."
          columns={[
            { key: 'source', header: 'Source node', render: (p) => p.sourceNode },
            { key: 'kind', header: 'Kind', render: (p) => p.kind },
            { key: 'room', header: 'Room', truncate: true, render: (p) => p.roomId },
          ]}
        />
      ),
    },
  ];

  if (ownershipEvents.length > 0) {
    panels.push({
      id: 'ownership',
      title: 'Resource Ownership (recent events)',
      span: 3,
      content: (
        <DataTable<ClusterEvent>
          frameless
          size="sm"
          aria-label="Resource ownership events"
          staticRows="Ownership events are a log, not records."
          data={ownershipEvents}
          keyField={(e) => `${e.timestamp}-${e.type}-${String(e.data.resourceId ?? '')}`}
          columns={[
            { key: 'time', header: 'Time', render: (e) => new Date(e.timestamp).toLocaleTimeString() },
            {
              key: 'event',
              header: 'Event',
              render: (e) => e.type === 'ownership.claimed'
                ? <StatusPill variant="text" tone="success" label="claimed" />
                : <StatusPill variant="text" tone="warning" label="released" />,
            },
            { key: 'resource', header: 'Resource', render: (e) => (e.data.resourceId as string) || '-' },
            { key: 'owner', header: 'Owner', render: (e) => (e.data.ownerNodeId as string) || e.nodeId },
          ]}
        />
      ),
    });
  }

  panels.push({
    id: 'events',
    title: `Event Stream (${events.length} event${events.length !== 1 ? 's' : ''})`,
    span: 3,
    content: <ClusterEventLog events={events} />,
  });

  return (
    <DashboardPage
      title="Cluster"
      description={description}
      badge={connected
        ? <StatusPill tone="success" label="ws connected" />
        : <StatusPill tone="warning" label="ws disconnected" />}
      actions={
        <Button variant="secondary" size="sm" onClick={() => { void refresh(); }} disabled={loading}>
          Refresh
        </Button>
      }
      stats={[
        { label: 'Members', value: members.length },
        { label: 'Owned locally', value: snapshot?.ownedLocally ?? 0 },
        { label: 'Orphaned', value: snapshot?.orphanedTotal ?? 0 },
        { label: 'Duplicate claims', value: snapshot?.duplicateClaimTotal ?? 0 },
        { label: 'Locks held', value: snapshot?.lockHeldLocally ?? 0 },
      ]}
      panels={panels}
    />
  );
}

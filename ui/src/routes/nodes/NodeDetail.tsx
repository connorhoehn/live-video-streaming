import { useParams, useNavigate } from 'react-router';
import { useCallback } from 'react';
import {
  DetailPage,
  DataTable,
  StatStrip,
  StatusPill,
  PageSection,
  SectionStack,
  Text,
  LoadingState,
  ErrorState,
  type StatusPillTone,
} from '@connorhoehn/ui-components/shared';
import { proxyFetch } from '../../lib/api';
import { usePolling } from '../../hooks/usePolling';
import { useClusterEvents } from '../../hooks/useClusterEvents';
import { useRouteBreadcrumbs } from '../../hooks/useRouteBreadcrumbs';
import { ClusterEventLog } from '../../components/ClusterEventLog';

interface NodeState {
  nodeId: string;
  rooms: any[];
  transports: any[];
  mesh: { pipes: Record<string, any>; pipedProducers: any[] };
  health: any;
}

async function fetchNodeState(nodeId: string): Promise<NodeState> {
  const isSelf = nodeId === 'self';
  let debugState: any;
  let health: any;

  if (isSelf) {
    [debugState, health] = await Promise.all([
      fetch('/api/debug/state', { headers: { Authorization: `Bearer ${localStorage.getItem('admin-bearer') || 'admin'}` } }).then(r => r.json()).catch(() => null),
      fetch('/api/health', { headers: { Authorization: `Bearer ${localStorage.getItem('admin-bearer') || 'admin'}` } }).then(r => r.json()).catch(() => null),
    ]);
  } else {
    [debugState, health] = await Promise.all([
      proxyFetch<any>(nodeId, '/api/debug/state'),
      proxyFetch<any>(nodeId, '/api/health'),
    ]);
  }

  return {
    nodeId,
    rooms: debugState?.rooms || [],
    transports: debugState?.transports || [],
    mesh: debugState?.mesh || { pipes: {}, pipedProducers: [] },
    health,
  };
}

function stateTone(state: string | undefined, good: string[], bad: string[] = []): StatusPillTone {
  if (state && good.includes(state)) return 'success';
  if (state && bad.includes(state)) return 'danger';
  return 'neutral';
}

const shortRoom = (roomId: string) => roomId.split('/').slice(-2).join('/');

export function NodeDetail() {
  const { nodeId } = useParams();
  const navigate = useNavigate();
  const breadcrumbs = useRouteBreadcrumbs();
  const id = nodeId || 'unknown';
  const { events } = useClusterEvents({ scope: 'node', id });

  const fetcher = useCallback(() => fetchNodeState(id), [id]);
  const { data, loading, error } = usePolling<NodeState>(fetcher, 5000, [id]);

  const nodeEvents = events.filter(e => e.nodeId === id).slice(0, 30);

  if (loading && !data) {
    return (
      <DetailPage title={id} breadcrumbs={breadcrumbs}>
        <LoadingState label={`Loading node state for ${id}...`} />
      </DetailPage>
    );
  }
  if (error && !data) {
    return (
      <DetailPage title={id} breadcrumbs={breadcrumbs}>
        <ErrorState title="Failed to load node" body={error.message} />
      </DetailPage>
    );
  }

  const state = data!;
  const pipeRows = Object.entries(state.mesh?.pipes || {}).map(([remoteId, info]) => ({ remoteId, ...(info as object) } as { remoteId: string; transportId?: string }));

  const overview = (
    <SectionStack>
      {state.health ? (
        <StatStrip
          aria-label="Node health"
          items={[
            { label: 'CPU', value: state.health.cpu ?? '–' },
            { label: 'Memory', value: state.health.memory ?? '–' },
            { label: 'Transports', value: state.health.transports?.transports ?? state.transports.length },
            { label: 'Producers', value: state.health.transports?.producers ?? '–' },
            { label: 'Consumers', value: state.health.transports?.consumers ?? '–' },
          ]}
        />
      ) : null}
      <PageSection title="Rooms" count={state.rooms.length} size="sm">
        <DataTable<any>
          size="sm"
          aria-label="Rooms on this node"
          data={state.rooms}
          keyField={(r) => r.id || r.roomId}
          onRowClick={(r) => navigate(`/channels/${encodeURIComponent(r.id || r.roomId)}`)}
          emptyMessage="No active rooms."
          columns={[
            { key: 'room', header: 'Room', render: (r) => <Text tabular>{shortRoom(r.id || r.roomId || '')}</Text> },
            { key: 'participants', header: 'Participants', numeric: true, render: (r) => r.participants?.length ?? 0 },
          ]}
        />
      </PageSection>
      <PageSection title="Pipes" count={pipeRows.length} size="sm">
        <DataTable<{ remoteId: string; transportId?: string }>
          size="sm"
          aria-label="Pipe transports"
          data={pipeRows}
          keyField={(p) => p.remoteId}
          onRowClick={(p) => navigate(`/nodes/${p.remoteId}`)}
          emptyMessage="No pipe transports."
          columns={[
            { key: 'remote', header: 'Remote Node', render: (p) => <Text tabular>{p.remoteId}</Text> },
            {
              key: 'transport',
              header: 'Transport',
              render: (p) => <Text tone="secondary" tabular>{p.transportId ? p.transportId.slice(0, 8) + '...' : '-'}</Text>,
            },
          ]}
        />
      </PageSection>
    </SectionStack>
  );

  const transports = (
    <DataTable<any>
      size="sm"
      aria-label="Transports"
      staticRows="Transports are a live readout with no page of their own."
      data={state.transports.slice(0, 50)}
      keyField={(t) => t.id}
      emptyMessage="No active transports."
      columns={[
        { key: 'id', header: 'ID', render: (t) => <Text tabular>{t.id?.slice(0, 12)}...</Text> },
        {
          key: 'dtls',
          header: 'DTLS',
          render: (t) => <StatusPill variant="text" tone={stateTone(t.dtlsState, ['connected'], ['failed'])} label={t.dtlsState || '–'} />,
        },
        {
          key: 'ice',
          header: 'ICE',
          render: (t) => <StatusPill variant="text" tone={stateTone(t.iceState, ['connected', 'completed'])} label={t.iceState || '–'} />,
        },
        { key: 'room', header: 'Room', render: (t) => <Text tone="secondary" tabular>{t.roomId ? shortRoom(t.roomId) : '–'}</Text> },
        { key: 'age', header: 'Age', numeric: true, render: (t) => (t.ageMs ? `${(t.ageMs / 1000).toFixed(0)}s` : '–') },
      ]}
    />
  );

  return (
    <DetailPage
      title={id}
      breadcrumbs={breadcrumbs}
      badge={state.health ? <StatusPill tone="success" label="up" /> : undefined}
      tabs={[
        { id: 'overview', label: 'Overview', content: overview },
        { id: 'transports', label: 'Transports', badge: state.transports.length, content: transports },
        { id: 'events', label: 'Recent Events', badge: nodeEvents.length, content: <ClusterEventLog events={nodeEvents} /> },
      ]}
    />
  );
}

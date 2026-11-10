import { useParams, useNavigate } from 'react-router';
import { useCallback } from 'react';
import {
  Button,
  DataTable,
  DetailPage,
  EmptyState,
  Inline,
  KeyValue,
  LogStream,
  PageFrame,
  PageSection,
  SectionStack,
  Text,
  type LogLine,
} from '@connorhoehn/ui-components/shared';
import { api, type Producer, type Recording } from '../../lib/api';
import { usePolling } from '../../hooks/usePolling';
import { useClusterEvents } from '../../hooks/useClusterEvents';
import { useRouteBreadcrumbs } from '../../hooks/useRouteBreadcrumbs';

const shortArn = (a: string) => a.split('/').slice(-2).join('/');

interface ChannelState {
  producers: Producer[];
  recordings: Recording[];
  debugState: any;
}

export function ChannelDetail() {
  const { arn: rawArn } = useParams();
  const arn = rawArn ? decodeURIComponent(rawArn) : '';
  const navigate = useNavigate();
  const breadcrumbs = useRouteBreadcrumbs();
  const { events } = useClusterEvents({ scope: 'channel', id: arn });

  const fetcher = useCallback(async (): Promise<ChannelState> => {
    const [producers, recordings, debugState] = await Promise.all([
      api.listProducers().then(ps => ps.filter(p => p.roomId === arn)).catch(() => []),
      api.listRecordings(arn).catch(() => []),
      api.debugState().catch(() => null),
    ]);
    return { producers, recordings, debugState };
  }, [arn]);

  const { data, loading } = usePolling<ChannelState>(fetcher, 5000, [arn]);
  const producers = data?.producers || [];
  const recordings = data?.recordings || [];
  const debugState = data?.debugState;

  const roomState = debugState?.rooms?.find((r: any) => r.id === arn || r.roomId === arn);
  const arnParam = encodeURIComponent(arn);

  const channelEvents = events.filter(e => e.data?.roomId === arn || e.data?.channelArn === arn).slice(0, 30);
  const eventLines: LogLine[] = channelEvents.map((e, i) => ({
    id: `${e.timestamp}-${i}`,
    timestamp: new Date(e.timestamp).toLocaleTimeString(),
    source: e.nodeId,
    message: e.type,
  }));

  if (!arn) {
    return (
      <PageFrame title="Channel" breadcrumbs={breadcrumbs}>
        <EmptyState title="No channel specified." />
      </PageFrame>
    );
  }

  const overview = (
    <SectionStack>
      <PageSection title="Producers" count={producers.length} size="sm">
        <DataTable<Producer>
          data={producers}
          keyField={p => p.id}
          size="sm"
          aria-label="Producers"
          staticRows="Producers are live media tracks; there is no page per track"
          emptyMessage="No active producers — channel is idle."
          columns={[
            { key: 'id', header: 'ID', render: p => <Text size="xs" className="font-mono">{p.id?.slice(0, 12)}...</Text> },
            { key: 'kind', header: 'Kind' },
            { key: 'participantId', header: 'Participant', render: p => <Text size="xs" className="font-mono">{p.participantId}</Text> },
          ]}
        />
      </PageSection>
      <PageSection
        title="Room State"
        size="sm"
        empty={!roomState ? `No room data available${loading ? ' (loading...)' : ''}.` : undefined}
      >
        {roomState ? (
          <KeyValue
            layout="row"
            aria-label="Room state"
            items={[
              { label: 'Participants', value: roomState.participants?.length ?? 0 },
              { label: 'Consumers', value: roomState.consumers ?? 0 },
              { label: 'Transports', value: roomState.transports ?? 0 },
            ]}
          />
        ) : null}
      </PageSection>
    </SectionStack>
  );

  const recordingsTab = (
    <DataTable<Recording>
      data={recordings.slice(0, 10)}
      keyField={r => r.recordingId || r.id || ''}
      size="sm"
      aria-label="Recordings"
      staticRows="Recordings are browsed and played from the Recordings page"
      emptyMessage="No recordings for this channel."
      columns={[
        { key: 'id', header: 'ID', render: r => <Text size="xs" className="font-mono">{(r.recordingId || r.id || '').slice(0, 20)}</Text> },
        { key: 'startedAt', header: 'Started', render: r => (r.startedAt ? new Date(r.startedAt).toLocaleString() : '–') },
        { key: 'durationMs', header: 'Duration', numeric: true, render: r => (r.durationMs != null ? `${(r.durationMs / 1000).toFixed(1)}s` : '–') },
      ]}
    />
  );

  return (
    <DetailPage
      title={shortArn(arn)}
      breadcrumbs={breadcrumbs}
      meta={<Text size="xs" tone="secondary" className="font-mono">{arn}</Text>}
      actions={
        <Inline gap="sm">
          <Button variant="secondary" size="sm" onClick={() => navigate(`/channels/${arnParam}/studio`)}>Studio</Button>
          <Button variant="secondary" size="sm" onClick={() => navigate(`/channels/${arnParam}/watch`)}>Watch (WebRTC)</Button>
          <Button variant="secondary" size="sm" onClick={() => navigate(`/channels/${arnParam}/hls`)}>Watch (HLS)</Button>
        </Inline>
      }
      tabs={[
        { id: 'overview', label: 'Overview', content: overview },
        { id: 'recordings', label: 'Recordings', badge: recordings.length, content: recordingsTab },
        {
          id: 'events',
          label: 'Recent Events',
          badge: channelEvents.length,
          content: (
            <LogStream
              lines={eventLines}
              title={null}
              showTimestamp
              showSource
              tone="surface"
              maxHeight="24rem"
              emptyMessage="No events for this channel yet."
            />
          ),
        },
      ]}
    />
  );
}

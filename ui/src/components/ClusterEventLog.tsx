import { LogStream, Text, type LogLine } from '@connorhoehn/ui-components/shared';
import type { ClusterEvent } from '../hooks/useClusterEvents';

interface Props {
  events: ClusterEvent[];
}

/** Cluster events as a scrolling log: time, the node that emitted it, the type and its payload. */
export function ClusterEventLog({ events }: Props) {
  const lines: LogLine[] = events.map((e, i) => ({
    id: `${e.timestamp}-${e.nodeId}-${i}`,
    timestamp: new Date(e.timestamp).toLocaleTimeString(),
    source: e.nodeId,
    message: (
      <>
        <Text weight="semibold">{e.type}</Text> {JSON.stringify(e.data)}
      </>
    ),
  }));
  return (
    <LogStream
      lines={lines}
      showTimestamp
      showSource
      title={null}
      tone="surface"
      maxHeight="16rem"
      emptyMessage="Waiting for events..."
    />
  );
}

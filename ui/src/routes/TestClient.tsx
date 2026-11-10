// Dedicated test-client page. The whole point of Phase 8: stop patching
// Studio HTML to iterate — this page lets you point a WHIP publisher at any
// channel with a configurable source (camera / screen / test canvas / loop
// file) so you can stress the SFU without touching the real Studio UI.

import { useEffect, useState } from 'react';
import {
  Button,
  DataTable,
  Disclosure,
  FormField,
  Inline,
  InlineAlert,
  KeyValue,
  PageFrame,
  Select,
  Stack,
} from '@connorhoehn/ui-components/shared';
import { api, type Channel, type Endpoint } from '../lib/api';
import { publishWhip, type Publisher } from '../lib/publisher';
import { buildTestCanvas, buildLoopFile } from '../lib/sources';
import { useRouteBreadcrumbs } from '../hooks/useRouteBreadcrumbs';

type Source = 'camera' | 'screen' | 'canvas' | 'file';

const SOURCE_OPTIONS: { value: Source; label: string }[] = [
  { value: 'canvas', label: 'Test canvas (1kbps colour bars)' },
  { value: 'camera', label: 'Camera + mic' },
  { value: 'screen', label: 'Screen + mic' },
  { value: 'file', label: 'Loop file (video/test.mp4)' },
];

export function TestClient() {
  const [channels, setChannels]   = useState<Channel[]>([]);
  const [endpoints, setEndpoints] = useState<Endpoint[]>([]);
  const [arn, setArn]             = useState('');
  const [source, setSource]       = useState<Source>('canvas');
  const [running, setRunning]     = useState(false);
  const [status, setStatus]       = useState<{ ice: string; conn: string }>({ ice: 'new', conn: 'new' });
  const [bytes, setBytes]         = useState(0);
  const [err, setErr]             = useState<string | null>(null);
  const [pub, setPub]             = useState<Publisher | null>(null);
  const breadcrumbs = useRouteBreadcrumbs();

  useEffect(() => {
    api.listChannels().then(setChannels).catch(e => setErr(e.message));
    api.listEndpoints().then(setEndpoints).catch(() => {});
  }, []);

  useEffect(() => {
    if (!pub) return;
    const t = setInterval(async () => {
      const stats = await pub.pc.getStats();
      let total = 0;
      stats.forEach(r => { if (r.type === 'outbound-rtp' && !r.isRemote) total += (r as RTCOutboundRtpStreamStats).bytesSent ?? 0; });
      setBytes(total);
    }, 1000);
    return () => clearInterval(t);
  }, [pub]);

  async function start() {
    setErr(null);
    setStatus({ ice: 'new', conn: 'new' });
    try {
      const stream = await grab(source);
      const p = await publishWhip({
        arn,
        stream,
        onState: setStatus,
      });
      setPub(p);
      setRunning(true);
    } catch (e) { setErr((e as Error).message); }
  }

  async function stop() {
    if (pub) await pub.stop();
    setPub(null);
    setRunning(false);
    setBytes(0);
  }

  return (
    <PageFrame
      title="Test client"
      description="Minimal WHIP publisher for stress-testing the SFU. No preview chrome, no pause button, no recording badge — this is a test rig."
      breadcrumbs={breadcrumbs}
      actions={running
        ? <Button variant="danger-solid" size="sm" onClick={stop}>Stop</Button>
        : <Button variant="primary" size="sm" onClick={start} disabled={!arn}>Start publishing</Button>}
    >
      <Stack gap="md">
        <Inline gap="md" align="end">
          <FormField label="Channel">
            {(wiring) => (
              <Select
                {...wiring}
                size="sm"
                wrapperClassName="min-w-64"
                placeholder="— pick a channel —"
                value={arn}
                onChange={e => setArn(e.target.value)}
                disabled={running}
                options={channels.map(c => ({ value: c.arn, label: c.name || c.arn.split('/').pop() || c.arn }))}
              />
            )}
          </FormField>
          <FormField label="Source">
            {(wiring) => (
              <Select
                {...wiring}
                size="sm"
                value={source}
                onChange={e => setSource(e.target.value as Source)}
                disabled={running}
                options={SOURCE_OPTIONS}
              />
            )}
          </FormField>
        </Inline>

        <KeyValue
          layout="inline"
          aria-label="Publisher status"
          items={[
            { label: 'ICE', value: status.ice, mono: true },
            { label: 'Conn', value: status.conn, mono: true },
            { label: 'Bytes', value: bytes.toLocaleString(), mono: true },
          ]}
        />

        {endpoints.length > 0 && (
          <Disclosure summary={`Cluster endpoints (${endpoints.length})`}>
            <DataTable
              aria-label="Cluster endpoints"
              data={endpoints}
              keyField={e => e.nodeId}
              staticRows="Endpoints are shown for reference; there is no endpoint page to open."
              size="sm"
              isRowSelected={e => !!e.self}
              columns={[
                { key: 'nodeId', header: 'nodeId', render: e => `${e.nodeId}${e.self ? ' (this pod)' : ''}` },
                { key: 'url', header: 'url', render: e => e.url, className: 'font-mono' },
                { key: 'healthy', header: 'healthy', render: e => (e.healthy ? '✓' : '✗') },
                { key: 'cpu', header: 'cpu', numeric: true, render: e => e.cpu?.toFixed(1) ?? '—' },
                { key: 'conn', header: 'conn', numeric: true, render: e => e.connections ?? '—' },
              ]}
            />
          </Disclosure>
        )}

        {err && <InlineAlert tone="error">{err}</InlineAlert>}
      </Stack>
    </PageFrame>
  );
}

async function grab(source: Source): Promise<MediaStream> {
  if (source === 'camera')
    return navigator.mediaDevices.getUserMedia({ video: { width: 1280, height: 720 }, audio: true });
  if (source === 'screen')
    return navigator.mediaDevices.getDisplayMedia({ video: true, audio: false });
  if (source === 'canvas')
    return buildTestCanvas({ fps: 30, width: 640, height: 360 });
  if (source === 'file')
    return buildLoopFile('/ui/video/test.mp4');
  throw new Error('unknown source: ' + source);
}

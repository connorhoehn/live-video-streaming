// Channel detail modal — stream keys, webhook, recording config,
// thumbnail config, live producers, taps, and past recordings. Polls every
// 2.5s while open (matches vanilla renderModalLive cadence).

import { useCallback, useEffect, useState } from 'react';
import {
  Button,
  Checkbox,
  Chip,
  DataTable,
  DetailSection,
  FormField,
  InlineAlert,
  Inline,
  Input,
  Link,
  LoadingState,
  Modal,
  NumberInput,
  Select,
  Stack,
  Text,
} from '@connorhoehn/ui-components/shared';
import { api, type Channel, type Producer, type Recording, type Tap } from '../../lib/api';
import { getKey, saveKey } from '../../lib/storage';
import { usePolling } from '../../hooks/usePolling';
import { useUI } from '../../components/UIProvider';

const isHttpUrl = (u: string) => /^https?:\/\/\S+/i.test(u.trim());

interface Props {
  arn: string;
  producers: Producer[];
  onClose: () => void;
  onChange?: () => void;
}

interface ModalData { ch: Channel; taps: Tap[]; recs: Recording[] }

export function ChannelModal({ arn, producers, onClose, onChange }: Props) {
  const { notify, confirmAction } = useUI();
  const [formInit, setFormInit] = useState(false);

  // Form local state — mirrors vanilla modal inputs
  const [webhookUrl, setWebhookUrl] = useState('');
  const [webhookErr, setWebhookErr] = useState('');
  const [recEnabled, setRecEnabled] = useState(false);
  const [recDest, setRecDest] = useState('local');
  const [recBucket, setRecBucket] = useState('');
  const [recRegion, setRecRegion] = useState('');
  const [recErr, setRecErr] = useState('');
  const [thumbEnabled, setThumbEnabled] = useState(true);
  const [thumbInterval, setThumbInterval] = useState(10);
  const [tapType, setTapType] = useState('rtp');
  const [tapTarget, setTapTarget] = useState('');
  const [tapErr, setTapErr] = useState('');

  const myProds = producers.filter(p => p.roomId === arn);

  const fetchAll = useCallback(async (): Promise<ModalData> => {
    const [c, t, r] = await Promise.all([
      api.getChannel(arn),
      api.listTaps(arn).catch(() => [] as Tap[]),
      api.listRecordings(arn).catch(() => [] as Recording[]),
    ]);
    return { ch: c, taps: t || [], recs: r || [] };
  }, [arn]);

  const { data, error, refresh } = usePolling<ModalData>(fetchAll, 2500, [arn]);
  const ch = data?.ch ?? null;
  const taps = data?.taps ?? [];
  const recs = data?.recs ?? [];
  const loadErr = error ? error.message : null;

  // Populate form fields from the first successful load.
  useEffect(() => {
    if (formInit || !ch) return;
    setWebhookUrl(ch.webhookUrl || '');
    const rc = ch.recordingConfiguration || { enabled: false, destination: 'local' };
    setRecEnabled(!!rc.enabled);
    setRecDest(rc.destination || 'local');
    setRecBucket(rc.s3?.bucket || '');
    setRecRegion(rc.s3?.region || '');
    const tc = ch.thumbnailConfig || { enabled: true, intervalSeconds: 10 };
    setThumbEnabled(tc.enabled !== false);
    setThumbInterval(tc.intervalSeconds || 10);
    setFormInit(true);
  }, [ch, formInit]);

  // Esc closes modal
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  if (loadErr) {
    return (
      <Modal open onClose={onClose} title="Channel" maxWidth={900}>
        <InlineAlert tone="error">Failed to load: {loadErr}</InlineAlert>
      </Modal>
    );
  }

  if (!ch) {
    return (
      <Modal open onClose={onClose} title="Loading…" maxWidth={900}>
        <LoadingState label="Loading channel…" />
      </Modal>
    );
  }

  const haveKey = !!getKey(arn);
  const cachedKey = getKey(arn) || '';

  function validateWebhook() {
    const v = webhookUrl.trim();
    if (!v) { setWebhookErr(''); return true; }
    if (!isHttpUrl(v)) { setWebhookErr('Must be http(s):// URL'); return false; }
    setWebhookErr(''); return true;
  }
  function validateTap() {
    const v = tapTarget.trim();
    if (!v) { setTapErr(''); return false; }
    if ((tapType === 'webhook-pcm' || tapType === 'whip') && !isHttpUrl(v)) {
      setTapErr('webhook-pcm / whip require http(s):// URL'); return false;
    }
    if (tapType === 'rtp' && !/^[\w.-]+:\d+$/.test(v)) {
      setTapErr('rtp requires host:port'); return false;
    }
    setTapErr(''); return true;
  }

  async function saveWebhook() {
    if (!validateWebhook()) return;
    try {
      await api.saveWebhook(arn, webhookUrl.trim());
      notify('Webhook saved', 'success');
    } catch (e) { notify('Save webhook: ' + (e as Error).message, 'error'); }
  }
  async function saveRecConfig() {
    setRecErr('');
    const body: { enabled: boolean; destination: string; s3?: { bucket: string; region: string } } = {
      enabled: recEnabled,
      destination: recDest,
    };
    if (recDest === 's3') {
      const bucket = recBucket.trim();
      const region = recRegion.trim();
      if (!bucket || !region) { setRecErr('S3 destination requires bucket and region'); return; }
      body.s3 = { bucket, region };
    }
    try {
      await api.saveRecordingConfig(arn, body);
      notify('Recording config saved', 'success');
    } catch (e) { notify('Save recording config: ' + (e as Error).message, 'error'); }
  }
  async function saveThumb() {
    try {
      await api.saveThumbnailConfig(arn, { enabled: thumbEnabled, intervalSeconds: thumbInterval || 10 });
      notify('Thumbnail config saved', 'success');
    } catch (e) { notify('Save thumbnail: ' + (e as Error).message, 'error'); }
  }
  async function addTap() {
    if (!validateTap()) return;
    const target = tapTarget.trim();
    const dest = (tapType === 'webhook-pcm' || tapType === 'whip')
      ? { type: tapType, url: target }
      : { type: tapType, target };
    try {
      await api.addTap(arn, dest);
      setTapTarget('');
      notify('Tap created', 'success');
      void refresh();
    } catch (e) { notify('Add tap: ' + (e as Error).message, 'error'); }
  }
  async function deleteTap(id: string) {
    if (!(await confirmAction({ title: 'Delete tap?', body: 'This stops forwarding to the destination immediately.', destructive: true }))) return;
    try {
      await api.deleteTap(arn, id);
      notify('Tap deleted', 'success');
      void refresh();
    } catch (e) { notify('Delete tap: ' + (e as Error).message, 'error'); }
  }
  async function rotate() {
    if (!(await confirmAction({ title: 'Rotate stream key?', body: `Existing publishers using the old key for "${ch?.name}" will be disconnected immediately.`, destructive: true }))) return;
    try {
      const updated = await api.rotateKey(arn);
      if (updated.streamKey) saveKey(arn, updated.streamKey);
      notify('Stream key rotated', 'success');
      void refresh();
      onChange?.();
    } catch (e) { notify('Rotate failed: ' + (e as Error).message, 'error'); }
  }

  async function copy(text: string) {
    try { await navigator.clipboard.writeText(text); notify('Copied to clipboard', 'success'); }
    catch { notify('Copy failed', 'error'); }
  }

  return (
    <Modal open onClose={onClose} title={`${ch.name}`} maxWidth={900}>
      <Stack gap="md">
        <Inline gap="sm">
          {myProds.length
            ? <Chip tone="success" size="sm">live</Chip>
            : <Chip tone="neutral" size="sm">idle</Chip>}
          <Text size="xs" tone="secondary" className="font-mono">{ch.arn}</Text>
        </Inline>

        <DetailSection title="Stream Keys" first>
          <FormField label="Current key" layout="inline">
            {(w) => (
              <Inline gap="sm" wrap={false}>
                <Input {...w} size="sm" readOnly value={haveKey ? cachedKey : '(not cached locally — rotate to reveal)'} />
                {haveKey ? <Button variant="ghost" size="sm" onClick={() => void copy(cachedKey)}>Copy</Button> : null}
                <Button variant="ghost" size="sm" onClick={() => void rotate()}>Rotate</Button>
              </Inline>
            )}
          </FormField>
        </DetailSection>

        <DetailSection title="Webhook">
          <FormField label="URL" layout="inline" error={webhookErr || undefined}>
            {(w) => (
              <Inline gap="sm" wrap={false}>
                <Input
                  {...w}
                  size="sm"
                  invalid={!!webhookErr}
                  value={webhookUrl}
                  onChange={e => setWebhookUrl(e.target.value)}
                  onBlur={validateWebhook}
                  placeholder="https://example.com/hook"
                />
                <Button variant="primary" size="sm" onClick={() => void saveWebhook()}>Save</Button>
              </Inline>
            )}
          </FormField>
        </DetailSection>

        <DetailSection title="Recording Config">
          <Stack gap="sm">
            <FormField label="Enabled" layout="inline">
              {(w) => <Checkbox id={w.id} aria-describedby={w['aria-describedby']} checked={recEnabled} onChange={setRecEnabled} />}
            </FormField>
            <FormField label="Destination" layout="inline">
              {(w) => (
                <Select
                  {...w}
                  size="sm"
                  value={recDest}
                  onChange={e => setRecDest(e.target.value)}
                  options={[{ value: 'local', label: 'local' }, { value: 's3', label: 's3' }]}
                />
              )}
            </FormField>
            <FormField label="S3 bucket" layout="inline">
              {(w) => <Input {...w} size="sm" value={recBucket} onChange={e => setRecBucket(e.target.value)} placeholder="my-bucket" />}
            </FormField>
            <FormField label="S3 region" layout="inline" error={recErr || undefined}>
              {(w) => <Input {...w} size="sm" value={recRegion} onChange={e => setRecRegion(e.target.value)} placeholder="us-east-1" />}
            </FormField>
            <Inline justify="end">
              <Button variant="primary" size="sm" onClick={() => void saveRecConfig()}>Save Recording Config</Button>
            </Inline>
          </Stack>
        </DetailSection>

        <DetailSection title="Thumbnail Config">
          <Stack gap="sm">
            <FormField label="Enabled" layout="inline">
              {(w) => <Checkbox id={w.id} aria-describedby={w['aria-describedby']} checked={thumbEnabled} onChange={setThumbEnabled} />}
            </FormField>
            <FormField label="Interval (seconds)" layout="inline">
              {(w) => (
                <Inline gap="sm" wrap={false}>
                  <NumberInput
                    id={w.id}
                    aria-describedby={w['aria-describedby']}
                    size="sm"
                    min={1}
                    max={3600}
                    value={thumbInterval}
                    onChange={v => setThumbInterval(v || 10)}
                  />
                  <Button variant="primary" size="sm" onClick={() => void saveThumb()}>Save</Button>
                </Inline>
              )}
            </FormField>
          </Stack>
        </DetailSection>

        <DetailSection title={`Live Producers (${myProds.length})`}>
          <DataTable<Producer>
            data={myProds}
            keyField={p => p.id}
            size="sm"
            aria-label="Live producers"
            staticRows="Producers are live media tracks; there is no page per track"
            emptyMessage="No active producers on this pod yet — start publishing from the Studio page or your encoder."
            columns={[
              { key: 'kind', header: 'Kind', render: p => <Chip tone="success" size="sm">{p.kind}</Chip> },
              { key: 'id', header: 'ID', render: p => <Text size="xs" className="font-mono">{p.id}</Text> },
              { key: 'participantId', header: 'Participant' },
              { key: 'nodeId', header: 'Node' },
            ]}
          />
        </DetailSection>

        <DetailSection title={`Active Taps (${taps.length})`}>
          <DataTable<Tap>
            data={taps}
            keyField={t => t.id || t.tapId || ''}
            size="sm"
            aria-label="Active taps"
            staticRows="A tap is a forwarding rule; it is only created or deleted"
            emptyMessage="No active taps. Add one below to forward this channel to RTP / WHIP / a webhook."
            columns={[
              { key: 'id', header: 'ID', render: t => <Text size="xs" className="font-mono">{t.id || t.tapId || ''}</Text> },
              { key: 'type', header: 'Type', render: t => <Chip tone="neutral" size="sm">{t.destination?.type || '?'}</Chip> },
              { key: 'target', header: 'Target', render: t => <Text size="xs" tone="secondary" className="font-mono">{t.destination?.target || t.destination?.url || ''}</Text> },
            ]}
            rowActions={t => (
              <Button variant="danger" size="sm" onClick={() => void deleteTap(t.id || t.tapId || '')}>Delete</Button>
            )}
          />
        </DetailSection>

        <DetailSection title="Add Tap">
          <Stack gap="sm">
            <FormField label="Destination type" layout="inline">
              {(w) => (
                <Select
                  {...w}
                  size="sm"
                  value={tapType}
                  onChange={e => setTapType(e.target.value)}
                  options={[
                    { value: 'rtp', label: 'rtp' },
                    { value: 'webhook-pcm', label: 'webhook-pcm' },
                    { value: 'whip', label: 'whip' },
                  ]}
                />
              )}
            </FormField>
            <FormField label="Target / URL" layout="inline" error={tapErr || undefined}>
              {(w) => (
                <Inline gap="sm" wrap={false}>
                  <Input
                    {...w}
                    size="sm"
                    invalid={!!tapErr}
                    placeholder="host:port  or  https://..."
                    value={tapTarget}
                    onChange={e => setTapTarget(e.target.value)}
                    onBlur={validateTap}
                  />
                  <Button variant="primary" size="sm" disabled={!tapTarget.trim()} onClick={() => void addTap()}>Add Tap</Button>
                </Inline>
              )}
            </FormField>
          </Stack>
        </DetailSection>

        <DetailSection title={`Recordings (${recs.length})`}>
          <DataTable<Recording>
            data={recs}
            keyField={r => {
              const url = r.url || r.path || r.location || '';
              return r.id || r.recordingId || url.split('/').pop() || url;
            }}
            size="sm"
            aria-label="Recordings"
            staticRows="Recordings open as files in a new tab"
            emptyMessage="No past recordings. Enable recording above to start capturing."
            columns={[
              {
                key: 'id',
                header: 'ID',
                render: r => {
                  const url = r.url || r.path || r.location || '';
                  return <Text size="xs" className="font-mono">{r.id || r.recordingId || (url.split('/').pop() || '')}</Text>;
                },
              },
              { key: 'startedAt', header: 'Started', render: r => <Text size="xs" tone="secondary">{r.startedAt || r.createdAt || ''}</Text> },
            ]}
            rowActions={r => {
              const url = r.url || r.path || r.location || '';
              if (!url) return null;
              return (
                <Inline gap="sm">
                  <Link href={url} external>Open</Link>
                  <Link href={url} download>Download</Link>
                </Inline>
              );
            }}
          />
        </DetailSection>
      </Stack>
    </Modal>
  );
}

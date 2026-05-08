// Channel detail modal — stream keys, webhook, recording config,
// thumbnail config, live producers, taps, and past recordings. Polls every
// 2.5s while open (matches vanilla renderModalLive cadence).

import { useCallback, useEffect, useState } from 'react';
import { Button, Modal } from '@connorhoehn/ui-components/shared';
import { api, type Channel, type Producer, type Recording, type Tap } from '../../lib/api';
import { getKey, saveKey } from '../../lib/storage';
import { usePolling } from '../../hooks/usePolling';
import { useUI } from '../../components/UIProvider';

const isHttpUrl = (u: string) => /^https?:\/\/\S+/i.test(u.trim());
const shortArn = (a: string) => a.split('/').slice(-2).join('/');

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
        <p className="text-[var(--red)] text-xs min-h-3.5">Failed to load: {loadErr}</p>
      </Modal>
    );
  }

  if (!ch) {
    return (
      <Modal open onClose={onClose} title="Loading…" maxWidth={900}>
        <span />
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
    // TODO: replace with shared ConfirmModal once available
    if (!(await confirmAction({ title: 'Delete tap?', body: 'This stops forwarding to the destination immediately.', destructive: true }))) return;
    try {
      await api.deleteTap(arn, id);
      notify('Tap deleted', 'success');
      void refresh();
    } catch (e) { notify('Delete tap: ' + (e as Error).message, 'error'); }
  }
  async function rotate() {
    // TODO: replace with shared ConfirmModal once available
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
        <div className="flex items-center gap-2 mb-1">
          <h2 className="m-0 text-lg">{ch.name} {myProds.length ? <span className="inline-block px-1.5 py-px bg-[var(--panel2)] border border-[#1d4029] rounded-[3px] text-[11px] text-[var(--green)]">live</span> : <span className="inline-block px-1.5 py-px bg-[var(--panel2)] border border-[var(--border)] rounded-[3px] text-[11px] text-[var(--muted)]">idle</span>}</h2>
        </div>
        <div className="text-[var(--muted)] text-xs font-mono mb-2">{ch.arn}</div>

        <h3>Stream Keys</h3>
        <div className="grid grid-cols-[160px_1fr] gap-y-1.5 gap-x-3 items-center text-[13px]">
          <label className="text-[var(--muted)]">Current key</label>
          <div className="flex gap-1.5 items-center">
            <input className="bg-[var(--panel)] border border-[var(--border)] text-[var(--text)] px-2 py-1 rounded font-[inherit] text-[13px] w-full focus:outline-none focus:border-[var(--accent)]" readOnly value={haveKey ? cachedKey : '(not cached locally — rotate to reveal)'} />
            {haveKey ? <Button variant="ghost" size="sm" onClick={() => void copy(cachedKey)}>Copy</Button> : null}
            <Button variant="ghost" size="sm" onClick={() => void rotate()}>Rotate</Button>
          </div>
        </div>

        <h3>Webhook</h3>
        <div className="grid grid-cols-[160px_1fr] gap-y-1.5 gap-x-3 items-center text-[13px]">
          <label className="text-[var(--muted)]">URL</label>
          <div>
            <div className="flex gap-1.5 items-center">
              <input
                className={`bg-[var(--panel)] border text-[var(--text)] px-2 py-1 rounded font-[inherit] text-[13px] w-full focus:outline-none focus:border-[var(--accent)] ${webhookErr ? 'border-[var(--red)]' : 'border-[var(--border)]'}`}
                value={webhookUrl}
                onChange={e => setWebhookUrl(e.target.value)}
                onBlur={validateWebhook}
                placeholder="https://example.com/hook"
              />
              <Button variant="primary" size="sm" onClick={() => void saveWebhook()}>Save</Button>
            </div>
            <div className="text-[var(--red)] text-xs min-h-3.5">{webhookErr}</div>
          </div>
        </div>

        <h3>Recording Config</h3>
        <div className="grid grid-cols-[160px_1fr] gap-y-1.5 gap-x-3 items-center text-[13px]">
          <label className="text-[var(--muted)]">Enabled</label>
          <div><input type="checkbox" checked={recEnabled} onChange={e => setRecEnabled(e.target.checked)} /></div>
          <label className="text-[var(--muted)]">Destination</label>
          <select className="bg-[var(--panel)] border border-[var(--border)] text-[var(--text)] px-2 py-1 rounded font-[inherit] text-[13px] w-full focus:outline-none focus:border-[var(--accent)]" value={recDest} onChange={e => setRecDest(e.target.value)}>
            <option value="local">local</option>
            <option value="s3">s3</option>
          </select>
          <label className="text-[var(--muted)]">S3 bucket</label>
          <input className="bg-[var(--panel)] border border-[var(--border)] text-[var(--text)] px-2 py-1 rounded font-[inherit] text-[13px] w-full focus:outline-none focus:border-[var(--accent)]" value={recBucket} onChange={e => setRecBucket(e.target.value)} placeholder="my-bucket" />
          <label className="text-[var(--muted)]">S3 region</label>
          <input className="bg-[var(--panel)] border border-[var(--border)] text-[var(--text)] px-2 py-1 rounded font-[inherit] text-[13px] w-full focus:outline-none focus:border-[var(--accent)]" value={recRegion} onChange={e => setRecRegion(e.target.value)} placeholder="us-east-1" />
          <label className="text-[var(--muted)]"></label>
          <div>
            <Button variant="primary" size="sm" onClick={() => void saveRecConfig()}>Save Recording Config</Button>
            <div className="text-[var(--red)] text-xs min-h-3.5">{recErr}</div>
          </div>
        </div>

        <h3>Thumbnail Config</h3>
        <div className="grid grid-cols-[160px_1fr] gap-y-1.5 gap-x-3 items-center text-[13px]">
          <label className="text-[var(--muted)]">Enabled</label>
          <div><input type="checkbox" checked={thumbEnabled} onChange={e => setThumbEnabled(e.target.checked)} /></div>
          <label className="text-[var(--muted)]">Interval (seconds)</label>
          <div className="flex gap-1.5 items-center">
            <input className="bg-[var(--panel)] border border-[var(--border)] text-[var(--text)] px-2 py-1 rounded font-[inherit] text-[13px] w-full focus:outline-none focus:border-[var(--accent)]" type="number" min={1} max={3600} value={thumbInterval} onChange={e => setThumbInterval(parseInt(e.target.value, 10) || 10)} />
            <Button variant="primary" size="sm" onClick={() => void saveThumb()}>Save</Button>
          </div>
        </div>

        <h3>Live Producers ({myProds.length})</h3>
        <div className="bg-[var(--panel)] border border-[var(--border)] rounded-[5px]">
          {myProds.length === 0
            ? <div className="p-3 text-[var(--muted)] text-center text-xs">No active producers on this pod yet — start publishing from the Studio page or your encoder.</div>
            : myProds.map(p => (
                <div className="px-2.5 py-1.5 border-b border-[var(--border)] last:border-b-0 flex justify-between items-center gap-2.5" key={p.id}>
                  <div><span className="inline-block px-1.5 py-px bg-[var(--panel2)] border border-[#1d4029] rounded-[3px] text-[11px] text-[var(--green)]">{p.kind}</span> <code>{p.id}</code></div>
                  <div className="text-[var(--muted)] text-xs">participant: {p.participantId} · node: {p.nodeId}</div>
                </div>
              ))}
        </div>

        <h3>Active Taps ({taps.length})</h3>
        <div className="bg-[var(--panel)] border border-[var(--border)] rounded-[5px]">
          {taps.length === 0
            ? <div className="p-3 text-[var(--muted)] text-center text-xs">No active taps. Add one below to forward this channel to RTP / WHIP / a webhook.</div>
            : taps.map(t => {
                const id = t.id || t.tapId || '';
                return (
                  <div className="px-2.5 py-1.5 border-b border-[var(--border)] last:border-b-0 flex justify-between items-center gap-2.5" key={id}>
                    <div>
                      <code>{id}</code>{' '}
                      <span className="inline-block px-1.5 py-px bg-[var(--panel2)] border border-[var(--border)] rounded-[3px] text-[11px] text-[var(--muted)]">{t.destination?.type || '?'}</span>{' '}
                      <span className="text-[var(--muted)] text-xs font-mono">{t.destination?.target || t.destination?.url || ''}</span>
                    </div>
                    <Button variant="danger" size="sm" onClick={() => void deleteTap(id)}>Delete</Button>
                  </div>
                );
              })}
        </div>

        <h3>Add Tap</h3>
        <div className="grid grid-cols-[160px_1fr] gap-y-1.5 gap-x-3 items-center text-[13px]">
          <label className="text-[var(--muted)]">Destination type</label>
          <select className="bg-[var(--panel)] border border-[var(--border)] text-[var(--text)] px-2 py-1 rounded font-[inherit] text-[13px] w-full focus:outline-none focus:border-[var(--accent)]" value={tapType} onChange={e => setTapType(e.target.value)}>
            <option value="rtp">rtp</option>
            <option value="webhook-pcm">webhook-pcm</option>
            <option value="whip">whip</option>
          </select>
          <label className="text-[var(--muted)]">Target / URL</label>
          <div>
            <div className="flex gap-1.5 items-center">
              <input
                className={`bg-[var(--panel)] border text-[var(--text)] px-2 py-1 rounded font-[inherit] text-[13px] w-full focus:outline-none focus:border-[var(--accent)] ${tapErr ? 'border-[var(--red)]' : 'border-[var(--border)]'}`}
                placeholder="host:port  or  https://..."
                value={tapTarget}
                onChange={e => setTapTarget(e.target.value)}
                onBlur={validateTap}
              />
              <Button variant="primary" size="sm" disabled={!tapTarget.trim()} onClick={() => void addTap()}>Add Tap</Button>
            </div>
            <div className="text-[var(--red)] text-xs min-h-3.5">{tapErr}</div>
          </div>
        </div>

        <h3>Recordings ({recs.length})</h3>
        <div className="bg-[var(--panel)] border border-[var(--border)] rounded-[5px]">
          {recs.length === 0
            ? <div className="p-3 text-[var(--muted)] text-center text-xs">No past recordings. Enable recording above to start capturing.</div>
            : recs.map(r => {
                const url = r.url || r.path || r.location || '';
                const id = r.id || r.recordingId || (url.split('/').pop() || '');
                return (
                  <div className="px-2.5 py-1.5 border-b border-[var(--border)] last:border-b-0 flex justify-between items-center gap-2.5" key={id || url}>
                    <div><code>{id}</code> <span className="text-[var(--muted)] text-xs">{r.startedAt || r.createdAt || ''}</span></div>
                    <div className="flex gap-1 flex-wrap">
                      {url ? <a className="inline-flex items-center gap-1.5 bg-[var(--panel2)] border border-[var(--border)] text-[var(--text)] px-3 py-1.5 rounded-md text-[13px] no-underline hover:bg-[var(--row-hover)]" href={url} target="_blank" rel="noreferrer">Open</a> : null}
                      {url ? <a className="inline-flex items-center gap-1.5 bg-[var(--panel2)] border border-[var(--border)] text-[var(--text)] px-3 py-1.5 rounded-md text-[13px] no-underline hover:bg-[var(--row-hover)]" href={url} download>Download</a> : null}
                    </div>
                  </div>
                );
              })}
        </div>
        <span className="text-[var(--muted)] text-xs font-mono" style={{ display: 'none' }}>{shortArn(arn)}</span>
    </Modal>
  );
}

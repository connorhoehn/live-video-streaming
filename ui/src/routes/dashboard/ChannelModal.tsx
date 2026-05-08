// Channel detail modal — stream keys, webhook, recording config,
// thumbnail config, live producers, taps, and past recordings. Polls every
// 2.5s while open (matches vanilla renderModalLive cadence).

import { useCallback, useEffect, useState } from 'react';
import { Button } from '@connorhoehn/ui-components/shared';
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
      <div className="dash-modal-bg" onClick={e => { if (e.target === e.currentTarget) onClose(); }}>
        <div className="dash-modal">
          <button className="close" onClick={onClose}>&times;</button>
          <h2>Channel</h2>
          <p className="error-text">Failed to load: {loadErr}</p>
        </div>
      </div>
    );
  }

  if (!ch) {
    return (
      <div className="dash-modal-bg" onClick={e => { if (e.target === e.currentTarget) onClose(); }}>
        <div className="dash-modal">
          <button className="close" onClick={onClose}>&times;</button>
          <h2>Loading…</h2>
        </div>
      </div>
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
    <div className="dash-modal-bg" onClick={e => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="dash-modal">
        <button className="close" onClick={onClose}>&times;</button>
        <h2>{ch.name} {myProds.length ? <span className="tag green">live</span> : <span className="tag">idle</span>}</h2>
        <div className="muted mono" style={{ marginBottom: 8 }}>{ch.arn}</div>

        <h3>Stream Keys</h3>
        <div className="kv">
          <label>Current key</label>
          <div className="field-row">
            <input readOnly value={haveKey ? cachedKey : '(not cached locally — rotate to reveal)'} />
            {haveKey ? <Button variant="ghost" size="sm" onClick={() => void copy(cachedKey)}>Copy</Button> : null}
            <Button variant="ghost" size="sm" onClick={() => void rotate()}>Rotate</Button>
          </div>
        </div>

        <h3>Webhook</h3>
        <div className="kv">
          <label>URL</label>
          <div>
            <div className="field-row">
              <input
                value={webhookUrl}
                onChange={e => setWebhookUrl(e.target.value)}
                onBlur={validateWebhook}
                placeholder="https://example.com/hook"
                className={webhookErr ? 'invalid' : ''}
              />
              <Button variant="primary" size="sm" onClick={() => void saveWebhook()}>Save</Button>
            </div>
            <div className="error-text">{webhookErr}</div>
          </div>
        </div>

        <h3>Recording Config</h3>
        <div className="kv">
          <label>Enabled</label>
          <div><input type="checkbox" checked={recEnabled} onChange={e => setRecEnabled(e.target.checked)} /></div>
          <label>Destination</label>
          <select value={recDest} onChange={e => setRecDest(e.target.value)}>
            <option value="local">local</option>
            <option value="s3">s3</option>
          </select>
          <label>S3 bucket</label>
          <input value={recBucket} onChange={e => setRecBucket(e.target.value)} placeholder="my-bucket" />
          <label>S3 region</label>
          <input value={recRegion} onChange={e => setRecRegion(e.target.value)} placeholder="us-east-1" />
          <label></label>
          <div>
            <Button variant="primary" size="sm" onClick={() => void saveRecConfig()}>Save Recording Config</Button>
            <div className="error-text">{recErr}</div>
          </div>
        </div>

        <h3>Thumbnail Config</h3>
        <div className="kv">
          <label>Enabled</label>
          <div><input type="checkbox" checked={thumbEnabled} onChange={e => setThumbEnabled(e.target.checked)} /></div>
          <label>Interval (seconds)</label>
          <div className="field-row">
            <input type="number" min={1} max={3600} value={thumbInterval} onChange={e => setThumbInterval(parseInt(e.target.value, 10) || 10)} />
            <Button variant="primary" size="sm" onClick={() => void saveThumb()}>Save</Button>
          </div>
        </div>

        <h3>Live Producers ({myProds.length})</h3>
        <div className="list">
          {myProds.length === 0
            ? <div className="list-empty">No active producers on this pod yet — start publishing from the Studio page or your encoder.</div>
            : myProds.map(p => (
                <div className="list-item" key={p.id}>
                  <div><span className="tag green">{p.kind}</span> <code>{p.id}</code></div>
                  <div className="muted">participant: {p.participantId} · node: {p.nodeId}</div>
                </div>
              ))}
        </div>

        <h3>Active Taps ({taps.length})</h3>
        <div className="list">
          {taps.length === 0
            ? <div className="list-empty">No active taps. Add one below to forward this channel to RTP / WHIP / a webhook.</div>
            : taps.map(t => {
                const id = t.id || t.tapId || '';
                return (
                  <div className="list-item" key={id}>
                    <div>
                      <code>{id}</code>{' '}
                      <span className="tag">{t.destination?.type || '?'}</span>{' '}
                      <span className="muted mono">{t.destination?.target || t.destination?.url || ''}</span>
                    </div>
                    <Button variant="danger" size="sm" onClick={() => void deleteTap(id)}>Delete</Button>
                  </div>
                );
              })}
        </div>

        <h3>Add Tap</h3>
        <div className="kv">
          <label>Destination type</label>
          <select value={tapType} onChange={e => setTapType(e.target.value)}>
            <option value="rtp">rtp</option>
            <option value="webhook-pcm">webhook-pcm</option>
            <option value="whip">whip</option>
          </select>
          <label>Target / URL</label>
          <div>
            <div className="field-row">
              <input
                placeholder="host:port  or  https://..."
                value={tapTarget}
                onChange={e => setTapTarget(e.target.value)}
                onBlur={validateTap}
                className={tapErr ? 'invalid' : ''}
              />
              <Button variant="primary" size="sm" disabled={!tapTarget.trim()} onClick={() => void addTap()}>Add Tap</Button>
            </div>
            <div className="error-text">{tapErr}</div>
          </div>
        </div>

        <h3>Recordings ({recs.length})</h3>
        <div className="list">
          {recs.length === 0
            ? <div className="list-empty">No past recordings. Enable recording above to start capturing.</div>
            : recs.map(r => {
                const url = r.url || r.path || r.location || '';
                const id = r.id || r.recordingId || (url.split('/').pop() || '');
                return (
                  <div className="list-item" key={id || url}>
                    <div><code>{id}</code> <span className="muted">{r.startedAt || r.createdAt || ''}</span></div>
                    <div className="btn-row">
                      {url ? <a className="btn" href={url} target="_blank" rel="noreferrer">Open</a> : null}
                      {url ? <a className="btn" href={url} download>Download</a> : null}
                    </div>
                  </div>
                );
              })}
        </div>
        <span className="muted mono" style={{ display: 'none' }}>{shortArn(arn)}</span>
      </div>
    </div>
  );
}

import { useEffect, useState } from 'react';

type Backend = 'local' | 's3' | 'gcs' | 'azure';

interface RecordingConfigData {
  enabled: boolean;
  ttlDays: number | null; // null = forever
  backend: Backend;
  bucket?: string;
  path?: string;
  region?: string;
  usageBytes?: number;
  estimatedCostUsd?: number;
}

interface RecordingConfigProps {
  channelArn: string;
  authToken?: string;
}

const BACKENDS: { value: Backend; label: string }[] = [
  { value: 'local', label: 'Local disk' },
  { value: 's3',    label: 'Amazon S3' },
  { value: 'gcs',   label: 'Google Cloud Storage' },
  { value: 'azure', label: 'Azure Blob Storage' },
];

function getAuth(prop?: string): string {
  return prop || localStorage.getItem('admin-bearer') || 'admin';
}

function fmtBytes(bytes: number): string {
  if (bytes >= 1e9) return `${(bytes / 1e9).toFixed(1)} GB`;
  if (bytes >= 1e6) return `${(bytes / 1e6).toFixed(1)} MB`;
  return `${Math.round(bytes / 1e3)} KB`;
}

export function RecordingConfig({ channelArn, authToken: authProp }: RecordingConfigProps) {
  const auth = getAuth(authProp);
  const [config, setConfig] = useState<RecordingConfigData>({
    enabled: false,
    ttlDays: 30,
    backend: 'local',
    bucket: '',
    path: '',
    region: '',
  });
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const [forever, setForever] = useState(false);

  const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${auth}` };

  useEffect(() => {
    let cancelled = false;
    async function loadConfig() {
      try {
        const r = await fetch(`/api/channels/${encodeURIComponent(channelArn)}/recording-config`, { headers });
        if (r.ok && !cancelled) {
          const data = await r.json() as RecordingConfigData;
          setConfig(data);
          setForever(data.ttlDays === null);
        }
      } catch { /* best-effort */ } finally {
        if (!cancelled) setLoading(false);
      }
    }
    void loadConfig();
    return () => { cancelled = true; };
  }, [channelArn, auth]);

  async function handleSave(e: React.FormEvent) {
    e.preventDefault();
    setSaving(true);
    setError(null);
    setSaved(false);
    try {
      const body: RecordingConfigData = {
        ...config,
        ttlDays: forever ? null : config.ttlDays,
      };
      const r = await fetch(`/api/channels/${encodeURIComponent(channelArn)}/recording-config`, {
        method: 'PUT',
        headers,
        body: JSON.stringify(body),
      });
      if (!r.ok) {
        const d = await r.json() as { error?: string };
        throw new Error(d.error ?? `HTTP ${r.status}`);
      }
      setSaved(true);
      setTimeout(() => setSaved(false), 3000);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setSaving(false);
    }
  }

  if (loading) return <div className="recording-config loading">Loading…</div>;

  const needsBucket = config.backend === 's3' || config.backend === 'gcs' || config.backend === 'azure';

  return (
    <div className="recording-config">
      <h2>Recording Retention</h2>

      {/* Current usage */}
      {config.usageBytes != null && (
        <div className="recording-usage">
          <span>Current usage: <strong>{fmtBytes(config.usageBytes)}</strong></span>
          {config.estimatedCostUsd != null && (
            <span className="muted"> · Est. cost: <strong>${config.estimatedCostUsd.toFixed(2)}/mo</strong></span>
          )}
        </div>
      )}

      <form onSubmit={e => void handleSave(e)} className="recording-form">
        {/* Enable toggle */}
        <label className="form-row toggle-row">
          <input
            type="checkbox"
            checked={config.enabled}
            onChange={e => setConfig(c => ({ ...c, enabled: e.target.checked }))}
          />
          <span>Enable recording</span>
        </label>

        {config.enabled && (
          <>
            {/* TTL */}
            <div className="form-row">
              <label>Retention</label>
              <div className="ttl-row">
                <label className="radio-label">
                  <input
                    type="radio"
                    checked={!forever}
                    onChange={() => setForever(false)}
                  />
                  <span>Keep for</span>
                  <input
                    type="number"
                    className="ttl-input"
                    min={1}
                    max={3650}
                    value={config.ttlDays ?? 30}
                    disabled={forever}
                    onChange={e => setConfig(c => ({ ...c, ttlDays: parseInt(e.target.value, 10) || 30 }))}
                  />
                  <span>days</span>
                </label>
                <label className="radio-label">
                  <input
                    type="radio"
                    checked={forever}
                    onChange={() => setForever(true)}
                  />
                  <span>Keep forever</span>
                </label>
              </div>
            </div>

            {/* Backend */}
            <div className="form-row">
              <label htmlFor="rec-backend">Storage backend</label>
              <select
                id="rec-backend"
                value={config.backend}
                onChange={e => setConfig(c => ({ ...c, backend: e.target.value as Backend }))}
              >
                {BACKENDS.map(b => (
                  <option key={b.value} value={b.value}>{b.label}</option>
                ))}
              </select>
            </div>

            {/* Bucket / path (cloud only) */}
            {needsBucket && (
              <>
                <div className="form-row">
                  <label htmlFor="rec-bucket">Bucket</label>
                  <input
                    id="rec-bucket"
                    type="text"
                    value={config.bucket ?? ''}
                    placeholder="my-recordings-bucket"
                    onChange={e => setConfig(c => ({ ...c, bucket: e.target.value }))}
                  />
                </div>
                <div className="form-row">
                  <label htmlFor="rec-path">Path prefix</label>
                  <input
                    id="rec-path"
                    type="text"
                    value={config.path ?? ''}
                    placeholder="recordings/"
                    onChange={e => setConfig(c => ({ ...c, path: e.target.value }))}
                  />
                </div>
                {config.backend === 's3' && (
                  <div className="form-row">
                    <label htmlFor="rec-region">Region</label>
                    <input
                      id="rec-region"
                      type="text"
                      value={config.region ?? ''}
                      placeholder="us-east-1"
                      onChange={e => setConfig(c => ({ ...c, region: e.target.value }))}
                    />
                  </div>
                )}
              </>
            )}
          </>
        )}

        {error && <div className="error-msg" role="alert">{error}</div>}
        {saved && <div className="success-msg" role="status">Settings saved.</div>}

        <div className="form-actions">
          <button type="submit" className="btn primary" disabled={saving}>
            {saving ? 'Saving…' : 'Save'}
          </button>
        </div>
      </form>
    </div>
  );
}

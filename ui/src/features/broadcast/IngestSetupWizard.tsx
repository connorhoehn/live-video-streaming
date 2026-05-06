import { useState } from 'react';

type Encoder = 'obs' | 'whip' | 'ffmpeg';

interface IngestSetupWizardProps {
  channelArn: string;
  streamKey: string;
  authToken: string;
  onClose?: () => void;
}

const STEPS = ['encoder', 'ingest', 'key', 'test'] as const;
type Step = typeof STEPS[number];

function copyText(text: string): Promise<void> {
  return navigator.clipboard?.writeText(text).catch(() => {});
}

export function IngestSetupWizard({ channelArn, streamKey, authToken, onClose }: IngestSetupWizardProps) {
  const [step, setStep] = useState<Step>('encoder');
  const [encoder, setEncoder] = useState<Encoder>('obs');
  const [keyVisible, setKeyVisible] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<'ok' | 'fail' | null>(null);
  const [copied, setCopied] = useState<string | null>(null);

  const whipUrl = `/api/channels/${encodeURIComponent(channelArn)}/whip`;
  const rtmpUrl = `rtmp://${window.location.hostname}/live/${channelArn}`;

  const ingestUrl = encoder === 'whip' ? whipUrl : rtmpUrl;
  const stepIndex = STEPS.indexOf(step);

  function handleCopy(text: string, label: string) {
    copyText(text).then(() => {
      setCopied(label);
      setTimeout(() => setCopied(null), 2000);
    });
  }

  async function handleTest() {
    setTesting(true);
    setTestResult(null);
    try {
      const r = await fetch(`/api/channels/${encodeURIComponent(channelArn)}`, {
        headers: { Authorization: `Bearer ${authToken}` },
      });
      setTestResult(r.ok ? 'ok' : 'fail');
    } catch {
      setTestResult('fail');
    } finally {
      setTesting(false);
    }
  }

  return (
    <div className="modal-bg" onMouseDown={e => {
      if ((e.target as HTMLElement).classList.contains('modal-bg')) onClose?.();
    }}>
      <div className="modal ingest-wizard" role="dialog" aria-modal="true" aria-label="Ingest Setup Wizard">
        <h2>Stream Setup</h2>

        {/* Step indicator */}
        <div className="wizard-steps">
          {STEPS.map((s, i) => (
            <div key={s} className={`wizard-step${i <= stepIndex ? ' done' : ''}${s === step ? ' active' : ''}`}>
              {i + 1}
            </div>
          ))}
        </div>

        {/* Step: encoder */}
        {step === 'encoder' && (
          <div className="wizard-pane">
            <h3>Choose your encoder</h3>
            <div className="encoder-options">
              {(['obs', 'whip', 'ffmpeg'] as Encoder[]).map(enc => (
                <button
                  key={enc}
                  className={`encoder-option${encoder === enc ? ' selected' : ''}`}
                  onClick={() => setEncoder(enc)}
                >
                  {enc === 'obs' ? 'OBS Studio' : enc === 'whip' ? 'Browser / WHIP' : 'ffmpeg'}
                </button>
              ))}
            </div>
            <div className="actions">
              <button className="btn primary" onClick={() => setStep('ingest')}>Next</button>
            </div>
          </div>
        )}

        {/* Step: ingest URL */}
        {step === 'ingest' && (
          <div className="wizard-pane">
            <h3>{encoder === 'whip' ? 'WHIP endpoint' : 'RTMP server'}</h3>
            <p className="muted">
              {encoder === 'obs'
                ? 'In OBS → Settings → Stream → Service: Custom. Paste the URL below.'
                : encoder === 'ffmpeg'
                ? 'Use as -f flv <url> in your ffmpeg command.'
                : 'Pass to your WHIP-compatible client as the endpoint URL.'}
            </p>
            <div className="copy-row">
              <code className="copy-value">{ingestUrl}</code>
              <button className="btn small" onClick={() => handleCopy(ingestUrl, 'url')}>
                {copied === 'url' ? 'Copied!' : 'Copy'}
              </button>
            </div>
            <div className="actions">
              <button className="btn" onClick={() => setStep('encoder')}>Back</button>
              <button className="btn primary" onClick={() => setStep('key')}>Next</button>
            </div>
          </div>
        )}

        {/* Step: stream key */}
        {step === 'key' && (
          <div className="wizard-pane">
            <h3>Stream key</h3>
            <p className="muted">Keep this secret. Paste it into {encoder === 'obs' ? 'OBS → Stream Key' : 'your encoder'}.</p>
            <div className="copy-row">
              <code className="copy-value key-value">
                {keyVisible ? streamKey : '••••••••••••••••••••••••'}
              </code>
              <button className="btn small" onClick={() => setKeyVisible(v => !v)}>
                {keyVisible ? 'Hide' : 'Reveal'}
              </button>
              <button className="btn small" onClick={() => handleCopy(streamKey, 'key')}>
                {copied === 'key' ? 'Copied!' : 'Copy'}
              </button>
            </div>
            <div className="actions">
              <button className="btn" onClick={() => setStep('ingest')}>Back</button>
              <button className="btn primary" onClick={() => setStep('test')}>Next</button>
            </div>
          </div>
        )}

        {/* Step: test */}
        {step === 'test' && (
          <div className="wizard-pane">
            <h3>Test connection</h3>
            <p className="muted">Verify your channel is reachable before going live.</p>
            <button className="btn primary" onClick={handleTest} disabled={testing}>
              {testing ? 'Testing…' : 'Test connection'}
            </button>
            {testResult === 'ok' && <p className="success-msg">✓ Channel reachable — you are ready to stream!</p>}
            {testResult === 'fail' && <p className="error-msg">✗ Could not reach channel. Check your credentials.</p>}
            <div className="actions">
              <button className="btn" onClick={() => setStep('key')}>Back</button>
              {testResult === 'ok' && <button className="btn primary" onClick={onClose}>Done</button>}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

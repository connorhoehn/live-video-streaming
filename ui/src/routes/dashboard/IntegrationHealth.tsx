// IntegrationHealth — operator panel for /api/cluster/snapshot's
// `integrationHealth` block. Four tiles cover the four signals the
// alert rules window over 5m server-side (WHIP success, fan-out skew,
// recording finalize p95, admission-gate utilisation).
//
// Tone math mirrors the alert thresholds: a tile that would page in
// the next 5m shows red so operators see the same shape they would
// see in the alert. Bar fills are direction-normalised — higher fill
// means "worse" except for WHIP success where higher fill means
// "healthier".

import { StatCard, KPIGrid, ScoreBarGauge } from '@connorhoehn/ui-components/shared';
import type { IntegrationHealth as IntegrationHealthData } from '../../lib/api';

type Tone = 'success' | 'warning' | 'danger';

const WHIP_SUCCESS_OK = 0.95;
const WHIP_SUCCESS_WARN = 0.90;
const FANOUT_SKEW_OK = 0.05;
const FANOUT_SKEW_WARN = 0.20;
const RECORDING_FINALIZE_OK_SEC = 30;
const RECORDING_FINALIZE_WARN_SEC = 60;
const RECORDING_FINALIZE_MAX_SEC = 90; // bar saturates here
const ADMISSION_WARN = 0.70;
const ADMISSION_CRIT = 0.90;
// Compose-job queue depth thresholds. The RecordingManager runs a
// semaphored compose-job worker that yields a final composed.mp4 per
// recording. A non-zero queue depth means a recording is *waiting* to
// be composed — a small backlog is normal post-call-end churn, but
// sustained 5+ means the pipeline can't keep up and operators should
// look at compose worker concurrency or backend (ffmpeg) capacity.
const COMPOSE_QUEUE_OK = 1;
const COMPOSE_QUEUE_WARN = 5;
const COMPOSE_QUEUE_MAX = 10; // bar saturates here
// Screen-share publisher count bands. 0-5 is normal (typical hangout
// has 0-2 concurrent screen-shares). 6-10 means unusually high
// concurrent screen-share activity — worth a glance. 11+ is rare
// and likely a leak / runaway WHIP (or genuinely heavy use; either
// way operator attention warranted).
const SCREEN_SHARE_OK = 5;
const SCREEN_SHARE_WARN = 10;
const SCREEN_SHARE_MAX = 20; // bar saturates here

export function whipTone(v: number): Tone {
  if (!Number.isFinite(v)) return 'success';
  if (v >= WHIP_SUCCESS_OK) return 'success';
  if (v >= WHIP_SUCCESS_WARN) return 'warning';
  return 'danger';
}
export function fanoutTone(v: number): Tone {
  if (!Number.isFinite(v)) return 'success';
  if (v <= FANOUT_SKEW_OK) return 'success';
  if (v <= FANOUT_SKEW_WARN) return 'warning';
  return 'danger';
}
export function finalizeTone(seconds: number): Tone {
  if (!Number.isFinite(seconds)) return 'success';
  if (seconds <= RECORDING_FINALIZE_OK_SEC) return 'success';
  if (seconds <= RECORDING_FINALIZE_WARN_SEC) return 'warning';
  return 'danger';
}
export function admissionTone(v: number): Tone {
  if (!Number.isFinite(v)) return 'success';
  if (v < ADMISSION_WARN) return 'success';
  if (v < ADMISSION_CRIT) return 'warning';
  return 'danger';
}
export function composeQueueTone(n: number): Tone {
  if (!Number.isFinite(n)) return 'success';
  if (n <= COMPOSE_QUEUE_OK) return 'success';
  if (n <= COMPOSE_QUEUE_WARN) return 'warning';
  return 'danger';
}
export function screenShareTone(n: number): Tone {
  if (!Number.isFinite(n)) return 'success';
  if (n <= SCREEN_SHARE_OK) return 'success';
  if (n <= SCREEN_SHARE_WARN) return 'warning';
  return 'danger';
}

function pct(v: number, decimals = 1): string {
  if (!Number.isFinite(v)) return '—';
  return `${(v * 100).toFixed(decimals)}%`;
}
function clamp01(v: number): number {
  if (!Number.isFinite(v)) return 0;
  return Math.max(0, Math.min(1, v));
}

export interface IntegrationHealthProps {
  health: IntegrationHealthData | null | undefined;
}

export function IntegrationHealth({ health }: IntegrationHealthProps) {
  if (!health) {
    return (
      <div className="mb-4" data-testid="integration-health-empty">
        <h3 className="m-0 mb-2 text-sm font-semibold">Integration Health</h3>
        <div className="text-[var(--muted)] text-xs">Snapshot has no integrationHealth block.</div>
      </div>
    );
  }

  const whipT = whipTone(health.whipSuccessRate);
  const fanT = fanoutTone(health.fanoutSkewMax);
  const finT = finalizeTone(health.recordingFinalizeP95Sec);
  const admitT = admissionTone(health.admissionGateUtilization);
  // composeQueueDepth is optional on the wire (added 2026-06-07) — an
  // older pod responding to a newer admin UI omits the field, which we
  // treat as "queue idle" rather than rendering "—" so the panel stays
  // visually consistent across mixed-version fleets.
  const composeDepth = Number.isFinite(health.composeQueueDepth as number)
    ? (health.composeQueueDepth as number)
    : 0;
  const composeT = composeQueueTone(composeDepth);
  // screenSharePublishersActive is optional on the wire (added 2026-06-07
  // alongside composeQueueDepth) — missing is treated as 0 (idle) so the
  // panel renders consistently across mixed-version fleets.
  const screenSharers = Number.isFinite(health.screenSharePublishersActive as number)
    ? (health.screenSharePublishersActive as number)
    : 0;
  const screenT = screenShareTone(screenSharers);

  const finalizeFill = clamp01(health.recordingFinalizeP95Sec / RECORDING_FINALIZE_MAX_SEC);
  const composeFill = clamp01(composeDepth / COMPOSE_QUEUE_MAX);
  const screenFill = clamp01(screenSharers / SCREEN_SHARE_MAX);

  return (
    <div className="mb-4" data-testid="integration-health">
      <h3 className="m-0 mb-2 text-sm font-semibold">Integration Health</h3>
      <KPIGrid columns={3} dense data-testid="integration-health-grid">
        <StatCard
          data-testid="ih-whip"
          danger={whipT === 'danger'}
          label="WHIP success rate"
          value={pct(health.whipSuccessRate)}
          hint={
            <ScoreBarGauge
              value={clamp01(health.whipSuccessRate)}
              threshold={WHIP_SUCCESS_OK}
              tone={whipT}
              size="sm"
              showLabel={false}
              ariaLabel={`WHIP success rate ${pct(health.whipSuccessRate)}, threshold ${pct(WHIP_SUCCESS_OK, 0)}`}
            />
          }
        />
        <StatCard
          data-testid="ih-fanout"
          danger={fanT === 'danger'}
          label="Fan-out skew max"
          value={pct(health.fanoutSkewMax)}
          hint={
            <ScoreBarGauge
              value={clamp01(health.fanoutSkewMax)}
              threshold={FANOUT_SKEW_OK}
              tone={fanT}
              size="sm"
              showLabel={false}
              ariaLabel={`Fan-out skew ${pct(health.fanoutSkewMax)}, healthy at 0`}
            />
          }
        />
        <StatCard
          data-testid="ih-recfinalize"
          danger={finT === 'danger'}
          label="Recording finalize p95"
          value={
            Number.isFinite(health.recordingFinalizeP95Sec)
              ? `${health.recordingFinalizeP95Sec.toFixed(1)}s`
              : '—'
          }
          hint={
            <ScoreBarGauge
              value={finalizeFill}
              threshold={RECORDING_FINALIZE_OK_SEC / RECORDING_FINALIZE_MAX_SEC}
              tone={finT}
              size="sm"
              showLabel={false}
              ariaLabel={`Recording finalize p95 ${health.recordingFinalizeP95Sec.toFixed(1)} seconds, threshold ${RECORDING_FINALIZE_OK_SEC}s`}
            />
          }
        />
        <StatCard
          data-testid="ih-admit"
          danger={admitT === 'danger'}
          label="Admission gate utilisation"
          value={pct(health.admissionGateUtilization)}
          hint={
            <ScoreBarGauge
              value={clamp01(health.admissionGateUtilization)}
              threshold={ADMISSION_WARN}
              tone={admitT}
              size="sm"
              showLabel={false}
              ariaLabel={`Admission gate utilisation ${pct(health.admissionGateUtilization)}, warn at ${pct(ADMISSION_WARN, 0)}`}
            />
          }
        />
        <StatCard
          data-testid="ih-compose-queue"
          danger={composeT === 'danger'}
          label="Compose queue depth"
          value={composeDepth.toString()}
          hint={
            <ScoreBarGauge
              value={composeFill}
              threshold={COMPOSE_QUEUE_OK / COMPOSE_QUEUE_MAX}
              tone={composeT}
              size="sm"
              showLabel={false}
              ariaLabel={`Compose queue depth ${composeDepth}, warn at ${COMPOSE_QUEUE_WARN}`}
            />
          }
        />
        <StatCard
          data-testid="ih-screen-share"
          danger={screenT === 'danger'}
          label="Screen-share active"
          value={screenSharers.toString()}
          hint={
            <ScoreBarGauge
              value={screenFill}
              threshold={SCREEN_SHARE_OK / SCREEN_SHARE_MAX}
              tone={screenT}
              size="sm"
              showLabel={false}
              ariaLabel={`Screen-share publishers active ${screenSharers}, warn at ${SCREEN_SHARE_WARN}`}
            />
          }
        />
      </KPIGrid>
    </div>
  );
}

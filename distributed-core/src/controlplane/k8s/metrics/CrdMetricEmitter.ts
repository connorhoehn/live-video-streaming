import { MetricsRegistry } from '../../../monitoring/metrics/MetricsRegistry';
import { formatPrometheus } from '../../../monitoring/metrics/PrometheusExporter';

// ── Phase constants ──────────────────────────────────────────────────────────

const WORKLOAD_PHASES = ['Pending', 'Running', 'Degraded', 'Failed', 'Terminating'] as const;
type WorkloadPhase = typeof WORKLOAD_PHASES[number];

const RESOURCECLAIM_PHASES = ['Pending', 'Bound', 'Lost', 'Released'] as const;
type ResourceClaimPhase = typeof RESOURCECLAIM_PHASES[number];

// ── Input event types ────────────────────────────────────────────────────────

export interface WorkloadEvent {
  name: string;
  namespace: string;
  phase: WorkloadPhase;
}

export interface ResourceClaimEvent {
  name: string;
  namespace: string;
  phase: ResourceClaimPhase;
}

export interface AlertRuleEvent {
  name: string;
  namespace: string;
  severity: string;
  active: boolean;
}

export interface RunbookExecutionEvent {
  runbook: string;
  namespace: string;
  result: 'Succeeded' | 'Failed' | 'Running';
}

// ── Emitter ──────────────────────────────────────────────────────────────────

/**
 * Informer-driven CRD metric emitter.
 *
 * Wire into reconciler hooks:
 *   const emitter = new CrdMetricEmitter(registry);
 *   // On Workload Add/Update:
 *   emitter.onWorkload({ name, namespace, phase: derivePhase(workload) });
 *   // On Workload Delete:
 *   emitter.clearWorkload(name, namespace);
 */
export class CrdMetricEmitter {
  private readonly registry: MetricsRegistry;

  constructor(registry: MetricsRegistry) {
    this.registry = registry;
  }

  // ── Workload ───────────────────────────────────────────────────────────────

  onWorkload(event: WorkloadEvent): void {
    for (const phase of WORKLOAD_PHASES) {
      this.registry
        .gauge('dc_workload_status', { name: event.name, namespace: event.namespace, phase },
          'Current phase of a Workload CR (1 = active phase, 0 = not in this phase)')
        .set(event.phase === phase ? 1 : 0);
    }
  }

  clearWorkload(name: string, namespace: string): void {
    for (const phase of WORKLOAD_PHASES) {
      this.registry
        .gauge('dc_workload_status', { name, namespace, phase })
        .set(0);
    }
  }

  // ── ResourceClaim ──────────────────────────────────────────────────────────

  onResourceClaim(event: ResourceClaimEvent): void {
    for (const phase of RESOURCECLAIM_PHASES) {
      this.registry
        .gauge('dc_resourceclaim_phase', { name: event.name, namespace: event.namespace, phase },
          'Current phase of a ResourceClaim CR')
        .set(event.phase === phase ? 1 : 0);
    }
  }

  clearResourceClaim(name: string, namespace: string): void {
    for (const phase of RESOURCECLAIM_PHASES) {
      this.registry
        .gauge('dc_resourceclaim_phase', { name, namespace, phase })
        .set(0);
    }
  }

  // ── AlertRule ──────────────────────────────────────────────────────────────

  onAlertRule(event: AlertRuleEvent): void {
    this.registry
      .gauge('dc_alertrule_active', { name: event.name, namespace: event.namespace, severity: event.severity },
        '1 if the AlertRule is currently firing, 0 otherwise')
      .set(event.active ? 1 : 0);
  }

  clearAlertRule(name: string, namespace: string, severity: string): void {
    this.registry
      .gauge('dc_alertrule_active', { name, namespace, severity })
      .set(0);
  }

  // ── RunbookExecution ───────────────────────────────────────────────────────

  onRunbookExecution(event: RunbookExecutionEvent): void {
    this.registry
      .counter('dc_runbook_execution_total',
        { runbook: event.runbook, namespace: event.namespace, result: event.result },
        'Total RunbookExecution CRs created')
      .inc();
  }

  // ── Snapshot ───────────────────────────────────────────────────────────────

  formatPrometheus(): string {
    return formatPrometheus(this.registry.getSnapshot());
  }
}

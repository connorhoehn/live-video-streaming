import * as http from 'node:http';
import type { EventRecorder, ObjectRef } from '../../../operator/EventRecorder';
import { EventReason } from '../../../operator/EventRecorder';

// ── Alertmanager webhook payload types ──────────────────────────────────────

export interface AlertmanagerLabel {
  alertname?: string;
  severity?: string;
  namespace?: string;
  workload?: string;
  [key: string]: string | undefined;
}

export interface AlertmanagerAnnotation {
  summary?: string;
  description?: string;
  runbook?: string;
  [key: string]: string | undefined;
}

export interface AlertmanagerAlert {
  status: 'firing' | 'resolved';
  labels: AlertmanagerLabel;
  annotations: AlertmanagerAnnotation;
  startsAt?: string;
  endsAt?: string;
  generatorURL?: string;
}

export interface AlertmanagerWebhookPayload {
  version: string;
  groupKey: string;
  status: 'firing' | 'resolved';
  receiver: string;
  groupLabels: AlertmanagerLabel;
  commonLabels: AlertmanagerLabel;
  commonAnnotations: AlertmanagerAnnotation;
  externalURL: string;
  alerts: AlertmanagerAlert[];
}

// ── Controller ───────────────────────────────────────────────────────────────

/**
 * Receives Alertmanager webhook POSTs and records K8s Events on the
 * referenced AlertRule CR.
 *
 * Alertmanager routing configuration must point to this controller's
 * /webhook/alertmanager endpoint (see k8s/observability/alertmanager-config.yaml).
 *
 * Wiring example:
 *   const recorder = new LogEventRecorder('AlertRuleController');
 *   const ctrl = new AlertRuleEventController(recorder, 'distributed-core');
 *   ctrl.handleWebhook(req, res);
 */
export class AlertRuleEventController {
  private readonly recorder: EventRecorder;
  private readonly defaultNamespace: string;

  constructor(recorder: EventRecorder, defaultNamespace = 'distributed-core') {
    this.recorder = recorder;
    this.defaultNamespace = defaultNamespace;
  }

  handleWebhook(req: http.IncomingMessage, res: http.ServerResponse): void {
    let body = '';

    req.on('data', (chunk: Buffer) => {
      body += chunk.toString();
    });

    req.on('end', () => {
      let payload: AlertmanagerWebhookPayload;
      try {
        payload = JSON.parse(body) as AlertmanagerWebhookPayload;
      } catch {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'invalid JSON' }));
        return;
      }

      this.processPayload(payload);

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, processed: payload.alerts.length }));
    });

    req.on('error', () => {
      res.writeHead(500);
      res.end();
    });
  }

  processPayload(payload: AlertmanagerWebhookPayload): void {
    for (const alert of payload.alerts) {
      this.recordAlertEvent(alert);
    }
  }

  private recordAlertEvent(alert: AlertmanagerAlert): void {
    const alertName = alert.labels.alertname ?? 'UnknownAlert';
    const namespace = alert.labels.namespace ?? this.defaultNamespace;
    const severity = alert.labels.severity ?? 'unknown';
    const summary = alert.annotations.summary ?? alertName;

    const subject: ObjectRef = {
      apiVersion: 'distributed-core.dev/v1alpha1',
      kind: 'AlertRule',
      name: this.alertNameToResourceName(alertName),
      namespace,
    };

    if (alert.status === 'firing') {
      const message = `[${severity.toUpperCase()}] ${summary}${alert.annotations.description ? ` — ${alert.annotations.description}` : ''}`;
      this.recorder.event(subject, 'Warning', EventReason.ThresholdBreached, message);
    } else {
      const message = `Alert resolved: ${summary}`;
      this.recorder.event(subject, 'Normal', 'AlertResolved', message);
    }
  }

  // Converts "DcorePipelineHighLatency" → "dcore-pipeline-high-latency"
  private alertNameToResourceName(alertName: string): string {
    return alertName
      .replace(/([A-Z])/g, '-$1')
      .toLowerCase()
      .replace(/^-/, '');
  }
}

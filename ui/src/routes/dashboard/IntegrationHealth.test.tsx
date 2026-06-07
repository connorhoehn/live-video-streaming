import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';

import {
  IntegrationHealth,
  whipTone,
  fanoutTone,
  finalizeTone,
  admissionTone,
} from './IntegrationHealth';
import type { IntegrationHealth as IntegrationHealthData } from '../../lib/api';

function healthy(over: Partial<IntegrationHealthData> = {}): IntegrationHealthData {
  return {
    whipSuccessRate: 0.99,
    fanoutSkewMax: 0.0,
    recordingFinalizeP95Sec: 5,
    admissionGateUtilization: 0.2,
    ...over,
  };
}

describe('threshold helpers', () => {
  it('whipTone bands at 0.95 / 0.90', () => {
    expect(whipTone(1.0)).toBe('success');
    expect(whipTone(0.95)).toBe('success');
    expect(whipTone(0.949)).toBe('warning');
    expect(whipTone(0.90)).toBe('warning');
    expect(whipTone(0.899)).toBe('danger');
    expect(whipTone(0)).toBe('danger');
  });

  it('fanoutTone treats 0 as healthy and widens through 0.05 / 0.20', () => {
    expect(fanoutTone(0)).toBe('success');
    expect(fanoutTone(0.05)).toBe('success');
    expect(fanoutTone(0.051)).toBe('warning');
    expect(fanoutTone(0.20)).toBe('warning');
    expect(fanoutTone(0.21)).toBe('danger');
    expect(fanoutTone(1.0)).toBe('danger');
  });

  it('finalizeTone bands at 30s / 60s', () => {
    expect(finalizeTone(0)).toBe('success');
    expect(finalizeTone(30)).toBe('success');
    expect(finalizeTone(30.1)).toBe('warning');
    expect(finalizeTone(60)).toBe('warning');
    expect(finalizeTone(60.1)).toBe('danger');
  });

  it('admissionTone bands at 0.70 / 0.90', () => {
    expect(admissionTone(0)).toBe('success');
    expect(admissionTone(0.69)).toBe('success');
    expect(admissionTone(0.70)).toBe('warning');
    expect(admissionTone(0.89)).toBe('warning');
    expect(admissionTone(0.90)).toBe('danger');
    expect(admissionTone(1.5)).toBe('danger');
  });

  it('treats non-finite numbers as success (no spurious red)', () => {
    expect(whipTone(NaN)).toBe('success');
    expect(fanoutTone(NaN)).toBe('success');
    expect(finalizeTone(NaN)).toBe('success');
    expect(admissionTone(NaN)).toBe('success');
  });
});

describe('IntegrationHealth panel', () => {
  it('renders empty placeholder when health is missing', () => {
    render(<IntegrationHealth health={null} />);
    expect(screen.getByTestId('integration-health-empty')).toBeTruthy();
  });

  it('renders all four tiles with values', () => {
    render(<IntegrationHealth health={healthy()} />);
    expect(screen.getByTestId('integration-health-grid')).toBeTruthy();
    expect(screen.getByTestId('ih-whip').textContent).toContain('99.0%');
    expect(screen.getByTestId('ih-fanout').textContent).toContain('0.0%');
    expect(screen.getByTestId('ih-recfinalize').textContent).toContain('5.0s');
    expect(screen.getByTestId('ih-admit').textContent).toContain('20.0%');
  });

  it('applies danger styling when a metric is below threshold', () => {
    const { container } = render(
      <IntegrationHealth health={healthy({ whipSuccessRate: 0.80 })} />,
    );
    const whip = container.querySelector('[data-testid="ih-whip"]');
    expect(whip).toBeTruthy();
    // StatCard `danger` variant tints the card with the danger background class.
    expect(whip!.className).toContain('bg-[var(--color-danger-bg)]');
  });

  it('does not mark healthy tiles as danger', () => {
    const { container } = render(<IntegrationHealth health={healthy()} />);
    const whip = container.querySelector('[data-testid="ih-whip"]');
    expect(whip!.className).not.toContain('bg-[var(--color-danger-bg)]');
  });

  it('exposes an aria-label on the gauge that names the threshold', () => {
    render(<IntegrationHealth health={healthy()} />);
    const meters = screen.getAllByRole('meter');
    // 4 tiles → 4 gauges.
    expect(meters.length).toBe(4);
    const whipMeter = meters.find((m) => (m.getAttribute('aria-label') || '').startsWith('WHIP success'));
    expect(whipMeter).toBeTruthy();
    expect(whipMeter!.getAttribute('aria-label')).toContain('threshold');
  });
});

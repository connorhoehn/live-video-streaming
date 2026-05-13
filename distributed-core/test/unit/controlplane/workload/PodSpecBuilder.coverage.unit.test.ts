/**
 * Coverage-gap tests for PodSpecBuilder (src/controlplane/k8s/workload/PodSpecBuilder.ts).
 * The existing __tests__/PodSpecBuilder.test.ts does not call buildPlacement.
 * This file covers lines 155-200: all branches of buildPlacement().
 *
 *   - placement=undefined → returns {}
 *   - zoneSpread=true → topologySpreadConstraints with zone topology key
 *   - antiAffinity='hard' → requiredDuringSchedulingIgnoredDuringExecution
 *   - antiAffinity='soft' → preferredDuringSchedulingIgnoredDuringExecution
 *   - zoneSpread + antiAffinity together
 */

import { buildPlacement } from '../../../../src/controlplane/k8s/workload/PodSpecBuilder';

describe('buildPlacement — undefined placement', () => {
  it('returns an empty object when placement is not provided', () => {
    expect(buildPlacement('my-app')).toEqual({});
    expect(buildPlacement('my-app', undefined)).toEqual({});
  });
});

describe('buildPlacement — zoneSpread', () => {
  it('adds topologySpreadConstraints when zoneSpread=true', () => {
    const result = buildPlacement('api-worker', { zoneSpread: true });
    expect(result.topologySpreadConstraints).toBeDefined();
    expect(result.topologySpreadConstraints).toHaveLength(1);
    const tsc = result.topologySpreadConstraints![0];
    expect(tsc.topologyKey).toBe('topology.kubernetes.io/zone');
    expect(tsc.maxSkew).toBe(1);
    expect(tsc.whenUnsatisfiable).toBe('DoNotSchedule');
    expect(tsc.labelSelector?.matchLabels?.['distributed-core.dev/workload']).toBe('api-worker');
  });

  it('does not add topologySpreadConstraints when zoneSpread is absent', () => {
    const result = buildPlacement('api-worker', {});
    expect(result.topologySpreadConstraints).toBeUndefined();
  });
});

describe('buildPlacement — antiAffinity hard', () => {
  it('uses requiredDuringSchedulingIgnoredDuringExecution for hard antiAffinity', () => {
    const result = buildPlacement('backend', { antiAffinity: 'hard' });
    const antiAff = result.affinity?.podAntiAffinity;
    expect(antiAff).toBeDefined();
    expect(antiAff?.requiredDuringSchedulingIgnoredDuringExecution).toBeDefined();
    expect(antiAff?.preferredDuringSchedulingIgnoredDuringExecution).toBeUndefined();
    const term = antiAff!.requiredDuringSchedulingIgnoredDuringExecution![0];
    expect(term.topologyKey).toBe('kubernetes.io/hostname');
    expect(term.labelSelector?.matchExpressions?.[0]?.values).toContain('backend');
  });
});

describe('buildPlacement — antiAffinity soft', () => {
  it('uses preferredDuringSchedulingIgnoredDuringExecution for soft antiAffinity', () => {
    const result = buildPlacement('frontend', { antiAffinity: 'soft' });
    const antiAff = result.affinity?.podAntiAffinity;
    expect(antiAff).toBeDefined();
    expect(antiAff?.preferredDuringSchedulingIgnoredDuringExecution).toBeDefined();
    expect(antiAff?.requiredDuringSchedulingIgnoredDuringExecution).toBeUndefined();
    const pref = antiAff!.preferredDuringSchedulingIgnoredDuringExecution![0];
    expect(pref.weight).toBe(100);
    expect(pref.podAffinityTerm?.topologyKey).toBe('kubernetes.io/hostname');
    expect(pref.podAffinityTerm?.labelSelector?.matchExpressions?.[0]?.values).toContain('frontend');
  });
});

describe('buildPlacement — zoneSpread + antiAffinity combined', () => {
  it('sets both topologySpreadConstraints and affinity', () => {
    const result = buildPlacement('worker', { zoneSpread: true, antiAffinity: 'hard' });
    expect(result.topologySpreadConstraints).toHaveLength(1);
    expect(result.affinity?.podAntiAffinity?.requiredDuringSchedulingIgnoredDuringExecution).toBeDefined();
  });
});

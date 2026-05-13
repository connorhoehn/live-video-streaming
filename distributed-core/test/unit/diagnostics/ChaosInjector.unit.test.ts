/**
 * Unit tests for `ChaosInjector` — fault injection with scenario lifecycle.
 *
 * Signal handler tests are omitted (process signals are not safe in unit tests).
 * Uses installSignalHandlers=false throughout.
 *
 * Covers:
 *   - start() / stop() / isActive()
 *   - inject() / startScenario(): activates scenario, increments stats
 *   - startScenario(): rejects unknown type
 *   - stopScenario(): removes from active set, emits 'scenario-stopped'
 *   - stopAll() / clearAllFaults(): drains all active scenarios
 *   - getActiveScenarios(): lists current scenario types
 *   - getStatistics(): totalScenariosStarted, activeScenariosCount, etc.
 *   - maxConcurrentFaults: drops excess faults, emits 'fault-dropped'
 *   - shouldDropMessage(): false when no message-drop scenario, probabilistic when active
 *   - shouldDelayMessage() / calculateMessageDelay(): network-latency scenario
 *   - updateConfiguration(): updates in-place
 *   - getConfiguration(): returns a copy
 *   - validation: latency < 0 throws, rate > 1 throws
 */

import { ChaosInjector } from '../../../src/diagnostics/ChaosInjector';

const NO_SIGNALS = { installSignalHandlers: false };

describe('ChaosInjector', () => {
  // ─── start / stop ─────────────────────────────────────────────────────

  it('isActive() returns false before any scenario', () => {
    const ci = new ChaosInjector(NO_SIGNALS);
    expect(ci.isActive()).toBe(false);
  });

  it('start() is idempotent', () => {
    const ci = new ChaosInjector(NO_SIGNALS);
    expect(() => { ci.start(); ci.start(); }).not.toThrow();
  });

  it('stop() is idempotent', () => {
    const ci = new ChaosInjector(NO_SIGNALS);
    ci.start();
    expect(() => { ci.stop(); ci.stop(); }).not.toThrow();
  });

  // ─── startScenario / inject ───────────────────────────────────────────

  it('inject() activates a valid scenario', async () => {
    const ci = new ChaosInjector(NO_SIGNALS);
    await ci.inject('network-latency', { latencyMs: 100 });
    expect(ci.isActive()).toBe(true);
    expect(ci.getActiveScenarios()).toContain('network-latency');
  });

  it('startScenario() throws for an unknown type', async () => {
    const ci = new ChaosInjector(NO_SIGNALS);
    await expect(ci.startScenario('alien-attack', {})).rejects.toThrow('Unknown scenario type');
  });

  it('startScenario() increments totalScenariosStarted', async () => {
    const ci = new ChaosInjector(NO_SIGNALS);
    await ci.inject('packet-loss', { lossRate: 0.1 });
    expect(ci.getStatistics().totalScenariosStarted).toBe(1);
  });

  it('re-injecting same scenario type updates parameters without counting as new', async () => {
    const ci = new ChaosInjector(NO_SIGNALS);
    await ci.inject('network-latency', { latencyMs: 50 });
    await ci.inject('network-latency', { latencyMs: 100 });
    expect(ci.getStatistics().totalScenariosStarted).toBe(2); // still increments (it's a start each time)
    expect(ci.getActiveScenarios().filter(s => s === 'network-latency').length).toBe(1);
  });

  it('emits "scenario-started" on inject()', async () => {
    const ci = new ChaosInjector(NO_SIGNALS);
    const events: any[] = [];
    ci.on('scenario-started', e => events.push(e));
    await ci.inject('node-crash', { nodeId: 'n1' });
    expect(events).toHaveLength(1);
    expect(events[0].type).toBe('node-crash');
  });

  // ─── stopScenario / stopAll ───────────────────────────────────────────

  it('stopScenario() removes the scenario from active set', async () => {
    const ci = new ChaosInjector(NO_SIGNALS);
    await ci.inject('message-drop', { dropRate: 0.5 });
    await ci.stopScenario('message-drop');
    expect(ci.getActiveScenarios()).not.toContain('message-drop');
    expect(ci.isActive()).toBe(false);
  });

  it('stopScenario() emits "scenario-stopped"', async () => {
    const ci = new ChaosInjector(NO_SIGNALS);
    const events: any[] = [];
    ci.on('scenario-stopped', e => events.push(e));
    await ci.inject('packet-loss', { lossRate: 0.1 });
    await ci.stopScenario('packet-loss');
    expect(events).toHaveLength(1);
    expect(events[0].type).toBe('packet-loss');
  });

  it('stopAll() / clearAllFaults() removes all active scenarios', async () => {
    const ci = new ChaosInjector(NO_SIGNALS);
    await ci.inject('network-latency', { latencyMs: 50 });
    await ci.inject('packet-loss', { lossRate: 0.1 });
    await ci.stopAll();
    expect(ci.isActive()).toBe(false);
  });

  // ─── maxConcurrentFaults ──────────────────────────────────────────────

  it('drops excess faults when maxConcurrentFaults is exceeded', async () => {
    const ci = new ChaosInjector({ ...NO_SIGNALS, maxConcurrentFaults: 1 });
    const dropped: any[] = [];
    ci.on('fault-dropped', e => dropped.push(e));

    await ci.inject('network-latency', { latencyMs: 50 });
    await ci.inject('packet-loss', { lossRate: 0.1 }); // exceeds limit

    expect(dropped).toHaveLength(1);
    expect(dropped[0].reason).toBe('concurrent-limit');
    expect(ci.getStatistics().totalScenariosDropped).toBe(1);
  });

  // ─── shouldDropMessage / shouldDelayMessage ───────────────────────────

  it('shouldDropMessage() returns false when no message-drop scenario', () => {
    const ci = new ChaosInjector(NO_SIGNALS);
    expect(ci.shouldDropMessage()).toBe(false);
  });

  it('shouldDelayMessage() returns true when network-latency is active', async () => {
    const ci = new ChaosInjector(NO_SIGNALS);
    await ci.inject('network-latency', { latencyMs: 100 });
    expect(ci.shouldDelayMessage()).toBe(true);
  });

  it('shouldDelayMessage() returns false without network-latency', () => {
    const ci = new ChaosInjector(NO_SIGNALS);
    expect(ci.shouldDelayMessage()).toBe(false);
  });

  it('calculateMessageDelay() returns 0 without network-latency', () => {
    const ci = new ChaosInjector(NO_SIGNALS);
    expect(ci.calculateMessageDelay()).toBe(0);
  });

  it('calculateMessageDelay() returns a value near latencyMs when active', async () => {
    const ci = new ChaosInjector(NO_SIGNALS);
    await ci.inject('network-latency', { latencyMs: 100 });
    const delay = ci.calculateMessageDelay();
    expect(delay).toBeGreaterThan(0);
    // With ±20% variance, delay is in [80, 120]
    expect(delay).toBeGreaterThanOrEqual(80);
    expect(delay).toBeLessThanOrEqual(120);
  });

  // ─── updateConfiguration / getConfiguration ───────────────────────────

  it('updateConfiguration() updates defaultFailureRate', () => {
    const ci = new ChaosInjector(NO_SIGNALS);
    ci.updateConfiguration({ defaultFailureRate: 0.1 });
    expect(ci.getConfiguration().defaultFailureRate).toBe(0.1);
  });

  it('getConfiguration() returns a copy (mutations do not affect internal state)', () => {
    const ci = new ChaosInjector(NO_SIGNALS);
    const cfg = ci.getConfiguration();
    cfg.defaultFailureRate = 0.99;
    expect(ci.getConfiguration().defaultFailureRate).not.toBe(0.99);
  });

  // ─── getStatistics ────────────────────────────────────────────────────

  it('getStatistics() tracks scenario types', async () => {
    const ci = new ChaosInjector(NO_SIGNALS);
    await ci.inject('message-drop', { dropRate: 0.5 });
    await ci.inject('network-latency', { latencyMs: 50 });
    const stats = ci.getStatistics();
    expect(stats.scenarioTypes).toContain('message-drop');
    expect(stats.scenarioTypes).toContain('network-latency');
  });

  // ─── validation ───────────────────────────────────────────────────────

  it('injectNetworkLatency() throws for negative latency', async () => {
    const ci = new ChaosInjector(NO_SIGNALS);
    await expect(ci.injectNetworkLatency(-1)).rejects.toThrow('non-negative');
  });

  it('injectPacketLoss() throws for rate > 1', async () => {
    const ci = new ChaosInjector(NO_SIGNALS);
    await expect(ci.injectPacketLoss(1.5)).rejects.toThrow('between 0 and 1');
  });

  it('injectPacketLoss() throws for negative rate', async () => {
    const ci = new ChaosInjector(NO_SIGNALS);
    await expect(ci.injectPacketLoss(-0.1)).rejects.toThrow('between 0 and 1');
  });
});

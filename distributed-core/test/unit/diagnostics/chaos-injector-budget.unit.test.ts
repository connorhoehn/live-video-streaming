import { ChaosInjector } from '../../../src/diagnostics/ChaosInjector';

/**
 * DC-5.3: Chaos budget enforcement.
 *
 * `maxConcurrentFaults` caps simultaneously active scenarios; `maxFaultsPerMinute`
 * caps the rate (token-bucket via RateLimiter, 60s window). Over-budget faults
 * are dropped silently from a state perspective and observably via the
 * `'fault-dropped'` event.
 */
describe('ChaosInjector — DC-5.3 chaos budget', () => {
  describe('maxConcurrentFaults', () => {
    it('drops the 3rd concurrent fault when budget = 2', async () => {
      const injector = new ChaosInjector({
        maxConcurrentFaults: 2,
        installSignalHandlers: false
      });

      const dropped: any[] = [];
      injector.on('fault-dropped', (e) => dropped.push(e));

      await injector.injectNetworkLatency(50);
      await injector.injectPacketLoss(0.1);
      await injector.injectNodeCrash('node-a'); // 3rd — should be dropped

      expect(injector.getActiveScenarios()).toHaveLength(2);
      expect(injector.getActiveScenarios()).toEqual(
        expect.arrayContaining(['network-latency', 'packet-loss'])
      );
      expect(injector.getActiveScenarios()).not.toContain('node-crash');
      expect(dropped).toHaveLength(1);
      expect(dropped[0].type).toBe('node-crash');
      expect(dropped[0].reason).toBe('concurrent-limit');
    });

    it('updates to an already-active scenario do not consume budget', async () => {
      const injector = new ChaosInjector({
        maxConcurrentFaults: 2,
        installSignalHandlers: false
      });

      await injector.injectNetworkLatency(50);
      await injector.injectPacketLoss(0.1);
      // Re-injecting an existing scenario should be an in-place update,
      // not a drop.
      await injector.injectNetworkLatency(200);

      expect(injector.getActiveScenarios()).toHaveLength(2);
      expect(injector.getStatistics().totalScenariosDropped).toBe(0);
    });

    it('frees a slot after stopScenario, allowing a new fault', async () => {
      const injector = new ChaosInjector({
        maxConcurrentFaults: 2,
        installSignalHandlers: false
      });

      await injector.injectNetworkLatency(50);
      await injector.injectPacketLoss(0.1);
      await injector.injectNodeCrash('node-a'); // dropped

      await injector.stopScenario('network-latency');
      await injector.injectNodeCrash('node-a'); // now fits

      expect(injector.getActiveScenarios()).toEqual(
        expect.arrayContaining(['packet-loss', 'node-crash'])
      );
    });

    it('Infinity (default) imposes no concurrent limit', async () => {
      const injector = new ChaosInjector({ installSignalHandlers: false });

      await injector.injectNetworkLatency(10);
      await injector.injectPacketLoss(0.1);
      await injector.injectNodeCrash('n');
      await injector.injectMemoryPressure('n', 0.5);
      await injector.injectCpuStress('n', 0.5);

      expect(injector.getActiveScenarios()).toHaveLength(5);
    });
  });

  describe('maxFaultsPerMinute', () => {
    it('drops the 6th fault in a minute when budget = 5', async () => {
      const injector = new ChaosInjector({
        maxFaultsPerMinute: 5,
        installSignalHandlers: false
      });

      const dropped: any[] = [];
      injector.on('fault-dropped', (e) => dropped.push(e));

      // Five distinct scenarios — each consumes one token.
      await injector.injectNetworkLatency(10);
      await injector.injectPacketLoss(0.1);
      await injector.injectNodeCrash('n');
      await injector.injectMemoryPressure('n', 0.5);
      await injector.injectCpuStress('n', 0.5);

      expect(injector.getActiveScenarios()).toHaveLength(5);
      expect(dropped).toHaveLength(0);

      // 6th — should be rate-dropped.
      await injector.injectMessageDrop(0.1);

      expect(injector.getActiveScenarios()).toHaveLength(5);
      expect(injector.getActiveScenarios()).not.toContain('message-drop');
      expect(dropped).toHaveLength(1);
      expect(dropped[0].type).toBe('message-drop');
      expect(dropped[0].reason).toBe('rate-limit');
    });

    it('Infinity (default) imposes no rate limit', async () => {
      const injector = new ChaosInjector({ installSignalHandlers: false });
      const dropped: any[] = [];
      injector.on('fault-dropped', (e) => dropped.push(e));

      // Re-using one slot to avoid concurrent-limit confusion: each call
      // updates the same scenario, but we want to verify the limiter
      // doesn't fire. Use distinct types instead.
      await injector.injectNetworkLatency(10);
      await injector.injectPacketLoss(0.1);
      await injector.injectNodeCrash('n');
      await injector.injectMemoryPressure('n', 0.5);
      await injector.injectCpuStress('n', 0.5);
      await injector.injectMessageDrop(0.1);
      await injector.injectMessageCorruption(0.1);

      expect(dropped).toHaveLength(0);
    });
  });

  describe('combined budgets', () => {
    it('a fault dropped on concurrent-limit does NOT consume rate budget', async () => {
      const injector = new ChaosInjector({
        maxConcurrentFaults: 2,
        maxFaultsPerMinute: 4,
        installSignalHandlers: false
      });

      await injector.injectNetworkLatency(10);   // success: rate=1, slot=1
      await injector.injectPacketLoss(0.1);      // success: rate=2, slot=2
      // The next three hit the concurrent ceiling and should NOT consume
      // the rate budget — drops happen before the limiter is checked.
      await injector.injectNodeCrash('n');
      await injector.injectMemoryPressure('n', 0.5);
      await injector.injectCpuStress('n', 0.5);

      expect(injector.getStatistics().totalScenariosDropped).toBe(3);

      // Free both slots. Rate budget should still have 2 tokens left.
      await injector.stopScenario('network-latency');
      await injector.stopScenario('packet-loss');

      const dropped: any[] = [];
      injector.on('fault-dropped', (e) => dropped.push(e));

      await injector.injectMessageDrop(0.1);        // success: rate=3
      await injector.injectMessageCorruption(0.1);  // success: rate=4

      expect(dropped).toHaveLength(0);
      expect(injector.getActiveScenarios()).toEqual(
        expect.arrayContaining(['message-drop', 'message-corruption'])
      );

      // Free a slot so concurrent-limit isn't the reason for the next drop.
      await injector.stopScenario('message-corruption');

      // The 5th injection in the window should now be rate-limited
      // (proving that concurrent-drops did not silently consume tokens).
      await injector.injectMessageDuplication(0.1);
      expect(dropped).toHaveLength(1);
      expect(dropped[0].reason).toBe('rate-limit');
    });
  });

  describe('updateConfiguration', () => {
    it('reconfigures maxFaultsPerMinute on the fly', async () => {
      const injector = new ChaosInjector({ installSignalHandlers: false });
      injector.updateConfiguration({ maxFaultsPerMinute: 1 });

      const dropped: any[] = [];
      injector.on('fault-dropped', (e) => dropped.push(e));

      await injector.injectNetworkLatency(10);
      await injector.injectPacketLoss(0.1);

      expect(dropped).toHaveLength(1);
      expect(dropped[0].reason).toBe('rate-limit');
    });
  });
});

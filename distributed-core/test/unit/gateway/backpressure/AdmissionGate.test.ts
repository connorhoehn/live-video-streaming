import { AdmissionGate } from '../../../../src/gateway/backpressure/AdmissionGate';

describe('AdmissionGate', () => {
  it('allows acquire up to maxConcurrent', () => {
    const gate = new AdmissionGate({ maxConcurrent: 3 });
    expect(gate.acquire()).toBe(true);
    expect(gate.acquire()).toBe(true);
    expect(gate.acquire()).toBe(true);
    expect(gate.acquire()).toBe(false);
  });

  it('release frees a slot for subsequent acquire', () => {
    const gate = new AdmissionGate({ maxConcurrent: 1 });
    expect(gate.acquire()).toBe(true);
    expect(gate.acquire()).toBe(false);
    gate.release();
    expect(gate.acquire()).toBe(true);
  });

  it('release throws if called without matching acquire', () => {
    const gate = new AdmissionGate({ maxConcurrent: 5 });
    expect(() => gate.release()).toThrow('release() called without matching acquire()');
  });

  it('constructor throws if maxConcurrent < 1', () => {
    expect(() => new AdmissionGate({ maxConcurrent: 0 })).toThrow('maxConcurrent must be >= 1');
    expect(() => new AdmissionGate({ maxConcurrent: -1 })).toThrow('maxConcurrent must be >= 1');
  });

  it('isSaturated returns true when at capacity', () => {
    const gate = new AdmissionGate({ maxConcurrent: 2 });
    expect(gate.isSaturated()).toBe(false);
    gate.acquire();
    expect(gate.isSaturated()).toBe(false);
    gate.acquire();
    expect(gate.isSaturated()).toBe(true);
    gate.release();
    expect(gate.isSaturated()).toBe(false);
  });

  it('utilization returns correct fraction', () => {
    const gate = new AdmissionGate({ maxConcurrent: 4 });
    expect(gate.utilization()).toBe(0);
    gate.acquire();
    expect(gate.utilization()).toBe(0.25);
    gate.acquire();
    expect(gate.utilization()).toBe(0.5);
    gate.acquire();
    gate.acquire();
    expect(gate.utilization()).toBe(1);
  });

  it('getStats tracks totals correctly', () => {
    const gate = new AdmissionGate({ maxConcurrent: 2 });
    gate.acquire();
    gate.acquire();
    gate.acquire(); // rejected
    gate.release();
    gate.acquire(); // accepted again

    const stats = gate.getStats();
    expect(stats.maxConcurrent).toBe(2);
    expect(stats.inFlight).toBe(2);
    expect(stats.totalAcquired).toBe(3);
    expect(stats.totalRejected).toBe(1);
  });
});

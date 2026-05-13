import {
  HybridLogicalClock,
  HLCTimestamp,
  HLCDriftError,
} from '../../../src/crdt/HybridLogicalClock';

/** Deterministic 32-bit PRNG (Mulberry32). */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Build a fake `now()` whose returned value is fully under test control.
 * Returns the function plus a setter so tests can advance / regress
 * wall-clock as needed.
 */
function fakeClock(initial = 0): { now: () => number; set: (v: number) => void; advance: (dt: number) => void } {
  let t = initial;
  return {
    now: () => t,
    set: (v) => {
      t = v;
    },
    advance: (dt) => {
      t += dt;
    },
  };
}

describe('HybridLogicalClock', () => {
  describe('constructor / defaults', () => {
    it('defaults maxClockDriftMs to 60_000ms', () => {
      const clk = fakeClock(0);
      const hlc = new HybridLogicalClock('n1', undefined, clk.now);
      // Just below 60s drift is accepted.
      expect(() => hlc.update({ l: 59_999, c: 0, nodeId: 'remote' })).not.toThrow();
      const hlc2 = new HybridLogicalClock('n1', undefined, clk.now);
      // Just above 60s drift is rejected.
      expect(() => hlc2.update({ l: 60_001, c: 0, nodeId: 'remote' })).toThrow(HLCDriftError);
    });

    it('exposes nodeId and starts at l=0,c=0', () => {
      const hlc = new HybridLogicalClock('node-X');
      expect(hlc.nodeId).toBe('node-X');
      expect(hlc.state()).toEqual({ l: 0, c: 0 });
    });
  });

  describe('tick()', () => {
    it('advances l to wall-clock when wall-clock > l', () => {
      const clk = fakeClock(100);
      const hlc = new HybridLogicalClock('n1', 60_000, clk.now);
      const ts = hlc.tick();
      expect(ts).toEqual({ l: 100, c: 0, nodeId: 'n1' });
    });

    it('bumps c when called twice at the same wall-clock', () => {
      const clk = fakeClock(100);
      const hlc = new HybridLogicalClock('n1', 60_000, clk.now);
      const a = hlc.tick();
      const b = hlc.tick();
      const c = hlc.tick();
      expect(a).toEqual({ l: 100, c: 0, nodeId: 'n1' });
      expect(b).toEqual({ l: 100, c: 1, nodeId: 'n1' });
      expect(c).toEqual({ l: 100, c: 2, nodeId: 'n1' });
    });

    it('bumps c when wall-clock regresses (clock skew safety)', () => {
      const clk = fakeClock(500);
      const hlc = new HybridLogicalClock('n1', 60_000, clk.now);
      hlc.tick(); // l=500, c=0
      clk.set(300); // wall-clock went backwards
      const ts = hlc.tick();
      // l stays at 500, c bumps.
      expect(ts).toEqual({ l: 500, c: 1, nodeId: 'n1' });
    });

    it('produces strictly-monotonic timestamps within a node', () => {
      const clk = fakeClock(0);
      const hlc = new HybridLogicalClock('n1', 60_000, clk.now);
      let prev = hlc.tick();
      for (let i = 0; i < 100; i++) {
        // Random mix of advancing / regressing wall-clock.
        clk.set(Math.floor(Math.random() * 1000));
        const next = hlc.tick();
        expect(HybridLogicalClock.compare(prev, next)).toBe(-1);
        prev = next;
      }
    });
  });

  describe('update()', () => {
    it('case (l > lr, l > now): bumps c', () => {
      const clk = fakeClock(50);
      const hlc = new HybridLogicalClock('n1', 60_000, clk.now);
      // Force local l=200, c=3.
      clk.set(200);
      hlc.tick(); // l=200, c=0
      hlc.tick(); // l=200, c=1
      hlc.tick(); // l=200, c=2
      hlc.tick(); // l=200, c=3
      clk.set(50); // regress wall-clock
      const remote: HLCTimestamp = { l: 100, c: 99, nodeId: 'r' };
      const out = hlc.update(remote);
      expect(out).toEqual({ l: 200, c: 4, nodeId: 'n1' });
    });

    it('case (lr > l, lr > now): adopts lr, c = cr + 1', () => {
      const clk = fakeClock(50);
      const hlc = new HybridLogicalClock('n1', 60_000, clk.now);
      // local stays at l=0, c=0.
      const remote: HLCTimestamp = { l: 100, c: 7, nodeId: 'r' };
      const out = hlc.update(remote);
      expect(out).toEqual({ l: 100, c: 8, nodeId: 'n1' });
    });

    it('case (l === lr, both > now): max(c, cr) + 1', () => {
      const clk = fakeClock(50);
      const hlc = new HybridLogicalClock('n1', 60_000, clk.now);
      clk.set(100);
      hlc.tick(); // l=100, c=0
      hlc.tick(); // l=100, c=1
      hlc.tick(); // l=100, c=2
      clk.set(50); // regress wall-clock
      const remote: HLCTimestamp = { l: 100, c: 5, nodeId: 'r' };
      const out = hlc.update(remote);
      // max(2, 5) + 1 = 6
      expect(out).toEqual({ l: 100, c: 6, nodeId: 'n1' });
    });

    it('case (now > l, now > lr): adopts now, c=0', () => {
      const clk = fakeClock(50);
      const hlc = new HybridLogicalClock('n1', 60_000, clk.now);
      hlc.tick(); // l=50, c=0
      const remote: HLCTimestamp = { l: 75, c: 9, nodeId: 'r' };
      clk.set(500); // wall-clock leaps far ahead
      const out = hlc.update(remote);
      expect(out).toEqual({ l: 500, c: 0, nodeId: 'n1' });
    });

    it('rejects remote timestamps more than maxClockDriftMs in the future', () => {
      const clk = fakeClock(1_000);
      const hlc = new HybridLogicalClock('n1', 5_000, clk.now);
      const tooFar: HLCTimestamp = { l: 7_000, c: 0, nodeId: 'r' }; // 6s ahead
      expect(() => hlc.update(tooFar)).toThrow(HLCDriftError);
      // Local state is untouched.
      expect(hlc.state()).toEqual({ l: 0, c: 0 });
    });

    it('accepts remote timestamps exactly at the drift boundary', () => {
      const clk = fakeClock(1_000);
      const hlc = new HybridLogicalClock('n1', 5_000, clk.now);
      const atBoundary: HLCTimestamp = { l: 6_000, c: 0, nodeId: 'r' }; // exactly 5s ahead
      expect(() => hlc.update(atBoundary)).not.toThrow();
      expect(hlc.state()).toEqual({ l: 6_000, c: 1 });
    });

    it('produces a result that strictly dominates both inputs', () => {
      const clk = fakeClock(50);
      const hlc = new HybridLogicalClock('n1', 60_000, clk.now);
      hlc.tick();
      hlc.tick();
      const before = { l: hlc.state().l, c: hlc.state().c, nodeId: 'n1' } as HLCTimestamp;
      const remote: HLCTimestamp = { l: 200, c: 4, nodeId: 'r' };
      const out = hlc.update(remote);
      // Compare ignoring nodeId for the "logical" dominance check by
      // pinning a common nodeId.
      const cmpA = HybridLogicalClock.compare(
        { l: before.l, c: before.c, nodeId: 'x' },
        { l: out.l, c: out.c, nodeId: 'x' },
      );
      const cmpR = HybridLogicalClock.compare(
        { l: remote.l, c: remote.c, nodeId: 'x' },
        { l: out.l, c: out.c, nodeId: 'x' },
      );
      expect(cmpA).toBe(-1);
      expect(cmpR).toBe(-1);
    });
  });

  describe('compare() — total ordering', () => {
    it('orders by l first', () => {
      expect(HybridLogicalClock.compare(
        { l: 1, c: 99, nodeId: 'z' },
        { l: 2, c: 0, nodeId: 'a' },
      )).toBe(-1);
    });

    it('orders by c when l ties', () => {
      expect(HybridLogicalClock.compare(
        { l: 5, c: 1, nodeId: 'z' },
        { l: 5, c: 2, nodeId: 'a' },
      )).toBe(-1);
    });

    it('orders by nodeId when (l, c) ties', () => {
      expect(HybridLogicalClock.compare(
        { l: 5, c: 1, nodeId: 'a' },
        { l: 5, c: 1, nodeId: 'b' },
      )).toBe(-1);
      expect(HybridLogicalClock.compare(
        { l: 5, c: 1, nodeId: 'b' },
        { l: 5, c: 1, nodeId: 'a' },
      )).toBe(1);
    });

    it('returns 0 only on full equality', () => {
      expect(HybridLogicalClock.compare(
        { l: 5, c: 1, nodeId: 'a' },
        { l: 5, c: 1, nodeId: 'a' },
      )).toBe(0);
    });

    it('is anti-symmetric and transitive on 1000 random triples', () => {
      const rng = mulberry32(0xC0DE);
      const nodeIds = ['n0', 'n1', 'n2', 'n3'];
      const rand = (): HLCTimestamp => ({
        l: Math.floor(rng() * 5),
        c: Math.floor(rng() * 5),
        nodeId: nodeIds[Math.floor(rng() * nodeIds.length)],
      });
      for (let i = 0; i < 1000; i++) {
        const a = rand();
        const b = rand();
        const c = rand();
        const ab = HybridLogicalClock.compare(a, b);
        const ba = HybridLogicalClock.compare(b, a);
        const ac = HybridLogicalClock.compare(a, c);
        const bc = HybridLogicalClock.compare(b, c);
        // Anti-symmetry.
        expect(ab + ba).toBe(0);
        // Transitivity: a<b && b<c => a<c.
        if (ab === -1 && bc === -1) expect(ac).toBe(-1);
        // a>b && b>c => a>c.
        if (ab === 1 && bc === 1) expect(ac).toBe(1);
        // Equality is transitive too.
        if (ab === 0 && bc === 0) expect(ac).toBe(0);
      }
    });
  });

  describe('encode / decode', () => {
    it('round-trips a basic timestamp', () => {
      const ts: HLCTimestamp = { l: 1234567890, c: 42, nodeId: 'node-A' };
      const s = HybridLogicalClock.encode(ts);
      expect(s).toBe('1234567890:42:node-A');
      expect(HybridLogicalClock.decode(s)).toEqual(ts);
    });

    it('round-trips with l=0, c=0', () => {
      const ts: HLCTimestamp = { l: 0, c: 0, nodeId: 'n' };
      const s = HybridLogicalClock.encode(ts);
      expect(HybridLogicalClock.decode(s)).toEqual(ts);
    });

    it('round-trips a nodeId containing colons', () => {
      // The decoder splits on the FIRST two colons only, so nodeIds may
      // contain colons.
      const ts: HLCTimestamp = { l: 1, c: 2, nodeId: 'host:port:tag' };
      const s = HybridLogicalClock.encode(ts);
      expect(HybridLogicalClock.decode(s)).toEqual(ts);
    });

    it('throws on malformed input', () => {
      expect(() => HybridLogicalClock.decode('')).toThrow();
      expect(() => HybridLogicalClock.decode('123')).toThrow();
      expect(() => HybridLogicalClock.decode('123:45')).toThrow();
      expect(() => HybridLogicalClock.decode('abc:0:n')).toThrow();
      expect(() => HybridLogicalClock.decode('1:abc:n')).toThrow();
      expect(() => HybridLogicalClock.decode('-1:0:n')).toThrow();
      expect(() => HybridLogicalClock.decode('1:-2:n')).toThrow();
      expect(() => HybridLogicalClock.decode('1:2:')).toThrow();
    });
  });

  describe('property: 1000 random tick/update sequences are strictly monotonic', () => {
    it('tick + update mix produces strictly increasing timestamps per clock', () => {
      const rng = mulberry32(0xBEEF);
      const clkA = fakeClock(0);
      const clkB = fakeClock(0);
      const a = new HybridLogicalClock('A', 1_000_000, clkA.now);
      const b = new HybridLogicalClock('B', 1_000_000, clkB.now);

      let prevA: HLCTimestamp | null = null;
      let prevB: HLCTimestamp | null = null;

      // Track the most recent timestamp emitted by each peer so we can
      // feed it cross-wise into update().
      let lastFromA: HLCTimestamp = { l: 0, c: 0, nodeId: 'A' };
      let lastFromB: HLCTimestamp = { l: 0, c: 0, nodeId: 'B' };

      for (let i = 0; i < 1000; i++) {
        // Randomly advance / regress each fake wall-clock by up to ±10ms.
        clkA.advance(Math.floor(rng() * 21) - 10);
        clkB.advance(Math.floor(rng() * 21) - 10);

        const op = Math.floor(rng() * 4); // 0..3
        if (op === 0) {
          const t = a.tick();
          if (prevA) {
            expect(HybridLogicalClock.compare(prevA, t)).toBe(-1);
          }
          prevA = t;
          lastFromA = t;
        } else if (op === 1) {
          const t = b.tick();
          if (prevB) {
            expect(HybridLogicalClock.compare(prevB, t)).toBe(-1);
          }
          prevB = t;
          lastFromB = t;
        } else if (op === 2) {
          const t = a.update(lastFromB);
          if (prevA) {
            expect(HybridLogicalClock.compare(prevA, t)).toBe(-1);
          }
          prevA = t;
          lastFromA = t;
        } else {
          const t = b.update(lastFromA);
          if (prevB) {
            expect(HybridLogicalClock.compare(prevB, t)).toBe(-1);
          }
          prevB = t;
          lastFromB = t;
        }
      }
    });
  });
});

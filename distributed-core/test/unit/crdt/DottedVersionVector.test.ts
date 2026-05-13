import {
  DottedVersionVector,
  dot,
  dotKey,
  dotFromKey,
  dotEquals,
  nextDot,
  Dot,
} from '../../../src/crdt/DottedVersionVector';
import { CausalContext } from '../../../src/crdt/CausalContext';

describe('DottedVersionVector', () => {
  describe('dot() factory', () => {
    it('creates a Dot with the given nodeId and seq', () => {
      const d = dot('node-1', 5);
      expect(d.nodeId).toBe('node-1');
      expect(d.seq).toBe(5);
    });
  });

  describe('dotKey / dotFromKey round-trip', () => {
    it('round-trips a basic dot', () => {
      const d = dot('n1', 3);
      const key = dotKey(d);
      expect(key).toBe('n1:3');
      const restored = dotFromKey(key);
      expect(restored.nodeId).toBe('n1');
      expect(restored.seq).toBe(3);
    });

    it('handles nodeId containing colons', () => {
      // dotFromKey splits on the LAST colon, so nodeIds with colons are fine
      const d = dot('host:port', 7);
      const key = dotKey(d);
      expect(key).toBe('host:port:7');
      const restored = dotFromKey(key);
      expect(restored.nodeId).toBe('host:port');
      expect(restored.seq).toBe(7);
    });

    it('handles seq = 0', () => {
      const d = dot('n1', 0);
      const key = dotKey(d);
      const restored = dotFromKey(key);
      expect(restored.seq).toBe(0);
    });

    it('handles large seq values', () => {
      const d = dot('n1', 999999);
      const restored = dotFromKey(dotKey(d));
      expect(restored.seq).toBe(999999);
    });

    it('throws on invalid key (no colon)', () => {
      expect(() => dotFromKey('noColon')).toThrow(/Invalid dot key/);
    });

    it('throws on non-numeric seq', () => {
      expect(() => dotFromKey('n1:abc')).toThrow(/Invalid dot seq/);
    });
  });

  describe('dotEquals', () => {
    it('returns true for identical dots', () => {
      expect(dotEquals(dot('n1', 3), dot('n1', 3))).toBe(true);
    });

    it('returns false when nodeId differs', () => {
      expect(dotEquals(dot('n1', 3), dot('n2', 3))).toBe(false);
    });

    it('returns false when seq differs', () => {
      expect(dotEquals(dot('n1', 3), dot('n1', 4))).toBe(false);
    });

    it('returns false when both differ', () => {
      expect(dotEquals(dot('n1', 3), dot('n2', 4))).toBe(false);
    });
  });

  describe('nextDot', () => {
    it('allocates sequential dots from a CausalContext', () => {
      const ctx = new CausalContext();
      const d1 = nextDot(ctx, 'n1');
      expect(d1.nodeId).toBe('n1');
      expect(d1.seq).toBe(1);

      const d2 = nextDot(ctx, 'n1');
      expect(d2.seq).toBe(2);

      const d3 = nextDot(ctx, 'n2');
      expect(d3.nodeId).toBe('n2');
      expect(d3.seq).toBe(1);
    });

    it('records the allocated dot in the context', () => {
      const ctx = new CausalContext();
      nextDot(ctx, 'n1');
      nextDot(ctx, 'n1');
      expect(ctx.seqFor('n1')).toBe(2);
    });
  });

  describe('DottedVersionVector class', () => {
    it('starts empty', () => {
      const dvv = new DottedVersionVector();
      expect(dvv.size()).toBe(0);
      expect(dvv.toArray()).toEqual([]);
    });

    it('constructs from an iterable of dots', () => {
      const dvv = new DottedVersionVector([dot('n1', 1), dot('n2', 2)]);
      expect(dvv.size()).toBe(2);
      expect(dvv.has(dot('n1', 1))).toBe(true);
      expect(dvv.has(dot('n2', 2))).toBe(true);
    });

    it('deduplicates identical dots in the constructor', () => {
      const dvv = new DottedVersionVector([dot('n1', 1), dot('n1', 1), dot('n1', 1)]);
      expect(dvv.size()).toBe(1);
    });

    describe('add / has / remove', () => {
      it('add makes has return true', () => {
        const dvv = new DottedVersionVector();
        dvv.add(dot('n1', 1));
        expect(dvv.has(dot('n1', 1))).toBe(true);
        expect(dvv.has(dot('n1', 2))).toBe(false);
      });

      it('add is idempotent — duplicate add does not increase size', () => {
        const dvv = new DottedVersionVector();
        dvv.add(dot('n1', 1));
        dvv.add(dot('n1', 1));
        expect(dvv.size()).toBe(1);
      });

      it('remove returns true and removes the dot', () => {
        const dvv = new DottedVersionVector([dot('n1', 1)]);
        expect(dvv.remove(dot('n1', 1))).toBe(true);
        expect(dvv.has(dot('n1', 1))).toBe(false);
        expect(dvv.size()).toBe(0);
      });

      it('remove returns false for a dot not present', () => {
        const dvv = new DottedVersionVector();
        expect(dvv.remove(dot('n1', 1))).toBe(false);
      });
    });

    describe('values / toArray', () => {
      it('values yields all dots', () => {
        const dvv = new DottedVersionVector([dot('n1', 1), dot('n2', 3)]);
        const arr = Array.from(dvv.values());
        expect(arr.length).toBe(2);
        expect(arr.some((d) => d.nodeId === 'n1' && d.seq === 1)).toBe(true);
        expect(arr.some((d) => d.nodeId === 'n2' && d.seq === 3)).toBe(true);
      });

      it('toArray returns an array of all dots', () => {
        const dvv = new DottedVersionVector([dot('a', 1), dot('b', 2), dot('c', 3)]);
        const arr = dvv.toArray();
        expect(arr.length).toBe(3);
      });

      it('toArray returns empty array for empty DVV', () => {
        const dvv = new DottedVersionVector();
        expect(dvv.toArray()).toEqual([]);
      });
    });

    describe('edge cases', () => {
      it('handles dots with empty-string nodeId', () => {
        const dvv = new DottedVersionVector();
        dvv.add(dot('', 1));
        expect(dvv.has(dot('', 1))).toBe(true);
        expect(dvv.size()).toBe(1);
      });

      it('treats same nodeId but different seq as different dots', () => {
        const dvv = new DottedVersionVector();
        dvv.add(dot('n1', 1));
        dvv.add(dot('n1', 2));
        dvv.add(dot('n1', 3));
        expect(dvv.size()).toBe(3);
        expect(dvv.has(dot('n1', 1))).toBe(true);
        expect(dvv.has(dot('n1', 2))).toBe(true);
        expect(dvv.has(dot('n1', 3))).toBe(true);
      });

      it('add after remove re-adds the dot', () => {
        const dvv = new DottedVersionVector();
        dvv.add(dot('n1', 1));
        dvv.remove(dot('n1', 1));
        dvv.add(dot('n1', 1));
        expect(dvv.has(dot('n1', 1))).toBe(true);
        expect(dvv.size()).toBe(1);
      });
    });
  });
});

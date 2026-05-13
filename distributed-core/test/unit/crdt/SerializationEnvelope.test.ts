import {
  CRDT_ENVELOPE_SCHEMA,
  CrdtEnvelope,
  decodeEnvelope,
  encodeEnvelope,
  peekEnvelope,
} from '../../../src/crdt/SerializationEnvelope';
import { GCounter } from '../../../src/crdt/GCounter';
import { PNCounter } from '../../../src/crdt/PNCounter';
import { GSet } from '../../../src/crdt/GSet';
import { TwoPhaseSet } from '../../../src/crdt/TwoPhaseSet';
import { LWWRegister } from '../../../src/crdt/LWWRegister';
import { MVRegister } from '../../../src/crdt/MVRegister';
import { CausalContext } from '../../../src/crdt/CausalContext';

describe('SerializationEnvelope', () => {
  describe('round-trip', () => {
    it('preserves type, version, and body', () => {
      const body = { a: 1, b: 2, nested: { x: ['y', 'z'] } };
      const wire = encodeEnvelope('GCounter', 1, body);
      const decoded = decodeEnvelope<typeof body>(wire, 'GCounter', 1);
      expect(decoded).toEqual(body);
    });

    it('encodes the canonical schema discriminator', () => {
      const wire = encodeEnvelope('GCounter', 1, { n1: 1 });
      const env = JSON.parse(wire) as CrdtEnvelope;
      expect(env.schema).toBe(CRDT_ENVELOPE_SCHEMA);
      expect(env.schema).toBe('distributed-core/crdt/v1');
      expect(env.type).toBe('GCounter');
      expect(env.formatVersion).toBe(1);
    });

    it('handles primitive bodies', () => {
      const wire = encodeEnvelope('Token', 1, 'hello');
      expect(decodeEnvelope<string>(wire, 'Token', 1)).toBe('hello');
    });

    it('handles array bodies', () => {
      const wire = encodeEnvelope('GSet', 1, ['a', 'b', 'c']);
      expect(decodeEnvelope<string[]>(wire, 'GSet', 1)).toEqual(['a', 'b', 'c']);
    });

    it('handles null body', () => {
      const wire = encodeEnvelope('LWWRegister', 1, null);
      expect(decodeEnvelope<null>(wire, 'LWWRegister', 1)).toBeNull();
    });
  });

  describe('decodeEnvelope validation', () => {
    it('throws on schema mismatch', () => {
      const wire = JSON.stringify({
        schema: 'some-other-system/v1',
        type: 'GCounter',
        formatVersion: 1,
        body: { n1: 1 },
      });
      expect(() => decodeEnvelope(wire, 'GCounter', 1)).toThrow(
        /Unknown CRDT envelope schema/,
      );
    });

    it('throws on type mismatch (e.g. PNCounter decoded as GCounter)', () => {
      const wire = encodeEnvelope('PNCounter', 1, { p: {}, n: {} });
      expect(() => decodeEnvelope(wire, 'GCounter', 1)).toThrow(
        /CRDT type mismatch.*expected GCounter.*got PNCounter/,
      );
    });

    it('throws on format-version mismatch', () => {
      const wire = encodeEnvelope('GCounter', 2, { n1: 1 });
      expect(() => decodeEnvelope(wire, 'GCounter', 1)).toThrow(
        /CRDT format version mismatch for GCounter.*expected v1.*got v2/,
      );
    });

    it('throws on schema mismatch even when type/version look right', () => {
      const wire = JSON.stringify({
        schema: 'distributed-core/crdt/v0',
        type: 'GCounter',
        formatVersion: 1,
        body: {},
      });
      expect(() => decodeEnvelope(wire, 'GCounter', 1)).toThrow(
        /Unknown CRDT envelope schema/,
      );
    });
  });

  describe('peekEnvelope', () => {
    it('returns type + version without committing to a body shape', () => {
      const wire = encodeEnvelope('PNCounter', 1, { p: { a: 1 }, n: { a: 0 } });
      const peeked = peekEnvelope(wire);
      expect(peeked).toEqual({ type: 'PNCounter', formatVersion: 1 });
    });

    it('does not throw on body shape — only validates the schema header', () => {
      // Body shape that wouldn't decode as any known CRDT type. peekEnvelope
      // shouldn't care — its purpose is to route, not to validate the body.
      const wire = encodeEnvelope('UnknownType', 99, { totallyArbitrary: true });
      const peeked = peekEnvelope(wire);
      expect(peeked.type).toBe('UnknownType');
      expect(peeked.formatVersion).toBe(99);
    });

    it('throws on schema mismatch', () => {
      const wire = JSON.stringify({
        schema: 'something-else',
        type: 'GCounter',
        formatVersion: 1,
        body: {},
      });
      expect(() => peekEnvelope(wire)).toThrow(/Unknown CRDT envelope schema/);
    });

    it('routes mixed CRDT envelopes from the actual encoded payloads', () => {
      const gc = new GCounter('n1');
      gc.increment(3);
      const pn = new PNCounter('n1');
      pn.increment(5);
      pn.decrement(2);
      const gs = new GSet<string>(['x', 'y']);
      const wires = [gc.encode(), pn.encode(), gs.encode()];
      const types = wires.map((w) => peekEnvelope(w).type).sort();
      expect(types).toEqual(['GCounter', 'GSet', 'PNCounter']);
    });

    it('lets a polymorphic loader route to the right decoder', () => {
      // Simulate a SnapshotManager loading mixed-type payloads.
      const payloads = [
        encodeEnvelope('GCounter', 1, { n1: 5 }),
        encodeEnvelope('PNCounter', 1, { p: { n1: 3 }, n: { n1: 1 } }),
        encodeEnvelope('GSet', 1, ['x', 'y']),
      ];
      const routed: Record<string, unknown> = {};
      for (const wire of payloads) {
        const { type, formatVersion } = peekEnvelope(wire);
        routed[type] = decodeEnvelope(wire, type, formatVersion);
      }
      expect(routed['GCounter']).toEqual({ n1: 5 });
      expect(routed['PNCounter']).toEqual({ p: { n1: 3 }, n: { n1: 1 } });
      expect(routed['GSet']).toEqual(['x', 'y']);
    });
  });

  describe('per-type encode/decode round-trip preserves CRDT semantics', () => {
    it('GCounter — value + merge unchanged after round-trip', () => {
      const a = new GCounter('n1');
      a.increment(7);
      const wire = a.encode();
      const restored = new GCounter('n1', GCounter.decode(wire));
      expect(restored.value()).toBe(7);

      // Merge with a fresh remote and confirm convergence still works.
      const b = new GCounter('n2');
      b.increment(3);
      restored.merge(b.state());
      expect(restored.value()).toBe(10);
    });

    it('PNCounter — value preserved across round-trip', () => {
      const a = new PNCounter('n1');
      a.increment(10);
      a.decrement(4);
      const restored = new PNCounter('n1', PNCounter.decode(a.encode()));
      expect(restored.value()).toBe(6);
    });

    it('GSet — elements preserved across round-trip', () => {
      const a = new GSet<string>();
      a.add('x');
      a.add('y');
      const restored = new GSet<string>(GSet.decode<string>(a.encode()));
      expect(new Set(restored.values())).toEqual(new Set(['x', 'y']));
    });

    it('TwoPhaseSet — visible set preserved across round-trip', () => {
      const a = new TwoPhaseSet<string>();
      a.add('x');
      a.add('y');
      a.remove('y');
      const restored = new TwoPhaseSet<string>(TwoPhaseSet.decode<string>(a.encode()));
      expect(restored.has('x')).toBe(true);
      expect(restored.has('y')).toBe(false);
    });

    it('LWWRegister — winning value + ts + node preserved', () => {
      const a = new LWWRegister<string>('n1');
      a.set('hello', 1234);
      const restored = new LWWRegister<string>('n1', LWWRegister.decode<string>(a.encode()));
      expect(restored.value()).toBe('hello');
      expect(restored.state()).toEqual(a.state());
    });

    it('MVRegister — entries preserved across round-trip', () => {
      const a = new MVRegister<string>('n1');
      a.set('hello');
      const restored = new MVRegister<string>('n1', MVRegister.decode<string>(a.encode()));
      expect(restored.values()).toEqual(['hello']);
    });

    it('CausalContext — state preserved across round-trip', () => {
      const a = new CausalContext();
      a.observe('x', 3);
      a.observe('y', 7);
      const restored = CausalContext.fromJSON(CausalContext.decodeState(a.encode()));
      expect(restored.equals(a)).toBe(true);
    });
  });
});

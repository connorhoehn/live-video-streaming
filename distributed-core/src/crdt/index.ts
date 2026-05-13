// F3a — CRDT foundation + simple types.
// F3b will append exports for ORSet, LWWMap, CrdtSyncAdapter, and
// PersistentCrdtAdapter to this file.

// Foundation
export type { Crdt } from './Crdt';
export type { DeltaCrdt } from './DeltaCrdt';

// Serialization envelope (shared wire format for all CRDT-encoded payloads).
// Every CRDT's encode() / decodeState() goes through this so persisted state
// (snapshots, hints, sync messages) carries a type tag + format version.
export {
  encodeEnvelope,
  decodeEnvelope,
  peekEnvelope,
  CRDT_ENVELOPE_SCHEMA,
} from './SerializationEnvelope';
export type { CrdtEnvelope } from './SerializationEnvelope';
export { CausalContext } from './CausalContext';
export type { CausalContextState } from './CausalContext';
export {
  DottedVersionVector,
  dot,
  dotKey,
  dotFromKey,
  dotEquals,
  nextDot,
} from './DottedVersionVector';
export type { Dot } from './DottedVersionVector';

// Simple CRDT types
export { GCounter } from './GCounter';
export type { GCounterState } from './GCounter';
export { PNCounter } from './PNCounter';
export type { PNCounterState } from './PNCounter';
export { GSet } from './GSet';
export type { GSetState } from './GSet';
export { TwoPhaseSet } from './TwoPhaseSet';
export type { TwoPhaseSetState } from './TwoPhaseSet';
export { LWWRegister } from './LWWRegister';
export type { LWWRegisterState } from './LWWRegister';
export { MVRegister } from './MVRegister';
export type { MVRegisterState, MVRegisterEntry } from './MVRegister';

// Clock primitive — Hybrid Logical Clock. Future CRDT versions will use
// this in place of `Date.now()` for skew-tolerant LWW ordering. Existing
// types (LWWRegister, MVRegister) are unchanged.
export { HybridLogicalClock, HLCDriftError } from './HybridLogicalClock';
export type { HLCTimestamp } from './HybridLogicalClock';

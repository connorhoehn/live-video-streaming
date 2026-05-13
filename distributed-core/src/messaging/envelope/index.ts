/**
 * Standard message envelope (T1 / library-expansion-3).
 *
 * See `./Envelope.ts` for the shape and helpers. This barrel re-exports
 * the public surface; consumers should import from
 * `distributed-core` (top-level) or `distributed-core/messaging`.
 */

export type {
  Envelope,
  EnvelopeId,
  WrapOptions,
  IncrementAttemptOptions,
} from './Envelope';

export { wrap, incrementAttempt, withAttributes, defaultEnvelopeId } from './Envelope';

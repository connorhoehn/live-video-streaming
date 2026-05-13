/**
 * Backwards-compatibility shim. The historical `RaftStateMachine` class
 * was renamed to {@link EntityStateMachine} as part of phase F1
 * (pluggable state-machine interface). Existing imports of
 * `RaftStateMachine` from this module continue to resolve to the same
 * concrete implementation.
 *
 * @deprecated Since v0.14.0 (F1). Will be removed in v0.16.0. Use {@link EntityStateMachine} instead,
 *   or use {@link IRaftStateMachine} / {@link RaftStateMachineBase} for
 *   custom state machines.
 */
export { EntityStateMachine as RaftStateMachine } from './EntityStateMachine';

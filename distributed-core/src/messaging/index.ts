// Core messaging system exports
export { EventBus } from './EventBus';
export type { BusEvent, EventBusConfig, EventBusCompactionOptions, PublicBusEvent } from './EventBus';
export { EventBusFactory } from './EventBusFactory';
export type { LocalEventBusConfig } from './EventBusFactory';
export { Router } from './Router';
export type { RoutedMessage, MessageHandler } from './types';

// Handler registration functions.
//
// @deprecated Since v0.13.0. Will be removed in v0.16.0. Use `Router` directly instead
// and register your own handlers, or compose via `createRouter()` if you
// want the bundled defaults.
export { registerSessionHandlers } from './handlers/session/registerHandlers';
export { registerAuthHandlers } from './handlers/auth/registerHandlers';
export { registerDiagnosticsHandlers } from './handlers/diagnostics/registerHandlers';

// Message type exports for type safety.
// @deprecated Since v0.13.0. Will be removed in v0.16.0. Same shape as the
// registerXHandlers above — use `Router` directly instead.
export type { SessionMessageType } from './handlers/session/registerHandlers';
export type { AuthMessageType } from './handlers/auth/registerHandlers';
export type { DiagnosticsMessageType } from './handlers/diagnostics/registerHandlers';

// Import what we need for the convenience function
import { Router } from './Router';
import { registerSessionHandlers } from './handlers/session/registerHandlers';
import { registerAuthHandlers } from './handlers/auth/registerHandlers';
import { registerDiagnosticsHandlers } from './handlers/diagnostics/registerHandlers';

// Peer-addressed delivery (v0.4.3+)
export { PeerMessaging } from './peer/PeerMessaging';
export type {
  PeerEnvelope,
  PeerEnvelopeKind,
  PeerMessagingConfig,
  PeerMessageHandler,
  PeerRequestHandler,
  PeerMessageContext,
  PeerBackpressureMode,
  SendOptions,
  RequestOptions,
  Unsubscribe,
} from './peer/types';

// Convenience function to create a fully configured router
export function createRouter(): Router {
  const router = new Router();
  
  // Register all handler modules
  registerSessionHandlers(router);
  registerAuthHandlers(router);
  registerDiagnosticsHandlers(router);
  
  return router;
}

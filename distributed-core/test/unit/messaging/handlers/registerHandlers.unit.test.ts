/**
 * Unit tests for the three `registerHandlers` registration helpers.
 *
 * Covers:
 *   - registerAuthHandlers: registers 'auth.login' and 'auth.logout' on the router
 *   - registerSessionHandlers: registers 'session.join' and 'session.leave'
 *   - registerDiagnosticsHandlers: registers 'diagnostics.ping', '.status', '.debug'
 *   - exported *_MESSAGE_TYPES constants match the registered types
 */

import { Router } from '../../../../src/messaging/Router';
import {
  registerAuthHandlers,
  AUTH_MESSAGE_TYPES,
} from '../../../../src/messaging/handlers/auth/registerHandlers';
import {
  registerSessionHandlers,
  SESSION_MESSAGE_TYPES,
} from '../../../../src/messaging/handlers/session/registerHandlers';
import {
  registerDiagnosticsHandlers,
  DIAGNOSTICS_MESSAGE_TYPES,
} from '../../../../src/messaging/handlers/diagnostics/registerHandlers';

// ─── Auth ─────────────────────────────────────────────────────────────────────

describe('registerAuthHandlers', () => {
  it('registers a handler for each AUTH_MESSAGE_TYPES entry', () => {
    const router = new Router();
    registerAuthHandlers(router);
    for (const type of AUTH_MESSAGE_TYPES) {
      expect(router.hasHandler(type)).toBe(true);
    }
  });

  it('registers exactly the two auth message types', () => {
    expect(AUTH_MESSAGE_TYPES).toEqual(['auth.login', 'auth.logout']);
  });

  it('throws if called twice on the same router (duplicate registration guard)', () => {
    const router = new Router();
    registerAuthHandlers(router);
    expect(() => registerAuthHandlers(router)).toThrow();
  });
});

// ─── Session ──────────────────────────────────────────────────────────────────

describe('registerSessionHandlers', () => {
  it('registers a handler for each SESSION_MESSAGE_TYPES entry', () => {
    const router = new Router();
    registerSessionHandlers(router);
    for (const type of SESSION_MESSAGE_TYPES) {
      expect(router.hasHandler(type)).toBe(true);
    }
  });

  it('registers exactly the two session message types', () => {
    expect(SESSION_MESSAGE_TYPES).toEqual(['session.join', 'session.leave']);
  });

  it('throws if called twice on the same router', () => {
    const router = new Router();
    registerSessionHandlers(router);
    expect(() => registerSessionHandlers(router)).toThrow();
  });
});

// ─── Diagnostics ──────────────────────────────────────────────────────────────

describe('registerDiagnosticsHandlers', () => {
  it('registers a handler for each DIAGNOSTICS_MESSAGE_TYPES entry', () => {
    const router = new Router();
    registerDiagnosticsHandlers(router);
    for (const type of DIAGNOSTICS_MESSAGE_TYPES) {
      expect(router.hasHandler(type)).toBe(true);
    }
  });

  it('registers exactly the three diagnostics message types', () => {
    expect(DIAGNOSTICS_MESSAGE_TYPES).toEqual([
      'diagnostics.ping',
      'diagnostics.status',
      'diagnostics.debug',
    ]);
  });

  it('throws if called twice on the same router', () => {
    const router = new Router();
    registerDiagnosticsHandlers(router);
    expect(() => registerDiagnosticsHandlers(router)).toThrow();
  });
});

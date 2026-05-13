import { AuthHandler } from '../../../../src/messaging/handlers/auth/AuthHandler';
import { DiagnosticsHandler } from '../../../../src/messaging/handlers/diagnostics/DiagnosticsHandler';
import { SessionHandler } from '../../../../src/messaging/handlers/session/SessionHandler';
import type { RoutedMessage } from '../../../../src/messaging/types';

function mockSession() {
  return {
    setTag: jest.fn(),
    removeTag: jest.fn(),
  };
}

function msg(type: string, extra: Record<string, unknown> = {}): RoutedMessage {
  return { type, ...extra };
}

// ---------------------------------------------------------------------------
// AuthHandler
// ---------------------------------------------------------------------------

describe('AuthHandler', () => {
  it('auth.login sets authenticated=true and userId tag when userId is present', () => {
    const h = new AuthHandler();
    const session = mockSession();
    h.handle(msg('auth.login', { userId: 'u-1' }), session as never);
    expect(session.setTag).toHaveBeenCalledWith('user', 'u-1');
    expect(session.setTag).toHaveBeenCalledWith('authenticated', 'true');
  });

  it('auth.login sets authenticated=true even when userId is absent', () => {
    const h = new AuthHandler();
    const session = mockSession();
    h.handle(msg('auth.login'), session as never);
    expect(session.setTag).toHaveBeenCalledWith('authenticated', 'true');
    expect(session.setTag).not.toHaveBeenCalledWith('user', expect.anything());
  });

  it('auth.logout removes user tag and sets authenticated=false', () => {
    const h = new AuthHandler();
    const session = mockSession();
    h.handle(msg('auth.logout'), session as never);
    expect(session.removeTag).toHaveBeenCalledWith('user');
    expect(session.setTag).toHaveBeenCalledWith('authenticated', 'false');
  });

  it('unknown message type is silently ignored', () => {
    const h = new AuthHandler();
    const session = mockSession();
    expect(() => h.handle(msg('auth.unknown'), session as never)).not.toThrow();
    expect(session.setTag).not.toHaveBeenCalled();
    expect(session.removeTag).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// DiagnosticsHandler
// ---------------------------------------------------------------------------

describe('DiagnosticsHandler', () => {
  it('diagnostics.ping does not throw', () => {
    const h = new DiagnosticsHandler();
    const session = mockSession();
    expect(() => h.handle(msg('diagnostics.ping'), session as never)).not.toThrow();
  });

  it('diagnostics.status does not throw', () => {
    const h = new DiagnosticsHandler();
    const session = mockSession();
    expect(() => h.handle(msg('diagnostics.status'), session as never)).not.toThrow();
  });

  it('diagnostics.debug does not throw', () => {
    const h = new DiagnosticsHandler();
    const session = mockSession();
    expect(() => h.handle(msg('diagnostics.debug'), session as never)).not.toThrow();
  });

  it('unknown message type is silently ignored', () => {
    const h = new DiagnosticsHandler();
    const session = mockSession();
    expect(() => h.handle(msg('diagnostics.other'), session as never)).not.toThrow();
  });
});

// ---------------------------------------------------------------------------
// SessionHandler
// ---------------------------------------------------------------------------

describe('SessionHandler', () => {
  it('session.join sets room and user tags when both are present', () => {
    const h = new SessionHandler();
    const session = mockSession();
    h.handle(msg('session.join', { roomId: 'room-1', userId: 'u-2' }), session as never);
    expect(session.setTag).toHaveBeenCalledWith('room', 'room-1');
    expect(session.setTag).toHaveBeenCalledWith('user', 'u-2');
  });

  it('session.join sets only room tag when userId is absent', () => {
    const h = new SessionHandler();
    const session = mockSession();
    h.handle(msg('session.join', { roomId: 'room-1' }), session as never);
    expect(session.setTag).toHaveBeenCalledWith('room', 'room-1');
    expect(session.setTag).not.toHaveBeenCalledWith('user', expect.anything());
  });

  it('session.join sets only user tag when roomId is absent', () => {
    const h = new SessionHandler();
    const session = mockSession();
    h.handle(msg('session.join', { userId: 'u-3' }), session as never);
    expect(session.setTag).toHaveBeenCalledWith('user', 'u-3');
    expect(session.setTag).not.toHaveBeenCalledWith('room', expect.anything());
  });

  it('session.leave removes room tag when roomId is present', () => {
    const h = new SessionHandler();
    const session = mockSession();
    h.handle(msg('session.leave', { roomId: 'room-1' }), session as never);
    expect(session.removeTag).toHaveBeenCalledWith('room');
  });

  it('session.leave is a no-op when roomId is absent', () => {
    const h = new SessionHandler();
    const session = mockSession();
    h.handle(msg('session.leave'), session as never);
    expect(session.removeTag).not.toHaveBeenCalled();
  });

  it('unknown message type is silently ignored', () => {
    const h = new SessionHandler();
    const session = mockSession();
    expect(() => h.handle(msg('session.unknown'), session as never)).not.toThrow();
    expect(session.setTag).not.toHaveBeenCalled();
  });
});

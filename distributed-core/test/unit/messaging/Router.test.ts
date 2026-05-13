// test/unit/messaging/Router.test.ts
//
// Unit tests for Router — type-based message handler registry.

import { Router } from '../../../src/messaging/Router';
import { RoutedMessage, MessageHandler } from '../../../src/messaging/types';
import { Session } from '../../../src/connections/Session';

describe('Router', () => {
  let router: Router;
  let mockSession: Session;
  let mockHandler: jest.Mocked<MessageHandler>;

  beforeEach(() => {
    router = new Router();
    mockSession = {} as Session;
    mockHandler = {
      handle: jest.fn(),
    };
  });

  describe('register()', () => {
    it('registers a handler for a message type', () => {
      router.register('testType', mockHandler);
      expect(router.hasHandler('testType')).toBe(true);
    });

    it('throws error when registering duplicate type', () => {
      router.register('testType', mockHandler);
      expect(() => {
        router.register('testType', mockHandler);
      }).toThrow('Handler already registered for type: testType');
    });

    it('allows registering multiple different types', () => {
      const handler1 = { handle: jest.fn() };
      const handler2 = { handle: jest.fn() };
      const handler3 = { handle: jest.fn() };

      router.register('type1', handler1);
      router.register('type2', handler2);
      router.register('type3', handler3);

      expect(router.hasHandler('type1')).toBe(true);
      expect(router.hasHandler('type2')).toBe(true);
      expect(router.hasHandler('type3')).toBe(true);
    });
  });

  describe('route()', () => {
    it('calls the registered handler with message and session', () => {
      const message: RoutedMessage = { type: 'testType', payload: 'data' };
      router.register('testType', mockHandler);

      router.route(message, mockSession);

      expect(mockHandler.handle).toHaveBeenCalledTimes(1);
      expect(mockHandler.handle).toHaveBeenCalledWith(message, mockSession);
    });

    it('throws error when routing to unregistered type', () => {
      const message: RoutedMessage = { type: 'unknownType', payload: 'data' };

      expect(() => {
        router.route(message, mockSession);
      }).toThrow('No handler for message type: unknownType');
    });

    it('routes different message types to correct handlers', () => {
      const handler1 = { handle: jest.fn() };
      const handler2 = { handle: jest.fn() };
      const message1: RoutedMessage = { type: 'type1', data: 'foo' };
      const message2: RoutedMessage = { type: 'type2', data: 'bar' };

      router.register('type1', handler1);
      router.register('type2', handler2);

      router.route(message1, mockSession);
      router.route(message2, mockSession);

      expect(handler1.handle).toHaveBeenCalledWith(message1, mockSession);
      expect(handler2.handle).toHaveBeenCalledWith(message2, mockSession);
      expect(handler1.handle).not.toHaveBeenCalledWith(message2, expect.anything());
      expect(handler2.handle).not.toHaveBeenCalledWith(message1, expect.anything());
    });

    it('preserves arbitrary message properties', () => {
      const message: RoutedMessage = {
        type: 'testType',
        id: 123,
        timestamp: Date.now(),
        nested: { key: 'value' },
      };
      router.register('testType', mockHandler);

      router.route(message, mockSession);

      expect(mockHandler.handle).toHaveBeenCalledWith(message, mockSession);
      const calledMessage = mockHandler.handle.mock.calls[0][0];
      expect(calledMessage.id).toBe(123);
      expect(calledMessage.nested).toEqual({ key: 'value' });
    });
  });

  describe('unregister()', () => {
    it('removes registered handler and returns true', () => {
      router.register('testType', mockHandler);
      expect(router.hasHandler('testType')).toBe(true);

      const result = router.unregister('testType');

      expect(result).toBe(true);
      expect(router.hasHandler('testType')).toBe(false);
    });

    it('returns false when unregistering non-existent type', () => {
      const result = router.unregister('nonExistent');
      expect(result).toBe(false);
    });

    it('allows re-registering after unregister', () => {
      router.register('testType', mockHandler);
      router.unregister('testType');

      const newHandler = { handle: jest.fn() };
      expect(() => {
        router.register('testType', newHandler);
      }).not.toThrow();

      expect(router.hasHandler('testType')).toBe(true);
    });
  });

  describe('hasHandler()', () => {
    it('returns true for registered type', () => {
      router.register('testType', mockHandler);
      expect(router.hasHandler('testType')).toBe(true);
    });

    it('returns false for unregistered type', () => {
      expect(router.hasHandler('unknownType')).toBe(false);
    });

    it('returns false after unregistering', () => {
      router.register('testType', mockHandler);
      router.unregister('testType');
      expect(router.hasHandler('testType')).toBe(false);
    });
  });

  describe('getRegisteredTypes()', () => {
    it('returns empty array when no handlers registered', () => {
      expect(router.getRegisteredTypes()).toEqual([]);
    });

    it('returns array with single registered type', () => {
      router.register('testType', mockHandler);
      expect(router.getRegisteredTypes()).toEqual(['testType']);
    });

    it('returns array with all registered types', () => {
      const handler1 = { handle: jest.fn() };
      const handler2 = { handle: jest.fn() };
      const handler3 = { handle: jest.fn() };

      router.register('type1', handler1);
      router.register('type2', handler2);
      router.register('type3', handler3);

      const types = router.getRegisteredTypes();
      expect(types).toHaveLength(3);
      expect(types).toContain('type1');
      expect(types).toContain('type2');
      expect(types).toContain('type3');
    });

    it('updates after unregistering a type', () => {
      router.register('type1', mockHandler);
      router.register('type2', { handle: jest.fn() });
      router.unregister('type1');

      const types = router.getRegisteredTypes();
      expect(types).toEqual(['type2']);
    });
  });
});

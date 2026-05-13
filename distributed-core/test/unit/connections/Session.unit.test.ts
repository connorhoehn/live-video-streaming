import { Session } from '../../../src/connections/Session';
import { SessionMetadata } from '../../../src/connections/types';

describe('Session', () => {
  let session: Session;

  beforeEach(() => {
    session = new Session('session-123');
  });

  describe('constructor', () => {
    it('should initialize with id and default metadata', () => {
      expect(session.id).toBe('session-123');
      const metadata = session.getAll();
      expect(metadata.connectedAt).toBeDefined();
      expect(metadata.lastActivity).toBeDefined();
      expect(metadata.authStatus).toBe('pending');
    });

    it('should accept initial metadata', () => {
      const initialMetadata: SessionMetadata = {
        userId: 'user-456',
        roomId: 'room-789',
        authStatus: 'authenticated'
      };

      const newSession = new Session('session-456', initialMetadata);
      const metadata = newSession.getAll();

      expect(metadata.userId).toBe('user-456');
      expect(metadata.roomId).toBe('room-789');
      expect(metadata.authStatus).toBe('authenticated');
    });

    it('should auto-convert userId to tag', () => {
      const newSession = new Session('session-456', { userId: 'user-123' });
      expect(newSession.getTag('userId')).toBe('user-123');
    });

    it('should auto-convert roomId to room tag', () => {
      const newSession = new Session('session-456', { roomId: 'room-abc' });
      expect(newSession.getTag('room')).toBe('room-abc');
    });
  });

  describe('metadata operations', () => {
    it('should get metadata value', () => {
      session.set('key1', 'value1');
      expect(session.get('key1')).toBe('value1');
    });

    it('should set metadata value and update last activity', () => {
      const before = session.get('lastActivity') as number;
      jest.spyOn(Date, 'now').mockReturnValue(before + 1000);

      session.set('key1', 'value1');

      expect(session.get('key1')).toBe('value1');
      expect(session.get('lastActivity')).toBe(before + 1000);
    });

    it('should set multiple metadata values', () => {
      session.setMultiple({
        userId: 'user-123',
        roomId: 'room-456',
        customField: 'custom-value'
      });

      expect(session.get('userId')).toBe('user-123');
      expect(session.get('roomId')).toBe('room-456');
      expect(session.get('customField')).toBe('custom-value');
    });

    it('should check if key exists', () => {
      session.set('existingKey', 'value');

      expect(session.has('existingKey')).toBe(true);
      expect(session.has('nonExistentKey')).toBe(false);
    });

    it('should remove metadata key', () => {
      session.set('key1', 'value1');
      expect(session.has('key1')).toBe(true);

      session.remove('key1');

      expect(session.has('key1')).toBe(false);
      expect(session.get('key1')).toBeUndefined();
    });

    it('should return all metadata as readonly copy', () => {
      session.set('key1', 'value1');
      session.set('key2', 'value2');

      const allMetadata = session.getAll();

      expect(allMetadata.key1).toBe('value1');
      expect(allMetadata.key2).toBe('value2');
      expect(allMetadata.connectedAt).toBeDefined();
      expect(allMetadata.lastActivity).toBeDefined();
    });
  });

  describe('lifecycle state', () => {
    it('should mark session as closed', () => {
      expect(session.isClosed()).toBe(false);

      session.markClosed();

      expect(session.isClosed()).toBe(true);
      expect(session.get('closed')).toBe(true);
      expect(session.get('closedAt')).toBeDefined();
    });

    it('should report authenticated status', () => {
      expect(session.isAuthenticated()).toBe(false);

      session.set('authStatus', 'authenticated');

      expect(session.isAuthenticated()).toBe(true);
    });

    it('should calculate session age', () => {
      jest.useFakeTimers();
      const startTime = Date.now();
      jest.setSystemTime(startTime);

      const newSession = new Session('age-test');

      jest.advanceTimersByTime(5000);

      expect(newSession.getAge()).toBe(5000);

      jest.useRealTimers();
    });

    it('should calculate idle time', () => {
      jest.useFakeTimers();
      const startTime = Date.now();
      jest.setSystemTime(startTime);

      const newSession = new Session('idle-test');
      newSession.updateLastActivity();

      jest.advanceTimersByTime(3000);

      expect(newSession.getIdleTime()).toBe(3000);

      jest.useRealTimers();
    });

    it('should use createdAt for idle time if lastActivity is missing', () => {
      jest.useFakeTimers();
      const startTime = Date.now();
      jest.setSystemTime(startTime);

      const newSession = new Session('idle-test');
      // Remove lastActivity to test fallback
      newSession.remove('lastActivity');

      jest.advanceTimersByTime(2000);

      expect(newSession.getIdleTime()).toBe(2000);

      jest.useRealTimers();
    });
  });

  describe('role management', () => {
    it('should check if session has a role', () => {
      session.set('roles', ['admin', 'moderator']);

      expect(session.hasRole('admin')).toBe(true);
      expect(session.hasRole('moderator')).toBe(true);
      expect(session.hasRole('user')).toBe(false);
    });

    it('should return false if no roles defined', () => {
      expect(session.hasRole('admin')).toBe(false);
    });

    it('should add a role', () => {
      session.addRole('admin');

      expect(session.hasRole('admin')).toBe(true);
      expect(session.get('roles')).toEqual(['admin']);
    });

    it('should not duplicate roles when adding', () => {
      session.addRole('admin');
      session.addRole('admin');

      expect(session.get('roles')).toEqual(['admin']);
    });

    it('should add multiple roles', () => {
      session.addRole('admin');
      session.addRole('moderator');
      session.addRole('user');

      const roles = session.get('roles') as string[];
      expect(roles).toContain('admin');
      expect(roles).toContain('moderator');
      expect(roles).toContain('user');
      expect(roles.length).toBe(3);
    });

    it('should remove a role', () => {
      session.set('roles', ['admin', 'moderator', 'user']);

      session.removeRole('moderator');

      expect(session.hasRole('admin')).toBe(true);
      expect(session.hasRole('moderator')).toBe(false);
      expect(session.hasRole('user')).toBe(true);
    });

    it('should handle removing non-existent role', () => {
      session.set('roles', ['admin']);

      session.removeRole('moderator');

      expect(session.get('roles')).toEqual(['admin']);
    });
  });

  describe('tag management', () => {
    it('should set and get a tag', () => {
      session.setTag('environment', 'production');

      expect(session.getTag('environment')).toBe('production');
    });

    it('should set array tag', () => {
      session.setTag('groups', ['group-1', 'group-2']);

      expect(session.getTag('groups')).toEqual(['group-1', 'group-2']);
    });

    it('should get all tags', () => {
      session.setTag('env', 'prod');
      session.setTag('region', 'us-east-1');

      const tags = session.getTags();

      expect(tags.env).toBe('prod');
      expect(tags.region).toBe('us-east-1');
    });

    it('should check if tag exists', () => {
      session.setTag('env', 'prod');

      expect(session.hasTag('env')).toBe(true);
      expect(session.hasTag('nonExistent')).toBe(false);
    });

    it('should check if tag has specific value (string)', () => {
      session.setTag('env', 'prod');

      expect(session.hasTag('env', 'prod')).toBe(true);
      expect(session.hasTag('env', 'dev')).toBe(false);
    });

    it('should check if tag has specific value (array)', () => {
      session.setTag('groups', ['group-1', 'group-2']);

      expect(session.hasTag('groups', 'group-1')).toBe(true);
      expect(session.hasTag('groups', 'group-2')).toBe(true);
      expect(session.hasTag('groups', 'group-3')).toBe(false);
    });

    it('should remove a tag', () => {
      session.setTag('env', 'prod');
      expect(session.hasTag('env')).toBe(true);

      session.removeTag('env');

      expect(session.hasTag('env')).toBe(false);
    });

    it('should add tag value to non-existent tag', () => {
      session.addTagValue('groups', 'group-1');

      expect(session.getTag('groups')).toBe('group-1');
    });

    it('should add tag value to existing string tag', () => {
      session.setTag('groups', 'group-1');

      session.addTagValue('groups', 'group-2');

      expect(session.getTag('groups')).toEqual(['group-1', 'group-2']);
    });

    it('should add tag value to existing array tag', () => {
      session.setTag('groups', ['group-1', 'group-2']);

      session.addTagValue('groups', 'group-3');

      expect(session.getTag('groups')).toEqual(['group-1', 'group-2', 'group-3']);
    });

    it('should not duplicate tag values in array', () => {
      session.setTag('groups', ['group-1', 'group-2']);

      session.addTagValue('groups', 'group-1');

      expect(session.getTag('groups')).toEqual(['group-1', 'group-2']);
    });

    it('should not convert string tag to array if value already matches', () => {
      session.setTag('env', 'prod');

      session.addTagValue('env', 'prod');

      expect(session.getTag('env')).toBe('prod');
    });

    it('should remove tag value from array', () => {
      session.setTag('groups', ['group-1', 'group-2', 'group-3']);

      session.removeTagValue('groups', 'group-2');

      expect(session.getTag('groups')).toEqual(['group-1', 'group-3']);
    });

    it('should convert array to string when one element remains', () => {
      session.setTag('groups', ['group-1', 'group-2']);

      session.removeTagValue('groups', 'group-1');

      expect(session.getTag('groups')).toBe('group-2');
    });

    it('should delete tag when removing last array element', () => {
      session.setTag('groups', ['group-1']);

      session.removeTagValue('groups', 'group-1');

      expect(session.hasTag('groups')).toBe(false);
    });

    it('should remove matching string tag value', () => {
      session.setTag('env', 'prod');

      session.removeTagValue('env', 'prod');

      expect(session.hasTag('env')).toBe(false);
    });

    it('should not remove non-matching string tag value', () => {
      session.setTag('env', 'prod');

      session.removeTagValue('env', 'dev');

      expect(session.getTag('env')).toBe('prod');
    });

    it('should handle removing tag value from non-existent tag', () => {
      session.removeTagValue('nonExistent', 'value');

      expect(session.hasTag('nonExistent')).toBe(false);
    });
  });

  describe('lastActivity updates', () => {
    it('should update lastActivity on set', () => {
      const before = session.get('lastActivity') as number;
      jest.spyOn(Date, 'now').mockReturnValue(before + 1000);

      session.set('key', 'value');

      expect(session.get('lastActivity')).toBeGreaterThan(before);
    });

    it('should update lastActivity on setMultiple', () => {
      const before = session.get('lastActivity') as number;
      jest.spyOn(Date, 'now').mockReturnValue(before + 1000);

      session.setMultiple({ key1: 'value1', key2: 'value2' });

      expect(session.get('lastActivity')).toBeGreaterThan(before);
    });

    it('should update lastActivity on remove', () => {
      session.set('key', 'value');
      const before = session.get('lastActivity') as number;
      jest.spyOn(Date, 'now').mockReturnValue(before + 1000);

      session.remove('key');

      expect(session.get('lastActivity')).toBeGreaterThan(before);
    });

    it('should update lastActivity on addRole', () => {
      const before = session.get('lastActivity') as number;
      jest.spyOn(Date, 'now').mockReturnValue(before + 1000);

      session.addRole('admin');

      expect(session.get('lastActivity')).toBeGreaterThan(before);
    });

    it('should update lastActivity on removeRole', () => {
      session.set('roles', ['admin']);
      const before = session.get('lastActivity') as number;
      jest.spyOn(Date, 'now').mockReturnValue(before + 1000);

      session.removeRole('admin');

      expect(session.get('lastActivity')).toBeGreaterThan(before);
    });

    it('should update lastActivity on setTag', () => {
      const before = session.get('lastActivity') as number;
      jest.spyOn(Date, 'now').mockReturnValue(before + 1000);

      session.setTag('env', 'prod');

      expect(session.get('lastActivity')).toBeGreaterThan(before);
    });

    it('should update lastActivity on removeTag', () => {
      session.setTag('env', 'prod');
      const before = session.get('lastActivity') as number;
      jest.spyOn(Date, 'now').mockReturnValue(before + 1000);

      session.removeTag('env');

      expect(session.get('lastActivity')).toBeGreaterThan(before);
    });

    it('should update lastActivity on addTagValue', () => {
      const before = session.get('lastActivity') as number;
      jest.spyOn(Date, 'now').mockReturnValue(before + 1000);

      session.addTagValue('groups', 'group-1');

      expect(session.get('lastActivity')).toBeGreaterThan(before);
    });

    it('should update lastActivity on removeTagValue', () => {
      session.setTag('groups', ['group-1', 'group-2']);
      const before = session.get('lastActivity') as number;
      jest.spyOn(Date, 'now').mockReturnValue(before + 1000);

      session.removeTagValue('groups', 'group-1');

      expect(session.get('lastActivity')).toBeGreaterThan(before);
    });
  });
});

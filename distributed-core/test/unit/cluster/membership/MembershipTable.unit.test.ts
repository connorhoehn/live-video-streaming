import { MembershipTable } from '../../../../src/cluster/membership/MembershipTable';
import { NodeInfo } from '../../../../src/cluster/types';

function node(id: string, version = 1, lastSeen = 1000): NodeInfo {
  return { id, status: 'ALIVE', version, lastSeen };
}

describe('MembershipTable', () => {
  let table: MembershipTable;

  beforeEach(() => {
    table = new MembershipTable('local');
  });

  describe('updateNode', () => {
    it('rejects self-update', () => {
      expect(table.updateNode(node('local'))).toBe(false);
      expect(table.size()).toBe(0);
    });

    it('adds new peer and fires canonical + legacy joined events', () => {
      const canonical = jest.fn();
      const legacy = jest.fn();
      table.on('member:joined', canonical);
      table.on('member-joined', legacy);

      expect(table.updateNode(node('p1'))).toBe(true);
      expect(table.size()).toBe(1);
      expect(canonical).toHaveBeenCalledTimes(1);
      expect(legacy).toHaveBeenCalledTimes(1);
    });

    it('replaces entry when higher version arrives', () => {
      table.updateNode(node('p1', 1));
      expect(table.updateNode(node('p1', 2))).toBe(true);
      expect(table.getMember('p1')!.version).toBe(2);
    });

    it('updates entry when same version but newer lastSeen', () => {
      table.updateNode(node('p1', 1, 1000));
      expect(table.updateNode(node('p1', 1, 2000))).toBe(true);
      expect(table.getMember('p1')!.lastSeen).toBe(2000);
    });

    it('ignores update with same version and older lastSeen', () => {
      table.updateNode(node('p1', 1, 2000));
      expect(table.updateNode(node('p1', 1, 500))).toBe(false);
      expect(table.getMember('p1')!.lastSeen).toBe(2000);
    });

    it('ignores update with lower version', () => {
      table.updateNode(node('p1', 3));
      expect(table.updateNode(node('p1', 2))).toBe(false);
      expect(table.getMember('p1')!.version).toBe(3);
    });
  });

  describe('addNode dispatch', () => {
    it('routes local node id to addLocalNode', () => {
      const spy = jest.spyOn(table, 'addLocalNode');
      table.addNode(node('local'));
      expect(spy).toHaveBeenCalledTimes(1);
    });

    it('routes peer id to updateNode', () => {
      const spy = jest.spyOn(table, 'updateNode');
      table.addNode(node('p1'));
      expect(spy).toHaveBeenCalledTimes(1);
    });
  });

  describe('markSuspect', () => {
    it('transitions ALIVE → SUSPECT and sets suspectTimeout', () => {
      table.addMember(node('p1'));
      expect(table.markSuspect('p1', 5000)).toBe(true);
      const m = table.getMember('p1')!;
      expect(m.status).toBe('SUSPECT');
      expect(m.suspectTimeout).toBeGreaterThan(Date.now());
    });

    it('returns false for non-ALIVE node', () => {
      table.addMember({ ...node('p1'), status: 'DEAD' });
      expect(table.markSuspect('p1')).toBe(false);
    });

    it('returns false for unknown node', () => {
      expect(table.markSuspect('ghost')).toBe(false);
    });
  });

  describe('markDead', () => {
    it('marks node DEAD and fires member:left', () => {
      const left = jest.fn();
      table.on('member:left', left);
      table.addMember(node('p1'));
      expect(table.markDead('p1')).toBe(true);
      expect(table.getMember('p1')!.status).toBe('DEAD');
      expect(left).toHaveBeenCalledWith('p1');
    });

    it('returns false for unknown node', () => {
      expect(table.markDead('ghost')).toBe(false);
    });
  });

  describe('markLeaving', () => {
    it('sets status to DEAD', () => {
      table.addMember(node('p1'));
      expect(table.markLeaving('p1')).toBe(true);
      expect(table.getMember('p1')!.status).toBe('DEAD');
    });

    it('returns false for unknown node', () => {
      expect(table.markLeaving('ghost')).toBe(false);
    });
  });

  describe('getAliveMembers', () => {
    it('returns only ALIVE entries', () => {
      table.addMember(node('alive'));
      table.addMember({ ...node('dead'), status: 'DEAD' });
      table.addMember({ ...node('suspect'), status: 'SUSPECT' });
      const alive = table.getAliveMembers();
      expect(alive).toHaveLength(1);
      expect(alive[0].id).toBe('alive');
    });
  });

  describe('pruneDeadNodes', () => {
    it('removes DEAD nodes older than maxAge', () => {
      table.addMember({ ...node('old'), status: 'DEAD' });
      (table.getMember('old') as any).lastUpdated = Date.now() - 60_000;
      expect(table.pruneDeadNodes(30_000)).toBe(1);
      expect(table.size()).toBe(0);
    });

    it('keeps recently-dead nodes', () => {
      table.addMember({ ...node('new'), status: 'DEAD' });
      expect(table.pruneDeadNodes(30_000)).toBe(0);
      expect(table.size()).toBe(1);
    });

    it('never prunes ALIVE nodes regardless of age', () => {
      table.addMember(node('alive'));
      (table.getMember('alive') as any).lastUpdated = Date.now() - 60_000;
      expect(table.pruneDeadNodes(30_000)).toBe(0);
    });
  });

  describe('getVersion / clear', () => {
    it('increments version on each mutation', () => {
      expect(table.getVersion()).toBe(0);
      table.addMember(node('p1'));
      expect(table.getVersion()).toBe(1);
      table.markSuspect('p1');
      expect(table.getVersion()).toBe(2);
    });

    it('clear resets members and version to 0', () => {
      table.addMember(node('p1'));
      table.clear();
      expect(table.size()).toBe(0);
      expect(table.getVersion()).toBe(0);
    });
  });
});

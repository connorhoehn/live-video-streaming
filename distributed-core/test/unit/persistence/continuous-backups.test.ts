import { ContinuousBackupsManager } from '../../../src/persistence/backup/ContinuousBackupsManager';

describe('ContinuousBackupsManager', () => {
  describe('default state', () => {
    it('reports disabled for unconfigured partitions', () => {
      const mgr = new ContinuousBackupsManager();
      const status = mgr.getStatus('partition-1');
      expect(status.enabled).toBe(false);
      expect(status.earliestRestorableDateTime).toBeUndefined();
      expect(status.latestRestorableDateTime).toBeUndefined();
    });

    it('isEnabled returns false for unconfigured partitions', () => {
      const mgr = new ContinuousBackupsManager();
      expect(mgr.isEnabled('unknown')).toBe(false);
    });
  });

  describe('setEnabled', () => {
    it('enables PITR for a partition', () => {
      const mgr = new ContinuousBackupsManager();
      mgr.setEnabled('p1', true);
      expect(mgr.isEnabled('p1')).toBe(true);
    });

    it('disables PITR for a partition', () => {
      const mgr = new ContinuousBackupsManager();
      mgr.setEnabled('p1', true);
      mgr.setEnabled('p1', false);
      expect(mgr.isEnabled('p1')).toBe(false);
    });

    it('preserves enabledAt when re-enabling without disable', () => {
      const mgr = new ContinuousBackupsManager();
      mgr.setEnabled('p1', true);
      const status1 = mgr.getStatus('p1');
      // Re-enable without disabling first
      mgr.setEnabled('p1', true);
      const status2 = mgr.getStatus('p1');
      // earliestRestorableDateTime should stay the same
      expect(status2.earliestRestorableDateTime).toBe(status1.earliestRestorableDateTime);
    });
  });

  describe('getStatus', () => {
    it('returns enabled status with restorable window', () => {
      const mgr = new ContinuousBackupsManager();
      mgr.setEnabled('p1', true);
      const status = mgr.getStatus('p1');
      expect(status.enabled).toBe(true);
      expect(status.earliestRestorableDateTime).toBeDefined();
      expect(status.latestRestorableDateTime).toBeDefined();
      expect(status.latestRestorableDateTime!).toBeGreaterThanOrEqual(
        status.earliestRestorableDateTime!,
      );
    });

    it('returns disabled status after disabling', () => {
      const mgr = new ContinuousBackupsManager();
      mgr.setEnabled('p1', true);
      mgr.setEnabled('p1', false);
      const status = mgr.getStatus('p1');
      expect(status.enabled).toBe(false);
      expect(status.earliestRestorableDateTime).toBeUndefined();
      expect(status.latestRestorableDateTime).toBeUndefined();
    });

    it('latestRestorableDateTime is approximately now', () => {
      const mgr = new ContinuousBackupsManager();
      mgr.setEnabled('p1', true);
      const before = Date.now();
      const status = mgr.getStatus('p1');
      const after = Date.now();
      expect(status.latestRestorableDateTime!).toBeGreaterThanOrEqual(before);
      expect(status.latestRestorableDateTime!).toBeLessThanOrEqual(after);
    });
  });

  describe('retention window', () => {
    it('uses default 35-day retention', () => {
      const mgr = new ContinuousBackupsManager();
      mgr.setEnabled('p1', true);
      const status = mgr.getStatus('p1');
      const now = Date.now();
      const thirtyFiveDaysMs = 35 * 24 * 60 * 60 * 1000;
      // earliestRestorableDateTime should be close to enabledAt (since just enabled)
      // and not older than now - 35 days
      expect(status.earliestRestorableDateTime!).toBeGreaterThanOrEqual(
        now - thirtyFiveDaysMs,
      );
    });

    it('respects custom retention days', () => {
      const mgr = new ContinuousBackupsManager({ retentionDays: 7 });
      mgr.setEnabled('p1', true);
      const status = mgr.getStatus('p1');
      const now = Date.now();
      const sevenDaysMs = 7 * 24 * 60 * 60 * 1000;
      expect(status.earliestRestorableDateTime!).toBeGreaterThanOrEqual(
        now - sevenDaysMs,
      );
    });
  });

  describe('multiple partitions', () => {
    it('tracks state independently per partition', () => {
      const mgr = new ContinuousBackupsManager();
      mgr.setEnabled('p1', true);
      mgr.setEnabled('p2', false);
      expect(mgr.isEnabled('p1')).toBe(true);
      expect(mgr.isEnabled('p2')).toBe(false);
    });

    it('handles many partitions', () => {
      const mgr = new ContinuousBackupsManager();
      for (let i = 0; i < 100; i++) {
        mgr.setEnabled(`partition-${i}`, i % 2 === 0);
      }
      expect(mgr.isEnabled('partition-0')).toBe(true);
      expect(mgr.isEnabled('partition-1')).toBe(false);
      expect(mgr.isEnabled('partition-98')).toBe(true);
      expect(mgr.isEnabled('partition-99')).toBe(false);
    });
  });
});

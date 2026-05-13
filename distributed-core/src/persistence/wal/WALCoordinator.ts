import crypto from 'crypto';
import { WALEntry, EntityUpdate, WALCoordinator } from './types';
import { LIBRARY_WIRE_VERSION } from '../../common/wireFormat';

export class WALCoordinatorImpl implements WALCoordinator {
  private currentLSN = 0;

  constructor(initialLSN = 0) {
    this.currentLSN = initialLSN;
  }

  getCurrentLSN(): number {
    return this.currentLSN;
  }

  getNextLSN(): number {
    return ++this.currentLSN;
  }

  calculateChecksum(data: unknown): string {
    const serialized = JSON.stringify(data);
    return crypto.createHash('sha256').update(serialized).digest('hex');
  }

  validateEntry(entry: WALEntry): boolean {
    try {
      const expectedChecksum = this.calculateChecksum(entry.data);
      return entry.checksum === expectedChecksum;
       
    } catch (_error: unknown) {
      return false;
    }
  }

  createEntry(update: EntityUpdate): WALEntry {
    // Stamp v on the EntityUpdate envelope if the caller did not already.
    const stampedUpdate: EntityUpdate =
      update.v === undefined ? { ...update, v: LIBRARY_WIRE_VERSION } : update;
    const entry: WALEntry = {
      logSequenceNumber: this.getNextLSN(),
      timestamp: Date.now(),
      checksum: this.calculateChecksum(stampedUpdate),
      data: stampedUpdate,
      v: LIBRARY_WIRE_VERSION,
    };

    return entry;
  }

  resetLSN(lsn: number): void {
    this.currentLSN = lsn;
  }
}

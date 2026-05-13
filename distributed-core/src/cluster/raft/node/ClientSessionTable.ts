import type { ClientSession } from '../types';

/**
 * Simple deduplication table for client requests.
 *
 * Each client session tracks the highest sequence number that has been
 * processed and caches the response. When a request arrives with a
 * sequenceNumber that has already been seen, the cached response is
 * returned immediately — providing at-most-once semantics on the
 * state machine even in the face of retries and leader failover.
 */
export class ClientSessionTable {
  private sessions: Map<string, ClientSession> = new Map();

  /**
   * Check whether this request is a duplicate.
   *
   * Returns `{ duplicate: true, cachedResponse }` if the sequenceNumber
   * is less than or equal to the session's last recorded sequence number.
   * Returns `{ duplicate: false }` for new sessions or higher sequence numbers.
   */
  isDuplicate(
    sessionId: string,
    sequenceNumber: number,
  ): { duplicate: boolean; cachedResponse?: unknown } {
    const session = this.sessions.get(sessionId);
    if (!session) return { duplicate: false };
    if (sequenceNumber <= session.lastSequenceNumber) {
      return { duplicate: true, cachedResponse: session.lastResponse };
    }
    return { duplicate: false };
  }

  /**
   * Record a completed request so future duplicates can be detected.
   */
  record(sessionId: string, sequenceNumber: number, response: unknown): void {
    this.sessions.set(sessionId, {
      sessionId,
      lastSequenceNumber: sequenceNumber,
      lastResponse: response,
    });
  }

  /**
   * Export all sessions as a plain object (for snapshot serialisation).
   */
  exportSessions(): Record<string, ClientSession> {
    return Object.fromEntries(this.sessions);
  }

  /**
   * Import sessions from a snapshot, replacing the current table.
   */
  importSessions(sessions: Record<string, ClientSession>): void {
    this.sessions.clear();
    for (const [id, session] of Object.entries(sessions)) {
      this.sessions.set(id, session);
    }
  }

  /**
   * Number of tracked sessions.
   */
  get size(): number {
    return this.sessions.size;
  }

  /**
   * Clear all sessions.
   */
  clear(): void {
    this.sessions.clear();
  }
}

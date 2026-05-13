import {
  RangeHandler,
  ClusterMessage,
  ClusterInfo,
  RangeId
} from '../../src/coordinators/types';

/**
 * Generic test handler that implements RangeHandler for use in tests.
 *
 * Tracks joins, messages, leaves, and topology changes so tests can assert
 * on handler lifecycle without depending on chat-specific logic.
 */
export class TestRangeHandler implements RangeHandler {
  private activeRanges = new Set<RangeId>();
  private messages: ClusterMessage[] = [];
  private rangeData = new Map<RangeId, ClusterMessage[]>();

  async onJoin(rangeId: RangeId, _clusterInfo: ClusterInfo): Promise<void> {
    this.activeRanges.add(rangeId);
    this.rangeData.set(rangeId, []);
  }

  async onMessage(message: ClusterMessage): Promise<void> {
    this.messages.push({ ...message, timestamp: Date.now() });
  }

  async onLeave(rangeId: RangeId): Promise<void> {
    this.activeRanges.delete(rangeId);
    this.rangeData.delete(rangeId);
  }

  async onTopologyChange(_clusterInfo: ClusterInfo): Promise<void> {
    // no-op
  }

  /**
   * Get statistics about this handler's current state.
   */
  getStats() {
    return {
      totalRanges: this.activeRanges.size,
      totalMessages: this.messages.length,
    };
  }
}

import { EventEmitter } from 'events';
import { randomUUID } from 'crypto';
import { Transport } from '../transport/Transport';
import { MembershipTable } from '../cluster/membership/MembershipTable';
import { NodeStatus } from '../types';
import { NodeInfo } from '../types';
import { Message, MessageType, NodeId } from '../types';
import { LifecycleAware } from '../common/LifecycleAware';
import { MetricsRegistry } from './metrics/MetricsRegistry';
import { ZoneTopology } from '../cluster/topology/ZoneTopology';
import { KeyedTimer } from '../common/KeyedTimer';

export interface FailureDetectorConfig {
  heartbeatInterval: number;    // How often to send heartbeats (ms)
  failureTimeout: number;       // When to mark node as SUSPECT (ms)
  deadTimeout: number;          // When to mark node as DEAD (ms)
  pingTimeout: number;          // How long to wait for ping response (ms)
  maxMissedHeartbeats: number;  // Number of missed heartbeats before SUSPECT
  maxMissedPings: number;       // Number of missed pings before DEAD
  enableActiveProbing: boolean; // Whether to send active ping probes
  enableLogging: boolean;
  /**
   * Zone-aware circuit breaker (multi-AZ only). When at least
   * `zoneFailureTrigger` peers in the same zone go SUSPECT within
   * `zoneFailureWindowMs`, suppress further SUSPECT->DEAD transitions for
   * that zone for `zoneFailureGraceMs`. Prevents spurious member-left events
   * during transient AZ blips.
   *
   * Defaults (when ZoneTopology is wired): trigger=2,
   * window=2*heartbeatInterval, grace=3*failureTimeout. All values are
   * ignored when no ZoneTopology is provided OR when ZoneTopology is in
   * single-AZ mode.
   */
  zoneFailureTrigger: number;
  zoneFailureWindowMs: number;
  zoneFailureGraceMs: number;
}

export interface HeartbeatData {
  type: 'HEARTBEAT' | 'PING' | 'PONG';
  targetNodeId?: string;
  sequenceNumber: number;
  payload?: unknown;
}

export interface NodeHealthStatus {
  nodeId: string;
  status: NodeStatus;
  lastHeartbeat: number;
  lastPing: number;
  lastPong: number;
  missedHeartbeats: number;
  missedPings: number;
  roundTripTime?: number;
  isResponsive: boolean;
}

export class FailureDetector extends EventEmitter implements LifecycleAware {
  private heartbeatTimers = new KeyedTimer<string>();
  private pingTimers = new KeyedTimer<string>();
  private lastSeenTimestamps = new Map<string, number>();
  private lastPingTimestamps = new Map<string, number>();
  private lastPongTimestamps = new Map<string, number>();
  private missedHeartbeats = new Map<string, number>();
  private missedPings = new Map<string, number>();
  private pendingPings = new Map<string, { timestamp: number; sequenceNumber: number }>();
  private sequenceNumbers = new Map<string, number>();
  private roundTripTimes = new Map<string, number>();
  
  private monitoringTimer?: NodeJS.Timeout;
  private heartbeatTimer?: NodeJS.Timeout;
  private isRunning = false;
  private localSequenceNumber = 0;

  private config: FailureDetectorConfig = {
    heartbeatInterval: 1000,      // 1 second heartbeats
    failureTimeout: 3000,         // 3 seconds to SUSPECT
    deadTimeout: 6000,            // 6 seconds to DEAD
    pingTimeout: 2000,            // 2 seconds ping timeout
    maxMissedHeartbeats: 3,       // 3 missed heartbeats = SUSPECT
    maxMissedPings: 2,            // 2 missed pings = DEAD
    enableActiveProbing: true,    // Enable ping/pong probes
    enableLogging: false,
    zoneFailureTrigger: 2,
    zoneFailureWindowMs: 2_000,   // overridden in constructor based on heartbeatInterval if not supplied
    zoneFailureGraceMs: 9_000     // overridden in constructor based on failureTimeout if not supplied
  };

  private readonly metrics: MetricsRegistry | null;
  private readonly zoneTopology: ZoneTopology | null;

  /**
   * Sliding window of (peer -> zone, suspectAt) used by the zone grace
   * circuit breaker. Entries outside zoneFailureWindowMs are pruned lazily
   * on read.
   */
  private readonly suspectWindow = new Map<string, { zone: string; at: number }>();

  /**
   * Active grace deadlines per zone. When `now < zoneGraceUntil[zone]`,
   * SUSPECT->DEAD transitions for any peer in that zone are suppressed.
   */
  private readonly zoneGraceUntil = new Map<string, number>();

  // Bound handler references stored once so start() and stop() use the same function identity.
  private readonly _boundHandleMemberJoined: (nodeInfo: NodeInfo) => void;
  private readonly _boundHandleMemberLeft: (nodeId: string) => void;
  private readonly _boundHandleTransportMessage: (message: Message) => void;

  constructor(
    private localNodeId: string,
    private localNode: NodeId,
    private transport: Transport,
    private membership: MembershipTable,
    config: Partial<FailureDetectorConfig> = {},
    metrics?: MetricsRegistry,
    zoneTopology?: ZoneTopology
  ) {
    super();
    // Compute zone-grace defaults relative to the user's timer choices
    // before the user-supplied overrides are layered on top, so callers
    // who tune heartbeatInterval / failureTimeout get sensible defaults.
    const merged: FailureDetectorConfig = { ...this.config, ...config };
    if (config.zoneFailureWindowMs === undefined) {
      merged.zoneFailureWindowMs = Math.max(1, merged.heartbeatInterval * 2);
    }
    if (config.zoneFailureGraceMs === undefined) {
      merged.zoneFailureGraceMs = Math.max(1, merged.failureTimeout * 3);
    }
    this.config = merged;
    this.metrics = metrics ?? null;
    this.zoneTopology = zoneTopology ?? null;

    // Build bound handlers once so start() and stop() share the same references.
    this._boundHandleMemberJoined = (nodeInfo: NodeInfo) => {
      this.startMonitoring(nodeInfo.id);
    };
    this._boundHandleMemberLeft = (nodeId: string) => {
      this.stopMonitoring(nodeId);
    };
    this._boundHandleTransportMessage = (message: Message) => {
      if (this.isHeartbeatMessage(message)) {
        this.handleHeartbeatMessage(message);
      }
    };
  }

  /**
   * Check if message is a heartbeat/ping/pong message
   */
  private isHeartbeatMessage(message: Message): boolean {
    return message.type === MessageType.FAILURE_DETECTION &&
           message.data &&
           typeof message.data.type === 'string' &&
           ['HEARTBEAT', 'PING', 'PONG'].includes(message.data.type) &&
           typeof message.data.sequenceNumber === 'number';
  }

  /**
   * Handle incoming heartbeat/ping/pong messages
   */
  private handleHeartbeatMessage(message: Message): void {
    const data = message.data as HeartbeatData;
    const sourceNodeId = message.sender.id;

    // Ignore messages from ourselves
    if (sourceNodeId === this.localNodeId) {
      return;
    }

    switch (data.type) {
      case 'HEARTBEAT':
        this.handleHeartbeat(sourceNodeId, message.timestamp, data.sequenceNumber);
        break;
      
      case 'PING':
        this.handlePing(sourceNodeId, data.targetNodeId, message.timestamp, data.sequenceNumber);
        break;
      
      case 'PONG':
        this.handlePong(sourceNodeId, message.timestamp, data.sequenceNumber);
        break;
      default: {
        const _exhaustive: never = data.type;
        throw new Error(`unreachable failure detector message type: ${_exhaustive}`);
      }
    }
  }

  /**
   * Handle incoming heartbeat
   */
  private handleHeartbeat(sourceNodeId: string, timestamp: number, sequenceNumber: number): void {
    if (this.config.enableLogging) {
      this.emit('log', { message: `received heartbeat from ${sourceNodeId} (seq: ${sequenceNumber})` });
    }

    this.recordNodeActivity(sourceNodeId);
    this.sequenceNumbers.set(sourceNodeId, sequenceNumber);
  }

  /**
   * Handle incoming ping
   */
  private handlePing(sourceNodeId: string, targetNodeId: string | undefined, timestamp: number, sequenceNumber: number): void {
    // If ping is for us, respond with pong
    if (targetNodeId === this.localNodeId) {
      if (this.config.enableLogging) {
        this.emit('log', { message: `received ping from ${sourceNodeId}, sending pong` });
      }

      const pongMessage: Message = {
        id: `pong-${Date.now()}-${randomUUID()}`,
        type: MessageType.FAILURE_DETECTION,
        data: {
          type: 'PONG',
          sequenceNumber: sequenceNumber
        } as HeartbeatData,
        sender: this.localNode,
        timestamp: Date.now()
      };

      // Find the sender's NodeId 
      const targetNode = this.findNodeById(sourceNodeId);
      if (targetNode) {
        this.transport.send(pongMessage, targetNode);
      }
    }

    // Record activity regardless
    this.recordNodeActivity(sourceNodeId);
  }

  /**
   * Find NodeId by string id
   */
  private findNodeById(nodeId: string): NodeId | null {
    const member = this.membership.getMember(nodeId);
    if (member && member.metadata?.address && member.metadata?.port) {
      return {
        id: nodeId,
        address: member.metadata.address,
        port: member.metadata.port
      };
    }
    return null;
  }

  /**
   * Handle incoming pong
   */
  private handlePong(sourceNodeId: string, timestamp: number, sequenceNumber: number): void {
    const now = Date.now();
    const pending = this.pendingPings.get(sourceNodeId);

    if (pending && pending.sequenceNumber === sequenceNumber) {
      const roundTripTime = now - pending.timestamp;
      this.roundTripTimes.set(sourceNodeId, roundTripTime);
      this.pendingPings.delete(sourceNodeId);

      if (this.config.enableLogging) {
        this.emit('log', { message: `received pong from ${sourceNodeId} (RTT: ${roundTripTime}ms)` });
      }
    }

    this.lastPongTimestamps.set(sourceNodeId, now);
    this.recordNodeActivity(sourceNodeId);
  }

  isStarted(): boolean {
    return this.isRunning;
  }

  /**
   * Start failure detection
   */
  async start(): Promise<void> {
    if (this.isRunning) return;

    this.isRunning = true;

    if (this.config.enableLogging) {
      this.emit('log', { message: `starting failure detection for node ${this.localNodeId}` });
    }

    // Register listeners on upstream emitters using stable bound references so
    // stop() can remove the exact same functions and start()/stop()/start()
    // cycles do not leak duplicates.
    this.membership.on('member-joined', this._boundHandleMemberJoined);
    this.membership.on('member-left', this._boundHandleMemberLeft);
    this.transport.onMessage(this._boundHandleTransportMessage);

    // Start monitoring existing members
    const members = this.membership.getAllMembers();
    for (const member of members) {
      if (member.id !== this.localNodeId) {
        this.startMonitoring(member.id);
      }
    }
    
    // Start periodic heartbeat broadcasts
    this.startHeartbeatBroadcast();

    // Start periodic failure checking
    this.monitoringTimer = setInterval(() => {
      this.checkForFailures();
    }, this.config.heartbeatInterval);
    
    // Prevent timer from keeping process alive
    this.monitoringTimer.unref();
  }

  /**
   * Stop failure detection
   */
  async stop(): Promise<void> {
    if (!this.isRunning) return;

    this.isRunning = false;

    if (this.config.enableLogging) {
      this.emit('log', { message: `stopping failure detection for node ${this.localNodeId}` });
    }

    // Unregister listeners using the same bound references registered in start().
    this.membership.removeListener('member-joined', this._boundHandleMemberJoined);
    this.membership.removeListener('member-left', this._boundHandleMemberLeft);
    this.transport.removeMessageListener(this._boundHandleTransportMessage);

    // Clear all timers
    if (this.monitoringTimer) {
      clearInterval(this.monitoringTimer);
      this.monitoringTimer = undefined;
    }

    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = undefined;
    }

    this.heartbeatTimers.cancelAll();
    this.pingTimers.cancelAll();

    // Clear all state
    this.lastSeenTimestamps.clear();
    this.lastPingTimestamps.clear();
    this.lastPongTimestamps.clear();
    this.missedHeartbeats.clear();
    this.missedPings.clear();
    this.pendingPings.clear();
    this.sequenceNumbers.clear();
    this.roundTripTimes.clear();
  }

  /**
   * Start periodic heartbeat broadcasts
   */
  private startHeartbeatBroadcast(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
    }

    this.heartbeatTimer = setInterval(() => {
      this.broadcastHeartbeat();
    }, this.config.heartbeatInterval);
    
    // Prevent timer from keeping process alive
    this.heartbeatTimer.unref();

    // Send initial heartbeat immediately
    this.broadcastHeartbeat();
  }

  /**
   * Broadcast heartbeat to all known members
   */
  private broadcastHeartbeat(): void {
    if (!this.isRunning) return;

    const heartbeatMessage: Message = {
      id: `heartbeat-${Date.now()}-${randomUUID()}`,
      type: MessageType.FAILURE_DETECTION,
      data: {
        type: 'HEARTBEAT',
        sequenceNumber: ++this.localSequenceNumber
      } as HeartbeatData,
      sender: this.localNode,
      timestamp: Date.now()
    };

    const members = this.membership.getAllMembers();
    for (const member of members) {
      if (member.id !== this.localNodeId) {
        const targetNode = this.findNodeById(member.id);
        if (targetNode) {
          this.transport.send(heartbeatMessage, targetNode);
        }
      }
    }

    if (this.config.enableLogging) {
      this.emit('log', { message: `broadcasted heartbeat (seq: ${this.localSequenceNumber}) to ${members.length - 1} nodes` });
    }
  }

  /**
   * Send active ping probe to a specific node
   */
  private sendPing(nodeId: string): void {
    if (!this.isRunning || nodeId === this.localNodeId) return;

    const sequenceNumber = (this.sequenceNumbers.get(nodeId) || 0) + 1;
    this.sequenceNumbers.set(nodeId, sequenceNumber);

    const pingMessage: Message = {
      id: `ping-${Date.now()}-${randomUUID()}`,
      type: MessageType.FAILURE_DETECTION,
      data: {
        type: 'PING',
        targetNodeId: nodeId,
        sequenceNumber: sequenceNumber
      } as HeartbeatData,
      sender: this.localNode,
      timestamp: Date.now()
    };

    // Track pending ping
    this.pendingPings.set(nodeId, {
      timestamp: Date.now(),
      sequenceNumber: sequenceNumber
    });

    // Set timeout for ping response
    this.pingTimers.schedule(nodeId, this.config.pingTimeout, () => {
      this.handlePingTimeout(nodeId, sequenceNumber);
    });

    const targetNode = this.findNodeById(nodeId);
    if (targetNode) {
      this.transport.send(pingMessage, targetNode);
    }
    
    this.lastPingTimestamps.set(nodeId, Date.now());

    if (this.config.enableLogging) {
      this.emit('log', { message: `sent ping to ${nodeId} (seq: ${sequenceNumber})` });
    }
  }

  /**
   * Handle ping timeout (no response received)
   */
  private handlePingTimeout(nodeId: string, sequenceNumber: number): void {
    const pending = this.pendingPings.get(nodeId);
    
    if (pending && pending.sequenceNumber === sequenceNumber) {
      this.pendingPings.delete(nodeId);
      
      const missedPings = (this.missedPings.get(nodeId) || 0) + 1;
      this.missedPings.set(nodeId, missedPings);

      if (this.config.enableLogging) {
        this.emit('log', { message: `ping timeout for ${nodeId} (missed: ${missedPings}/${this.config.maxMissedPings})` });
      }

      // If too many missed pings, mark as dead
      if (missedPings >= this.config.maxMissedPings) {
        this.markNodeAsDead(nodeId, `Missed ${missedPings} consecutive pings`);
      }
    }

    this.pingTimers.cancel(nodeId);
  }

  /**
   * Record that we've seen a node (e.g., received a message from it)
   */
  recordNodeActivity(nodeId: string): void {
    if (nodeId === this.localNodeId) return;
    
    const now = Date.now();
    const wasAlive = this.isNodeAlive(nodeId);
    
    this.lastSeenTimestamps.set(nodeId, now);
    this.missedHeartbeats.set(nodeId, 0);
    this.missedPings.set(nodeId, 0);

    // If the node was marked as SUSPECT or DEAD, mark it as ALIVE again
    if (!wasAlive) {
      const member = this.membership.getMember(nodeId);
      if (member && (member.status === 'SUSPECT' || member.status === 'DEAD')) {
        this.membership.updateNode({
          id: nodeId,
          status: 'ALIVE',
          lastSeen: now,
          version: member.version + 1,
          metadata: member.metadata
        });
        
        if (this.config.enableLogging) {
          this.emit('log', { message: `node ${nodeId} recovered and marked as ALIVE` });
        }
        
        this.emit('node-recovered', nodeId);
      }
    }

    // Start monitoring if not already
    this.startMonitoring(nodeId);
  }

  /**
   * Check if a node is currently considered alive
   */
  private isNodeAlive(nodeId: string): boolean {
    const member = this.membership.getMember(nodeId);
    return member ? member.status === 'ALIVE' : false;
  }

  /**
   * Manually mark a node as failed (for testing or explicit failures)
   */
  markNodeFailed(nodeId: string, reason = 'Manual failure'): boolean {
    if (nodeId === this.localNodeId) return false;
    
    return this.markNodeAsDead(nodeId, reason);
  }

  /**
   * Mark a node as dead and emit appropriate events
   */
  private markNodeAsDead(nodeId: string, reason: string): boolean {
    // Capture last-seen BEFORE membership/state mutation so the phi observation
    // reflects the moment of transition, not post-cleanup zeroes.
    const lastSeen = this.lastSeenTimestamps.get(nodeId);
    const marked = this.membership.markDead(nodeId);

    if (marked) {
      if (this.config.enableLogging) {
        this.emit('log', { message: `node ${nodeId} marked as DEAD: ${reason}` });
      }

      this.recordMetricsOnTransition('failed', nodeId, lastSeen);

      this.emit('node-failed', nodeId, reason);
      this.stopMonitoring(nodeId);
    }

    return marked;
  }

  /**
   * Compute a phi-like suspicion value for `nodeId` at "now".
   * Returns timeSinceLastSeen / failureTimeout — a normalized score where
   * 1.0 means we just crossed the SUSPECT threshold and >2.0 means we've
   * crossed the DEAD threshold (with default config). 0 if last-seen is
   * missing.
   */
  private computePhi(lastSeen: number | undefined, now = Date.now()): number {
    if (lastSeen === undefined || this.config.failureTimeout <= 0) return 0;
    const elapsed = Math.max(0, now - lastSeen);
    return elapsed / this.config.failureTimeout;
  }

  /**
   * Record metrics for a SUSPECT or DEAD transition. No-op when metrics are
   * not configured.
   */
  private recordMetricsOnTransition(
    kind: 'suspected' | 'failed',
    nodeId: string,
    lastSeen: number | undefined
  ): void {
    if (!this.metrics) return;
    const phi = this.computePhi(lastSeen);
    if (kind === 'suspected') {
      this.metrics.counter('failure_detector.node_suspected.total', { node: nodeId }).inc();
    } else {
      this.metrics.counter('failure_detector.node_failed.total', { node: nodeId }).inc();
    }
    this.metrics.histogram('failure_detector.phi.value').observe(phi);
  }

  /**
   * Start monitoring a specific node
   */
  private startMonitoring(nodeId: string): void {
    if (nodeId === this.localNodeId) return;
    
    this.lastSeenTimestamps.set(nodeId, Date.now());
    this.missedHeartbeats.set(nodeId, 0);
    this.missedPings.set(nodeId, 0);
    
    if (this.config.enableLogging) {
      this.emit('log', { message: `started monitoring node ${nodeId}` });
    }
  }

  /**
   * Stop monitoring a specific node
   */
  private stopMonitoring(nodeId: string): void {
    // Clear timers
    this.heartbeatTimers.cancel(nodeId);
    this.pingTimers.cancel(nodeId);
    
    // Clear state
    this.lastSeenTimestamps.delete(nodeId);
    this.lastPingTimestamps.delete(nodeId);
    this.lastPongTimestamps.delete(nodeId);
    this.missedHeartbeats.delete(nodeId);
    this.missedPings.delete(nodeId);
    this.pendingPings.delete(nodeId);
    this.sequenceNumbers.delete(nodeId);
    this.roundTripTimes.delete(nodeId);
    
    if (this.config.enableLogging) {
      this.emit('log', { message: `stopped monitoring node ${nodeId}` });
    }
  }

  /**
   * Check all monitored nodes for failures
   */
  private checkForFailures(): void {
    const now = Date.now();
    
    for (const [nodeId, lastSeen] of this.lastSeenTimestamps) {
      const timeSinceLastSeen = now - lastSeen;
      const member = this.membership.getMember(nodeId);
      
      if (!member) continue;

      const missedHeartbeats = this.missedHeartbeats.get(nodeId) || 0;
      
      // Check if we should send an active ping probe
      if (this.config.enableActiveProbing && 
          member.status === 'ALIVE' && 
          timeSinceLastSeen > this.config.heartbeatInterval * 2 &&
          !this.pendingPings.has(nodeId)) {
        this.sendPing(nodeId);
      }
      
      // If node hasn't been seen for deadTimeout, mark as DEAD —
      // unless its zone is currently in a grace window (multi-AZ).
      if (timeSinceLastSeen > this.config.deadTimeout && member.status !== 'DEAD') {
        if (!this.isZoneInGrace(nodeId, now)) {
          this.markNodeAsDead(nodeId, `Not seen for ${timeSinceLastSeen}ms`);
        }
      }
      // If node hasn't been seen for failureTimeout, mark as SUSPECT
      else if (timeSinceLastSeen > this.config.failureTimeout && member.status === 'ALIVE') {
        this.membership.markSuspect(nodeId, this.config.deadTimeout - this.config.failureTimeout);

        // Increment missed heartbeats
        this.missedHeartbeats.set(nodeId, missedHeartbeats + 1);

        if (this.config.enableLogging) {
          this.emit('log', { message: `node ${nodeId} marked as SUSPECT (not seen for ${timeSinceLastSeen}ms, missed: ${missedHeartbeats + 1})` });
        }

        this.recordMetricsOnTransition('suspected', nodeId, lastSeen);
        this.recordZoneSuspect(nodeId, now);

        this.emit('node-suspected', nodeId);

        // Send immediate ping probe if active probing is enabled
        if (this.config.enableActiveProbing && !this.pendingPings.has(nodeId)) {
          this.sendPing(nodeId);
        }
      }
    }
  }

  /**
   * Record that `nodeId` transitioned to SUSPECT. If `zoneFailureTrigger`
   * peers in the same zone went SUSPECT within `zoneFailureWindowMs`,
   * arm a grace window for that zone — subsequent SUSPECT->DEAD
   * transitions are suppressed for `zoneFailureGraceMs`.
   *
   * No-op when ZoneTopology is not wired or when in single-AZ mode.
   */
  private recordZoneSuspect(nodeId: string, now: number): void {
    if (!this.zoneTopology || !this.zoneTopology.isMultiAz()) return;
    const zone = this.zoneTopology.getZoneFor(nodeId);
    if (zone === null) return;

    this.suspectWindow.set(nodeId, { zone, at: now });

    // Count recent suspects per zone (and prune stale entries).
    const cutoff = now - this.config.zoneFailureWindowMs;
    let recentInZone = 0;
    for (const [peerId, entry] of this.suspectWindow) {
      if (entry.at < cutoff) {
        this.suspectWindow.delete(peerId);
        continue;
      }
      if (entry.zone === zone) recentInZone++;
    }

    if (recentInZone >= this.config.zoneFailureTrigger) {
      const graceUntil = now + this.config.zoneFailureGraceMs;
      const existing = this.zoneGraceUntil.get(zone) ?? 0;
      // Take the later deadline so successive triggers extend, not shorten.
      this.zoneGraceUntil.set(zone, Math.max(existing, graceUntil));
      if (this.config.enableLogging) {
        this.emit('log', { message: `zone ${zone} entered grace window (${recentInZone} suspects) until ${new Date(graceUntil).toISOString()}` });
      }
    }
  }

  /**
   * True iff `nodeId` is in a zone that's currently in a grace window
   * (i.e., the zone-failure circuit breaker is open). Suppresses
   * SUSPECT->DEAD transitions while the zone's connectivity is presumed
   * to be transiently disrupted.
   */
  private isZoneInGrace(nodeId: string, now: number): boolean {
    if (!this.zoneTopology || !this.zoneTopology.isMultiAz()) return false;
    const zone = this.zoneTopology.getZoneFor(nodeId);
    if (zone === null) return false;
    const graceUntil = this.zoneGraceUntil.get(zone) ?? 0;
    if (now >= graceUntil) {
      // Grace expired — clean up so future entries can re-arm cleanly.
      this.zoneGraceUntil.delete(zone);
      return false;
    }
    return true;
  }

  /**
   * Get health status for a specific node
   */
  getNodeHealthStatus(nodeId: string): NodeHealthStatus | null {
    if (nodeId === this.localNodeId || !this.lastSeenTimestamps.has(nodeId)) {
      return null;
    }

    const member = this.membership.getMember(nodeId);
    const lastHeartbeat = this.lastSeenTimestamps.get(nodeId) || 0;
    const lastPing = this.lastPingTimestamps.get(nodeId) || 0;
    const lastPong = this.lastPongTimestamps.get(nodeId) || 0;
    const missedHeartbeats = this.missedHeartbeats.get(nodeId) || 0;
    const missedPings = this.missedPings.get(nodeId) || 0;
    const roundTripTime = this.roundTripTimes.get(nodeId);

    return {
      nodeId,
      status: member ? member.status as NodeStatus : NodeStatus.DEAD,
      lastHeartbeat,
      lastPing,
      lastPong,
      missedHeartbeats,
      missedPings,
      roundTripTime,
      isResponsive: !this.pendingPings.has(nodeId) && member?.status === 'ALIVE'
    };
  }

  /**
   * Get failure detection status
   */
  getStatus() {
    const monitoredNodes = Array.from(this.lastSeenTimestamps.keys());
    const healthStatuses = monitoredNodes.map(nodeId => this.getNodeHealthStatus(nodeId)).filter(Boolean);

    return {
      isRunning: this.isRunning,
      monitoredNodes,
      healthStatuses,
      pendingPings: Array.from(this.pendingPings.keys()),
      config: this.config,
      localSequenceNumber: this.localSequenceNumber
    };
  }
}

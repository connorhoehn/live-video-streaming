const { makeHttpRequest } = require('../utils/http');
const log = require('../log').child({ subsystem: 'mesh-coordinator' });

class MeshCoordinator {
  constructor(nodeId, coordinatorUrl, signalingUrl) {
    this.nodeId = nodeId;
    this.coordinatorUrl = coordinatorUrl;
    this.signalingUrl = signalingUrl;
    this.registeredNodes = new Map();
    this.heartbeatInterval = null;
    this.statsInterval = null;
  }

  async registerWithCoordinator(nodeInfo) {
    try {
      const response = await makeHttpRequest(`${this.coordinatorUrl}/api/nodes/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: {
          nodeId: this.nodeId,
          host: nodeInfo.host || process.env.POD_IP || 'localhost',
          port: nodeInfo.port,
          capacity: nodeInfo.capacity || 100
        }
      });
      
      const result = JSON.parse(response);
      log.info({ nodeId: result.nodeId }, 'registered with coordinator');
      return result;
    } catch (error) {
      log.error({ err: error.message }, 'failed to register with coordinator');
      throw error;
    }
  }

  async registerWithSignaling(nodeInfo) {
    try {
      // Since we don't have a separate signaling server, we'll register with coordinator instead
      await makeHttpRequest(`${this.coordinatorUrl}/api/nodes/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: {
          nodeId: this.nodeId,
          host: nodeInfo.host || process.env.POD_IP || 'localhost',
          port: nodeInfo.port,
          capabilities: nodeInfo.capabilities
        }
      });
      
      log.info({ nodeId: this.nodeId }, 'registered with signaling server');
    } catch (error) {
      log.error({ err: error.message }, 'failed to register with signaling server');
    }
  }

  startStatsReporting(getStatsCallback) {
    this.statsInterval = setInterval(async () => {
      try {
        const stats = getStatsCallback();
        await this.sendStatsToCoordinator(stats);
      } catch (error) {
        log.error({ err: error.message }, 'failed to send stats to coordinator');
      }
    }, 5000);
  }

  startHeartbeat(getHeartbeatDataCallback) {
    this.heartbeatInterval = setInterval(async () => {
      try {
        const heartbeatData = getHeartbeatDataCallback();
        await this.sendHeartbeatToSignaling(heartbeatData);
      } catch (error) {
        log.error({ err: error.message }, 'heartbeat failed');
      }
    }, 10000);
  }

  async sendStatsToCoordinator(stats) {
    await makeHttpRequest(`${this.coordinatorUrl}/api/nodes/${this.nodeId}/stats`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: stats
    });
  }

  async sendHeartbeatToSignaling(heartbeatData) {
    const response = await makeHttpRequest(`${this.signalingUrl}/api/heartbeat/${this.nodeId}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: heartbeatData
    });
    
    log.info({ rooms: heartbeatData.rooms, participants: heartbeatData.participants }, 'heartbeat sent to signaling server');
  }

  // Stream route management
  async reportStreamRoute(streamRoute) {
    try {
      await makeHttpRequest(`${this.coordinatorUrl}/api/nodes/${this.nodeId}/stats`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: {
          streamRoutes: [streamRoute]
        }
      });
      
      log.info({ streamId: streamRoute.streamId }, 'stream route reported');
    } catch (error) {
      log.error({ err: error.message }, 'failed to report stream route');
    }
  }

  // Pipe connection management
  async reportPipeConnection(pipeInfo) {
    try {
      await makeHttpRequest(`${this.coordinatorUrl}/api/nodes/${this.nodeId}/stats`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: {
          pipeCreated: pipeInfo
        }
      });
      
      log.info({ sourceRouterId: pipeInfo.sourceRouterId, targetRouterId: pipeInfo.targetRouterId }, 'pipe connection reported');
    } catch (error) {
      log.error({ err: error.message }, 'failed to report pipe connection');
    }
  }

  // Router creation reporting
  async reportRouterCreation(routerInfo) {
    try {
      await makeHttpRequest(`${this.coordinatorUrl}/api/nodes/${this.nodeId}/stats`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: {
          routerCreated: routerInfo
        }
      });
      
      log.info({ routerId: routerInfo.routerId }, 'router creation reported');
    } catch (error) {
      log.error({ err: error.message }, 'failed to report router creation');
    }
  }

  // Node discovery
  async discoverNodes() {
    try {
      const response = await makeHttpRequest(`${this.coordinatorUrl}/api/nodes`);
      const nodes = JSON.parse(response);
      for (const node of nodes) {
        if (node.id !== this.nodeId) {
          this.registeredNodes.set(node.id, node);
        }
      }
      log.info({ count: nodes.length }, 'discovered nodes');
      return nodes;
    } catch (error) {
      log.error({ err: error.message }, 'failed to discover nodes');
    }
    return [];
  }

  // Room assignment
  async assignRoom(roomId) {
    try {
      const response = await makeHttpRequest(`${this.coordinatorUrl}/api/rooms/assign`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: { roomId }
      });
      
      const assignment = JSON.parse(response);
      log.info({ roomId, nodeId: assignment.nodeId }, 'room assigned to node');
      return assignment;
    } catch (error) {
      log.error({ err: error.message }, 'failed to assign room');
    }
    return null;
  }

  // Get room node assignment
  async getRoomNode(roomId) {
    try {
      const response = await makeHttpRequest(`${this.coordinatorUrl}/api/rooms/${roomId}/node`);
      const nodeInfo = JSON.parse(response);
      return nodeInfo;
    } catch (error) {
      log.error({ err: error.message }, 'failed to get room node');
    }
    return null;
  }

  async synchronizeMeshData() {
    try {
      // Get mesh data from all nodes
      const nodes = await this.discoverNodes();
      const meshData = new Map();
      
      for (const node of nodes) {
        if (node.id === this.nodeId) continue;
        
        try {
          const response = await makeHttpRequest(`http://${node.host}:${node.port}/api/mesh/data`);
          const nodeData = JSON.parse(response);
          meshData.set(node.id, nodeData);
        } catch (error) {
          log.warn({ nodeId: node.id, err: error.message }, 'failed to sync with node');
        }
      }
      
      log.info({ count: meshData.size }, 'mesh sync: synchronized with nodes');
      return meshData;
    } catch (error) {
      log.error({ err: error.message }, 'failed to synchronize mesh data');
      return new Map();
    }
  }

  async updateStats(stats) {
    try {
      await makeHttpRequest(`${this.coordinatorUrl}/api/nodes/${this.nodeId}/stats`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: {
          ...stats,
          timestamp: new Date().toISOString()
        }
      });
      
      // Stats updated successfully, no need to log every time
      return true;
    } catch (error) {
      log.error({ err: error.message }, 'failed to update stats');
      return false;
    }
  }

  stop() {
    if (this.heartbeatInterval) {
      clearInterval(this.heartbeatInterval);
    }
    if (this.statsInterval) {
      clearInterval(this.statsInterval);
    }
  }
}

module.exports = MeshCoordinator;

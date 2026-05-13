// eslint-disable-next-line @typescript-eslint/no-require-imports -- ws is CommonJS; namespace import required for WebSocket.Server
import WebSocket = require('ws');
import * as http from 'http';
import * as https from 'https';
import { randomUUID } from 'crypto';
import { Transport } from '../Transport';
import { NodeId, Message } from '../../types';
import { CircuitBreaker } from '../CircuitBreaker';
import { RetryManager } from '../RetryManager';
import { GossipMessage } from '../../gossip/transport/GossipMessage';
import { NotStartedError } from '../../common/errors';
import type { TlsConfig } from '../../frontdoor/types';
import { IS_TEST_ENV } from '../../common/logger';

interface WebSocketConnection {
  ws: WebSocket;
  nodeId: NodeId;
  isActive: boolean;
  lastActivity: number;
  isAlive: boolean;
}

interface WebSocketAdapterOptions {
  port?: number;
  host?: string;
  maxConnections?: number;
  pingInterval?: number;
  pongTimeout?: number;
  upgradeTimeout?: number;
  enableCompression?: boolean;
  enableLogging?: boolean;
  /** TLS configuration for wss:// connections. When set, server uses HTTPS and clients use wss://. */
  tlsOptions?: TlsConfig;
}

/**
 * WebSocket transport adapter for real-time bi-directional communication
 * Provides low-latency messaging with automatic reconnection and heartbeat monitoring
 */
export class WebSocketAdapter extends Transport {
  private readonly nodeId: NodeId;
  private readonly options: Required<Omit<WebSocketAdapterOptions, 'tlsOptions'>>;
  private readonly tlsOptions: TlsConfig | undefined;
  private server?: http.Server | https.Server;
  private wss?: WebSocket.Server;
  private connections = new Map<string, WebSocketConnection>();
  private isStarted = false;
  private circuitBreaker: CircuitBreaker;
  private retryManager: RetryManager;
  private heartbeatTimer?: NodeJS.Timeout;

  constructor(nodeId: NodeId, options: WebSocketAdapterOptions = {}) {
    super();
    this.nodeId = nodeId;
    this.tlsOptions = options.tlsOptions;
    this.options = {
      port: options.port !== undefined ? options.port : 8080,
      host: options.host || '0.0.0.0',
      maxConnections: options.maxConnections || 200,
      pingInterval: options.pingInterval || 30000, // 30 seconds
      pongTimeout: options.pongTimeout || 5000, // 5 seconds
      upgradeTimeout: options.upgradeTimeout || 10000, // 10 seconds
      enableCompression: options.enableCompression !== false,
      enableLogging: options.enableLogging ?? !IS_TEST_ENV
    };

    this.circuitBreaker = new CircuitBreaker({
      name: `websocket-adapter-${nodeId.id}`,
      failureThreshold: 5,
      timeout: 30000, // Increased from 15000 to 30000 for test environment
      enableLogging: this.options.enableLogging
    });

    this.retryManager = new RetryManager({
      maxRetries: 5,
      baseDelay: 2000,
      maxDelay: 30000,
      enableLogging: this.options.enableLogging
    });

    this.setupEventHandlers();
  }

  getLocalNodeInfo(): NodeId {
    return this.nodeId;
  }

  async start(): Promise<void> {
    if (this.isStarted) return;

    try {
      await this.circuitBreaker.execute(async () => {
        // Create HTTP/HTTPS server
        if (this.tlsOptions) {
          this.server = https.createServer({
            cert: this.tlsOptions.cert,
            key: this.tlsOptions.key,
            ca: this.tlsOptions.ca,
            requestCert: true,
            rejectUnauthorized: this.tlsOptions.rejectUnauthorized ?? true,
          });
        } else {
          this.server = http.createServer();
        }
        
        // Create WebSocket server
        this.wss = new WebSocket.Server({
          server: this.server,
          clientTracking: true,
          maxPayload: 64 * 1024, // 64KB
          perMessageDeflate: this.options.enableCompression ? {
            zlibDeflateOptions: {
              level: 6,
              chunkSize: 32 * 1024
            }
          } : false
        });

        this.wss.on('connection', (ws, request) => this.handleConnection(ws, request));
        this.wss.on('error', (error) => this.handleServerError(error));
        this.wss.on('close', () => this.emit('server-closed'));

        // Start HTTP server
        await new Promise<void>((resolve, reject) => {
          this.server!.listen(this.options.port, this.options.host, () => {
            // Get actual port when using ephemeral port (0)
            const address = this.server!.address();
            if (address && typeof address === 'object' && address.port) {
              this.options.port = address.port;
            }
            
            if (this.options.enableLogging) {
              this.log(`WebSocket server listening on ${this.options.host}:${this.options.port}`);
            }
            resolve();
          });
          this.server!.on('error', reject);
        });

        this.isStarted = true;
        this.startHeartbeat();
        this.emit('started', { port: this.options.port, host: this.options.host });
      });
    } catch (error: unknown) {
      this.emit('start-error', error);
      throw error;
    }
  }

  async stop(): Promise<void> {
    if (!this.isStarted) return;

    try {
      this.stopHeartbeat();

      // Close all connections
      const closePromises = Array.from(this.connections.values()).map(conn =>
        this.closeConnection(conn)
      );
      await Promise.allSettled(closePromises);

      // Close WebSocket server
      if (this.wss) {
        await new Promise<void>((resolve) => {
          this.wss!.close(() => resolve());
        });
      }

      // Close HTTP server
      if (this.server) {
        await new Promise<void>((resolve) => {
          this.server!.close(() => resolve());
        });
      }

      this.circuitBreaker.destroy();
      this.retryManager.destroy();

      this.isStarted = false;
      this.emit('stopped');
    } catch (error: unknown) {
      this.emit('stop-error', error);
      throw error;
    }
  }

  async send(message: Message | GossipMessage, target?: NodeId): Promise<void> {
    if (!this.isStarted) {
      throw new NotStartedError('WebSocket adapter');
    }

    // Bug 2 fix: don't blindly cast every Message to GossipMessage.
    // GossipMessage instances carry a `header` and `isBroadcast()` method;
    // plain Message-shaped payloads (PING/PONG/JOIN/etc.) do not. Branch on
    // the actual runtime shape so non-gossip messages still get delivered.
    if (this.isGossipMessage(message)) {
      if (message.isBroadcast()) {
        await this.broadcast(message);
      } else if (message.header.recipient) {
        await this.sendToNode(message.header.recipient, message);
      } else {
        throw new Error('Message must have recipient or be broadcast');
      }
      return;
    }

    // Plain Message envelope (PING/PONG/JOIN/etc.) — match the InMemoryAdapter
    // contract: send a JSON-serialized Message to the explicit target.
    if (!target) {
      throw new Error(`Message of type '${message.type}' requires a target NodeId`);
    }
    // Stamp wire-format version on the outbound envelope (RFC §6.3).
    const stamped = WebSocketAdapter.stampWireVersion(message);
    await this.sendPlainMessage(target, stamped);
  }

  private isGossipMessage(message: Message | GossipMessage): message is GossipMessage {
    return (
      typeof (message as GossipMessage).isBroadcast === 'function' &&
      (message as GossipMessage).header !== undefined &&
      typeof (message as GossipMessage).header?.id === 'string'
    );
  }

  private async sendPlainMessage(target: NodeId, message: Message): Promise<void> {
    const connection = this.connections.get(target.id);
    if (!connection || !connection.isActive) {
      throw new Error(`No active connection to node ${target.id}`);
    }
    if (connection.ws.readyState !== WebSocket.OPEN) {
      throw new Error('WebSocket connection is not open');
    }

    const serialized = Buffer.from(JSON.stringify(message), 'utf8');
    return new Promise<void>((resolve, reject) => {
      connection.ws.send(serialized, (error) => {
        if (error) {
          this.handleConnectionError(connection, error);
          reject(error);
        } else {
          connection.lastActivity = Date.now();
          this.emit('message-sent', {
            nodeId: connection.nodeId,
            messageId: message.id,
            messageType: message.type
          });
          resolve();
        }
      });
    });
  }

  async connect(nodeId: NodeId): Promise<void> {
    const operationId = `connect-${nodeId.id}`;
    
    await this.retryManager.execute(async () => {
      await this.createOutgoingConnection(nodeId);
    }, operationId);
  }

  private async sendToNode(nodeId: NodeId, message: GossipMessage): Promise<void> {
    const connection = this.connections.get(nodeId.id);
    if (!connection || !connection.isActive) {
      throw new Error(`No active connection to node ${nodeId.id}`);
    }

    await this.sendMessage(connection, message);
  }

  private async broadcast(message: GossipMessage): Promise<void> {
    const activeConnections = Array.from(this.connections.values())
      .filter(conn => conn.isActive);

    if (activeConnections.length === 0) {
      this.emit('broadcast-no-connections', message);
      return;
    }

    const sendPromises = activeConnections.map(async (connection) => {
      try {
        await this.sendMessage(connection, message);
      } catch (error: unknown) {
        this.emit('broadcast-error', { connection: connection.nodeId, error });
      }
    });

    await Promise.allSettled(sendPromises);
    this.emit('broadcast-sent', { 
      message: message.header.id, 
      connections: activeConnections.length 
    });
  }

  private async sendMessage(connection: WebSocketConnection, message: GossipMessage): Promise<void> {
    if (connection.ws.readyState !== WebSocket.OPEN) {
      throw new Error('WebSocket connection is not open');
    }

    const serialized = message.serialize();
    
    return new Promise<void>((resolve, reject) => {
      connection.ws.send(serialized, (error) => {
        if (error) {
          this.handleConnectionError(connection, error);
          reject(error);
        } else {
          connection.lastActivity = Date.now();
          this.emit('message-sent', { 
            nodeId: connection.nodeId, 
            messageId: message.header.id 
          });
          resolve();
        }
      });
    });
  }

  private async createOutgoingConnection(nodeId: NodeId): Promise<WebSocketConnection> {
    const protocol = this.tlsOptions ? 'wss' : 'ws';
    const url = `${protocol}://${nodeId.address}:${nodeId.port}`;
    const wsOptions: WebSocket.ClientOptions = {
      handshakeTimeout: this.options.upgradeTimeout,
      perMessageDeflate: this.options.enableCompression,
    };
    if (this.tlsOptions) {
      wsOptions.cert = this.tlsOptions.cert;
      wsOptions.key = this.tlsOptions.key;
      wsOptions.ca = this.tlsOptions.ca;
      wsOptions.rejectUnauthorized = this.tlsOptions.rejectUnauthorized ?? true;
    }
    const ws = new WebSocket(url, wsOptions);

    const connection: WebSocketConnection = {
      ws,
      nodeId,
      isActive: false,
      lastActivity: Date.now(),
      isAlive: true
    };

    return new Promise<WebSocketConnection>((resolve, reject) => {
      const timeout = setTimeout(() => {
        ws.terminate();
        reject(new Error(`Connection timeout to ${url}`));
      }, this.options.upgradeTimeout);
      timeout.unref(); // Prevent Jest hanging

      ws.on('open', () => {
        clearTimeout(timeout);
        connection.isActive = true;
        this.connections.set(nodeId.id, connection);
        this.setupConnectionHandlers(connection);
        this.emit('connection-established', nodeId);
        resolve(connection);
      });

      ws.on('error', (error) => {
        clearTimeout(timeout);
        reject(error);
      });
    });
  }

  private handleConnection(ws: WebSocket, request: http.IncomingMessage): void {
    if (this.connections.size >= this.options.maxConnections) {
      if (this.options.enableLogging) {
        this.log(`Max connections reached, rejecting connection from ${request.socket.remoteAddress}`);
      }
      ws.close(1013, 'Server overloaded');
      return;
    }

    // Create temporary connection until we get node identification
    const tempId = `temp-${Date.now()}-${randomUUID()}`;
    const connection: WebSocketConnection = {
      ws,
      nodeId: { 
        id: tempId, 
        address: request.socket.remoteAddress || 'unknown', 
        port: request.socket.remotePort || 0 
      },
      isActive: true,
      lastActivity: Date.now(),
      isAlive: true
    };

    this.connections.set(tempId, connection);
    this.setupConnectionHandlers(connection);
    this.emit('connection-received', connection.nodeId);
  }

  private setupConnectionHandlers(connection: WebSocketConnection): void {
    connection.ws.on('message', (data) => this.handleMessage(connection, data));
    connection.ws.on('error', (error) => this.handleConnectionError(connection, error));
    connection.ws.on('close', (code, reason) => this.handleConnectionClose(connection, code, reason));
    connection.ws.on('pong', () => this.handlePong(connection));
  }

  private handleMessage(connection: WebSocketConnection, data: WebSocket.Data): void {
    connection.lastActivity = Date.now();

    try {
      const buffer = data instanceof Buffer ? data : Buffer.from(data.toString());
      const json = JSON.parse(buffer.toString('utf8'));

      // Bug 2 fix: distinguish GossipMessage (has `header`) from plain Message
      // envelopes (PING/PONG/etc., flat shape with `type` + `data` + `sender`).
      if (json && json.header && typeof json.header.id === 'string') {
        const message = GossipMessage.fromJSON(json);
        this.emit('message-received', message, connection.nodeId);
      } else {
        // Plain Message — emit on both 'message' (for onMessage callbacks)
        // and 'message-received' for parity with the gossip path.
        // Framing-layer wire-format-version gate (RFC §7).
        const message = json as Message;
        if (!WebSocketAdapter.acceptWireVersion(message)) {
          this.emit('message-rejected', { reason: 'wire-format-version', connection: connection.nodeId });
          return;
        }

        // Node ID discovery: if this is the first message from a connection
        // established via a seed node address, the connection.nodeId.id will be
        // a synthetic "seed-<address>-<port>" ID. The message.sender.id contains
        // the real node ID. Update the connection and re-key the connections map.
        if (message.sender && message.sender.id !== connection.nodeId.id) {
          const oldId = connection.nodeId.id;
          const realId = message.sender.id;

          // Update the connection's node ID to the real one
          connection.nodeId.id = realId;

          // Re-key in the connections map: delete old synthetic ID, add real ID
          this.connections.delete(oldId);
          this.connections.set(realId, connection);

          this.emit('node-id-discovered', { oldId, realId, connection: connection.nodeId });
        }

        this.emit('message', message);
        this.emit('message-received', message, connection.nodeId);
      }
    } catch (error: unknown) {
      this.emit('message-parse-error', { error, connection: connection.nodeId });
    }
  }

  private handleConnectionError(connection: WebSocketConnection, error: Error): void {
    connection.isActive = false;
    this.emit('connection-error', { nodeId: connection.nodeId, error });
    this.closeConnection(connection);
  }

  private handleConnectionClose(connection: WebSocketConnection, code: number, reason: Buffer): void {
    connection.isActive = false;
    this.connections.delete(connection.nodeId.id);
    this.emit('connection-closed', { 
      nodeId: connection.nodeId, 
      code, 
      reason: reason.toString() 
    });
  }

  private handlePong(connection: WebSocketConnection): void {
    connection.isAlive = true;
    connection.lastActivity = Date.now();
  }

  private handleServerError(error: Error): void {
    this.emit('server-error', error);
    if (this.options.enableLogging) {
      this.log(`WebSocket server error: ${error.message}`);
    }
  }

  private async closeConnection(connection: WebSocketConnection): Promise<void> {
    if (connection.ws.readyState === WebSocket.OPEN) {
      connection.ws.close(1000, 'Normal closure');
    } else if (connection.ws.readyState === WebSocket.CONNECTING) {
      connection.ws.terminate();
    }
    this.connections.delete(connection.nodeId.id);
  }

  private setupEventHandlers(): void {
    this.circuitBreaker.on('state-change', (data) => {
      this.emit('circuit-breaker-state-change', data);
    });
  }

  private startHeartbeat(): void {
    this.heartbeatTimer = setInterval(() => {
      const _now = Date.now();

      this.connections.forEach((connection) => {
        if (!connection.isActive) return;
        
        // Check if connection is stale
        if (!connection.isAlive) {
          if (this.options.enableLogging) {
            this.log(`Terminating stale connection to ${connection.nodeId.id}`);
          }
          connection.ws.terminate();
          return;
        }
        
        // Send ping
        connection.isAlive = false;
        try {
          connection.ws.ping();
        } catch (error: unknown) {
          this.handleConnectionError(connection, error as Error);
        }
      });
    }, this.options.pingInterval);
    this.heartbeatTimer?.unref();
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = undefined;
    }
  }

  supportsPeerBackpressure(): boolean {
    return true;
  }

  getOutboundBufferSize(target: NodeId): number | undefined {
    const connection = this.connections.get(target.id);
    if (!connection || !connection.isActive) return undefined;
    return connection.ws.bufferedAmount;
  }

  getStats(): {
    isStarted: boolean;
    activeConnections: number;
    totalConnections: number;
    port: number;
    host: string;
  } {
    return {
      isStarted: this.isStarted,
      activeConnections: Array.from(this.connections.values()).filter(c => c.isActive).length,
      totalConnections: this.connections.size,
      port: this.options.port,
      host: this.options.host
    };
  }

  /**
   * Register a callback to handle incoming messages
   */
  onMessage(callback: (message: Message) => void): void {
    this.on('message', callback);
  }

  /**
   * Remove a message listener
   */
  removeMessageListener(callback: (message: Message) => void): void {
    this.off('message', callback);
  }

  /**
   * Get currently connected nodes
   */
  getConnectedNodes(): NodeId[] {
    return Array.from(this.connections.values())
      .filter(conn => conn.isActive)
      .map(conn => conn.nodeId);
  }

  private log(message: string): void {
    if (this.options.enableLogging) {
      this.emit('log', { component: `WebSocketAdapter:${this.nodeId.id}`, message });
    }
  }
}

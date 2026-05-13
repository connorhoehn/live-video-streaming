export interface SessionMetadata {
  connectedAt?: number;
  lastActivity?: number;
  authStatus?: string;
  userId?: string;
  roomId?: string;
  duration?: number;
  roles?: string[];
  [key: string]: unknown;
}

export interface ConnectionTags {
  [key: string]: string | string[];
}

export interface ConnectionConfig {
  heartbeatInterval?: number;
  timeoutMs?: number;
  maxMessageSize?: number;
}

export interface MessageRouterFunction {
  (message: unknown, connectionId: string): void;
}

export interface SendFunction {
  (data: string | Buffer): void;
}

export type ConnectionStatus = 'active' | 'idle' | 'closed' | 'error';

export interface ConnectionStats {
  messagesSent: number;
  messagesReceived: number;
  bytesTransferred: number;
  lastActivity: number;
  errors: number;
}

import {
  CoreError,
  NotStartedError,
  AlreadyStartedError,
  ConflictError,
  TimeoutError,
  InvalidTransferTargetError,
  NotOwnedError,
  SessionNotLocalError,
  WalNotConfiguredError,
  RemoteOwnerError,
  LocalResourceError,
  UnroutableResourceError,
  StaleLeaderError,
  EntityNotFoundError,
  EntityAlreadyExistsError,
  NotOwnedByNodeError,
  InvalidKeyError,
  MalformedEncryptedPayloadError,
  UnauthorizedApprovalError,
  WireFormatVersionError,
  MetricConflictError,
  PeerNotFoundError,
  PeerNotAliveError,
  PeerSendTimeoutError,
  PeerRequestTimeoutError,
  PeerBackpressureError,
  PeerHandlerError,
  PeerDisconnectedError,
} from '../../../src/common/errors';

describe('CoreError', () => {
  it('sets name, code, and message', () => {
    const err = new CoreError('test-code', 'test message');
    expect(err.name).toBe('CoreError');
    expect(err.code).toBe('test-code');
    expect(err.message).toBe('test message');
    expect(err instanceof Error).toBe(true);
    expect(err instanceof CoreError).toBe(true);
  });
});

describe('NotStartedError', () => {
  it('has code not-started and correct message', () => {
    const err = new NotStartedError('ResourceRouter');
    expect(err instanceof CoreError).toBe(true);
    expect(err instanceof NotStartedError).toBe(true);
    expect(err.code).toBe('not-started');
    expect(err.name).toBe('NotStartedError');
    expect(err.message).toContain('ResourceRouter');
    expect(err.message).toContain('start()');
  });
});

describe('AlreadyStartedError', () => {
  it('has code already-started and correct message', () => {
    const err = new AlreadyStartedError('EventBus');
    expect(err instanceof CoreError).toBe(true);
    expect(err instanceof AlreadyStartedError).toBe(true);
    expect(err.code).toBe('already-started');
    expect(err.name).toBe('AlreadyStartedError');
    expect(err.message).toContain('EventBus');
  });
});

describe('ConflictError', () => {
  it('has code conflict and basic message', () => {
    const err = new ConflictError('my-resource');
    expect(err instanceof CoreError).toBe(true);
    expect(err.code).toBe('conflict');
    expect(err.name).toBe('ConflictError');
    expect(err.message).toContain('my-resource');
  });

  it('includes detail when provided', () => {
    const err = new ConflictError('my-resource', 'already owned');
    expect(err.message).toContain('my-resource');
    expect(err.message).toContain('already owned');
  });
});

describe('TimeoutError (from common/errors)', () => {
  it('has code timeout and correct message', () => {
    const err = new TimeoutError('acquireLock', 5000);
    expect(err instanceof CoreError).toBe(true);
    expect(err instanceof TimeoutError).toBe(true);
    expect(err.code).toBe('timeout');
    expect(err.name).toBe('TimeoutError');
    expect(err.message).toContain('acquireLock');
    expect(err.message).toContain('5000');
  });
});

// ---------------------------------------------------------------------------
// New subclasses — sanity suite
// ---------------------------------------------------------------------------

describe('InvalidTransferTargetError', () => {
  it('is a CoreError with stable code and message containing targetNodeId', () => {
    const err = new InvalidTransferTargetError('node-dead');
    expect(err instanceof CoreError).toBe(true);
    expect(err instanceof Error).toBe(true);
    expect(err.code).toBe('invalid-transfer-target');
    expect(err.code).toBeTruthy();
    expect(err.name).toBe('InvalidTransferTargetError');
    expect(err.targetNodeId).toBe('node-dead');
    expect(err.message).toContain('node-dead');
    expect(err.message).toContain('alive membership');
  });
});

describe('NotOwnedError', () => {
  it('is a CoreError with stable code and message containing lockId', () => {
    const err = new NotOwnedError('my-lock');
    expect(err instanceof CoreError).toBe(true);
    expect(err instanceof Error).toBe(true);
    expect(err.code).toBe('not-owned');
    expect(err.code).toBeTruthy();
    expect(err.name).toBe('NotOwnedError');
    expect(err.lockId).toBe('my-lock');
    expect(err.message).toContain('my-lock');
  });
});

describe('SessionNotLocalError', () => {
  it('is a CoreError with stable code and message containing sessionId', () => {
    const err = new SessionNotLocalError('sess-123');
    expect(err instanceof CoreError).toBe(true);
    expect(err instanceof Error).toBe(true);
    expect(err.code).toBe('session-not-local');
    expect(err.code).toBeTruthy();
    expect(err.name).toBe('SessionNotLocalError');
    expect(err.sessionId).toBe('sess-123');
    expect(err.message).toContain('sess-123');
  });
});

describe('WalNotConfiguredError', () => {
  it('is a CoreError with stable code and message containing operation', () => {
    const err = new WalNotConfiguredError('replay events');
    expect(err instanceof CoreError).toBe(true);
    expect(err instanceof Error).toBe(true);
    expect(err.code).toBe('wal-not-configured');
    expect(err.code).toBeTruthy();
    expect(err.name).toBe('WalNotConfiguredError');
    expect(err.message).toContain('replay events');
    expect(err.message).toContain('WAL not configured');
  });
});

describe('RemoteOwnerError', () => {
  it('is a CoreError with stable code and message containing connectionId and remoteNodeId', () => {
    const err = new RemoteOwnerError('conn-abc', 'node-remote');
    expect(err instanceof CoreError).toBe(true);
    expect(err instanceof Error).toBe(true);
    expect(err.code).toBe('remote-owner');
    expect(err.code).toBeTruthy();
    expect(err.name).toBe('RemoteOwnerError');
    expect(err.connectionId).toBe('conn-abc');
    expect(err.remoteNodeId).toBe('node-remote');
    expect(err.message).toContain('conn-abc');
    expect(err.message).toContain('node-remote');
  });
});

describe('LocalResourceError', () => {
  it('is a CoreError with stable code and message containing resourceId', () => {
    const err = new LocalResourceError('res-1');
    expect(err instanceof CoreError).toBe(true);
    expect(err instanceof Error).toBe(true);
    expect(err.code).toBe('local-resource');
    expect(err.code).toBeTruthy();
    expect(err.name).toBe('LocalResourceError');
    expect(err.resourceId).toBe('res-1');
    expect(err.message).toContain('res-1');
    expect(err.message).toContain('local node');
  });
});

describe('UnroutableResourceError', () => {
  it('is a CoreError with stable code and message containing resourceId', () => {
    const err = new UnroutableResourceError('res-2');
    expect(err instanceof CoreError).toBe(true);
    expect(err instanceof Error).toBe(true);
    expect(err.code).toBe('unroutable-resource');
    expect(err.code).toBeTruthy();
    expect(err.name).toBe('UnroutableResourceError');
    expect(err.resourceId).toBe('res-2');
    expect(err.message).toContain('res-2');
  });
});

describe('StaleLeaderError', () => {
  it('has code stale-leader with non-null observedEpoch', () => {
    const err = new StaleLeaderError('group-a', 5n, 7n);
    expect(err instanceof CoreError).toBe(true);
    expect(err.code).toBe('stale-leader');
    expect(err.name).toBe('StaleLeaderError');
    expect(err.groupId).toBe('group-a');
    expect(err.heldEpoch).toBe(5n);
    expect(err.observedEpoch).toBe(7n);
    expect(err.message).toContain('group-a');
    expect(err.message).toContain('5');
    expect(err.message).toContain('7');
  });

  it('handles null observedEpoch (lock no longer held)', () => {
    const err = new StaleLeaderError('group-b', 3n, null);
    expect(err.code).toBe('stale-leader');
    expect(err.heldEpoch).toBe(3n);
    expect(err.observedEpoch).toBe(null);
    expect(err.message).toContain('no longer held');
  });
});

describe('EntityNotFoundError', () => {
  it('has code entity-not-found and message containing entityId', () => {
    const err = new EntityNotFoundError('entity-123');
    expect(err instanceof CoreError).toBe(true);
    expect(err.code).toBe('entity-not-found');
    expect(err.name).toBe('EntityNotFoundError');
    expect(err.entityId).toBe('entity-123');
    expect(err.message).toContain('entity-123');
    expect(err.message).toContain('not found');
  });
});

describe('EntityAlreadyExistsError', () => {
  it('has code entity-already-exists without ownerNodeId', () => {
    const err = new EntityAlreadyExistsError('entity-456');
    expect(err instanceof CoreError).toBe(true);
    expect(err.code).toBe('entity-already-exists');
    expect(err.name).toBe('EntityAlreadyExistsError');
    expect(err.entityId).toBe('entity-456');
    expect(err.ownerNodeId).toBeUndefined();
    expect(err.message).toContain('entity-456');
    expect(err.message).toContain('already exists');
  });

  it('includes ownerNodeId when provided', () => {
    const err = new EntityAlreadyExistsError('entity-789', 'node-x');
    expect(err.entityId).toBe('entity-789');
    expect(err.ownerNodeId).toBe('node-x');
    expect(err.message).toContain('node-x');
  });
});

describe('NotOwnedByNodeError', () => {
  it('has code not-owned-by-node and message containing entityId and nodeId', () => {
    const err = new NotOwnedByNodeError('entity-abc', 'node-y');
    expect(err instanceof CoreError).toBe(true);
    expect(err.code).toBe('not-owned-by-node');
    expect(err.name).toBe('NotOwnedByNodeError');
    expect(err.entityId).toBe('entity-abc');
    expect(err.nodeId).toBe('node-y');
    expect(err.message).toContain('entity-abc');
    expect(err.message).toContain('node-y');
  });
});

describe('InvalidKeyError', () => {
  it('has code invalid-key without cause', () => {
    const err = new InvalidKeyError('private');
    expect(err instanceof CoreError).toBe(true);
    expect(err.code).toBe('invalid-key');
    expect(err.name).toBe('InvalidKeyError');
    expect(err.keyKind).toBe('private');
    expect(err.message).toContain('private');
    expect(err.message).toContain('PEM');
  });

  it('includes cause message when provided', () => {
    const cause = new Error('bad format');
    const err = new InvalidKeyError('public', cause);
    expect(err.keyKind).toBe('public');
    expect(err.message).toContain('public');
    expect(err.message).toContain('bad format');
  });
});

describe('MalformedEncryptedPayloadError', () => {
  it('has code malformed-encrypted-payload with default message', () => {
    const err = new MalformedEncryptedPayloadError();
    expect(err instanceof CoreError).toBe(true);
    expect(err.code).toBe('malformed-encrypted-payload');
    expect(err.name).toBe('MalformedEncryptedPayloadError');
    expect(err.message).toContain('missing required');
    expect(err.message).toContain('salt');
  });

  it('includes detail when provided', () => {
    const err = new MalformedEncryptedPayloadError('invalid iv length');
    expect(err.code).toBe('malformed-encrypted-payload');
    expect(err.message).toContain('invalid iv length');
  });
});

describe('UnauthorizedApprovalError', () => {
  it('has code unauthorized-approval and message containing runId, stepId, userId', () => {
    const err = new UnauthorizedApprovalError('run-123', 'step-456', 'user-789');
    expect(err instanceof CoreError).toBe(true);
    expect(err.code).toBe('unauthorized-approval');
    expect(err.name).toBe('UnauthorizedApprovalError');
    expect(err.runId).toBe('run-123');
    expect(err.stepId).toBe('step-456');
    expect(err.userId).toBe('user-789');
    expect(err.message).toContain('run-123');
    expect(err.message).toContain('step-456');
    expect(err.message).toContain('user-789');
  });
});

describe('WireFormatVersionError', () => {
  it('has code wire-format-version and message containing shape, expected, received', () => {
    const err = new WireFormatVersionError('EntityUpdate', [1, 2], 3);
    expect(err instanceof CoreError).toBe(true);
    expect(err.code).toBe('wire-format-version');
    expect(err.name).toBe('WireFormatVersionError');
    expect(err.shape).toBe('EntityUpdate');
    expect(err.expected).toEqual([1, 2]);
    expect(err.received).toBe(3);
    expect(err.message).toContain('EntityUpdate');
    expect(err.message).toContain('1, 2');
    expect(err.message).toContain('3');
  });
});

describe('MetricConflictError', () => {
  it('has code metric-conflict and message containing metricKey, existingType, attemptedType', () => {
    const err = new MetricConflictError('my_metric', 'Counter', 'Gauge');
    expect(err instanceof CoreError).toBe(true);
    expect(err.code).toBe('metric-conflict');
    expect(err.name).toBe('MetricConflictError');
    expect(err.metricKey).toBe('my_metric');
    expect(err.existingType).toBe('Counter');
    expect(err.attemptedType).toBe('Gauge');
    expect(err.message).toContain('my_metric');
    expect(err.message).toContain('Counter');
    expect(err.message).toContain('Gauge');
  });
});

describe('PeerNotFoundError', () => {
  it('has code peer-not-found and message containing peerId', () => {
    const err = new PeerNotFoundError('peer-123');
    expect(err instanceof CoreError).toBe(true);
    expect(err.code).toBe('peer-not-found');
    expect(err.name).toBe('PeerNotFoundError');
    expect(err.peerId).toBe('peer-123');
    expect(err.message).toContain('peer-123');
    expect(err.message).toContain('membership');
  });
});

describe('PeerNotAliveError', () => {
  it('has code peer-not-alive and message containing peerId and status', () => {
    const err = new PeerNotAliveError('peer-456', 'DEAD');
    expect(err instanceof CoreError).toBe(true);
    expect(err.code).toBe('peer-not-alive');
    expect(err.name).toBe('PeerNotAliveError');
    expect(err.peerId).toBe('peer-456');
    expect(err.status).toBe('DEAD');
    expect(err.message).toContain('peer-456');
    expect(err.message).toContain('DEAD');
  });
});

describe('PeerSendTimeoutError', () => {
  it('has code peer-send-timeout and message containing peerId, topic, timeoutMs', () => {
    const err = new PeerSendTimeoutError('peer-789', 'sync', 5000);
    expect(err instanceof CoreError).toBe(true);
    expect(err.code).toBe('peer-send-timeout');
    expect(err.name).toBe('PeerSendTimeoutError');
    expect(err.peerId).toBe('peer-789');
    expect(err.topic).toBe('sync');
    expect(err.timeoutMs).toBe(5000);
    expect(err.message).toContain('peer-789');
    expect(err.message).toContain('sync');
    expect(err.message).toContain('5000');
  });
});

describe('PeerRequestTimeoutError', () => {
  it('has code peer-request-timeout and message containing peerId, topic, timeoutMs', () => {
    const err = new PeerRequestTimeoutError('peer-abc', 'query', 3000);
    expect(err instanceof CoreError).toBe(true);
    expect(err.code).toBe('peer-request-timeout');
    expect(err.name).toBe('PeerRequestTimeoutError');
    expect(err.peerId).toBe('peer-abc');
    expect(err.topic).toBe('query');
    expect(err.timeoutMs).toBe(3000);
    expect(err.message).toContain('peer-abc');
    expect(err.message).toContain('query');
    expect(err.message).toContain('3000');
  });
});

describe('PeerBackpressureError', () => {
  it('has code peer-backpressure and message containing peerId and queueSize', () => {
    const err = new PeerBackpressureError('peer-def', 1000);
    expect(err instanceof CoreError).toBe(true);
    expect(err.code).toBe('peer-backpressure');
    expect(err.name).toBe('PeerBackpressureError');
    expect(err.peerId).toBe('peer-def');
    expect(err.queueSize).toBe(1000);
    expect(err.message).toContain('peer-def');
    expect(err.message).toContain('1000');
  });
});

describe('PeerHandlerError', () => {
  it('has code peer-handler-error without topic', () => {
    const err = new PeerHandlerError('internal-error', 'something broke');
    expect(err instanceof CoreError).toBe(true);
    expect(err.code).toBe('peer-handler-error');
    expect(err.name).toBe('PeerHandlerError');
    expect(err.remoteCode).toBe('internal-error');
    expect(err.remoteMessage).toBe('something broke');
    expect(err.topic).toBeUndefined();
    expect(err.message).toContain('internal-error');
    expect(err.message).toContain('something broke');
  });

  it('includes topic when provided', () => {
    const err = new PeerHandlerError('not-found', 'resource missing', 'fetch');
    expect(err.topic).toBe('fetch');
    expect(err.message).toContain('fetch');
  });
});

describe('PeerDisconnectedError', () => {
  it('has code peer-disconnected and message containing peerId', () => {
    const err = new PeerDisconnectedError('peer-ghi');
    expect(err instanceof CoreError).toBe(true);
    expect(err.code).toBe('peer-disconnected');
    expect(err.name).toBe('PeerDisconnectedError');
    expect(err.peerId).toBe('peer-ghi');
    expect(err.message).toContain('peer-ghi');
    expect(err.message).toContain('disconnected');
  });
});

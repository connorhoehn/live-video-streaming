// test/unit/applications/pipeline/public-types.unit.test.ts
//
// Structural correctness tests for consumer-facing types:
//   - PipelineRunSnapshot  (Omit of PipelineRun minus internal fields)
//   - PendingApprovalRow   (UI/API-facing approval surface)
//   - PublicBusEvent        (consumer-facing event envelope)

import { describe, test, expect } from '@jest/globals';
import type { PipelineRunSnapshot, PendingApprovalRow } from '../../../../src/applications/pipeline/public-types';
import type { PipelineRun } from '../../../../src/applications/pipeline/types';
import type { PublicBusEvent } from '../../../../src/messaging/EventBus';

// ---------------------------------------------------------------------------
// Helpers — sample objects that satisfy each type
// ---------------------------------------------------------------------------

function makePipelineRun(): PipelineRun {
  return {
    id: 'run-1',
    pipelineId: 'pipe-1',
    pipelineVersion: 1,
    status: 'running',
    triggeredBy: { triggerType: 'manual', payload: {} },
    ownerNodeId: 'node-abc',
    startedAt: new Date().toISOString(),
    currentStepIds: ['step-1'],
    steps: {},
    context: {},
  };
}

function makeSnapshot(): PipelineRunSnapshot {
  const { ownerNodeId: _o, currentStepIds: _c, ...rest } = makePipelineRun();
  return rest;
}

function makePendingApprovalRow(): PendingApprovalRow {
  return {
    runId: 'run-1',
    stepId: 'step-1',
    pipelineId: 'pipe-1',
    approvers: [{ type: 'user', value: 'alice' }],
    message: 'Please review and approve',
    requestedAt: new Date().toISOString(),
  };
}

function makePublicBusEvent(): PublicBusEvent<{ foo: number }> {
  return {
    type: 'test:event',
    payload: { foo: 42 },
    timestamp: Date.now(),
  };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('PipelineRunSnapshot', () => {
  test('does not have ownerNodeId field', () => {
    const snapshot = makeSnapshot();
    expect(Object.keys(snapshot)).not.toContain('ownerNodeId');
  });

  test('does not have currentStepIds field', () => {
    const snapshot = makeSnapshot();
    expect(Object.keys(snapshot)).not.toContain('currentStepIds');
  });

  test('has all consumer-facing fields', () => {
    const snapshot = makeSnapshot();
    const expectedKeys = [
      'id',
      'pipelineId',
      'pipelineVersion',
      'status',
      'triggeredBy',
      'startedAt',
      'steps',
      'context',
    ];
    for (const key of expectedKeys) {
      expect(snapshot).toHaveProperty(key);
    }
  });
});

describe('PendingApprovalRow', () => {
  test('has all required fields (matches runtime shape)', () => {
    const row = makePendingApprovalRow();
    expect(row).toHaveProperty('runId');
    expect(row).toHaveProperty('stepId');
    expect(row).toHaveProperty('pipelineId');
    expect(row).toHaveProperty('approvers');
    expect(row).toHaveProperty('requestedAt');
  });

  test('message is optional', () => {
    const withMessage: PendingApprovalRow = {
      ...makePendingApprovalRow(),
      message: 'custom prompt',
    };
    expect(withMessage).toHaveProperty('message');

    const { message: _ignored, ...withoutMessage } = makePendingApprovalRow();
    expect((withoutMessage as PendingApprovalRow).message).toBeUndefined();
  });
});

describe('PublicBusEvent', () => {
  test('has type, payload, and timestamp', () => {
    const event = makePublicBusEvent();
    expect(event).toHaveProperty('type');
    expect(event).toHaveProperty('payload');
    expect(event).toHaveProperty('timestamp');
  });

  test('does not have internal routing fields', () => {
    const event = makePublicBusEvent();
    const keys = Object.keys(event);
    expect(keys).not.toContain('id');
    expect(keys).not.toContain('sourceNodeId');
    expect(keys).not.toContain('v');
  });

  test('accepts optional `at` and `version` envelope fields (FR-5)', () => {
    const event: PublicBusEvent<{ foo: number }> = {
      type: 'test:event',
      payload: { foo: 42 },
      timestamp: Date.now(),
      at: new Date().toISOString(),
      version: 7,
    };
    expect(event.at).toBeDefined();
    expect(event.version).toBe(7);
  });
});

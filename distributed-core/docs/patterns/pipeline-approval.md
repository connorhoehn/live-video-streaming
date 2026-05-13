# Pattern — pipeline human-approval workflow

The pipeline `approval` node type pauses execution at a defined step and waits
for one or more humans to approve or reject before continuing. This is the
right primitive for content-moderation gates, financial sign-offs, deployment
confirmation, or any workflow that requires a human decision before proceeding.

## Defining an approval node

```ts
import type { PipelineDefinition, ApprovalNodeData } from 'distributed-core/pipeline';

const definition: PipelineDefinition = {
  id: 'content-review',
  nodes: [
    { id: 'draft',    type: 'llm',      data: { /* ... */ } },
    {
      id: 'review',
      type: 'approval',
      data: {
        approvers: [
          { type: 'role',  value: 'editor' },          // any member of 'editor' role
          { type: 'user',  value: 'alice@example.com' }, // specific user
        ],
        requiredCount: 1,                  // 1-of-2 approvers needed to pass
        message: 'Please review the draft and approve or reject.',
        timeoutMs:     3_600_000,          // 1 hour
        timeoutAction: 'reject',           // auto-reject on timeout (or 'approve' / 'escalate')
      } satisfies ApprovalNodeData,
    },
    { id: 'publish',  type: 'action',   data: { /* ... */ } },
  ],
  edges: [
    { from: 'draft',   to: 'review'  },
    { from: 'review',  to: 'publish' },
  ],
};
```

`requiredCount` is n-of-m: set to 1 for "any approver passes", or to
`approvers.length` for "unanimous". The run stays in `awaiting_approval`
status until the required count is reached or the step is rejected / timed out.

## Notifying approvers

Subscribe to `pipeline:approval:requested` and dispatch your notification
(email, Slack, in-app) from there:

```ts
pipelineModule.eventBus.subscribe('pipeline:approval:requested', async (event) => {
  const { runId, stepId, approvers, at } = event.payload;

  for (const approver of approvers) {
    await notify(approver, {
      message: `Pipeline ${runId} is waiting for your decision at step ${stepId}.`,
      approveUrl: `/api/approvals/${runId}/${stepId}/approve`,
      rejectUrl:  `/api/approvals/${runId}/${stepId}/reject`,
    });
  }
});
```

## Recording a decision

When a user clicks approve or reject in your UI, forward the decision to the
module:

```ts
// In your API handler (e.g. POST /api/approvals/:runId/:stepId/:decision)
await pipelineModule.resolveApproval(
  runId,
  stepId,
  userId,           // the identity making the decision
  decision,         // 'approve' | 'reject'
  comment,          // optional free-form text
);
```

`resolveApproval` is idempotent for the same `(runId, stepId, userId)` tuple —
a double-submit from the browser does not count twice. Rejects with
`UnauthorizedApprovalError` when the `authorizeApproval` hook is configured
and denies the caller.

## Authorization hook

Wire role/membership checks via `PipelineModuleConfig.authorizeApproval`:

```ts
const module = new PipelineModule(context, {
  llmClient,
  authorizeApproval: async (runId, stepId, userId) => {
    // Return true to allow, false to deny (throws UnauthorizedApprovalError)
    const run = module.getRun(runId);
    const node = run?.steps.find(s => s.id === stepId);
    if (!node) return false;

    const approvers = (node as any).approvers as Approver[];
    return approvers.some(a =>
      a.type === 'user'
        ? a.value === userId
        : userHasRole(userId, a.value),
    );
  },
});
```

The hook receives `(runId, stepId, userId)` and must return a boolean or
`Promise<boolean>`. The executor is intentionally policy-free — all
role/team/membership logic belongs here.

## Dashboard queue — getPendingApprovals

Poll or subscribe to surface a live approval queue in your UI:

```ts
// Single-node: approvals from this node only
const pending = pipelineModule.getPendingApprovals();
// → PendingApprovalRow[]: { runId, stepId, pipelineId, approvers, message, requestedAt }

// Multi-node: aggregate from all nodes via your cluster bridge, then merge
const allPending = await Promise.all(
  nodeIds.map(id => fetchPendingApprovals(id))
).then(lists => lists.flat());
```

Sort by `requestedAt` ascending so the oldest waiting approval appears first.

## Timeout behavior

| `timeoutAction` | What happens when `timeoutMs` elapses |
|---|---|
| `'reject'` | Run moves to `failed`; `pipeline:run:failed` event fired (default) |
| `'approve'` | Approval auto-passes; run continues to next node |
| `'escalate'` | `pipeline:approval:requested` re-fires with the same payload; your notification handler routes to an escalation path |

When `timeoutMs` is omitted, the approval step waits indefinitely. Use this
only for low-volume workflows with a human always on call. For automated
systems, always set a timeout.

## Integration with stuck-run detection

The `awaiting_approval` status is tracked by `StuckRunDetector` but receives
no automatic heartbeat. For long human-review windows, tune the detector's
threshold to match your expected review SLA rather than the step compute time
(see [`stuck-pipeline.md`](./stuck-pipeline.md)):

```ts
const detector = new StuckRunDetector(pipelineModule.eventBus, {
  intervalMs:      60_000,   // check every 1 min
  stuckMultiplier: 60,       // alert if no approval decision for 1 hour
});
```

This catches runs where the notification was lost (email bounce, Slack
outage) and no human ever saw the request.

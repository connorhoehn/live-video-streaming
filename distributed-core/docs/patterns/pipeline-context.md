# Pattern — pipeline context and data flow

Each pipeline run carries a single mutable `context` object (`Record<string, unknown>`)
that all nodes read from and write to. Understanding how data flows through
this object is essential for building multi-step pipelines where later nodes
depend on earlier results.

## Seeding the initial context

Pass data when you start a run via `triggerPayload`. It becomes the starting
state of the context:

```ts
await pipelineModule.createResource({
  applicationData: {
    definition: myPipeline,
    triggerPayload: {
      userId:    'u_123',
      articleId: 'a_456',
      language:  'en',
    },
  },
});
```

After the first node executes, `context.userId`, `context.articleId`, and
`context.language` are all available to downstream nodes.

## How step outputs accumulate

After each node completes successfully, the executor calls `accumulateContext`:

1. **`context.steps[nodeId]`** — the raw output is always stored here regardless
   of type. Use this to read the exact output of a specific past node.
2. **Root merge** — if the output is a plain object (not an array or primitive),
   its keys are shallow-merged into the top-level context. This is the default
   for `action` and `llm` nodes.
3. **`outputKey` override** (transform nodes only) — if a `transform` node has
   `outputKey: 'summary'`, the output lands at `context.summary` instead of
   root-merging.

```
triggerPayload          → { userId, articleId }
after 'fetch' (action)  → { userId, articleId, title, body }      (root merge)
after 'summarise' (llm) → { userId, articleId, title, body,
                            llmResponse }                          (root merge)
after 'classify' (transform, outputKey: 'labels')
                        → { ..., labels: ['tech', 'ai'] }         (keyed slot)
context.steps           → { fetch: {...}, summarise: {...},
                            classify: ['tech', 'ai'] }
```

### Choosing outputKey vs. root merge

| Scenario | Recommendation |
|---|---|
| Output has well-known keys that downstream nodes reference by name | root merge (default) |
| Output is an array or primitive | always use `outputKey` |
| Multiple nodes write to the same key | use `outputKey` to avoid overwriting |
| Namespace isolation between sub-flows | use `outputKey` |

## Referencing context in LLM prompts

Use `{{context.key}}` substitution in `systemPrompt` and user message fields:

```ts
{
  id: 'summarise',
  type: 'llm',
  data: {
    provider: 'anthropic',
    model:    'claude-sonnet-4-6',
    systemPrompt: `Summarise the following article in {{context.language}}.
Title: {{context.title}}
Body: {{context.body}}`,
  },
}
```

Substitution is performed at execution time, so any key written by a prior
node is available. Missing keys render as the literal `{{context.key}}` string
without throwing — validate required keys in an upstream condition node if you
need a hard check.

## Branching on context values — condition nodes

Condition nodes evaluate a JSONPath or boolean expression over the current
context:

```ts
{
  id: 'check-length',
  type: 'condition',
  data: {
    expression: 'context.body.length > 500',
    trueEdge:  'full-summary',
    falseEdge: 'short-summary',
  },
}
```

Use `context.steps['nodeId']` to branch on a specific node's exact output
when the root merge might have overwritten it:

```ts
expression: 'context.steps["classify"].includes("urgent")',
```

## Reading context while a run is in flight

```ts
const run = pipelineModule.getRun(runId);
if (run) {
  console.log(run.context);           // current accumulated context
  console.log(run.context.steps);     // per-node outputs so far
}
```

`getRun` returns `null` for evicted or unknown runs. For runs that have
completed, use `awaitRun(runId)` to get the final `PipelineRunResult` which
carries the terminal context snapshot.

## Fork and join context flow

At a `fork` node, each branch receives a **shallow copy** of the context at
the fork point. Mutations in one branch do not affect siblings:

```
context at fork: { userId, body }
branch-A adds:   { userId, body, summaryA }
branch-B adds:   { userId, body, summaryB }
```

At the downstream `join` node, the executor merges the branch contexts
using the same root-merge rule (last writer wins for conflicting keys). To
avoid collisions, give each branch's output node an `outputKey`:

```ts
// In branch A:
{ id: 'summarise-a', type: 'transform', data: { ..., outputKey: 'summaryA' } }
// In branch B:
{ id: 'summarise-b', type: 'transform', data: { ..., outputKey: 'summaryB' } }
// At join, context has both: { ..., summaryA: '...', summaryB: '...' }
```

## Debugging context drift

Subscribe to `pipeline:run:checkpoint` to see the context snapshot at each
step boundary without polling:

```ts
pipelineModule.eventBus.subscribe('pipeline:run:checkpoint', (event) => {
  const { runId, context, currentStepIds } = event.payload;
  console.log('step frontier:', currentStepIds, 'context keys:', Object.keys(context));
});
```

Checkpoint frequency is controlled by `PipelineModuleConfig.checkpointEveryN`
(default: every step). Set it to `5` to reduce event volume on long pipelines
while retaining WAL replay capability.

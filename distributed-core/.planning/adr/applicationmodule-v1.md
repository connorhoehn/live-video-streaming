# ADR: ApplicationModule v1 contract

- **Status:** DRAFT (awaiting operator review)
- **Refs:** hub#2179, audit `docs/audits/2026-05-07-social-api-absorption-assessment.md` §5.1, handoffs #366 + #372 (websocket-gateway), blocker #218 (operator: keep `getDashboardData()`)
- **Supersedes:** the implicit v0 contract embodied by `src/applications/ApplicationModule.ts` and `PipelineModule` as the sole consumer.

This ADR captures the intended v1 shape of the `ApplicationModule` contract before social-api lands its second/third module implementations. It is a draft: operator review precedes the type changes + IngestModule prototype, which are tracked separately so the design can be revised without churning code.

## Context

Today only `PipelineModule` implements `ApplicationModule`. Several PipelineModule-shaped assumptions leak into the abstract contract and would constrain a second consumer. social-api plans to land `IngestModule`, `DocumentsApprovalModule`, plus a self-registered `Application` CR within the next few release cycles, and websocket-gateway has explicitly asked for a frozen v1 contract before they couple.

Two consumers have already weighed in:
- **websocket-gateway / handoff #366:** confirmed framework-agnostic router contract is acceptable; no Express dependency in core.
- **websocket-gateway / handoff #372:** wired `getDashboardData()` into `GET /api/pipelines/dashboard-data` (their commit `ddecd80`); requested it stay in the v1 contract.
- **operator / blocker #218:** confirmed keep `getDashboardData()`, do not delete.

## Decisions

### 1. Lifecycle

**Chosen shape:**
- States stay as today (`UNINITIALIZED → INITIALIZING → RUNNING → STOPPING → STOPPED`, plus `ERROR` as a terminal-ish state).
- **No new `INITIALIZED` state** in v1. Adding it would break the `state === RUNNING` precondition existing callers rely on after `initialize()` returns. We can add it later additively if a real friction surfaces.
- `start()` precondition stays `state === RUNNING` (i.e. initialized). `start()` now also handles `onStart` throws cleanly per hub#2176 (commit `c48edc0`).
- **`stop → start` re-entry is unsupported in v1.** Documented behavior: after `stop()`, the module is terminal; the registry must construct a fresh instance to "restart." This matches current behavior and avoids a class of subtle re-entry bugs.

**Why:** keeps the existing PipelineModule semantics intact; unsupported re-entry becomes documented rather than implicit.

**Open for operator override:** if multi-restart support is wanted in v1 (vs deferred), say so and we'll spec a state-machine extension.

### 2. Context shape

**Chosen shape:** keep `configuration: Record<string, unknown>` for now (back-compat with PipelineModule's existing reads), but add a typed-fields layer alongside:

```ts
export interface ApplicationModuleContext {
  clusterManager: ClusterManager;
  resourceRegistry: ResourceRegistry;
  topologyManager: ResourceTopologyManager;
  moduleRegistry: ApplicationRegistry;
  logger: Logger;

  // v1 typed fields — preferred; modules should consume these instead of
  // `configuration[...]` smuggle.
  pubsub?: PubSubManager;          // replaces context.configuration['pubsub']
  authProvider?: AuthProvider;     // see decision 5
  // resourceRouter is intentionally omitted — see below.

  // Legacy escape hatch. Deprecated; will be removed in v2.
  configuration: Record<string, unknown>;
}
```

- `pubsub?: PubSubManager` replaces the `context.configuration['pubsub']` smuggle at `src/applications/pipeline/PipelineModule.ts:321-327`. PipelineModule keeps reading both during the transition; legacy reads emit `warnOnceDeprecated`.
- `authProvider?: AuthProvider` is the typed home for what's currently a per-PipelineExecutor `ApprovalAuthorizer`. See decision 5.
- **`ResourceRouter` is intentionally NOT exposed on the context.** PipelineModule today works around its absence by listening to `clusterManager.on('member-left', ...)` (audit §5.1). That workaround stays — explicit contract, no new public surface. If the second consumer (`IngestModule`) needs router-level signal, file a follow-up; don't pre-bake.

**Why:** typed fields are additive and back-compat. The legacy `configuration` map lets PipelineModule keep working unchanged; new consumers prefer the typed path.

**Open for operator override:** if you want to remove `configuration: Record<string, unknown>` entirely in v1 (forcing PipelineModule to migrate), say so and the migration can ship as part of the type-change follow-up.

### 3. Resource production split

**Chosen shape:** introduce an optional `ResourceProducingModule` mixin/sub-interface; non-producing modules don't ship no-ops.

```ts
// Base — the smallest shape every module must implement.
export abstract class ApplicationModule extends EventEmitter {
  // lifecycle, getResources, healthCheck, metrics/dashboard, configuration, logging.
  // No createResource / scaleResource / deleteResource.
}

// Optional mixin for modules that own resource lifecycle.
export interface ResourceProducingModule {
  createResource(metadata: Partial<ResourceMetadata>): Promise<ResourceMetadata>;
  scaleResource(resourceId: string, strategy: ScalingStrategy): Promise<void>;
  deleteResource(resourceId: string): Promise<void>;
}

// PipelineModule (today) implements both. IngestModule (likely) implements both.
// DocumentsApprovalModule + the self-registered Application CR — base-only.
```

`ApplicationRegistry` type-narrows when calling resource methods (`if (isResourceProducingModule(m)) { ... }`).

**Why:** social-api's `DocumentsApprovalModule` and the self-registered `Application` don't manage cluster resources; today they'd ship throwing or no-op stubs to satisfy the abstract contract. The mixin makes the cost of "I'm not a resource producer" zero.

**Migration:** PipelineModule already implements all three. The base abstract drops them; PipelineModule implements `ResourceProducingModule` explicitly. No behavior change.

**Open for operator override:** if you'd rather the base contract stay monolithic (consumers ship explicit no-ops), say so. The mixin is a net-add of two interfaces but it's the cleanest answer to the audit's "PipelineModule-shaped assumptions" concern.

### 4. HTTP router contract

**Chosen shape (via handoff #366):** framework-agnostic. Plain handler list, no Express `Router`, no Express in `peerDependencies`.

```ts
export interface ApplicationModuleRoute {
  method: 'GET' | 'POST' | 'PUT' | 'DELETE' | 'PATCH';
  path: string;                          // relative to mount-prefix
  handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>;
  // Optional: pre-handler auth check. If omitted, falls back to module-level
  // authorizeRequest(ctx) (decision 5).
  authorize?: (ctx: AuthContext) => boolean | Promise<boolean>;
}

// Optional method on ApplicationModule. Modules that don't serve HTTP omit it.
export abstract class ApplicationModule {
  // ... lifecycle ...
  getRoutes?(): ApplicationModuleRoute[];
}

// Mount-prefix is operator-controlled and assigned by the consumer wiring
// the module — NOT baked into the module. e.g. social-api mounts IngestModule
// at /api/ingest/*; the module declares relative paths.

// Versioning is per-module — a module that wants /v1 prefix declares it in its
// own paths. Core does not enforce a versioning convention.
```

**Why:** matches handoff #366 exactly. Express adapters are trivial to write at the consumer (websocket-gateway can bring their own `expressAdapter(handlers)`). Mount-prefix as caller-controlled keeps the module reusable across consumers; versioning per-module avoids a global lock-step.

**Open for operator override:** if you want core to ship `expressAdapter(handlers)` as a convenience (not in core's deps, but a separately-published helper), say so and we'll factor the export. Default position: ship the contract, let consumers adapt.

### 5. Auth hooks

**Chosen shape:**

```ts
export interface AuthContext {
  // Identity claims, source, etc. Concrete shape pinned during type-change follow-up.
  subject?: string;
  scopes?: string[];
  request?: IncomingMessage;             // for Bearer/Basic/cookie inspection
}

export interface AuthProvider {
  verify(req: IncomingMessage): Promise<AuthContext | null>;
}

export abstract class ApplicationModule {
  // Module-level default authorizer; per-route `authorize` (decision 4) wins.
  protected authorizeRequest?(ctx: AuthContext): boolean | Promise<boolean>;
}

// `context.authProvider?: AuthProvider` provides the verification step.
// Routes that need auth: the registry calls authProvider.verify(req) → AuthContext,
// then either route.authorize(ctx) or module.authorizeRequest(ctx).
// If neither hook is set, route is open.
```

**Why:** mirrors PipelineExecutor's `ApprovalAuthorizer` pattern (audit §5.1) but on the base class so every module gets the same primitives. AuthProvider is bring-your-own; consumers wire Cognito, OIDC, basic-auth, or a `BypassAuthProvider` in dev.

**Default `BypassAuthProvider`:** ship it as a separately-importable helper, NOT as a context default. We don't want "forgot to wire auth → silently bypassed" as an outcome.

**Open for operator override:** auth is the highest-risk surface to get wrong; specifically wanted: thumbs-up on the bring-your-own posture vs. core shipping a default OIDC adapter.

### 6. Dashboard schema

**Chosen shape (via blocker #218 + handoff #372):** **keep `getDashboardData()`**. No deletion. websocket-gateway has wired it into their operator metrics page; deleting it now removes their UX.

- `chart.data: unknown` stays (per handoff #372, gateway feature-detects via `chart.type`; tightening to a discriminated union would force a coordinated migration with no measured benefit).
- `summary.activeConnections` and `summary.throughput` are PipelineModule-shaped fields — flag as "PipelineModule-specific extensions" in JSDoc; rename to a generic `metrics: Record<string, number>` if/when a second renderer exists. Not in v1.
- Add `schemaVersion: 1` to the `ApplicationModuleDashboardData` shape so future schema breaks have a hook.

**Why:** consumer is already shipping against today's shape. Tightening now is gratuitous churn.

### 7. Error policy

**Chosen shape:** "log and leave" is the v1 contract. No auto-restart, no supervisor in core.

- Module errors emit `module:error`, set `state = ERROR`, and bubble. Recovery is the caller's responsibility (the registry, or operator runbooks).
- `healthCheck()` continues to be the read path for "is this module sick"; the registry can use it for liveness.
- A separate restart-policy / supervisor design is deferred until a real consumer asks. Filed as a Tier 2+ task when it comes up.

**Why:** matches today's behavior; documenting it as the contract avoids consumers expecting auto-restart that doesn't exist.

## What this ADR does NOT do

- **No type changes yet.** `src/applications/ApplicationModule.ts` and `types.ts` stay as-is. The shapes above are the spec; the code-side migration ships as a separate task once this ADR is approved (or revised) by the operator.
- **No IngestModule prototype.** The audit calls for one as a validation of the contract; that ships with the type-change task so the prototype actually exercises the v1 shape.
- **No CHANGELOG entry.** Follows the type-change ship.

## Migration sketch (informational)

Once approved, the type-change task:
1. Adds the new `ApplicationModuleContext` typed fields (additive; legacy `configuration` map stays).
2. Splits `ApplicationModule` base from `ResourceProducingModule` interface; PipelineModule asserts both.
3. Adds `getRoutes?()`, `authorizeRequest?()`, and the `AuthProvider` interface.
4. Adds `schemaVersion: 1` to `ApplicationModuleDashboardData`.
5. Emits a deprecation warning when `context.configuration['pubsub']` is read (PipelineModule remains compatible).
6. Ships an `IngestModule` skeleton in `src/applications/ingest/` that exercises every new field.
7. CHANGELOG entry for the additive surface; note the deprecation of `context.configuration['pubsub']`.

PipelineModule's behavior is unchanged at every step.

## Operator review checklist

If you accept this draft as-is, the type-change task can claim it directly. If any decision needs different shape, edit inline (this is a draft) or reply via blocker — type changes will pick up the revised shape.

The four decisions where I'd most want a thumbs-up before code lands: **#1 (lifecycle re-entry posture), #2 (keep legacy `configuration` map vs remove), #3 (mixin vs monolithic base), #5 (auth provider posture)**.

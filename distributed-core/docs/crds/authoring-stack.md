# CRD authoring stack: TypeScript + zod-to-json-schema

## Decision

Author CRD schemas in **TypeScript** using **Zod**, generate OpenAPI v3
structural schemas and YAML manifests via a `crd-gen` script using
`zod-to-json-schema`. This creates a single source-of-truth for the schema
that is shared by the operator (runtime validation) and the dashboard
(TypeScript types for CR objects).

## Rejected alternatives

### Hand-authored YAML CRDs

**Rejected because:** OpenAPI structural schemas written by hand in YAML are
verbose, error-prone, and diverge from the TypeScript types used in operator
code. A field added to the TS type but not to the YAML schema silently passes
through without validation. The two representations must be kept in sync
manually forever.

### Go controller-runtime + controller-gen

**Rejected because:** the project is TypeScript end-to-end. Introducing a Go
toolchain for CRD generation only adds a build-time dependency, requires Go
installed in CI, and means schema changes require editing Go structs separate
from the TS types the operator actually uses. The operator is already written in
TypeScript (see ADR at `docs/decisions/adr-k8s-operator-typescript.md`).

### `ts-to-zod` (reverse direction — TS interface → Zod)

**Rejected because:** `ts-to-zod` generates Zod schemas from TypeScript
interfaces, which gives us runtime validation but still requires a second pass
to emit CRD YAML. Starting from Zod directly skips the intermediate interface
layer and gives us runtime validation for free in both directions.

### JSON Schema → TypeScript (e.g., `json-schema-to-typescript`)

**Rejected because:** JSON Schema is the least ergonomic authoring surface.
The generated TypeScript types are ugly and hard to extend. Writing Zod first
gives us ergonomic types and JSON Schema as a build artifact, not the other
way around.

## Chosen stack

| Tool | Version | Role |
|---|---|---|
| `zod` | `^3.x` | Schema definition + runtime validation in operator and dashboard |
| `zod-to-json-schema` | `^3.x` | Converts Zod schemas to OpenAPI v3 structural schema JSON |
| `js-yaml` | `^4.x` | Serialises the generated JSON to YAML for CRD manifests |
| `npm run crd-gen` | (custom script) | Orchestrates the above; writes to `helm/distributed-core-crds/templates/` |

## File layout

```
crds/distributed-core.dev/<kind>_types.ts   ← Zod schema (source of truth)
helm/distributed-core-crds/templates/<kind>.yaml  ← generated CRD YAML
```

The `_types.ts` file exports:
- A Zod `specSchema` and `statusSchema` for the CR.
- A `kindMeta` object: `{ kind, plural, group, shortNames, scope, printCols }`.
- TypeScript types inferred from the Zod schemas (used by operator + dashboard).

## How the generator works (stub — filled in by task 1294)

```
crd-gen
  ├── glob crds/**/*_types.ts
  ├── for each file:
  │     import { specSchema, statusSchema, kindMeta }
  │     merge into CRD template (apiVersion, metadata, spec.versions[].schema)
  │     add printer columns, short names, scope from kindMeta
  │     add `helm.sh/resource-policy: keep` annotation
  │     write to helm/distributed-core-crds/templates/<kind>.yaml
  └── exit 0 (CI fails if files changed)
```

## Runtime reuse

Because the schema is Zod-based, the operator can validate admission webhook
payloads and reconcile inputs without a second schema layer. The dashboard
imports the same types for its TypeScript client, so CR objects are fully typed
throughout the stack.

## Shared fragments

Common schema shapes (conditions array, phase enum, observer generation) live in
`crds/_shared/conditions.ts` and are imported by individual `_types.ts` files.
This avoids copy-paste drift across CRDs.

## Adding a new CRD

1. Create `crds/distributed-core.dev/<kind>_types.ts` exporting `specSchema`,
   `statusSchema`, and `kindMeta`.
2. Run `npm run crd-gen` — the script picks up the new file automatically.
3. Commit the generated YAML alongside the TS file.
4. The new CRD is ready for `helm upgrade dcore-crds ./helm/distributed-core-crds`.

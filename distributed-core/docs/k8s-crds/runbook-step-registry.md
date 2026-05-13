# Runbook Step Type Registry

Each step in a `Runbook.spec.steps[]` is discriminated by its `type` field.
The CRD schema uses `oneOf` to enforce that the correct fields are present
for each type — mismatches are rejected by the kube-apiserver at admission time.

## Built-in step types

| Type | Required fields | Optional fields | Description |
|------|----------------|-----------------|-------------|
| `Wait` | `durationSeconds` | `description` | Pause execution for a fixed duration. |
| `Scale` | `targetRef`, `replicas` | `description` | Set `Workload.spec.replicas` via a patch. |
| `HTTP` | `url` | `method`, `headers`, `body`, `expectedStatusCode`, `description` | Outbound HTTP call; fails if status code doesn't match. |
| `Kubectl` | `command` | `namespace`, `serviceAccountRef`, `description` | Run an arbitrary kubectl command via the operator's service account. |
| `Conditional` | `condition`, `ifTrue` | `ifFalse`, `description` | Evaluate a CEL expression; branch to named steps. |

## Adding a new step type

1. **Add the `oneOf` branch** in `helm/distributed-core-crds/templates/runbook.yaml`:
   ```yaml
   # in spec.versions[0].schema.openAPIV3Schema.properties.spec.properties.steps.items.oneOf
   - properties:
       type:
         type: string
         enum: [MyNewType]
       name:
         type: string
       description:
         type: string
       myParam:
         type: string
     required: [type, name, myParam]
   ```

2. **Add a handler** in `src/runbooks/steps/` following the existing step
   interface. The `RunbookExecutionController` (hub#1351) dispatches to the
   handler registered for the step's `type`.

3. **Update this table** with the new type's required/optional fields.

## OpenAPI discriminator note

Kubernetes CRD `oneOf` is a structural-schema feature: the apiserver validates
which branch matches based on the `enum` values in each branch's `type` field.
Only one branch may match; supplying fields from a different branch causes a
validation error.

`x-kubernetes-preserve-unknown-fields: true` is intentionally NOT set on the
step items — unknown fields are rejected so the schema stays tight.

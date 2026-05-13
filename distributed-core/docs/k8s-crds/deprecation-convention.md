# CRD Field Deprecation Convention

## Marking a field deprecated

When a field in a CRD `openAPIV3Schema` is superseded, apply both:

1. **OpenAPI description prefix** — Start the field's `description` with `[DEPRECATED]`
   and explain the replacement:
   ```yaml
   stateful:
     type: boolean
     description: "[DEPRECATED] Use kind=statefulService instead. Kept for v1alpha1 back-compat."
   ```

2. **Codegen marker** — In the TypeScript types file (`types.ts`) add a `// +deprecated`
   line above the property and a `@deprecated` JSDoc tag so IDEs surface the warning:
   ```typescript
   /**
    * @deprecated Use `kind: 'statefulService'` instead.
    */
   // +deprecated
   stateful?: boolean;
   ```

3. **Webhook warning (future)** — Once the conversion webhook (hub#1318) is in place,
   emit an `x-kubernetes-validations` warning rule so `kubectl apply` prints a field-level
   warning when the deprecated field is set:
   ```yaml
   x-kubernetes-validations:
     - rule: "!has(self.stateful)"
       message: "spec.stateful is deprecated; use spec.kind=statefulService"
       reason: FieldValueForbidden
   ```
   This step is deferred until the webhook is wired (hub#1318).

## Deprecation lifecycle

| Phase | Action |
|-------|--------|
| v1alpha1 → v1beta1 | Add `[DEPRECATED]` description + `// +deprecated` marker |
| v1beta1 GA | Enable webhook validation warning |
| v1 stable | Remove deprecated field from schema; bump API version |

## Current deprecated fields

| CRD | Field | Reason | Replacement |
|-----|-------|--------|-------------|
| Workload | `spec.stateful` | Superseded by discriminated `spec.kind` | `spec.kind: statefulService` |

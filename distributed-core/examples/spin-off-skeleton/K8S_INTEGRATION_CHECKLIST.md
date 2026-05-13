# K8s Integration Checklist

Run through this list before declaring a spin-off workload production-ready on
Kubernetes. Each item has a one-line test you can verify without a full cluster.

---

## 1. announceAddress wired

The node must tell the cluster what address peers should use to reach it.
In Kubernetes this is the pod DNS name, not `localhost`.

```typescript
// In your WorkloadSpec env block or app bootstrap:
const announceAddress = process.env.ANNOUNCE_ADDRESS
  ?? `${process.env.POD_NAME}.${process.env.SERVICE_NAME}.${process.env.NAMESPACE}.svc.cluster.local`;
```

**Workload CR env injection:**

```yaml
env:
  - name: POD_NAME
    valueFrom:
      fieldRef:
        fieldPath: metadata.name
  - name: NAMESPACE
    valueFrom:
      fieldRef:
        fieldPath: metadata.namespace
  - name: SERVICE_NAME
    value: my-service-headless   # must match the headless Service name
  - name: ANNOUNCE_ADDRESS
    value: "$(POD_NAME).$(SERVICE_NAME).$(NAMESPACE).svc.cluster.local"
```

**Check:** `kubectl exec <pod> -- env | grep ANNOUNCE_ADDRESS` returns the expected FQDN.

---

## 2. Readiness and liveness probes wired

The `WorkloadReconciler` injects defaults (`/healthz` on port 8080), but
your app must actually serve that endpoint before the pod is marked Ready.

```typescript
// Minimal probe handler in your HTTP server:
server.on('request', (req, res) => {
  if (req.url === '/healthz') {
    res.writeHead(ready ? 200 : 503);
    res.end(ready ? 'ok' : 'not ready');
    return;
  }
  // ...
});
```

Set `ready = true` only after the cluster join handshake completes:

```typescript
await cluster.start();
ready = true;
```

**Check:** `kubectl get pod <pod> -o jsonpath='{.status.conditions[?(@.type=="Ready")].status}'` returns `True`.

---

## 3. Graceful drain wired (preStop hook)

Kubernetes sends SIGTERM, but the default 30-second grace period may not
be enough to drain in-flight requests and leave the cluster cleanly. The
`k8s-prestop-drain` pattern adds a `preStop` exec hook.

```yaml
# In your Workload CR or Helm values:
lifecycle:
  preStop:
    exec:
      command: ["/bin/sh", "-c", "sleep 5 && node dist/drain.js"]
```

`drain.js` should call `cluster.stop()` (or equivalent graceful leave) and
wait for in-flight work to complete before exiting.

See `docs/patterns/k8s-prestop-drain.md` for the full recipe.

**Check:** `kubectl delete pod <pod> --grace-period=60` completes without
the pod being force-killed.

---

## 4. Anti-affinity set

Three-node clusters should spread across failure domains. Without this,
a single node failure or AZ outage can take down quorum.

```yaml
# Add to your Workload CR spec:
placement:
  zoneSpread: true
  antiAffinity: soft    # use "hard" for prod, "soft" for dev
```

Or explicitly in a Deployment:

```yaml
affinity:
  podAntiAffinity:
    preferredDuringSchedulingIgnoredDuringExecution:   # soft
      - weight: 100
        podAffinityTerm:
          labelSelector:
            matchLabels:
              app.kubernetes.io/name: my-service
          topologyKey: topology.kubernetes.io/zone
```

**Check:** `kubectl get pod -o wide` shows pods on different nodes.

---

## 5. PVC sized appropriately

StatefulSet volumes default to 1Gi. Raft log and snapshot growth depends
on write rate. Rule of thumb: 20× the expected daily write volume, minimum
10Gi for any production cluster.

```yaml
storage:
  volumeClaimTemplates:
    - name: data
      size: 20Gi            # adjust based on workload
      storageClassName: standard
```

**Check:** `kubectl get pvc` shows Bound PVCs sized correctly and using
the right storage class for your environment.

---

## 6. Metrics port exposed and named

The `MetricsRegistry.httpHandler()` must be bound to a named port so
`ServiceMonitor` can discover it.

```yaml
# Container port in your Workload CR:
ports:
  - name: metrics
    containerPort: 8081
    protocol: TCP
```

```typescript
// In app bootstrap:
const metricsServer = http.createServer(metrics.httpHandler());
metricsServer.listen(8081);
```

**Check:** `kubectl port-forward <pod> 8081:8081 && curl localhost:8081/metrics`
returns Prometheus text format.

---

## Summary table

| Item | Verified by |
|---|---|
| 1. announceAddress | `kubectl exec` — FQDN resolves to pod IP |
| 2. Probes | `kubectl get pod` — Ready=True before traffic |
| 3. Graceful drain | `kubectl delete pod` — exits within grace period |
| 4. Anti-affinity | `kubectl get pod -o wide` — spread across nodes/zones |
| 5. PVC sized | `kubectl get pvc` — Bound, correct size |
| 6. Metrics port | `curl /metrics` — Prometheus text returned |

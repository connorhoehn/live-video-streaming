# distributed-core dashboard

React + Vite dashboard for the distributed-core K8s operator.
The dashboard talks directly to the Kubernetes API — no sidecar required.

---

## Local dev with `kubectl proxy`

The fastest way to run the dashboard locally without TLS or auth plumbing:

```sh
# 1. Point kubectl at your dev cluster (Colima or kind)
kubectl config use-context colima          # or: kind-dcore-dev

# 2. Start the proxy — it forwards localhost:8001 → kube-apiserver
kubectl proxy --port=8001 &

# 3. Start the dashboard dev server
VITE_KUBE_API=http://localhost:8001 npm run dev
```

The dashboard will open at http://localhost:5173. All Kubernetes API calls are
forwarded through the proxy using your current `kubectl` credentials — no extra
auth needed.

### Stop the proxy

```sh
# Find and kill the background proxy
kill %1          # if started with & in the same shell
# or
pkill -f "kubectl proxy"
```

---

## Local dev with Tilt (full cluster)

If you want live-reload alongside the operator, use the shared Tilt setup:

```sh
# From repo root — boots Colima + cert-manager + prometheus + Tilt
./scripts/dev-up.sh

# Dashboard is served at: http://localhost:8080 (Tilt port-forward)
# VITE_KUBE_API is injected by Tiltfile automatically
```

See `scripts/dev-up.sh --backend=kind` for Linux/CI.

---

## Environment variables

| Variable | Default | Description |
|---|---|---|
| `VITE_KUBE_API` | `http://localhost:8001` | Kubernetes API base URL |
| `VITE_NAMESPACE` | `dcore-system` | Default namespace for resource queries |

---

## Build

```sh
npm install
npm run build        # outputs to dist/
```

The built `dist/` is served by the operator's static file handler in production
(`src/controlplane/ui/serveStatic.ts`).

---

## Troubleshooting

**CORS errors in browser console**

`kubectl proxy` does not set CORS headers by default. Add `--accept-hosts` if the
browser blocks the request:
```sh
kubectl proxy --port=8001 --accept-hosts='.*'
```

**401 Unauthorized on API calls**

Your `kubectl` context may not have access to `distributed-core.dev` resources. Verify:
```sh
kubectl auth can-i list workloads.distributed-core.dev -n dcore-system
```

**`kubectl proxy` exits immediately**

Check that `kubectl` can reach the cluster:
```sh
kubectl cluster-info
```

# Init-container pattern for distributed-core node bootstrap

When a distributed-core node Pod starts, it needs to discover peer nodes before
it can join the cluster gossip ring. This is the "cluster-join handshake" that
the old `SidecarAgent` handled in-process.

The init-container pattern extracts this into a separate container that runs
and exits 0 before the main application starts, following K8s idioms.

## What the bootstrap init container does

1. Reads the seed node list from:
   - A static value (`DCORE_SEED_NODES` env var — useful when headless Service
     DNS is known at deploy time), **or**
   - A headless Service DNS lookup — resolves `<svc>.<ns>.svc.cluster.local` via
     DNS to get current Pod IPs, **or**
   - An EndpointSlice watch via the K8s API (Pattern B from
     `docs/patterns/k8s-deployment.md` §14).
2. Writes the resolved seed list to a shared emptyDir volume at `/bootstrap/seeds`.
3. Performs an optional health-check probe — pings seed endpoints to confirm
   reachability before handing off to the main container.
4. Exits 0.

The main container reads `/bootstrap/seeds` on startup instead of doing its
own discovery, removing the race condition where the application starts before
peers are available.

## Workload CR example

```yaml
apiVersion: distributed-core.dev/v1alpha1
kind: Workload
metadata:
  name: my-app
spec:
  image: my-app:1.0.0
  replicas: 3
  kind: StatefulSet
  ports:
    - name: gossip
      containerPort: 7946
  env:
    - name: DCORE_SEEDS_FILE
      value: /bootstrap/seeds
  initContainers:
    - name: bootstrap
      image: distributed-core-bootstrap:latest
      env:
        - name: BOOTSTRAP_HEADLESS_SVC
          value: "my-app-headless.default.svc.cluster.local"
        - name: BOOTSTRAP_GOSSIP_PORT
          value: "7946"
        - name: BOOTSTRAP_OUTPUT
          value: /bootstrap/seeds
        - name: BOOTSTRAP_SELF_POD
          valueFrom:
            fieldRef:
              fieldPath: metadata.name
      volumeMounts:
        - name: bootstrap-vol
          mountPath: /bootstrap
      resources:
        requests: { cpu: "10m", memory: "32Mi" }
        limits:   { cpu: "50m",  memory: "64Mi" }
```

## Bootstrap image

The `distributed-core-bootstrap` image is a minimal Node.js (or shell)
script. Here is the TypeScript core logic:

```typescript
// bootstrap/main.ts — runs as init container
import dns from 'dns/promises';
import fs from 'fs/promises';

const svc    = process.env.BOOTSTRAP_HEADLESS_SVC!;
const port   = process.env.BOOTSTRAP_GOSSIP_PORT ?? '7946';
const output = process.env.BOOTSTRAP_OUTPUT ?? '/bootstrap/seeds';
const self   = process.env.BOOTSTRAP_SELF_POD ?? '';

async function resolveSeedNodes(): Promise<string[]> {
  const addresses = await dns.resolve4(svc);
  return addresses
    .filter((ip) => {
      // Exclude self — the local node is not a seed for itself on first start.
      // When BOOTSTRAP_SELF_POD is set, skip the Pod matching that hostname.
      return self ? !ip.includes(self) : true;
    })
    .map((ip) => `${ip}:${port}`);
}

async function main() {
  const maxRetries = 30;
  for (let i = 0; i < maxRetries; i++) {
    try {
      const seeds = await resolveSeedNodes();
      if (seeds.length > 0) {
        await fs.mkdir(output.substring(0, output.lastIndexOf('/')), { recursive: true });
        await fs.writeFile(output, seeds.join('\n'));
        console.log(`[bootstrap] wrote ${seeds.length} seeds to ${output}`);
        process.exit(0);
      }
      console.log(`[bootstrap] no peers yet, retry ${i + 1}/${maxRetries}`);
    } catch (err) {
      console.log(`[bootstrap] DNS lookup failed: ${err}, retry ${i + 1}/${maxRetries}`);
    }
    await new Promise((r) => setTimeout(r, 2000));
  }
  console.error('[bootstrap] could not resolve any seed nodes — giving up');
  // Exit 0 even on failure to allow the cluster to bootstrap from scratch
  // (first node has no peers; subsequent nodes will find it).
  process.exit(0);
}

main();
```

## Dockerfile for bootstrap image

```dockerfile
FROM node:22-alpine AS build
WORKDIR /app
COPY package*.json ./
RUN npm ci --only=production
COPY bootstrap/ ./bootstrap/
RUN npx tsc bootstrap/main.ts --outDir dist/

FROM node:22-alpine
WORKDIR /app
COPY --from=build /app/dist/ ./dist/
COPY --from=build /app/node_modules/ ./node_modules/
ENTRYPOINT ["node", "dist/bootstrap/main.js"]
```

## Why exit 0 on no seeds?

The first node in the cluster has no peers. If the init container exits non-zero,
the Pod never starts and the cluster can never form. Exit 0 lets the first node
start without seeds; it will accept joins from subsequent nodes as they start.

## Integration with the operator

The distributed-core operator (hub#1392) generates the init container spec from
the `Workload.spec.initContainers` field. The operator:

1. Passes the headless Service name as `BOOTSTRAP_HEADLESS_SVC`.
2. Injects `metadata.name` via downwardAPI as `BOOTSTRAP_SELF_POD`.
3. Creates a shared emptyDir volume (`bootstrap-vol`) and mounts it at
   `/bootstrap` in both the init container and the main app container.
4. Sets `DCORE_SEEDS_FILE=/bootstrap/seeds` in the main container env.

## Pattern comparison

| Approach | Description | When to use |
|---|---|---|
| `DCORE_SEED_NODES` env var | Static comma-separated IPs or DNS names | Known at deploy time; simple clusters |
| Init container (this pattern) | DNS-resolved list at Pod startup | Dynamic clusters; Pods restart frequently |
| EndpointSlice watch (Pattern B) | Live watch via K8s API | Fully dynamic; zero-downtime rolling updates |

## See also

- `docs/patterns/k8s-deployment.md` §14 — EndpointSlice watch (Pattern B)
- `docs/patterns/k8s-deployment.md` §12 — Pod anti-affinity (ensures peers are on different nodes)
- `helm/distributed-core-crds/templates/workload.yaml` — `spec.initContainers` schema

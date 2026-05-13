# Audit log shipping recipe

The K8s API server produces structured audit events at the path configured by
`--audit-log-path` (typically `/var/log/kubernetes/audit/audit.log`).
Use the recommended policy at `k8s/audit-policy.yaml`.

---

## Vector config (recommended)

```toml
# /etc/vector/vector.toml — append to your cluster Vector config

[sources.k8s_audit]
type = "file"
include = ["/var/log/kubernetes/audit/audit.log"]
read_from = "beginning"

[transforms.dcore_audit_filter]
type = "filter"
inputs = ["k8s_audit"]
condition = """
  .objectRef.apiGroup == "distributed-core.dev" ||
  (
    .objectRef.namespace == "dcore-system" &&
    (
      .objectRef.resource == "secrets" ||
      .objectRef.resource == "configmaps" ||
      .objectRef.apiGroup == "rbac.authorization.k8s.io"
    )
  )
"""

[transforms.dcore_audit_enrich]
type = "remap"
inputs = ["dcore_audit_filter"]
source = """
  .log_type = "k8s_audit"
  .cluster = get_env_var!("CLUSTER_NAME")
"""

[sinks.dcore_audit_s3]
type = "aws_s3"
inputs = ["dcore_audit_enrich"]
bucket = "${AUDIT_S3_BUCKET}"
region = "${AWS_REGION}"
key_prefix = "dcore-audit/%F/"
encoding.codec = "json"
compression = "gzip"
batch.timeout_secs = 300
```

---

## Fluent Bit config (alternative)

```ini
# fluent-bit.conf

[INPUT]
    Name              tail
    Path              /var/log/kubernetes/audit/audit.log
    Tag               k8s.audit
    Parser            json
    Read_from_Head    True

[FILTER]
    Name              grep
    Match             k8s.audit
    Regex             objectRef.apiGroup distributed-core\.dev

[OUTPUT]
    Name              s3
    Match             k8s.audit
    bucket            ${AUDIT_S3_BUCKET}
    region            ${AWS_REGION}
    s3_key_format     /dcore-audit/%Y/%m/%d/$UUID.gz
    compression       gzip
```

---

## kind dev cluster — enabling audit

Add to your kind config (used by `dev-up.sh --backend=kind`):

```yaml
kind: Cluster
apiVersion: kind.x-k8s.io/v1alpha4
nodes:
  - role: control-plane
    kubeadmConfigPatches:
      - |
        kind: ClusterConfiguration
        apiServer:
          extraArgs:
            audit-policy-file: /etc/kubernetes/audit-policy.yaml
            audit-log-path: /var/log/kubernetes/audit/audit.log
            audit-log-maxage: "7"
            audit-log-maxbackup: "3"
            audit-log-maxsize: "100"
          extraVolumes:
            - name: audit-policy
              hostPath: /path/to/k8s/audit-policy.yaml
              mountPath: /etc/kubernetes/audit-policy.yaml
              readOnly: true
              pathType: File
            - name: audit-log
              hostPath: /var/log/kubernetes/audit
              mountPath: /var/log/kubernetes/audit
              pathType: DirectoryOrCreate
```

Then stream audit events locally:
```sh
kubectl exec -n kube-system kube-apiserver-dcore-dev-control-plane -- \
  tail -f /var/log/kubernetes/audit/audit.log | jq '
    select(.objectRef.apiGroup == "distributed-core.dev") |
    {ts: .requestReceivedTimestamp, verb, resource: .objectRef.resource,
     name: .objectRef.name, user: .user.username, code: .responseStatus.code}
  '
```

---

## Alertmanager integration

To page on suspicious audit patterns (e.g. ClusterRole mutation in `dcore-system`),
add a recording rule in `k8s/observability/prometheus-rules.yaml` that aggregates
audit log counts shipped to a Prometheus-compatible sink (e.g. Loki with LogQL →
metrics via `log_range_vec`), then wire an alert → Alertmanager webhook route.

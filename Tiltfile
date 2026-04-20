allow_k8s_contexts('colima')

docker_build(
    'live-streaming/sfu',
    '.',
    dockerfile='Dockerfile',
    ignore=['node_modules', '.git', '*.log', 'k8s'],
)

docker_build(
    'live-streaming/tester',
    '.',
    dockerfile='Dockerfile.tester',
    only=['Dockerfile.tester'],
)

docker_build(
    'live-streaming/wcli',
    '.',
    dockerfile='Dockerfile.wcli',
    only=['Dockerfile.wcli', 'wcli'],
)

k8s_yaml([
    'k8s/namespace.yaml',
    'k8s/redis.yaml',
    'k8s/coturn.yaml',
    'k8s/coordinator.yaml',
    'k8s/sfu.yaml',
    'k8s/sfu-hpa.yaml',
    'k8s/tester.yaml',
    'k8s/wcli.yaml',
    'k8s/prometheus.yaml',
    'k8s/grafana.yaml',
])

k8s_resource('redis', port_forwards='6377:6379', labels=['infra'])
k8s_resource('coturn', resource_deps=[], labels=['infra'])
k8s_resource(
    'coordinator',
    port_forwards=['4000:4000', '2020:2020'],
    resource_deps=['redis'],
    labels=['app'],
)
k8s_resource(
    'sfu',
    port_forwards=['3001:3001'],
    resource_deps=['coordinator'],
    labels=['app'],
)

k8s_resource('tester', resource_deps=['sfu'], labels=['app'])
k8s_resource('wcli', resource_deps=['sfu'], labels=['app'])

k8s_resource(
    'prometheus',
    port_forwards=['9090:9090'],
    resource_deps=['sfu'],
    labels=['observability'],
)
k8s_resource(
    'grafana',
    port_forwards=['3000:3000'],
    resource_deps=['prometheus'],
    labels=['observability'],
)

local_resource(
    'validate-fanout',
    cmd='./scripts/validate-fanout.sh',
    resource_deps=['sfu'],
    auto_init=False,
    trigger_mode=TRIGGER_MODE_MANUAL,
    labels=['validate'],
)

local_resource(
    'validate-dataplane',
    cmd='./scripts/validate-dataplane.sh',
    resource_deps=['sfu', 'tester'],
    auto_init=False,
    trigger_mode=TRIGGER_MODE_MANUAL,
    labels=['validate'],
)

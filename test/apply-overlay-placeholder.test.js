'use strict';
/**
 * scripts/apply-overlay.sh must stop before it touches the cluster while the
 * ec2 overlay still has the ACME_EMAIL_REPLACE_ME placeholder. kubectl is a
 * stub that records its calls and prints a fixture for `kustomize`.
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.join(__dirname, '..');

function applyOverlay(rendered) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lvs-overlay-'));
  try {
    fs.writeFileSync(path.join(dir, 'rendered.yaml'), rendered);
    fs.writeFileSync(path.join(dir, 'kubectl'), `#!/bin/sh
echo "$*" >> "${dir}/calls"
case "$1" in
  kustomize) cat "${dir}/rendered.yaml" ;;
  apply) echo "statefulset.apps/sfu configured" ;;
esac
`, { mode: 0o755 });
    const run = spawnSync('bash', [path.join(ROOT, 'scripts/apply-overlay.sh'), dir], {
      env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, IMAGE: 'sfu:test', SKIP_ROLLOUT_WAIT: '1' },
      encoding: 'utf8',
    });
    return { ...run, calls: fs.readFileSync(path.join(dir, 'calls'), 'utf8') };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('refuses an overlay whose certificate email is still the placeholder', () => {
  const run = applyOverlay('spec:\n  acme:\n    email: ACME_EMAIL_REPLACE_ME\n');
  assert.equal(run.status, 2);
  assert.match(run.stderr, /ACME_EMAIL_REPLACE_ME/);
  assert.doesNotMatch(run.calls, /^apply /m);
});

for (const [name, line] of [['SFU_HOST_REPLACE_ME', '- host: SFU_HOST_REPLACE_ME'], ['TURN_HOST_REPLACE_ME', 'value: "turn:TURN_HOST_REPLACE_ME:3478"']]) {
  test(`refuses an overlay that still has ${name}, and ignores it in a comment`, () => {
    const run = applyOverlay(`spec:\n  ${line}\n`);
    assert.equal(run.status, 2);
    assert.match(run.stderr, new RegExp(name));
    assert.doesNotMatch(run.calls, /^apply /m);
    assert.equal(applyOverlay(`# ${name}\nspec: {}\n`).status, 0);
  });
}

test('applies the overlay once the email is set', () => {
  const run = applyOverlay('spec:\n  acme:\n    email: ops@example.com\n');
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.calls, /^apply -k /m);
});

test('the ec2 overlay ships the placeholder the script looks for', () => {
  const ingress = fs.readFileSync(path.join(ROOT, 'k8s/overlays/ec2/ingress.yaml'), 'utf8');
  assert.match(ingress, /^\s*email: ACME_EMAIL_REPLACE_ME$/m);
  assert.match(ingress, /^\s*- host: SFU_HOST_REPLACE_ME$/m);
  const env = fs.readFileSync(path.join(ROOT, 'k8s/overlays/ec2/sfu-env-patch.yaml'), 'utf8');
  assert.match(env, /value: "https:\/\/SFU_HOST_REPLACE_ME"/);
  assert.match(env, /value: "turn:TURN_HOST_REPLACE_ME:3478"/);
});

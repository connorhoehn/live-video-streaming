'use strict';
/**
 * No credentials in the repository, and the deploy config fails closed.
 *
 * Security review 2026-11-06: coturn shipped `user=REPLACED:REPLACED` behind
 * an internet-facing load balancer with no private-peer denial, the base
 * kustomization carried the mediasoup DTLS private key (base64 in a Secret),
 * the image trusted a corporate proxy CA, dev scripts defaulted ADMIN_TOKEN
 * to `admin`, and HS256 participant tokens (no audience or issuer check)
 * were accepted by default.
 *
 * This is the CI gate for those. It reads tracked files only (`git grep` /
 * `git ls-files`), so local untracked files never fail it.
 *
 * Run: node --test test/security/committed-secrets.test.js
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..', '..');

// Matches outside test/ fail the gate; tests may hold fixtures.
const OUTSIDE_TESTS = [':!test/**', ':!**/*.test.js', ':!**/*.test.ts', ':!**/*.test.tsx'];

function gitGrep(args) {
  try {
    return execFileSync('git', ['grep', '-nI', ...args], { cwd: ROOT, encoding: 'utf8' }).trim();
  } catch (err) {
    if (err.status === 1) return ''; // no match
    throw err;
  }
}

function read(rel) {
  return fs.readFileSync(path.join(ROOT, rel), 'utf8');
}

describe('no committed credentials', () => {
  it('no TURN default passwords or PEM private keys in plain text', () => {
    const hits = gitGrep(['-E', 'turnpass|webrtc123|BEGIN (RSA |EC |OPENSSH |DSA |ENCRYPTED )?PRIVATE KEY', '--', '.', ...OUTSIDE_TESTS]);
    assert.equal(hits, '', `committed secrets:\n${hits}`);
  });

  it('no base64-encoded PEM private keys (e.g. a Kubernetes Secret data field)', () => {
    // "-----BEGIN" base64-encodes to "LS0tLS1CRUdJTi" at offset 0, which is
    // where a PEM file starts inside a Secret's data value.
    const hits = gitGrep(['-oE', 'LS0tLS1CRUdJTi[A-Za-z0-9+/=]{8,}', '--', '.', ...OUTSIDE_TESTS]);
    const keys = hits.split('\n').filter(Boolean).filter((line) => {
      const b64 = line.slice(line.indexOf('LS0tLS1CRUdJTi'));
      const text = Buffer.from(b64, 'base64').toString('utf8');
      return /PRIVATE KEY/.test(text);
    });
    assert.deepEqual(keys, [], `base64 private keys:\n${keys.join('\n')}`);
  });

  it('no proxy CA certificate in the tree or the image', () => {
    const tracked = execFileSync('git', ['ls-files', '--', 'proxy-ca.pem'], { cwd: ROOT, encoding: 'utf8' }).trim();
    assert.equal(tracked, '', 'proxy-ca.pem is tracked');
    const dockerfile = read('Dockerfile');
    assert.doesNotMatch(dockerfile, /COPY\s+proxy-ca\.pem/);
    assert.doesNotMatch(dockerfile, /ca-certificates\/proxy-ca/);
  });
});

describe('fail-closed defaults', () => {
  it('the runtime image runs with NODE_ENV=production', () => {
    const dockerfile = read('Dockerfile');
    const stages = dockerfile.split(/^FROM /m);
    assert.match(stages[stages.length - 1], /^ENV NODE_ENV=production$/m);
  });

  it('dev scripts do not default ADMIN_TOKEN to "admin"', () => {
    const pkg = JSON.parse(read('package.json'));
    for (const [name, cmd] of Object.entries(pkg.scripts)) {
      assert.doesNotMatch(cmd, /ADMIN_TOKEN=admin\b/, `npm script ${name}`);
    }
    const hits = gitGrep(['-E', 'ADMIN_TOKEN(:-|-)admin\\b|ADMIN_TOKEN=admin\\b', '--', 'scripts', 'hack', 'k8s', 'Tiltfile', 'package.json', 'README.md']);
    assert.equal(hits, '', `ADMIN_TOKEN defaults to admin:\n${hits}`);
  });

  it('HS256 participant tokens are off unless LVS_JWT_HS256_ALLOWED=true', () => {
    const saved = process.env.LVS_JWT_HS256_ALLOWED;
    delete process.env.LVS_JWT_HS256_ALLOWED;
    try {
      delete require.cache[require.resolve('../../src/config/flags')];
      assert.equal(require('../../src/config/flags').LVS_JWT_HS256_ALLOWED, false);
    } finally {
      if (saved !== undefined) process.env.LVS_JWT_HS256_ALLOWED = saved;
      delete require.cache[require.resolve('../../src/config/flags')];
    }
  });
});

describe('coturn', () => {
  const conf = read('k8s/base/coturn.yaml');

  it('authenticates with a shared secret from a Kubernetes Secret, not static users', () => {
    assert.match(conf, /^\s*use-auth-secret\s*$/m);
    assert.doesNotMatch(conf, /^\s*lt-cred-mech\s*$/m);
    assert.doesNotMatch(conf, /^\s*user=/m);
    assert.match(conf, /secretKeyRef:\s*\n\s*name: turn-shared-secret/);
  });

  for (const range of [
    '10.0.0.0-10.255.255.255',
    '172.16.0.0-172.31.255.255',
    '192.168.0.0-192.168.255.255',
    '169.254.0.0-169.254.255.255',
    '127.0.0.0-127.255.255.255',
  ]) {
    it(`denies relaying to ${range}`, () => {
      assert.match(conf, new RegExp(`^\\s*denied-peer-ip=${range.replace(/\./g, '\\.')}\\s*$`, 'm'));
    });
  }

  it('the SFU reads the same secret and no static TURN user', () => {
    const sfu = read('k8s/base/sfu.yaml');
    assert.doesNotMatch(sfu, /TURN_USER|TURN_PASS/);
    assert.match(sfu, /name: LVS_TURN_STATIC_SECRET\s*\n\s*valueFrom:\s*\n\s*secretKeyRef:\s*\n\s*name: turn-shared-secret/);
  });

  it('the EC2 overlay renders the hardened config instead of the image default', () => {
    const ec2 = read('k8s/overlays/ec2/coturn-loadbalancer-patch.yaml');
    assert.doesNotMatch(ec2, /\/etc\/coturn\/turnserver\.conf/);
    assert.doesNotMatch(ec2, /^\s*args:/m, 'ec2 must not replace the base entrypoint');
  });
});

/**
 * Coverage-gap tests for ClusterSecurity (src/identity/keys/ClusterSecurity.ts).
 * The class delegates to a KeyManager via IClusterManagerContext. Tests use a
 * real KeyManager instance to avoid deep mocking and to exercise actual crypto.
 *
 * Covers all public methods:
 *   - setContext / getPublicKey
 *   - pinNodeCertificate / unpinNodeCertificate / getPinnedCertificates
 *   - verifyNodeMessage (pinned + unknown node)
 *   - verifyClusterPayload / signClusterPayload
 *   - verifyPinnedCertificate
 *   - getSecurityConfig
 *   - validateNodeIdentity (pinned match, pinned mismatch, unpinned)
 *   - "no context" guards for each method
 */

import { ClusterSecurity } from '../../../src/identity/keys/ClusterSecurity';
import { KeyManager } from '../../../src/identity/KeyManager';

// ---------------------------------------------------------------------------
// Helper: build a minimal IClusterManagerContext stub
// ---------------------------------------------------------------------------

function makeContext(km?: KeyManager) {
  const keyManager = km ?? new KeyManager();
  return { keyManager } as any;
}

// ---------------------------------------------------------------------------
// No-context guards
// ---------------------------------------------------------------------------

describe('ClusterSecurity — no-context guards', () => {
  const sec = new ClusterSecurity();

  const methods: Array<[string, () => void]> = [
    ['getPublicKey', () => sec.getPublicKey()],
    ['pinNodeCertificate', () => sec.pinNodeCertificate('n', 'k')],
    ['unpinNodeCertificate', () => sec.unpinNodeCertificate('n')],
    ['getPinnedCertificates', () => sec.getPinnedCertificates()],
    ['verifyNodeMessage', () => sec.verifyNodeMessage('msg', 'sig', 'n')],
    ['verifyClusterPayload', () => sec.verifyClusterPayload({})],
    ['signClusterPayload', () => sec.signClusterPayload({})],
    ['verifyPinnedCertificate', () => sec.verifyPinnedCertificate('n', 'k')],
    ['getSecurityConfig', () => sec.getSecurityConfig()],
    ['validateNodeIdentity', () => sec.validateNodeIdentity('n')],
  ];

  methods.forEach(([name, fn]) => {
    it(`${name}() throws when context is not set`, () => {
      expect(fn).toThrow('requires context');
    });
  });
});

// ---------------------------------------------------------------------------
// With context
// ---------------------------------------------------------------------------

describe('ClusterSecurity — with context', () => {
  let sec: ClusterSecurity;
  let km: KeyManager;

  beforeEach(() => {
    km = new KeyManager();
    sec = new ClusterSecurity();
    sec.setContext(makeContext(km));
  });

  // ── getPublicKey ───────────────────────────────────────────────────────────

  it('getPublicKey returns a PEM string', () => {
    const key = sec.getPublicKey();
    expect(typeof key).toBe('string');
    expect(key.length).toBeGreaterThan(0);
  });

  // ── pin / unpin / getPinnedCertificates ────────────────────────────────────

  it('pinNodeCertificate stores a certificate', () => {
    sec.pinNodeCertificate('remote-node', 'fake-pem');
    const pinned = sec.getPinnedCertificates();
    expect(pinned.has('remote-node')).toBe(true);
    expect(pinned.get('remote-node')).toBe('fake-pem');
  });

  it('unpinNodeCertificate removes a pinned cert and returns true', () => {
    sec.pinNodeCertificate('node-x', 'fake-pem');
    const removed = sec.unpinNodeCertificate('node-x');
    expect(removed).toBe(true);
    expect(sec.getPinnedCertificates().has('node-x')).toBe(false);
  });

  it('unpinNodeCertificate returns false for an unknown node', () => {
    expect(sec.unpinNodeCertificate('nobody')).toBe(false);
  });

  // ── verifyNodeMessage ──────────────────────────────────────────────────────

  it('verifyNodeMessage returns false for a node with no pinned cert', () => {
    expect(sec.verifyNodeMessage('hello', 'sig', 'unpinned-node')).toBe(false);
  });

  it('verifyNodeMessage returns true for a valid signature with the correct pinned key', () => {
    const remoteKm = new KeyManager();
    const pubKey = remoteKm.getPublicKey();
    const { signature } = remoteKm.sign('test-message');

    sec.pinNodeCertificate('remote', pubKey);
    expect(sec.verifyNodeMessage('test-message', signature, 'remote')).toBe(true);
  });

  it('verifyNodeMessage returns false for a tampered message', () => {
    const remoteKm = new KeyManager();
    const pubKey = remoteKm.getPublicKey();
    const { signature } = remoteKm.sign('original-message');

    sec.pinNodeCertificate('remote', pubKey);
    expect(sec.verifyNodeMessage('tampered-message', signature, 'remote')).toBe(false);
  });

  // ── signClusterPayload / verifyClusterPayload ──────────────────────────────

  it('signClusterPayload returns a payload with signature fields', () => {
    const signed = sec.signClusterPayload({ action: 'join' });
    expect(signed).toHaveProperty('signature');
    expect(signed).toHaveProperty('signedBy');
    expect(signed).toHaveProperty('signedAt');
    expect(signed.action).toBe('join');
  });

  it('verifyClusterPayload returns true for a locally-signed payload', () => {
    const signed = sec.signClusterPayload({ action: 'leave' });
    expect(sec.verifyClusterPayload(signed)).toBe(true);
  });

  it('verifyClusterPayload returns false for an unsigned payload', () => {
    expect(sec.verifyClusterPayload({ action: 'no-sig' })).toBe(false);
  });

  // ── verifyPinnedCertificate ────────────────────────────────────────────────

  it('verifyPinnedCertificate returns true when key matches pinned cert', () => {
    sec.pinNodeCertificate('node-q', 'pinned-key');
    expect(sec.verifyPinnedCertificate('node-q', 'pinned-key')).toBe(true);
  });

  it('verifyPinnedCertificate returns false when key does not match', () => {
    sec.pinNodeCertificate('node-q', 'pinned-key');
    expect(sec.verifyPinnedCertificate('node-q', 'wrong-key')).toBe(false);
  });

  it('verifyPinnedCertificate returns true for an unknown node (no pinning requirement)', () => {
    expect(sec.verifyPinnedCertificate('unknown', 'any-key')).toBe(true);
  });

  // ── getSecurityConfig ──────────────────────────────────────────────────────

  it('getSecurityConfig returns certificatePinningEnabled=false when no certs pinned', () => {
    const cfg = sec.getSecurityConfig();
    expect(cfg.certificatePinningEnabled).toBe(false);
    expect(cfg.pinnedCertificatesCount).toBe(0);
    expect(cfg.messageSigningEnabled).toBe(true);
  });

  it('getSecurityConfig reflects pinned cert count', () => {
    sec.pinNodeCertificate('a', 'key-a');
    sec.pinNodeCertificate('b', 'key-b');
    const cfg = sec.getSecurityConfig();
    expect(cfg.certificatePinningEnabled).toBe(true);
    expect(cfg.pinnedCertificatesCount).toBe(2);
  });

  // ── validateNodeIdentity ───────────────────────────────────────────────────

  it('validateNodeIdentity returns isPinned=false for an unknown node', () => {
    const result = sec.validateNodeIdentity('stranger');
    expect(result.isPinned).toBe(false);
    expect(result.isValid).toBe(true);
  });

  it('validateNodeIdentity returns isPinned=true + isValid=true when key matches', () => {
    sec.pinNodeCertificate('trusted', 'correct-key');
    const result = sec.validateNodeIdentity('trusted', 'correct-key');
    expect(result.isPinned).toBe(true);
    expect(result.isValid).toBe(true);
  });

  it('validateNodeIdentity returns isPinned=true + isValid=false when key mismatches', () => {
    sec.pinNodeCertificate('pinned-node', 'expected-key');
    const result = sec.validateNodeIdentity('pinned-node', 'wrong-key');
    expect(result.isPinned).toBe(true);
    expect(result.isValid).toBe(false);
    expect(result.reason).toContain('mismatch');
  });

  it('validateNodeIdentity returns isValid=true when node is pinned and no key provided', () => {
    sec.pinNodeCertificate('pinned-node', 'some-key');
    const result = sec.validateNodeIdentity('pinned-node');
    expect(result.isPinned).toBe(true);
    expect(result.isValid).toBe(true);
  });
});

import { ClusterSecurity } from '../../../src/identity/keys/ClusterSecurity';
import { KeyManager } from '../../../src/identity/KeyManager';

function makeMockContext(pinnedCerts = new Map<string, string>()) {
  return {
    keyManager: {
      getPublicKey: jest.fn().mockReturnValue('pk-abc'),
      pinCertificate: jest.fn(),
      unpinCertificate: jest.fn().mockReturnValue(true),
      getPinnedCertificates: jest.fn().mockReturnValue(pinnedCerts),
      verifyClusterPayload: jest.fn().mockReturnValue(true),
      signClusterPayload: jest.fn().mockImplementation((p: object) => ({
        ...p,
        signature: 'fake-sig',
        signedBy: 'pk-abc',
        signedAt: 1000,
      })),
      verifyPinnedCertificate: jest.fn().mockReturnValue(true),
    },
  };
}

describe('ClusterSecurity — without context', () => {
  it('throws when context is not set', () => {
    const sec = new ClusterSecurity();
    expect(() => sec.getPublicKey()).toThrow('requires context');
    expect(() => sec.verifyNodeMessage('m', 'sig', 'node-1')).toThrow('requires context');
    expect(() => sec.getSecurityConfig()).toThrow('requires context');
  });
});

describe('ClusterSecurity — with context', () => {
  it('getPublicKey delegates to keyManager', () => {
    const ctx = makeMockContext();
    const sec = new ClusterSecurity();
    sec.setContext(ctx as never);
    expect(sec.getPublicKey()).toBe('pk-abc');
    expect(ctx.keyManager.getPublicKey).toHaveBeenCalled();
  });

  it('pinNodeCertificate delegates to keyManager.pinCertificate', () => {
    const ctx = makeMockContext();
    const sec = new ClusterSecurity();
    sec.setContext(ctx as never);
    sec.pinNodeCertificate('node-1', 'pk-xyz');
    expect(ctx.keyManager.pinCertificate).toHaveBeenCalledWith('node-1', 'pk-xyz');
  });

  it('unpinNodeCertificate returns the result from keyManager', () => {
    const ctx = makeMockContext();
    const sec = new ClusterSecurity();
    sec.setContext(ctx as never);
    expect(sec.unpinNodeCertificate('node-1')).toBe(true);
    expect(ctx.keyManager.unpinCertificate).toHaveBeenCalledWith('node-1');
  });

  it('getPinnedCertificates returns the map from keyManager', () => {
    const certs = new Map([['node-1', 'pk-1']]);
    const ctx = makeMockContext(certs);
    const sec = new ClusterSecurity();
    sec.setContext(ctx as never);
    expect(sec.getPinnedCertificates()).toBe(certs);
  });

  it('verifyNodeMessage returns false when the node has no pinned certificate', () => {
    const ctx = makeMockContext(new Map());
    const sec = new ClusterSecurity();
    sec.setContext(ctx as never);
    expect(sec.verifyNodeMessage('msg', 'sig', 'unknown-node')).toBe(false);
  });

  it('verifyNodeMessage calls KeyManager.verify with the pinned public key', () => {
    const certs = new Map([['node-1', 'pk-node-1']]);
    const ctx = makeMockContext(certs);
    const sec = new ClusterSecurity();
    sec.setContext(ctx as never);

    const verifySpy = jest.spyOn(KeyManager, 'verify').mockReturnValue({ isValid: true });
    const result = sec.verifyNodeMessage('hello', 'my-sig', 'node-1');
    expect(verifySpy).toHaveBeenCalledWith('hello', 'my-sig', 'pk-node-1');
    expect(result).toBe(true);
    verifySpy.mockRestore();
  });

  it('verifyClusterPayload delegates to keyManager', () => {
    const ctx = makeMockContext();
    const sec = new ClusterSecurity();
    sec.setContext(ctx as never);
    const payload = { data: 'x', signature: 'sig', signedBy: 'pk', signedAt: 0 };
    expect(sec.verifyClusterPayload(payload)).toBe(true);
    expect(ctx.keyManager.verifyClusterPayload).toHaveBeenCalledWith(payload);
  });

  it('signClusterPayload delegates to keyManager and returns signed payload', () => {
    const ctx = makeMockContext();
    const sec = new ClusterSecurity();
    sec.setContext(ctx as never);
    const signed = sec.signClusterPayload({ data: 'x' });
    expect(signed).toMatchObject({ data: 'x', signature: 'fake-sig' });
  });

  it('getSecurityConfig reflects pinned-cert count', () => {
    const certs = new Map([['n1', 'pk1'], ['n2', 'pk2']]);
    const ctx = makeMockContext(certs);
    const sec = new ClusterSecurity();
    sec.setContext(ctx as never);
    const cfg = sec.getSecurityConfig();
    expect(cfg.certificatePinningEnabled).toBe(true);
    expect(cfg.pinnedCertificatesCount).toBe(2);
    expect(cfg.messageSigningEnabled).toBe(true);
  });

  it('getSecurityConfig: certificatePinningEnabled is false when no certs are pinned', () => {
    const ctx = makeMockContext(new Map());
    const sec = new ClusterSecurity();
    sec.setContext(ctx as never);
    expect(sec.getSecurityConfig().certificatePinningEnabled).toBe(false);
  });

  it('validateNodeIdentity: valid + pinned when key matches pinned cert', () => {
    const certs = new Map([['node-1', 'pk-match']]);
    const ctx = makeMockContext(certs);
    const sec = new ClusterSecurity();
    sec.setContext(ctx as never);
    expect(sec.validateNodeIdentity('node-1', 'pk-match')).toEqual({ isValid: true, isPinned: true });
  });

  it('validateNodeIdentity: invalid when provided key mismatches pinned cert', () => {
    const certs = new Map([['node-1', 'pk-correct']]);
    const ctx = makeMockContext(certs);
    const sec = new ClusterSecurity();
    sec.setContext(ctx as never);
    const result = sec.validateNodeIdentity('node-1', 'pk-wrong');
    expect(result.isValid).toBe(false);
    expect(result.isPinned).toBe(true);
    expect(result.reason).toContain('mismatch');
  });

  it('validateNodeIdentity: valid + not pinned when no cert is registered for the node', () => {
    const ctx = makeMockContext(new Map());
    const sec = new ClusterSecurity();
    sec.setContext(ctx as never);
    expect(sec.validateNodeIdentity('node-x')).toEqual({ isValid: true, isPinned: false });
  });
});

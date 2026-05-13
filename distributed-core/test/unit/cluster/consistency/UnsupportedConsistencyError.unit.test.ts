import { UnsupportedConsistencyError } from '../../../../src/cluster/consistency/UnsupportedConsistencyError';

describe('UnsupportedConsistencyError', () => {
  it('is an instance of Error', () => {
    const err = new UnsupportedConsistencyError('LINEAR', 'QuorumProtocol');
    expect(err).toBeInstanceOf(Error);
  });

  it('is an instance of UnsupportedConsistencyError', () => {
    const err = new UnsupportedConsistencyError('LINEAR', 'QuorumProtocol');
    expect(err).toBeInstanceOf(UnsupportedConsistencyError);
  });

  it('sets name to UnsupportedConsistencyError', () => {
    const err = new UnsupportedConsistencyError('ONE', 'RaftProtocol');
    expect(err.name).toBe('UnsupportedConsistencyError');
  });

  it('exposes the level property', () => {
    const err = new UnsupportedConsistencyError('LOCAL_QUORUM', 'MyProtocol');
    expect(err.level).toBe('LOCAL_QUORUM');
  });

  it('exposes the protocol property', () => {
    const err = new UnsupportedConsistencyError('ALL', 'SingleNodeProtocol');
    expect(err.protocol).toBe('SingleNodeProtocol');
  });

  it('message includes both the protocol name and consistency level', () => {
    const err = new UnsupportedConsistencyError('EACH_QUORUM', 'RaftProtocol');
    expect(err.message).toContain('RaftProtocol');
    expect(err.message).toContain('EACH_QUORUM');
  });
});

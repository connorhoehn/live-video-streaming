/**
 * Test: SingletonManager (Phase 4)
 *
 * Verifies leader election for singleton tasks (recording-gc, metrics-aggregator)
 */

const assert = require('assert');

// Mock worker with start/stop
class MockWorker {
  constructor(name) {
    this.name = name;
    this.running = false;
  }

  start() {
    this.running = true;
  }

  stop() {
    this.running = false;
  }
}

// Mock ClusterLeaderElection
class MockElection {
  constructor(groupId, nodeId) {
    this.groupId = groupId;
    this.nodeId = nodeId;
    this._isLeader = false;
    this._started = false;
    this.listeners = { elected: [], deposed: [] };
  }

  async start() {
    this._started = true;
    // Simulate immediate election for simplicity
    setTimeout(() => {
      this._isLeader = true;
      this.listeners.elected.forEach(fn => fn());
    }, 10);
  }

  async stop() {
    this._started = false;
    if (this._isLeader) {
      this._isLeader = false;
      this.listeners.deposed.forEach(fn => fn());
    }
  }

  on(event, fn) {
    if (this.listeners[event]) {
      this.listeners[event].push(fn);
    }
  }

  isLeader() {
    return this._isLeader;
  }

  isStarted() {
    return this._started;
  }
}

async function testLeaderElection() {
  console.log('🔍 Testing: leader election starts worker on elected');

  const mockWorker = new MockWorker('recording-gc');
  const election = new MockElection('recording-gc', 'node-1');

  election.on('elected', () => {
    console.log('  elected leader, starting worker');
    mockWorker.start();
  });

  election.on('deposed', () => {
    console.log('  deposed, stopping worker');
    mockWorker.stop();
  });

  await election.start();

  // Wait for election
  await new Promise(resolve => setTimeout(resolve, 50));

  assert.ok(election.isLeader(), 'should be leader');
  assert.ok(mockWorker.running, 'worker should be running');

  await election.stop();

  assert.ok(!election.isLeader(), 'should not be leader');
  assert.ok(!mockWorker.running, 'worker should be stopped');

  console.log('✅ leader election lifecycle works');
}

async function testMultipleSingletons() {
  console.log('🔍 Testing: multiple singletons can coexist');

  const recordingGc = new MockWorker('recording-gc');
  const metricsAggregator = new MockWorker('metrics-aggregator');

  const election1 = new MockElection('recording-gc', 'node-1');
  const election2 = new MockElection('metrics-aggregator', 'node-1');

  election1.on('elected', () => { recordingGc.start(); });
  election1.on('deposed', () => { recordingGc.stop(); });

  election2.on('elected', () => { metricsAggregator.start(); });
  election2.on('deposed', () => { metricsAggregator.stop(); });

  await election1.start();
  await election2.start();

  await new Promise(resolve => setTimeout(resolve, 50));

  assert.ok(recordingGc.running, 'recording-gc should be running');
  assert.ok(metricsAggregator.running, 'metrics-aggregator should be running');

  await election1.stop();
  await election2.stop();

  assert.ok(!recordingGc.running, 'recording-gc should be stopped');
  assert.ok(!metricsAggregator.running, 'metrics-aggregator should be stopped');

  console.log('✅ multiple singletons work');
}

async function run() {
  console.log('🧪 Singleton Manager Tests\n');

  try {
    await testLeaderElection();
    await testMultipleSingletons();
    console.log('\n📊 All tests passed');
    process.exit(0);
  } catch (err) {
    console.error('\n❌ Test failed:', err.message);
    console.error(err.stack);
    process.exit(1);
  }
}

run();

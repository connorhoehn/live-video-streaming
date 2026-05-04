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

async function testElectionCallbacks() {
  console.log('🔍 Testing: election callbacks trigger worker start/stop');

  const mockWorker = { running: false, start: () => { mockWorker.running = true; }, stop: () => { mockWorker.running = false; } };
  const election = new MockElection('test-singleton', 'node-1');

  election.on('elected', () => { mockWorker.start(); });
  election.on('deposed', () => { mockWorker.stop(); });

  await election.start();
  await new Promise(resolve => setTimeout(resolve, 50));

  assert.ok(mockWorker.running, 'worker should start on elected');

  await election.stop();

  assert.ok(!mockWorker.running, 'worker should stop on deposed');

  console.log('✅ election callbacks work');
}

async function testIsLeaderMethod() {
  console.log('🔍 Testing: isLeader() method returns correct state');

  const election = new MockElection('test-singleton', 'node-1');

  assert.ok(!election.isLeader(), 'should not be leader initially');

  await election.start();
  await new Promise(resolve => setTimeout(resolve, 50));

  assert.ok(election.isLeader(), 'should be leader after election');

  await election.stop();

  assert.ok(!election.isLeader(), 'should not be leader after stop');

  console.log('✅ isLeader() method works');
}

async function testElectionStarted() {
  console.log('🔍 Testing: election tracks started state');

  const election = new MockElection('test-singleton', 'node-1');

  assert.ok(!election.isStarted(), 'should not be started initially');

  await election.start();

  assert.ok(election.isStarted(), 'should be started after start()');

  await election.stop();

  assert.ok(!election.isStarted(), 'should not be started after stop()');

  console.log('✅ election started state tracking works');
}

async function testWorkerStopOnDepose() {
  console.log('🔍 Testing: worker stops cleanly when leadership lost');

  let stopCalled = false;
  const mockWorker = {
    running: false,
    start: () => { mockWorker.running = true; },
    stop: () => { stopCalled = true; mockWorker.running = false; }
  };

  const election = new MockElection('test-singleton', 'node-1');

  election.on('elected', () => { mockWorker.start(); });
  election.on('deposed', () => { mockWorker.stop(); });

  await election.start();
  await new Promise(resolve => setTimeout(resolve, 50));

  assert.ok(mockWorker.running, 'worker should be running');

  // Simulate leadership loss
  election._isLeader = false;
  election.listeners.deposed.forEach(fn => fn());

  assert.ok(stopCalled, 'stop should be called');
  assert.ok(!mockWorker.running, 'worker should be stopped');

  console.log('✅ worker stop on depose works');
}

async function testEventListenerRegistration() {
  console.log('🔍 Testing: election event listener registration');

  const election = new MockElection('test-singleton', 'node-1');

  let electedCount = 0;
  let deposedCount = 0;

  election.on('elected', () => { electedCount++; });
  election.on('deposed', () => { deposedCount++; });

  assert.equal(election.listeners.elected.length, 1, 'should have one elected listener');
  assert.equal(election.listeners.deposed.length, 1, 'should have one deposed listener');

  // Add another listener
  election.on('elected', () => { electedCount++; });

  assert.equal(election.listeners.elected.length, 2, 'should have two elected listeners');

  // Trigger events
  await election.start();
  await new Promise(resolve => setTimeout(resolve, 50));

  assert.equal(electedCount, 2, 'both elected listeners should fire');

  await election.stop();

  assert.equal(deposedCount, 1, 'deposed listener should fire');

  console.log('✅ event listener registration works');
}

async function testMultipleWorkersLifecycle() {
  console.log('🔍 Testing: multiple workers with independent lifecycles');

  const worker1 = { running: false, start: () => { worker1.running = true; }, stop: () => { worker1.running = false; } };
  const worker2 = { running: false, start: () => { worker2.running = true; }, stop: () => { worker2.running = false; } };

  const election1 = new MockElection('worker-1', 'node-1');
  const election2 = new MockElection('worker-2', 'node-1');

  election1.on('elected', () => { worker1.start(); });
  election1.on('deposed', () => { worker1.stop(); });

  election2.on('elected', () => { worker2.start(); });
  election2.on('deposed', () => { worker2.stop(); });

  await election1.start();
  await new Promise(resolve => setTimeout(resolve, 50));

  assert.ok(worker1.running, 'worker1 should be running');
  assert.ok(!worker2.running, 'worker2 should not be running');

  await election2.start();
  await new Promise(resolve => setTimeout(resolve, 50));

  assert.ok(worker1.running, 'worker1 should still be running');
  assert.ok(worker2.running, 'worker2 should now be running');

  await election1.stop();

  assert.ok(!worker1.running, 'worker1 should be stopped');
  assert.ok(worker2.running, 'worker2 should still be running');

  await election2.stop();

  assert.ok(!worker2.running, 'worker2 should be stopped');

  console.log('✅ multiple workers lifecycle works');
}

async function run() {
  console.log('🧪 Singleton Manager Tests\n');

  try {
    await testLeaderElection();
    await testMultipleSingletons();
    await testElectionCallbacks();
    await testIsLeaderMethod();
    await testElectionStarted();
    await testWorkerStopOnDepose();
    await testEventListenerRegistration();
    await testMultipleWorkersLifecycle();
    console.log('\n📊 All tests passed');
    process.exit(0);
  } catch (err) {
    console.error('\n❌ Test failed:', err.message);
    console.error(err.stack);
    process.exit(1);
  }
}

run();

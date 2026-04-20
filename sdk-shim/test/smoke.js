// Smoke test: instantiate, createChannel, getChannel, listChannels,
// getStreamKey, createStage + participant token, deleteChannel.
// Assumes a live cluster reachable at SDK_SHIM_ENDPOINT (default http://localhost:3001).
// Run: node test/smoke.js

import { IvsClient, IvsRealTimeClient } from '../src/index.js';

const endpoint = process.env.SDK_SHIM_ENDPOINT || 'http://localhost:3001';

function log(label, value) {
  console.log(`\n--- ${label} ---`);
  console.log(JSON.stringify(value, null, 2));
}

async function main() {
  const ivs = new IvsClient({ endpoint });
  const rt = new IvsRealTimeClient({ endpoint });

  const created = await ivs.createChannel({ name: `smoke-${Date.now()}` });
  log('createChannel', created);
  const arn = created.channel.arn;
  const streamKey = created.streamKey.value;

  log('getChannel', await ivs.getChannel({ arn }));
  log('listChannels', await ivs.listChannels());
  log('getStreamKey', await ivs.getStreamKey({ arn }));

  const tok = await rt.createParticipantToken({
    stageArn: arn,
    capabilities: ['PUBLISH', 'SUBSCRIBE'],
    duration: 5,
    streamKey
  });
  log('createParticipantToken', tok);

  log('deleteChannel', await ivs.deleteChannel({ arn }));
  console.log('\nOK');
}

main().catch((e) => {
  console.error('SMOKE FAIL:', e);
  process.exit(1);
});

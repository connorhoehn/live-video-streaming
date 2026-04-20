#!/usr/bin/env node
// local-ivs: AWS-CLI-compatible front-end for the local IVS-style HTTP API.
//
// Subcommands implemented (all mirror `aws ivs` exactly):
//   create-channel    --name <s> [--type STANDARD|BASIC] [--latency-mode LOW|NORMAL]
//   get-channel       --arn <arn>
//   list-channels     [--filter-by-name <s>]
//   delete-channel    --arn <arn>
//   get-stream-key    --arn <arn>          (arn of the stream key OR channel)
//   configure                              (interactive-ish: writes ~/.local-ivs/config)
//   help | --help | -h
//
// Global flags:
//   --output json|text                     (default: json)
//   --endpoint <url>                       (overrides config / env)
//   --bearer <token>                       (overrides config / env)
//
// All output shapes match the AWS CLI for the equivalent IVS command, so
// downstream `jq` pipelines written against `aws ivs ...` continue to work.

import {
  parseArgs,
  apiRequest,
  printResult,
  loadConfig,
  saveConfig,
  fail,
  requireFlag,
  CliError,
} from './util.js';

const USAGE = `local-ivs <command> [options]

Commands:
  create-channel    Create a channel (and its initial stream key).
  get-channel       Retrieve a channel by ARN.
  list-channels     List channels, optionally filtered by name.
  delete-channel    Delete a channel by ARN.
  get-stream-key    Retrieve a stream key by ARN.
  configure         Write endpoint/bearer to ~/.local-ivs/config.

Global options:
  --output json|text   Output format (default: json).
  --endpoint <url>     Override the cluster endpoint.
  --bearer <token>     Override the admin bearer token.
  --help, -h           Show this help.
`;

async function main() {
  const argv = process.argv.slice(2);
  if (argv.length === 0 || argv[0] === '--help' || argv[0] === '-h' || argv[0] === 'help') {
    process.stdout.write(USAGE);
    return;
  }

  const { command, flags } = parseArgs(argv);
  applyGlobalOverrides(flags);

  const output = flags.output || 'json';

  switch (command) {
    case 'create-channel':
      return printResult(await createChannel(flags), output);
    case 'get-channel':
      return printResult(await getChannel(flags), output);
    case 'list-channels':
      return printResult(await listChannels(flags), output);
    case 'delete-channel':
      return printResult(await deleteChannel(flags), output);
    case 'get-stream-key':
      return printResult(await getStreamKey(flags), output);
    case 'configure':
      return configure(flags);
    default:
      throw new CliError(`unknown command: ${command}\n\n${USAGE}`, 2);
  }
}

// ---------------------------------------------------------------------------
// command implementations
// ---------------------------------------------------------------------------

async function createChannel(flags) {
  const name = requireFlag(flags, 'name', 'name');
  const body = {
    name,
    type: flags.type || 'STANDARD',
    latencyMode: flags.latencyMode || 'LOW',
  };
  // The local cluster API exposes /channels (POST) returning { channel, streamKey }
  // mirroring the AWS CreateChannel response envelope.
  const res = await apiRequest('POST', '/channels', { body });
  return shapeCreateChannel(res);
}

async function getChannel(flags) {
  const arn = requireFlag(flags, 'arn', 'arn');
  const res = await apiRequest('GET', `/channels/${encodeURIComponent(arn)}`);
  return { channel: res.channel || res };
}

async function listChannels(flags) {
  const query = {};
  if (flags.filterByName) query.filterByName = flags.filterByName;
  const res = await apiRequest('GET', '/channels', { query });
  // AWS shape: { channels: [...], nextToken? }
  if (Array.isArray(res)) return { channels: res };
  return res;
}

async function deleteChannel(flags) {
  const arn = requireFlag(flags, 'arn', 'arn');
  await apiRequest('DELETE', `/channels/${encodeURIComponent(arn)}`);
  // AWS DeleteChannel returns no body; emit `{}` for consistency.
  return {};
}

async function getStreamKey(flags) {
  const arn = requireFlag(flags, 'arn', 'arn');
  const res = await apiRequest('GET', `/stream-keys/${encodeURIComponent(arn)}`);
  return { streamKey: res.streamKey || res };
}

function configure(flags) {
  const cur = loadConfig();
  const endpoint = flags.endpoint || cur.endpoint;
  const adminBearer = flags.bearer || cur.adminBearer;
  const path = saveConfig({ endpoint, adminBearer });
  process.stdout.write(`wrote ${path}\n`);
}

// ---------------------------------------------------------------------------
// response shaping
// ---------------------------------------------------------------------------

/**
 * Coerce the server response into the exact AWS CreateChannel response shape
 * even if the local API returns a slightly different envelope.
 */
function shapeCreateChannel(res) {
  const channel = res.channel || {};
  const streamKey = res.streamKey || {};
  return {
    channel: {
      arn: channel.arn,
      name: channel.name,
      ingestEndpoint: channel.ingestEndpoint,
      playbackUrl: channel.playbackUrl,
      type: channel.type || 'STANDARD',
      latencyMode: channel.latencyMode || 'LOW',
      ...channel,
    },
    streamKey: {
      arn: streamKey.arn,
      channelArn: streamKey.channelArn || channel.arn,
      value: streamKey.value,
      ...streamKey,
    },
  };
}

// ---------------------------------------------------------------------------
// global flag overrides (set env vars before util.loadConfig() runs)
// ---------------------------------------------------------------------------

function applyGlobalOverrides(flags) {
  if (flags.endpoint) process.env.LOCAL_IVS_ENDPOINT = flags.endpoint;
  if (flags.bearer) process.env.LOCAL_IVS_BEARER = flags.bearer;
}

main().catch(fail);

#!/usr/bin/env node
// local-ivs-realtime: AWS-CLI-compatible front-end for the local IVS-Realtime
// (stages / participants) HTTP API.
//
// Subcommands implemented (all mirror `aws ivs-realtime` exactly):
//   create-stage              --name <s>
//   get-stage                 --arn <arn>
//   list-stages
//   delete-stage              --arn <arn>
//   create-participant-token  --stage-arn <arn>
//                             [--capabilities PUBLISH SUBSCRIBE]
//                             [--user-id <s>]
//                             [--duration <minutes>]
//   help | --help | -h
//
// Global flags:
//   --output json|text   Output format (default: json).
//   --endpoint <url>     Override the cluster endpoint.
//   --bearer <token>     Override the admin bearer token.

import {
  parseArgs,
  apiRequest,
  printResult,
  fail,
  requireFlag,
  asList,
  CliError,
} from './util.js';

const USAGE = `local-ivs-realtime <command> [options]

Commands:
  create-stage              Create a stage.
  get-stage                 Retrieve a stage by ARN.
  list-stages               List stages.
  delete-stage              Delete a stage by ARN.
  create-participant-token  Mint a participant token for a stage.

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
    case 'create-stage':
      return printResult(await createStage(flags), output);
    case 'get-stage':
      return printResult(await getStage(flags), output);
    case 'list-stages':
      return printResult(await listStages(flags), output);
    case 'delete-stage':
      return printResult(await deleteStage(flags), output);
    case 'create-participant-token':
      return printResult(await createParticipantToken(flags), output);
    default:
      throw new CliError(`unknown command: ${command}\n\n${USAGE}`, 2);
  }
}

// ---------------------------------------------------------------------------
// command implementations
// ---------------------------------------------------------------------------

async function createStage(flags) {
  const name = requireFlag(flags, 'name', 'name');
  const res = await apiRequest('POST', '/stages', { body: { name } });
  return { stage: res.stage || res };
}

async function getStage(flags) {
  const arn = requireFlag(flags, 'arn', 'arn');
  const res = await apiRequest('GET', `/stages/${encodeURIComponent(arn)}`);
  return { stage: res.stage || res };
}

async function listStages(_flags) {
  const res = await apiRequest('GET', '/stages');
  if (Array.isArray(res)) return { stages: res };
  return res;
}

async function deleteStage(flags) {
  const arn = requireFlag(flags, 'arn', 'arn');
  await apiRequest('DELETE', `/stages/${encodeURIComponent(arn)}`);
  return {};
}

async function createParticipantToken(flags) {
  const stageArn = requireFlag(flags, 'stageArn', 'stage-arn');
  const body = { stageArn };

  const capabilities = asList(flags.capabilities);
  if (capabilities.length) body.capabilities = capabilities;
  if (flags.userId) body.userId = flags.userId;
  if (flags.duration) body.duration = Number(flags.duration);

  const res = await apiRequest('POST', '/participant-tokens', { body });
  return { participantToken: res.participantToken || res };
}

// ---------------------------------------------------------------------------
// global flag overrides (set env vars before util.loadConfig() runs)
// ---------------------------------------------------------------------------

function applyGlobalOverrides(flags) {
  if (flags.endpoint) process.env.LOCAL_IVS_ENDPOINT = flags.endpoint;
  if (flags.bearer) process.env.LOCAL_IVS_BEARER = flags.bearer;
}

main().catch(fail);

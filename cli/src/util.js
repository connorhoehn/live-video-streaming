// Zero-dependency helpers shared by the local-ivs and local-ivs-realtime CLIs.
//
// Responsibilities:
//   - argv parsing (no commander/yargs) into { command, flags }
//   - config resolution from ~/.local-ivs/config (TOML or JSON) overridden
//     by env vars LOCAL_IVS_ENDPOINT and LOCAL_IVS_BEARER
//   - HTTP requests against the local cluster API
//   - AWS-CLI-compatible output formatting (json | text)

import { readFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const CONFIG_DIR = join(homedir(), '.local-ivs');
const CONFIG_PATH = join(CONFIG_DIR, 'config');

const DEFAULT_ENDPOINT = 'http://localhost:3001';

// ---------------------------------------------------------------------------
// argv parsing
// ---------------------------------------------------------------------------

/**
 * Parse process.argv.slice(2) into { command, flags, positional }.
 *
 * Conventions (matching aws-cli style):
 *   - first non-flag token is the subcommand (e.g. "create-channel")
 *   - --kebab-case-flag <value>           -> flags.kebabCaseFlag = value
 *   - --kebab-case-flag                   -> flags.kebabCaseFlag = true
 *   - --kebab-case-flag a b c             -> flags.kebabCaseFlag = ['a','b','c']
 *     (multi-value collection continues until the next --flag or end of argv)
 *   - bare positionals after the command are collected in `positional`
 */
export function parseArgs(argv) {
  const flags = {};
  const positional = [];
  let command = null;
  let i = 0;

  while (i < argv.length) {
    const tok = argv[i];

    if (tok.startsWith('--')) {
      const name = camelize(tok.slice(2));
      // Collect subsequent non-flag tokens as values.
      const values = [];
      let j = i + 1;
      while (j < argv.length && !argv[j].startsWith('--')) {
        values.push(argv[j]);
        j++;
      }
      if (values.length === 0) {
        flags[name] = true;
      } else if (values.length === 1) {
        flags[name] = values[0];
      } else {
        flags[name] = values;
      }
      i = j;
    } else {
      if (command === null) command = tok;
      else positional.push(tok);
      i++;
    }
  }

  return { command, flags, positional };
}

function camelize(s) {
  return s.replace(/-([a-z0-9])/g, (_, c) => c.toUpperCase());
}

// ---------------------------------------------------------------------------
// config loading
// ---------------------------------------------------------------------------

/**
 * Load config from ~/.local-ivs/config (JSON or simple TOML), allowing env
 * overrides. Returns { endpoint, adminBearer }.
 */
export function loadConfig() {
  let fileCfg = {};
  if (existsSync(CONFIG_PATH)) {
    const raw = readFileSync(CONFIG_PATH, 'utf8');
    fileCfg = parseConfigText(raw);
  }

  const endpoint =
    process.env.LOCAL_IVS_ENDPOINT ||
    fileCfg.endpoint ||
    DEFAULT_ENDPOINT;

  const adminBearer =
    process.env.LOCAL_IVS_BEARER ||
    fileCfg.admin_bearer ||
    fileCfg.adminBearer ||
    null;

  return { endpoint: stripTrailingSlash(endpoint), adminBearer };
}

/**
 * Persist a config object to ~/.local-ivs/config as TOML-style key=value lines.
 */
export function saveConfig({ endpoint, adminBearer }) {
  if (!existsSync(CONFIG_DIR)) {
    mkdirSync(CONFIG_DIR, { recursive: true, mode: 0o700 });
  }
  const lines = [];
  if (endpoint) lines.push(`endpoint = "${endpoint}"`);
  if (adminBearer) lines.push(`admin_bearer = "${adminBearer}"`);
  writeFileSync(CONFIG_PATH, lines.join('\n') + '\n', { mode: 0o600 });
  return CONFIG_PATH;
}

/**
 * Parse the config file. Accepts JSON (if it starts with `{`) or a tiny
 * TOML-ish subset: `key = "value"` / `key = value` lines, comments with `#`.
 */
function parseConfigText(raw) {
  const trimmed = raw.trim();
  if (trimmed.startsWith('{')) {
    try {
      return JSON.parse(trimmed);
    } catch {
      return {};
    }
  }
  const out = {};
  for (const lineRaw of raw.split(/\r?\n/)) {
    const line = lineRaw.replace(/#.*$/, '').trim();
    if (!line) continue;
    const m = line.match(/^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.+)$/);
    if (!m) continue;
    let val = m[2].trim();
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1);
    }
    out[m[1]] = val;
  }
  return out;
}

function stripTrailingSlash(u) {
  return u.endsWith('/') ? u.slice(0, -1) : u;
}

// ---------------------------------------------------------------------------
// HTTP
// ---------------------------------------------------------------------------

/**
 * Issue an HTTP request against the configured endpoint and return the parsed
 * JSON body. Non-2xx responses throw a CliError with the server message.
 */
export async function apiRequest(method, path, { body, query } = {}) {
  const cfg = loadConfig();
  const url = new URL(path, cfg.endpoint + '/');
  if (query) {
    for (const [k, v] of Object.entries(query)) {
      if (v !== undefined && v !== null) url.searchParams.set(k, String(v));
    }
  }

  const headers = { Accept: 'application/json' };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (cfg.adminBearer) headers.Authorization = `Bearer ${cfg.adminBearer}`;

  const res = await fetch(url, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });

  const text = await res.text();
  let parsed;
  try {
    parsed = text ? JSON.parse(text) : {};
  } catch {
    parsed = { raw: text };
  }

  if (!res.ok) {
    const msg =
      (parsed && (parsed.message || parsed.error)) ||
      `${res.status} ${res.statusText}`;
    throw new CliError(`API ${method} ${path} failed: ${msg}`, res.status);
  }
  return parsed;
}

// ---------------------------------------------------------------------------
// output formatting
// ---------------------------------------------------------------------------

/**
 * Print a JS value in the style requested. `json` (default) emits pretty JSON
 * exactly like aws-cli does. `text` emits tab-separated leaf scalars, also
 * matching aws-cli's --output text behaviour for simple shapes.
 */
export function printResult(value, output = 'json') {
  if (output === 'text') {
    process.stdout.write(toText(value) + '\n');
    return;
  }
  process.stdout.write(JSON.stringify(value, null, 4) + '\n');
}

function toText(value, prefix = '') {
  if (value === null || value === undefined) return '';
  if (typeof value !== 'object') return String(value);
  if (Array.isArray(value)) {
    return value.map((v) => toText(v, prefix)).join('\n');
  }
  const cols = [];
  for (const [k, v] of Object.entries(value)) {
    if (v === null || typeof v !== 'object') {
      cols.push(`${k.toUpperCase()}\t${v ?? ''}`);
    } else {
      cols.push(`${k.toUpperCase()}\t${toText(v)}`);
    }
  }
  return cols.join('\n');
}

// ---------------------------------------------------------------------------
// errors
// ---------------------------------------------------------------------------

export class CliError extends Error {
  constructor(message, exitCode = 1) {
    super(message);
    this.exitCode = exitCode;
  }
}

/**
 * Standardised top-level handler: prints the error to stderr in an aws-cli-ish
 * shape and exits with the appropriate code.
 */
export function fail(err) {
  const msg = err && err.message ? err.message : String(err);
  process.stderr.write(`error: ${msg}\n`);
  process.exit(err && err.exitCode ? err.exitCode : 1);
}

/**
 * Require a flag to be present; otherwise throw a CliError that explains the
 * missing argument the same way aws-cli does.
 */
export function requireFlag(flags, name, cliName) {
  if (flags[name] === undefined || flags[name] === null || flags[name] === '') {
    throw new CliError(`the following argument is required: --${cliName}`, 2);
  }
  return flags[name];
}

/**
 * Normalise a flag value that may legitimately be a string OR a list. AWS-CLI
 * accepts either form for capability/space-separated lists.
 */
export function asList(v) {
  if (v === undefined || v === null) return [];
  if (Array.isArray(v)) return v;
  return String(v)
    .split(/[\s,]+/)
    .filter(Boolean);
}

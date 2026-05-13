#!/usr/bin/env tsx
// Reads CRD YAML templates and emits src/registry/crd-schemas.ts
// with the raw openAPIV3Schema for each kind.
// Usage: npx tsx scripts/gen-crd-schemas.ts [--out <path>]

import * as fs from 'node:fs';
import * as path from 'node:path';
import * as yaml from 'js-yaml';

const TEMPLATES_DIR = path.resolve(__dirname, '../helm/distributed-core-crds/templates');
const args = process.argv.slice(2);
const outIdx = args.indexOf('--out');
const OUT_FILE = outIdx >= 0 ? args[outIdx + 1] : path.resolve(__dirname, '../src/registry/crd-schemas.ts');

interface CrdDoc {
  kind: string;
  spec: {
    names: { kind: string };
    versions: Array<{
      name: string;
      schema?: { openAPIV3Schema?: unknown };
    }>;
  };
}

const schemas: Record<string, unknown> = {};

for (const file of fs.readdirSync(TEMPLATES_DIR).sort()) {
  if (!file.endsWith('.yaml') || file.includes('NOTES') || file.includes('hook')) continue;
  const raw = fs.readFileSync(path.join(TEMPLATES_DIR, file), 'utf8');
  const doc = yaml.load(raw) as CrdDoc | null;
  if (!doc || doc.kind !== 'CustomResourceDefinition') continue;
  const kind = doc.spec.names.kind;
  const version = doc.spec.versions?.[0];
  const schema = version?.schema?.openAPIV3Schema ?? {};
  schemas[kind] = schema;
}

const lines: string[] = [
  '// src/registry/crd-schemas.ts',
  '// AUTO-GENERATED — do not edit by hand.',
  '// Regenerate with: npx tsx scripts/gen-crd-schemas.ts',
  '// Source of truth: helm/distributed-core-crds/templates/',
  '',
  "export type CrdKind =",
  "  | " + Object.keys(schemas).map(k => `'${k}'`).join('\n  | ') + ";",
  '',
  'export const CRD_SCHEMAS: Record<CrdKind, unknown> = {',
];

for (const [kind, schema] of Object.entries(schemas)) {
  lines.push(`  ${kind}: ${JSON.stringify(schema, null, 2).replace(/^/gm, '  ').trimStart()},`);
}

lines.push('};');
lines.push('');
lines.push('export function getCrdSchema(kind: CrdKind): unknown {');
lines.push('  return CRD_SCHEMAS[kind];');
lines.push('}');
lines.push('');

const dir = path.dirname(OUT_FILE);
if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
fs.writeFileSync(OUT_FILE, lines.join('\n'));
console.log(`Wrote ${Object.keys(schemas).length} schemas to ${OUT_FILE}`);

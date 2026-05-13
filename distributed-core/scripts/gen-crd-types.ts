#!/usr/bin/env npx tsx
// scripts/gen-crd-types.ts
//
// Generates TypeScript interfaces from CRD openAPIV3Schema definitions.
//
// Usage:
//   npx tsx scripts/gen-crd-types.ts [--out src/generated/crds/index.ts]
//
// The generated file is checked in and must stay in sync with the CRD YAML.
// Run this script whenever a CRD schema changes.
//
// CI guard (in .github/workflows/ci.yml):
//   npx tsx scripts/gen-crd-types.ts && git diff --exit-code src/generated/crds/

import * as fs from 'node:fs';
import * as path from 'node:path';
import * as yaml from 'js-yaml';

const REPO_ROOT = path.resolve(__dirname, '..');
const CRD_DIR = path.join(REPO_ROOT, 'helm/distributed-core-crds/templates');
const OUT_ARG = process.argv.indexOf('--out');
const OUT_PATH = OUT_ARG !== -1
  ? path.resolve(process.argv[OUT_ARG + 1]!)
  : path.join(REPO_ROOT, 'src/generated/crds/index.ts');

// ── JSON Schema → TypeScript type emission ────────────────────────────────────

type JsonSchema = {
  type?: string;
  properties?: Record<string, JsonSchema>;
  items?: JsonSchema;
  enum?: unknown[];
  description?: string;
  additionalProperties?: JsonSchema | boolean;
  required?: string[];
  $ref?: string;
  'x-kubernetes-preserve-unknown-fields'?: boolean;
};

function emitType(schema: JsonSchema, indent: number): string {
  if (schema['x-kubernetes-preserve-unknown-fields']) return 'Record<string, unknown>';
  if (schema.$ref) return 'unknown';
  if (schema.enum) return schema.enum.map((v) => JSON.stringify(v)).join(' | ');

  switch (schema.type) {
    case 'string': return 'string';
    case 'integer':
    case 'number': return 'number';
    case 'boolean': return 'boolean';
    case 'array':
      return schema.items ? `Array<${emitType(schema.items, indent)}>` : 'unknown[]';
    case 'object':
      if (schema.additionalProperties) {
        if (typeof schema.additionalProperties === 'boolean') {
          return 'Record<string, unknown>';
        }
        return `Record<string, ${emitType(schema.additionalProperties, indent)}>`;
      }
      if (!schema.properties) return 'Record<string, unknown>';
      return emitInterface(schema.properties, schema.required ?? [], indent);
    default:
      return 'unknown';
  }
}

function emitInterface(props: Record<string, JsonSchema>, required: string[], indent: number): string {
  const pad = ' '.repeat(indent);
  const inner = Object.entries(props)
    .map(([k, v]) => {
      const opt = required.includes(k) ? '' : '?';
      const doc = v.description ? `${pad}  /** ${v.description.replace(/\n\s*/g, ' ').trim()} */\n` : '';
      return `${doc}${pad}  ${/\W/.test(k) ? JSON.stringify(k) : k}${opt}: ${emitType(v, indent + 2)};`;
    })
    .join('\n');
  return `{\n${inner}\n${pad}}`;
}

// ── CRD parsing ───────────────────────────────────────────────────────────────

interface CrdFile {
  metadata: { name: string };
  spec: {
    group: string;
    names: { kind: string };
    versions: Array<{
      name: string;
      schema?: { openAPIV3Schema?: JsonSchema };
    }>;
  };
}

function loadCrds(): CrdFile[] {
  return fs.readdirSync(CRD_DIR)
    .filter((f) => f.endsWith('.yaml') && !f.startsWith('_') && !f.includes('hook'))
    .map((f) => yaml.load(fs.readFileSync(path.join(CRD_DIR, f), 'utf8')) as CrdFile)
    .filter((d) => d?.spec?.names?.kind != null)
    .sort((a, b) => a.spec.names.kind.localeCompare(b.spec.names.kind));
}

// ── Code generation ───────────────────────────────────────────────────────────

function generate(): string {
  const crds = loadCrds();
  const lines: string[] = [
    `// src/generated/crds/index.ts`,
    `// AUTO-GENERATED — do not edit by hand.`,
    `// Regenerate with: npx tsx scripts/gen-crd-types.ts`,
    `// Source of truth: helm/distributed-core-crds/templates/`,
    ``,
    `// Shared metadata fields for all CRs.`,
    `export interface CrObjectMeta {`,
    `  name: string;`,
    `  namespace?: string;`,
    `  uid?: string;`,
    `  resourceVersion?: string;`,
    `  generation?: number;`,
    `  labels?: Record<string, string>;`,
    `  annotations?: Record<string, string>;`,
    `  finalizers?: string[];`,
    `  deletionTimestamp?: string | null;`,
    `  ownerReferences?: Array<{`,
    `    apiVersion: string;`,
    `    kind: string;`,
    `    name: string;`,
    `    uid: string;`,
    `    controller?: boolean;`,
    `    blockOwnerDeletion?: boolean;`,
    `  }>;`,
    `}`,
    ``,
  ];

  for (const crd of crds) {
    const version = crd.spec.versions[0];
    if (!version) continue;
    const schema = version.schema?.openAPIV3Schema;
    if (!schema?.properties) continue;

    const kind = crd.spec.names.kind;
    const apiVersion = `${crd.spec.group}/${version.name}`;
    const specSchema = schema.properties['spec'];
    const statusSchema = schema.properties['status'];

    if (specSchema) {
      lines.push(`/** spec for ${kind} CR (${apiVersion}). */`);
      lines.push(`export interface ${kind}Spec ${emitType(specSchema, 0)}`);
      lines.push('');
    }

    if (statusSchema) {
      lines.push(`/** status subresource for ${kind} CR. */`);
      lines.push(`export interface ${kind}Status ${emitType(statusSchema, 0)}`);
      lines.push('');
    }

    lines.push(`/** Full ${kind} CustomResource. */`);
    lines.push(`export interface ${kind}Cr {`);
    lines.push(`  apiVersion: '${apiVersion}';`);
    lines.push(`  kind: '${kind}';`);
    lines.push(`  metadata: CrObjectMeta;`);
    if (specSchema) lines.push(`  spec: ${kind}Spec;`);
    if (statusSchema) lines.push(`  status?: ${kind}Status;`);
    lines.push(`}`);
    lines.push('');
  }

  return lines.join('\n');
}

// ── Entry point ───────────────────────────────────────────────────────────────

const output = generate();
fs.mkdirSync(path.dirname(OUT_PATH), { recursive: true });
fs.writeFileSync(OUT_PATH, output, 'utf8');
console.log(`Generated ${OUT_PATH} (${crdsCount()} CRDs)`);

function crdsCount(): number {
  return fs.readdirSync(CRD_DIR)
    .filter((f) => f.endsWith('.yaml') && !f.startsWith('_') && !f.includes('hook'))
    .length;
}

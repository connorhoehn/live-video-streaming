#!/usr/bin/env node
/**
 * crd-gen — TypeScript CRD schema generator.
 *
 * Walks crds/<group>/<kind>_types.ts, imports each module, extracts
 * specSchema + statusSchema (Zod) + kindMeta, converts to OpenAPIv3 via
 * zod-to-json-schema, and writes the merged CRD YAML to
 * helm/distributed-core-crds/templates/<kind>.yaml.
 *
 * Usage:
 *   npm run crd-gen
 *   npm run crd-gen -- --kind ClusterMember   (single kind)
 *   npm run crd-gen -- --dry-run              (print diff, do not write)
 *
 * Exit codes:
 *   0 — success (or --dry-run with no changes)
 *   1 — schema error or write failure
 *   2 — --dry-run detected stale files (CI gate)
 */

import { glob } from 'fs/promises';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as url from 'node:url';

const ROOT = path.resolve(path.dirname(url.fileURLToPath(import.meta.url)), '..');
const CRDS_DIR = path.join(ROOT, 'crds');
const OUT_DIR = path.join(ROOT, 'helm', 'distributed-core-crds', 'templates');

const args = process.argv.slice(2);
const dryRun = args.includes('--dry-run');
const kindFilter = (() => {
  const i = args.indexOf('--kind');
  return i >= 0 ? args[i + 1]?.toLowerCase() : undefined;
})();

async function main() {
  // Collect *_types.ts files under crds/<group>/
  const pattern = path.join(CRDS_DIR, '*', '*_types.ts');
  let typeFiles = [];
  try {
    // Node 22+ has fs/promises glob; fall back to manual scan for older Node.
    for await (const f of fs.readdirSync(path.join(CRDS_DIR)).flatMap((g) => {
      const gDir = path.join(CRDS_DIR, g);
      if (!fs.statSync(gDir).isDirectory()) return [];
      return fs.readdirSync(gDir)
        .filter((f) => f.endsWith('_types.ts'))
        .map((f) => path.join(gDir, f));
    })) {
      typeFiles.push(f);
    }
  } catch {
    process.exit(0); // no type files yet — nothing to generate
  }

  if (typeFiles.length === 0) {
    console.log('crd-gen: no *_types.ts files found — skipping');
    process.exit(0);
  }

  let stale = false;
  for (const typeFile of typeFiles) {
    const kindName = path.basename(typeFile, '_types.ts');
    if (kindFilter && kindName.toLowerCase() !== kindFilter) continue;

    let mod;
    try {
      // Dynamic import requires ESM or tsx transpilation — tsx must be in PATH.
      // This script is invoked via `npx tsx scripts/crd-gen.mjs` in npm scripts.
      mod = await import(typeFile);
    } catch (err) {
      console.error(`crd-gen: failed to import ${typeFile}:`, err.message);
      process.exit(1);
    }

    const { specSchema, statusSchema, kindMeta } = mod;
    if (!specSchema || !kindMeta) {
      console.error(`crd-gen: ${typeFile} must export specSchema and kindMeta`);
      process.exit(1);
    }

    let zodToJsonSchema;
    try {
      ({ zodToJsonSchema } = await import('zod-to-json-schema'));
    } catch {
      console.error('crd-gen: zod-to-json-schema not installed — run: npm install zod-to-json-schema');
      process.exit(1);
    }

    const specJson = zodToJsonSchema(specSchema, { target: 'openApi3' });
    const statusJson = statusSchema
      ? zodToJsonSchema(statusSchema, { target: 'openApi3' })
      : { type: 'object', 'x-kubernetes-preserve-unknown-fields': true };

    const group = path.basename(path.dirname(typeFile));
    const yaml = buildCrdYaml({ group, kindMeta, specJson, statusJson });

    const outFile = path.join(OUT_DIR, `${kindName}.yaml`);
    if (dryRun) {
      const existing = fs.existsSync(outFile) ? fs.readFileSync(outFile, 'utf8') : '';
      if (existing !== yaml) {
        console.log(`crd-gen: [stale] ${path.relative(ROOT, outFile)}`);
        stale = true;
      } else {
        console.log(`crd-gen: [ok]    ${path.relative(ROOT, outFile)}`);
      }
    } else {
      fs.writeFileSync(outFile, yaml, 'utf8');
      console.log(`crd-gen: wrote   ${path.relative(ROOT, outFile)}`);
    }
  }

  if (dryRun && stale) {
    console.error('\ncrd-gen: stale CRD YAML detected — run `npm run crd-gen` to regenerate');
    process.exit(2);
  }
}

function buildCrdYaml({ group, kindMeta, specJson, statusJson }) {
  const {
    kind,
    plural,
    singular = kind.toLowerCase(),
    shortNames = [],
    scope = 'Namespaced',
    printCols = [],
    subresources = { status: {} },
  } = kindMeta;

  const colsYaml = printCols.length > 0
    ? '      additionalPrinterColumns:\n' +
      printCols.map((c) =>
        `        - name: ${c.name}\n          type: ${c.type}\n          jsonPath: ${c.jsonPath}`
      ).join('\n') + '\n'
    : '';

  const shortNamesYaml = shortNames.length > 0
    ? '    shortNames:\n' + shortNames.map((s) => `      - ${s}`).join('\n') + '\n'
    : '';

  const subresourcesYaml = Object.keys(subresources).length > 0
    ? '      subresources:\n' +
      Object.entries(subresources)
        .map(([k, v]) =>
          Object.keys(v).length === 0
            ? `        ${k}: {}`
            : `        ${k}:\n` + Object.entries(v).map(([sk, sv]) => `          ${sk}: ${sv}`).join('\n')
        ).join('\n') + '\n'
    : '';

  return `# Generated by scripts/crd-gen.mjs — do not edit by hand.
# Edit crds/${group}/${kind.toLowerCase()}_types.ts and run: npm run crd-gen
apiVersion: apiextensions.k8s.io/v1
kind: CustomResourceDefinition
metadata:
  name: ${plural}.${group}
  annotations:
    "helm.sh/resource-policy": keep
spec:
  group: ${group}
  names:
    kind: ${kind}
    listKind: ${kind}List
    plural: ${plural}
    singular: ${singular}
${shortNamesYaml}  scope: ${scope}
  versions:
    - name: v1alpha1
      served: true
      storage: true
${colsYaml}      schema:
        openAPIV3Schema:
          type: object
          properties:
            apiVersion:
              type: string
            kind:
              type: string
            metadata:
              type: object
            spec: ${jsonToYamlInline(specJson, 14)}
            status: ${jsonToYamlInline(statusJson, 14)}
${subresourcesYaml}`;
}

function jsonToYamlInline(obj, indent) {
  // Minimal inline JSON→YAML (good enough for OpenAPI schemas).
  // In production use `js-yaml` (already a dep) instead.
  return '\n' + ' '.repeat(indent) + JSON.stringify(obj, null, 2)
    .split('\n')
    .map((l, i) => (i === 0 ? '' : ' '.repeat(indent)) + l)
    .join('\n');
}

main().catch((err) => {
  console.error('crd-gen:', err);
  process.exit(1);
});

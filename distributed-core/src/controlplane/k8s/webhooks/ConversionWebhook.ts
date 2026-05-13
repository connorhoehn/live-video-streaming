// src/controlplane/k8s/webhooks/ConversionWebhook.ts
//
// Identity conversion webhook scaffold (hub#1296).
//
// Receives apiextensions.k8s.io/v1 ConversionReview requests from the K8s
// API server and returns objects unchanged. This is intentionally a no-op:
// only v1alpha1 exists today; future version migrations plug in field mapper
// functions via registerConverter().
//
// Mount into any HTTP server:
//
//   import http from 'node:http';
//   import { handleConvert } from './ConversionWebhook';
//
//   const server = http.createServer((req, res) => {
//     if (req.method === 'POST' && req.url === '/convert') {
//       handleConvert(req, res);
//       return;
//     }
//     res.writeHead(404);
//     res.end();
//   });

import type * as http from 'node:http';

// ── ConversionReview wire types ────────────────────────────────────────────────

export interface ConversionRequest {
  uid: string;
  desiredAPIVersion: string;
  objects: unknown[];
}

export interface ConversionResponse {
  uid: string;
  result: { status: 'Success' | 'Failure'; message?: string };
  convertedObjects: unknown[];
}

export interface ConversionReview {
  apiVersion: 'apiextensions.k8s.io/v1';
  kind: 'ConversionReview';
  request?: ConversionRequest;
  response?: ConversionResponse;
}

// ── Converter registry ─────────────────────────────────────────────────────────

type ConverterFn = (obj: unknown, toVersion: string) => unknown;

const converters = new Map<string, ConverterFn>();

/**
 * Register a field mapper for a specific (fromVersion → toVersion) transition.
 * Key format: `${fromVersion}→${toVersion}`, e.g. `v1alpha1→v1beta1`.
 *
 * If no converter is registered for a transition the default identity
 * converter is used, which is correct for same-version round-trips.
 */
export function registerConverter(from: string, to: string, fn: ConverterFn): void {
  converters.set(`${from}→${to}`, fn);
}

function convertObject(obj: unknown, fromVersion: string, toVersion: string): unknown {
  if (fromVersion === toVersion) return obj;
  const key = `${fromVersion}→${toVersion}`;
  const fn = converters.get(key);
  return fn ? fn(obj, toVersion) : obj;
}

function apiVersionOf(obj: unknown): string {
  if (typeof obj === 'object' && obj !== null && 'apiVersion' in obj) {
    return String((obj as Record<string, unknown>)['apiVersion']);
  }
  return 'distributed-core.dev/v1alpha1';
}

function versionOf(apiVersion: string): string {
  return apiVersion.split('/')[1] ?? apiVersion;
}

// ── HTTP handler ───────────────────────────────────────────────────────────────

/**
 * Handles POST /convert.
 * Reads the request body, converts each object via the registry, responds.
 */
export function handleConvert(req: http.IncomingMessage, res: http.ServerResponse): void {
  const chunks: Buffer[] = [];

  req.on('data', (chunk: Buffer) => chunks.push(chunk));

  req.on('end', () => {
    let review: ConversionReview;
    try {
      review = JSON.parse(Buffer.concat(chunks).toString('utf8')) as ConversionReview;
    } catch (err) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: `invalid JSON: ${String(err)}` }));
      return;
    }

    const request = review.request;
    if (!request) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'ConversionReview.request is missing' }));
      return;
    }

    const toVersion = versionOf(request.desiredAPIVersion);
    const convertedObjects: unknown[] = [];
    let conversionError: string | undefined;

    for (const obj of request.objects) {
      try {
        const fromVersion = versionOf(apiVersionOf(obj));
        const converted = convertObject(obj, fromVersion, toVersion);
        // Ensure apiVersion reflects the target.
        const group = apiVersionOf(obj).split('/')[0] ?? 'distributed-core.dev';
        convertedObjects.push({
          ...(typeof converted === 'object' && converted !== null ? converted : {}),
          apiVersion: `${group}/${toVersion}`,
        });
      } catch (err) {
        conversionError = String(err);
        break;
      }
    }

    const response: ConversionReview = {
      apiVersion: 'apiextensions.k8s.io/v1',
      kind: 'ConversionReview',
      response: conversionError
        ? {
            uid: request.uid,
            result: { status: 'Failure', message: conversionError },
            convertedObjects: [],
          }
        : {
            uid: request.uid,
            result: { status: 'Success' },
            convertedObjects,
          },
    };

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(response));
  });

  req.on('error', () => {
    res.writeHead(500);
    res.end();
  });
}

// Fetch wrappers. `api()` uses the admin bearer; `streamKeyApi(arn, ...)`
// uses a per-channel stream key (falling back to the admin token).
// Both auto-JSON requests + responses and throw ApiError on non-2xx.

import { getToken, getKey, clearToken } from './storage.js';

export class ApiError extends Error {
  constructor(msg, status, path) {
    super(msg);
    this.status = status;
    this.path = path;
  }
}

function prepareBody(opts, authValue) {
  opts.headers = Object.assign({ Authorization: 'Bearer ' + authValue }, opts.headers || {});
  if (opts.body && typeof opts.body !== 'string') {
    opts.body = JSON.stringify(opts.body);
    if (!opts.headers['Content-Type']) opts.headers['Content-Type'] = 'application/json';
  }
}

async function parseOk(r, path) {
  if (r.status === 204) return null;
  const ct = r.headers.get('content-type') || '';
  if (ct.includes('application/json')) {
    try { return await r.json(); }
    catch (e) { throw new ApiError(`Invalid JSON from ${path}: ${e.message}`, r.status, path); }
  }
  return r.text();
}

async function throwOnError(r, path, { on401 } = {}) {
  if (r.ok) return;
  let body = '';
  try { body = await r.text(); } catch {}
  if (r.status === 401 && on401) on401();
  const msg = `${r.status} ${r.statusText || ''}`.trim() + (body ? ` — ${body.slice(0, 200)}` : '');
  throw new ApiError(msg, r.status, path);
}

export async function api(path, opts = {}) {
  prepareBody(opts, getToken());
  let r;
  try { r = await fetch(path, opts); }
  catch (e) { throw new ApiError(`Network error: ${e.message}`, 0, path); }
  await throwOnError(r, path, { on401: clearToken });
  return parseOk(r, path);
}

export async function streamKeyApi(arn, path, opts = {}) {
  prepareBody(opts, getKey(arn) || getToken());
  let r;
  try { r = await fetch(path, opts); }
  catch (e) { throw new ApiError(`Network error: ${e.message}`, 0, path); }
  await throwOnError(r, path);
  return parseOk(r, path);
}

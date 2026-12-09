// Pluggable storage backends for recordings (Phase F4).
// Backends share a small interface:
//   putStream(key, readable, contentType?) -> { url, size }
//   putFile(key, localPath, contentType?)  -> { url, size }
//   getReadStream(key)                     -> Readable
//   delete(key)                            -> Promise<void>
//   list(prefix)                           -> AsyncIterable<{ key, size, mtime }>
//   deletePrefix(prefix, { recordingId })  -> { deleted }   (one recording's objects)
// S3Backend also has
//   presignGet(key, { expiresSeconds, responseContentType }) -> https URL
// (LocalBackend has no URL a browser could fetch, so it has no presignGet.)
//
// Backend selection comes from `config.destination`:
//   'local' | 's3'

const fs = require('fs');
const path = require('path');
const { pipeline } = require('stream/promises');
const { hasOwnCredentials, podCredentialPolicyError } = require('./bucketPolicy');

// Bug 2 / ADR-001 cross-cutting #7 — recordings over ~100MB MUST go through
// @aws-sdk/lib-storage's multipart Upload. Single-call PutObject silently
// fails or times out past that ceiling and S3 hard-caps single PUT at 5GB.
// Multipart is mandatory for hangout/broadcast recordings.
let LibStorageUpload = null;
try { ({ Upload: LibStorageUpload } = require('@aws-sdk/lib-storage')); }
catch (_) { /* loaded lazily — S3Backend will throw if invoked without it */ }

// Env-tunable multipart knobs. Defaults are reasonable for a typical
// hangout-recording (a few hundred MB at a time): 8MB parts × 4-way
// concurrency = ~32MB in flight per upload.
function _multipartPartSize() {
  const fromEnv = Number(process.env.LVS_S3_UPLOAD_PART_SIZE_BYTES);
  if (Number.isFinite(fromEnv) && fromEnv >= 5 * 1024 * 1024) return fromEnv;
  return 8 * 1024 * 1024;
}
function _multipartQueueSize() {
  const fromEnv = Number(process.env.LVS_S3_UPLOAD_QUEUE_SIZE);
  if (Number.isFinite(fromEnv) && fromEnv > 0 && fromEnv <= 32) return fromEnv;
  return 4;
}

// Try to surface upload metrics if observability is loaded. Optional so
// tests that stub the storage module in isolation don't trip on circulars.
let _metrics = null;
try { _metrics = require('../observability/metrics'); } catch (_) {}

function stripSlashes(s) {
  return String(s || '').replace(/^\/+|\/+$/g, '');
}

// Serialise a signed request (protocol, hostname, port, path, query) into a
// URL. The path is already percent-encoded by the S3 serializer; query
// values are encoded here, in the order the signer produced them.
// RFC 3986 encoding, as SigV4 canonicalises it (encodeURIComponent leaves
// !'()* alone).
function escapeUri(s) {
  return encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

function formatPresignedUrl(req) {
  const protocol = String(req.protocol || 'https:').replace(/:?$/, ':');
  const port = req.port != null ? `:${req.port}` : '';
  const query = Object.entries(req.query || {})
    .flatMap(([k, v]) => (Array.isArray(v) ? v : [v]).map((x) => (
      x == null ? escapeUri(k) : `${escapeUri(k)}=${escapeUri(x)}`)))
    .join('&');
  return `${protocol}//${req.hostname}${port}${req.path || '/'}${query ? `?${query}` : ''}`;
}

// deletePrefix() removes everything under ONE recording's key directory. The
// prefix must be at least `<dir>/<recordingId>`, end exactly at the
// recording id, and contain no empty, '.' or '..' segments, so a malformed
// record can never widen the delete to a channel, a backend prefix or the
// whole store. Returns the normalised prefix (no leading/trailing slash).
function recordingPrefix(prefix, recordingId) {
  const p = stripSlashes(prefix);
  const id = String(recordingId == null ? '' : recordingId);
  if (!id || id === '.' || id === '..' || /[\\/]/.test(id)) {
    throw new Error(`deletePrefix: unsafe recording id ${JSON.stringify(id)}`);
  }
  const parts = p.split('/');
  if (parts.length < 2 || parts.some((seg) => !seg || seg === '.' || seg === '..')) {
    throw new Error(`deletePrefix: prefix ${JSON.stringify(prefix)} is not a recording directory`);
  }
  if (parts[parts.length - 1] !== id) {
    throw new Error(`deletePrefix: prefix ${JSON.stringify(prefix)} does not end at recording ${id}`);
  }
  return p;
}

class LocalBackend {
  constructor({ outputDir }) {
    if (!outputDir) throw new Error('LocalBackend requires outputDir');
    this.outputDir = outputDir;
    try { fs.mkdirSync(this.outputDir, { recursive: true }); } catch (_) {}
  }

  _abs(key) {
    const safe = stripSlashes(key);
    return path.join(this.outputDir, safe);
  }

  async putStream(key, readable /*, contentType */) {
    const dst = this._abs(key);
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    const ws = fs.createWriteStream(dst);
    await pipeline(readable, ws);
    const size = fs.statSync(dst).size;
    return { url: `file://${dst}`, size };
  }

  async putFile(key, localPath /*, contentType */) {
    const dst = this._abs(key);
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    if (path.resolve(dst) !== path.resolve(localPath)) {
      await pipeline(fs.createReadStream(localPath), fs.createWriteStream(dst));
    }
    const size = fs.statSync(dst).size;
    return { url: `file://${dst}`, size };
  }

  getReadStream(key) {
    return fs.createReadStream(this._abs(key));
  }

  async delete(key) {
    try { fs.unlinkSync(this._abs(key)); } catch (_) {}
  }

  async deletePrefix(prefix, { recordingId } = {}) {
    const p = recordingPrefix(prefix, recordingId);
    const root = path.resolve(this.outputDir);
    const dir = path.resolve(this._abs(p));
    if (!dir.startsWith(root + path.sep)) {
      throw new Error(`deletePrefix: ${dir} is outside ${root}`);
    }
    let deleted = 0;
    for await (const _ of this.list(p)) deleted += 1; // eslint-disable-line no-unused-vars
    fs.rmSync(dir, { recursive: true, force: true });
    return { deleted };
  }

  async *list(prefix) {
    const root = this._abs(prefix || '');
    let entries;
    try { entries = fs.readdirSync(root, { withFileTypes: true }); }
    catch (_) { return; }
    for (const e of entries) {
      const full = path.join(root, e.name);
      if (e.isFile()) {
        const st = fs.statSync(full);
        yield { key: path.relative(this.outputDir, full), size: st.size, mtime: st.mtime };
      } else if (e.isDirectory()) {
        yield* this.list(path.relative(this.outputDir, full));
      }
    }
  }
}

class S3Backend {
  constructor({ s3 = {} }) {
    let S3Client, PutObjectCommand, GetObjectCommand, DeleteObjectCommand, ListObjectsV2Command;
    try {
      ({ S3Client, PutObjectCommand, GetObjectCommand, DeleteObjectCommand, ListObjectsV2Command } =
        require('@aws-sdk/client-s3'));
    } catch {
      throw new Error('@aws-sdk/client-s3 not installed');
    }
    this._cmds = { PutObjectCommand, GetObjectCommand, DeleteObjectCommand, ListObjectsV2Command };

    const region = s3.region || process.env.AWS_REGION || 'us-east-1';
    // The channel's own keys are used as a pair; otherwise the pod's (SEC-10:
    // createBackend only lets the pod's credentials reach allowlisted buckets).
    const own = hasOwnCredentials(s3);
    // The pod's credentials are only ever signed for the server's own
    // endpoint (S3_ENDPOINT) or the AWS default; a channel endpoint is used
    // only with the channel's own key pair (createBackend also refuses it).
    const endpoint = (own ? s3.endpoint : undefined) || process.env.S3_ENDPOINT || undefined;
    const accessKeyId = own ? s3.accessKey : process.env.AWS_ACCESS_KEY_ID;
    const secretAccessKey = own ? s3.secretKey : process.env.AWS_SECRET_ACCESS_KEY;

    this.bucket = s3.bucket;
    if (!this.bucket) throw new Error('S3Backend requires s3.bucket');
    this.prefix = stripSlashes(s3.prefix || '');
    this.endpoint = endpoint;
    this.forcePathStyle = !!endpoint; // minio etc.

    this.client = new S3Client({
      region,
      endpoint,
      forcePathStyle: this.forcePathStyle,
      credentials: accessKeyId && secretAccessKey ? { accessKeyId, secretAccessKey } : undefined
    });
  }

  _key(key) {
    const k = stripSlashes(key);
    return this.prefix ? `${this.prefix}/${k}` : k;
  }

  _url(key) {
    const k = this._key(key);
    if (this.endpoint) {
      const base = this.endpoint.replace(/\/+$/, '');
      return `${base}/${this.bucket}/${k}`;
    }
    return `s3://${this.bucket}/${k}`;
  }

  // Bug 2 / ADR-001 #7 — both put paths route through @aws-sdk/lib-storage's
  // multipart Upload. SDK auto-falls-back to a single PutObject for bodies
  // <= partSize, so small segment uploads aren't penalized with a needless
  // CreateMultipartUpload + Complete round-trip — Upload internally picks
  // the right transport. The progress callback throttles structured logs to
  // ~quartile boundaries so a 2GB recording doesn't spew 250 progress lines.
  async _multipartUpload({ Key, Body, ContentType, expectedSize }) {
    if (!LibStorageUpload) {
      throw new Error('@aws-sdk/lib-storage not installed — required for multipart Upload (ADR-001 #7)');
    }
    const partSize = _multipartPartSize();
    const queueSize = _multipartQueueSize();
    const upload = new LibStorageUpload({
      client: this.client,
      params: { Bucket: this.bucket, Key, Body, ContentType },
      partSize,
      queueSize,
      // leavePartsOnError:false — the SDK aborts the multipart on error so
      // failed uploads don't accrue orphan parts that incur S3 storage cost.
      leavePartsOnError: false,
    });
    let lastLoggedPct = 0;
    // A body known to fit in one part (a thumbnail, a short segment) goes up
    // in one PutObject: no progress worth logging, and interval thumbnails
    // would log a line each.
    const singlePart = expectedSize > 0 && expectedSize <= partSize;
    if (!singlePart) upload.on('httpUploadProgress', (p) => {
      try {
        const loaded = Number(p.loaded) || 0;
        const total = Number(p.total) || expectedSize || 0;
        if (!total) return;
        const pct = Math.floor((loaded / total) * 100);
        // Log every 25% boundary, plus 100% — avoids spamming the journal
        // on a long-form upload while still giving a heartbeat.
        if (pct >= lastLoggedPct + 25 || pct === 100) {
          lastLoggedPct = pct - (pct % 25);
          // eslint-disable-next-line no-console
          console.log(JSON.stringify({
            subsystem: 's3-backend',
            event: 'upload_progress',
            key: Key,
            loadedBytes: loaded,
            totalBytes: total,
            pct,
            partNumber: p.part || null,
          }));
        }
      } catch (_) { /* defensive — progress reporter must never throw */ }
    });
    const startedAt = Date.now();
    let outcome = 'ok';
    try {
      await upload.done();
    } catch (err) {
      outcome = 'fail';
      throw err;
    } finally {
      const durationSec = (Date.now() - startedAt) / 1000;
      if (_metrics) {
        try { _metrics.observeRecordingUpload({ destination: 's3', durationSec, outcome }); } catch (_) {}
        if (outcome === 'ok' && expectedSize) {
          try { _metrics.incRecordingUploadBytes('s3', expectedSize); } catch (_) {}
        }
      }
    }
  }

  async putStream(key, readable, contentType) {
    const Key = this._key(key);
    await this._multipartUpload({ Key, Body: readable, ContentType: contentType, expectedSize: 0 });
    // Stream upload size is unknown w/o counting; fall back to HEAD or 0.
    return { url: this._url(key), size: 0 };
  }

  async putFile(key, localPath, contentType) {
    const Key = this._key(key);
    const size = fs.statSync(localPath).size;
    const Body = fs.createReadStream(localPath);
    await this._multipartUpload({ Key, Body, ContentType: contentType, expectedSize: size });
    return { url: this._url(key), size };
  }

  getReadStream(key) {
    // Returns a Promise<Readable>; callers can `await` it.
    const Key = this._key(key);
    return this.client.send(new this._cmds.GetObjectCommand({ Bucket: this.bucket, Key }))
      .then(r => r.Body);
  }

  /**
   * A presigned GET URL (SigV4 query authentication) for `key`, valid for
   * `expiresSeconds` (1 s .. 7 days). `responseContentType` makes storage
   * answer with that Content-Type whatever the object was stored with. A
   * presigned URL is signed for GET only: a HEAD against it fails. Range
   * requests work (the Range header is not part of the signature).
   *
   * @aws-sdk/s3-request-presigner is not a dependency, so this does what it
   * does with what @aws-sdk/client-s3 already has: run a GetObjectCommand
   * through a clone of the client's middleware stack (so endpoint, bucket
   * addressing style and region resolve exactly as for a real request), and
   * just before the signing step hand the built request to the client's own
   * SigV4 signer's presign() instead of sending it. Nothing goes over the
   * network.
   */
  async presignGet(key, { expiresSeconds = 300, responseContentType } = {}) {
    const expiresIn = Math.floor(Number(expiresSeconds));
    if (!Number.isFinite(expiresIn) || expiresIn < 1 || expiresIn > 604800) {
      throw new Error(`presignGet: expiresSeconds must be 1..604800, got ${expiresSeconds}`);
    }
    const command = new this._cmds.GetObjectCommand({
      Bucket: this.bucket,
      Key: this._key(key),
      ...(responseContentType ? { ResponseContentType: responseContentType } : {}),
    });
    const config = this.client.config;
    const presignBeforeSigning = (next, context) => async (args) => {
      const request = args.request;
      // Per-attempt SDK bookkeeping and the checksum-mode opt-in are not
      // part of a URL a browser fetches.
      for (const h of ['amz-sdk-invocation-id', 'amz-sdk-request', 'x-amz-user-agent', 'x-amz-checksum-mode']) {
        delete request.headers[h];
      }
      // Query-authenticated S3 requests sign the literal UNSIGNED-PAYLOAD.
      request.headers['x-amz-content-sha256'] = 'UNSIGNED-PAYLOAD';
      const host = `${request.hostname}${request.port != null ? `:${request.port}` : ''}`;
      if (!request.headers.host || (request.headers.host === request.hostname && request.port != null)) {
        request.headers.host = host;
      }
      const scheme = (context.authSchemes && context.authSchemes[0]) || {};
      const signer = await config.signer(scheme);
      const presigned = await signer.presign(request, {
        expiresIn,
        signingRegion: scheme.signingRegion || context.signing_region || await config.region(),
        signingService: scheme.signingName || context.signing_service || 's3',
        unsignableHeaders: new Set(['content-type']),
      });
      return { response: {}, output: { $metadata: { httpStatusCode: 200 }, presigned } };
    };
    const stack = this.client.middlewareStack.clone();
    stack.addRelativeTo(presignBeforeSigning, {
      name: 'lvsPresignGetMiddleware',
      relation: 'before',
      toMiddleware: 'awsAuthMiddleware',
      override: true,
    });
    const handler = command.resolveMiddleware(stack, config, {});
    const { output } = await handler({ input: command.input });
    return formatPresignedUrl(output.presigned);
  }

  async delete(key) {
    const Key = this._key(key);
    await this.client.send(new this._cmds.DeleteObjectCommand({ Bucket: this.bucket, Key }));
  }

  // Keys come back from ListObjectsV2 as full bucket keys (backend prefix
  // included), so they are deleted verbatim rather than through delete(),
  // which would prepend the backend prefix a second time.
  async deletePrefix(prefix, { recordingId } = {}) {
    const Prefix = `${this._key(recordingPrefix(prefix, recordingId))}/`;
    let deleted = 0;
    let ContinuationToken;
    do {
      const r = await this.client.send(new this._cmds.ListObjectsV2Command({
        Bucket: this.bucket, Prefix, ContinuationToken
      }));
      for (const obj of (r.Contents || [])) {
        if (!obj.Key || !obj.Key.startsWith(Prefix)) continue;
        await this.client.send(new this._cmds.DeleteObjectCommand({ Bucket: this.bucket, Key: obj.Key }));
        deleted += 1;
      }
      ContinuationToken = r.IsTruncated ? r.NextContinuationToken : undefined;
    } while (ContinuationToken);
    return { deleted };
  }

  async *list(prefix) {
    const Prefix = this._key(prefix || '');
    let ContinuationToken;
    do {
      const r = await this.client.send(new this._cmds.ListObjectsV2Command({
        Bucket: this.bucket, Prefix, ContinuationToken
      }));
      for (const obj of (r.Contents || [])) {
        yield { key: obj.Key, size: obj.Size, mtime: obj.LastModified };
      }
      ContinuationToken = r.IsTruncated ? r.NextContinuationToken : undefined;
    } while (ContinuationToken);
  }
}

function createBackend(config = {}) {
  const dest = config.destination || 'local';
  switch (dest) {
    case 'local':
      return new LocalBackend({ outputDir: config.outputDir || '/tmp/recordings' });
    case 's3': {
      const policyError = podCredentialPolicyError(config.s3);
      if (policyError) {
        const err = new Error(policyError.message);
        err.code = policyError.code;
        throw err;
      }
      return new S3Backend({ s3: config.s3 || {} });
    }
    default:
      throw new Error(`unsupported storage destination: ${dest} (supported: local, s3)`);
  }
}

module.exports = { createBackend, LocalBackend, S3Backend, recordingPrefix };

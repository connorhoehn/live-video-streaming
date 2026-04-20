// Pluggable storage backends for recordings (Phase F4).
// Backends share a small interface:
//   putStream(key, readable, contentType?) -> { url, size }
//   putFile(key, localPath, contentType?)  -> { url, size }
//   getReadStream(key)                     -> Readable
//   delete(key)                            -> Promise<void>
//   list(prefix)                           -> AsyncIterable<{ key, size, mtime }>
//
// Backend selection comes from `config.destination`:
//   'local' | 's3' | 'gcs' | 'azure'
// `gcs` and `azure` are stubs — they log and throw on use.

const fs = require('fs');
const path = require('path');
const { pipeline } = require('stream/promises');

function stripSlashes(s) {
  return String(s || '').replace(/^\/+|\/+$/g, '');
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
    } catch (err) {
      throw new Error('@aws-sdk/client-s3 not installed');
    }
    this._cmds = { PutObjectCommand, GetObjectCommand, DeleteObjectCommand, ListObjectsV2Command };

    const endpoint = s3.endpoint || process.env.S3_ENDPOINT || undefined;
    const region = s3.region || process.env.AWS_REGION || 'us-east-1';
    const accessKeyId = s3.accessKey || process.env.AWS_ACCESS_KEY_ID;
    const secretAccessKey = s3.secretKey || process.env.AWS_SECRET_ACCESS_KEY;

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

  async putStream(key, readable, contentType) {
    const Key = this._key(key);
    await this.client.send(new this._cmds.PutObjectCommand({
      Bucket: this.bucket, Key, Body: readable, ContentType: contentType
    }));
    // Stream upload size is unknown w/o counting; fall back to HEAD or 0.
    return { url: this._url(key), size: 0 };
  }

  async putFile(key, localPath, contentType) {
    const Key = this._key(key);
    const size = fs.statSync(localPath).size;
    const Body = fs.createReadStream(localPath);
    await this.client.send(new this._cmds.PutObjectCommand({
      Bucket: this.bucket, Key, Body, ContentType: contentType, ContentLength: size
    }));
    return { url: this._url(key), size };
  }

  getReadStream(key) {
    // Returns a Promise<Readable>; callers can `await` it.
    const Key = this._key(key);
    return this.client.send(new this._cmds.GetObjectCommand({ Bucket: this.bucket, Key }))
      .then(r => r.Body);
  }

  async delete(key) {
    const Key = this._key(key);
    await this.client.send(new this._cmds.DeleteObjectCommand({ Bucket: this.bucket, Key }));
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

class GcsBackend {
  constructor() {
    console.warn('[storage] GcsBackend not implemented');
  }
  _nope() { throw new Error('GcsBackend not implemented'); }
  async putStream() { this._nope(); }
  async putFile() { this._nope(); }
  getReadStream() { this._nope(); }
  async delete() { this._nope(); }
  async *list() { this._nope(); }
}

class AzureBackend {
  constructor() {
    console.warn('[storage] AzureBackend not implemented');
  }
  _nope() { throw new Error('AzureBackend not implemented'); }
  async putStream() { this._nope(); }
  async putFile() { this._nope(); }
  getReadStream() { this._nope(); }
  async delete() { this._nope(); }
  async *list() { this._nope(); }
}

function createBackend(config = {}) {
  const dest = config.destination || 'local';
  switch (dest) {
    case 'local':
      return new LocalBackend({ outputDir: config.outputDir || '/tmp/recordings' });
    case 's3':
      return new S3Backend({ s3: config.s3 || {} });
    case 'gcs':
      return new GcsBackend({ gcs: config.gcs || {} });
    case 'azure':
      return new AzureBackend({ azure: config.azure || {} });
    default:
      throw new Error(`unknown storage destination: ${dest}`);
  }
}

module.exports = { createBackend, LocalBackend, S3Backend, GcsBackend, AzureBackend };

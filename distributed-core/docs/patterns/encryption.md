# Encryption

Use `Encryption` for AEAD (authenticated encryption with associated data) of
message payloads — at-rest secrets, envelope bodies, or any Buffer that
crosses a trust boundary. The default algorithm is AES-256-GCM; ChaCha20-
Poly1305 is available. Every encrypted blob carries the `keyVersion` that
produced it, so decryption works across key rotations.

For key signing and HMAC with key-rotation grace periods see
`docs/patterns/key-management.md`.

## When to use

| Scenario | Guidance |
|---|---|
| Encrypt envelope body before enqueue | `enc.encrypt(Buffer.from(JSON.stringify(body)))` |
| Derive key from a passphrase (password-based) | `enc.deriveKey(password)` then `initialize(key)` |
| Auto-rotate keys on a timer | Pass `keyRotationInterval` at construction |
| Transfer a key to a peer node | `exportKey(keyId, transportKey)` / `importKey(blob, transportKey)` |
| Integrity-only (no encryption) | `generateHMAC` / `verifyHMAC` without calling `encrypt` |

## Construction and initialization

```ts
import { Encryption } from 'distributed-core';

// Generate a random key on startup
const enc = new Encryption();
await enc.initialize();

// Supply an existing key (e.g. loaded from env or secrets manager)
const enc = new Encryption();
await enc.initialize(Buffer.from(process.env.ENCRYPT_KEY!, 'hex'));

// Choose algorithm and key rotation
const enc = new Encryption({
  algorithm: 'aes-256-gcm',        // default; or 'chacha20-poly1305'
  keyDerivation: 'scrypt',          // default; or 'pbkdf2'
  enableKeyRotation: true,          // default true
  keyRotationInterval: 24 * 3600_000, // 24 h (default)
});
await enc.initialize();
```

`destroy()` securely zeros all key material — call it on shutdown to prevent
secrets from lingering in memory.

## Encrypt and decrypt

```ts
const plaintext = Buffer.from(JSON.stringify(payload));
const blob = enc.encrypt(plaintext);
// blob: { data: Buffer, iv: Buffer, tag: Buffer, keyVersion: number, algorithm: string }

// Store or transmit blob (all fields are Buffers — serialize as hex for JSON)
const serialized = {
  data: blob.data.toString('hex'),
  iv: blob.iv.toString('hex'),
  tag: blob.tag.toString('hex'),
  keyVersion: blob.keyVersion,
  algorithm: blob.algorithm,
};

// Decrypt — automatically selects the key by keyVersion
const recovered = enc.decrypt(blob);
const body = JSON.parse(recovered.toString('utf8'));
```

Decryption throws if the auth tag doesn't verify (tampered ciphertext), if
the key version is missing (rotated out), or if the algorithm is unsupported.
Always handle these with a try/catch and treat failures as authentication
errors, not just decryption errors.

## Key derivation from a passphrase

Use `deriveKey` when the key comes from a shared passphrase (e.g. a
cluster-wide secret in an environment variable):

```ts
const salt = crypto.randomBytes(16); // persisted alongside the ciphertext
const key = await enc.deriveKey(process.env.CLUSTER_SECRET!, salt);
await enc.initialize(key);
```

`scrypt` (default) is memory-hard and suitable for low-frequency key
derivation. Use `pbkdf2` (`keyDerivation: 'pbkdf2'`) for environments where
scrypt's memory cost is too high. Store the salt alongside the ciphertext —
it is not secret but must be consistent between derive and decrypt.

## Key rotation

When `enableKeyRotation: true` (default), a timer fires every
`keyRotationInterval` ms, generates a new key, and keeps the last 3 versions.
Old ciphertexts remain decryptable as long as their `keyVersion` is still in
the keystore:

```ts
enc.on('key-rotated', ({ newKeyId, oldKeyId }) => {
  logger.info('key rotated', { newKeyId, oldKeyId });
});

// Manually trigger a rotation (e.g. after a suspected compromise)
const newKeyId = await enc.generateNewKey();
enc.cleanupOldKeys(3); // keep 3 most recent versions
```

To disable the timer but keep manual rotation capability:

```ts
const enc = new Encryption({ enableKeyRotation: false });
```

## Secure key transfer between nodes

Transfer a key to a peer without exposing it in plaintext. `exportKey` wraps
the key with an AES-256-GCM transport key; `importKey` unwraps it:

```ts
// Exporting node
const transportKey = crypto.randomBytes(32); // shared OOB (e.g. via KMS)
const blob = enc.exportKey(enc.getCurrentKey()!.id, transportKey);
await peer.send({ type: 'KEY_TRANSFER', blob: blob.toString('hex') });

// Importing node
const importedId = enc.importKey(
  Buffer.from(msg.blob, 'hex'),
  transportKey,
);
```

## HMAC without encryption

Use `generateHMAC` / `verifyHMAC` when you need integrity checking but not
confidentiality — for example, signing an envelope id before routing:

```ts
const mac = enc.generateHMAC(Buffer.from(envelope.id));
// ... later ...
const valid = enc.verifyHMAC(Buffer.from(envelope.id), mac);
```

Uses `sha256` with the current encryption key. Pass an explicit `key` buffer
to use a different key than the current encryption key.

## Operational notes

- **`keyVersion` is critical.** Every `EncryptedData` blob carries the
  `keyVersion` of the key that encrypted it. Do not strip this field when
  storing — decryption will fail without it.
- **Old key retention.** `cleanupOldKeys(n)` keeps the `n` most recent
  versions. Set `n ≥ 2` so in-flight ciphertexts encrypted with the previous
  key are still decryptable during a rotation.
- **`destroy()` on shutdown.** Calls `key.fill(0)` on all key buffers before
  clearing the map — prevents keys from surviving in a heap dump.
- **Timer is `.unref()`d.** The key-rotation timer does not keep the Node.js
  process alive. No need to call `stopKeyRotation()` just to let the process
  exit; call it only to stop rotation explicitly.

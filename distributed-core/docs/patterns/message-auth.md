# Message Auth

Use `MessageAuth` to authenticate messages with HMAC signatures and prevent
replay attacks. Unlike `Encryption` (which provides confidentiality),
`MessageAuth` provides *integrity and authenticity* — the receiver can verify
that a message was produced by a holder of the shared key and has not been
tampered with or replayed.

For confidentiality + authentication in one pass, layer `Encryption` on top:
encrypt first, then sign the ciphertext with `MessageAuth.signMessage`.

## When to use

| Scenario | Guidance |
|---|---|
| Verify a peer message hasn't been tampered with | `signMessage()` on send; `verifyMessage()` on receive |
| Prevent replay attacks from captured messages | Default `enableReplayProtection: true` + `timestampWindow` |
| Sign internal queue events / admin commands | `generateHMAC` / `verifyHMAC` — no envelope overhead |
| Rotate signing keys on a schedule | `generateNewKey()` → distribute → `removeOldKeys(3)` |
| Decommission all keys on shutdown | `destroy()` — zero-fills key buffers |

## Construction

```ts
import { MessageAuth } from 'distributed-core';

// Defaults: hmac-sha256, 32-byte keys, replay protection on, ±5-min window
const auth = new MessageAuth();

// Custom options
const auth = new MessageAuth({
  algorithm: 'hmac-sha512',         // 'hmac-sha256' (default) | 'hmac-sha512'
  keySize: 32,                       // bytes (must match key material supplied to initialize)
  enableReplayProtection: true,      // tracks nonces; disable only for stateless servers
  nonceSize: 16,                     // random bytes per message
  timestampWindow: 300,              // ±seconds — reject messages older/newer than this
  maxNonceAge: 3600,                 // seconds before used nonces are garbage-collected
});

auth.initialize();           // generate a random key
auth.initialize(myKeyBuf);   // or supply a 32-byte Buffer
```

Call `auth.destroy()` on shutdown to zero-fill all key buffers.

## Signing and verifying

```ts
// Sender
const msg: AuthenticatedMessage = auth.signMessage(payload);
// msg: { data, signature, timestamp, nonce, algorithm, keyVersion }

// Receiver (same key loaded via initialize / addKey)
const ok = auth.verifyMessage(msg);
// false when: unknown keyVersion, timestamp outside window, nonce already seen, bad signature
```

`verifyMessage` emits `verification-failed` with a `reason` field
(`'key-not-found'`, `'timestamp-expired'`, `'timestamp-future'`,
`'nonce-replay'`, `'invalid-signature'`) so callers can log or instrument each
failure class:

```ts
auth.on('verification-failed', ({ reason, keyVersion }) => {
  metrics.increment('auth.verify.failed', { reason });
});
```

## Standalone HMAC (no envelope)

When you only need to sign a token or a database field and don't need the full
`AuthenticatedMessage` envelope:

```ts
// Sign
const hmac = auth.generateHMAC(data);

// Verify (timing-safe)
const valid = auth.verifyHMAC(data, hmac);

// Pin to a specific key version (for manual rotation sequences)
const hmac = auth.generateHMAC(data, keyVersion);
const valid = auth.verifyHMAC(data, hmac, keyVersion);
```

## Key versioning and rotation

```ts
// Rotate to a new key
const newVersion = auth.generateNewKey();
// → both old and new keys are retained; signMessage uses newVersion immediately

// Distribute the new key to peers
const keyBytes = auth.exportKey(newVersion);
// send keyBytes over a secure channel (e.g. pair with Encryption.encrypt)

// Peer imports the new key
peerAuth.addKey(newVersion, keyBytes);

// After all peers have the new key, remove old versions
auth.removeOldKeys(3);  // keep the 3 most recent; evict older
```

`verifyMessage` resolves the key by `authenticatedMessage.keyVersion`, so
in-flight messages signed with the old key continue to verify until that key
version is removed.

## Replay protection model

When `enableReplayProtection: true` (default), each `signMessage` call:
1. Generates a random nonce and records it in a used-nonce map.
2. Includes the nonce + timestamp in the signed payload.

On `verifyMessage`:
- Timestamp must fall within `±timestampWindow` seconds of `Date.now()`.
- Nonce must not already appear in the receiver's used-nonce map.
- On success, the nonce is recorded to block future replays.

Nonces older than `maxNonceAge` seconds are garbage-collected every 60 seconds
by an internal timer (`.unref()`d). The nonce map grows at one entry per
verified message; size ≈ `(message rate) × maxNonceAge`.

For stateless receiver pools (multiple instances behind a load balancer),
replay protection requires a shared nonce store. Either:
- Disable `enableReplayProtection` and rely on the `timestampWindow` alone, or
- Use a shared Redis/Raft store and call `markNonceUsed(nonce)` /
  `isNonceUsed(nonce)` manually before calling `verifyMessage` with
  `enableReplayProtection: false`.

## Operational notes

- **`initialize()` must be called before `signMessage` or `generateHMAC`.**
  Both throw `'MessageAuth not initialized'` when no keys are loaded.
- **`keySize` must match.** `initialize(key)` and `addKey(version, key)` both
  enforce `key.length === options.keySize`. Mismatched sizes throw immediately.
- **`generateNewKey()` does not remove old keys.** Call `removeOldKeys(N)` to
  bound the key map after rotation. The default keep-3 is conservative — tune
  down if you rotate frequently.
- **Timer is `.unref()`d.** The nonce GC timer does not keep the process alive.
  Call `destroy()` only when you need to actively zero-fill keys (e.g. on
  graceful shutdown of a secure node).
- **Not a replacement for TLS.** `MessageAuth` authenticates individual
  messages but does not provide confidentiality or forward secrecy. Use it
  as an application-layer integrity layer on top of an encrypted transport.

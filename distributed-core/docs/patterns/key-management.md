# Key Management — KeyManager + RotatingKeyManager

Use `KeyManager` for one-shot signing and symmetric encryption, and
`RotatingKeyManager` when you need scheduled key rotation with a grace period
so in-flight messages signed by the retiring key are still accepted.

## When to use

| Scenario | Tool |
|---|---|
| Sign gossip / JOIN / LEAVE payloads | `KeyManager.signClusterPayload` |
| Verify incoming cluster payloads | `KeyManager.verifyClusterPayload` |
| Scheduled key rotation (24h, weekly) | `RotatingKeyManager` |
| Encrypt at-rest secrets (tokens, credentials) | `KeyManager.encrypt` / `decrypt` |
| Distribute public keys to peers via gossip | `RotatingKeyManager.getVerificationKeys()` |

## KeyManager — signing and encryption

### Auto-generate a key pair

Pass no PEM arguments to generate RSA-2048 (default) or EC secp256k1:

```ts
import { KeyManager } from 'distributed-core';

// RSA-2048 (default)
const km = new KeyManager();

// EC secp256k1
const kmEc = new KeyManager({ algorithm: 'ec', curve: 'secp256k1' });

// Load existing PEM keys
const kmLoaded = new KeyManager({
  privateKeyPem: fs.readFileSync('./keys/node.key', 'utf-8'),
  publicKeyPem:  fs.readFileSync('./keys/node.pub', 'utf-8'),
});
// Bad PEM throws InvalidKeyError immediately at construction.
```

### Sign and verify arbitrary messages

```ts
const { signature, algorithm, timestamp } = km.sign('hello cluster');

// Verify against a known public key (static — no instance needed)
const result = KeyManager.verify('hello cluster', signature, km.getPublicKey());
// result.isValid → true
// result.publicKey → PEM string
// result.error → undefined on success

const pubKeyPem: string = km.getPublicKey();
const privKeyPem: string = km.getPrivateKey();   // keep this secret

// JWK export (Node.js 15.9+)
const jwk = km.exportPublicKeyAsJWK();
```

### Sign and verify cluster payloads

`signClusterPayload` augments your payload in-place with `signature`,
`signedBy` (public key PEM), and `signedAt` fields:

```ts
interface JoinMessage { nodeId: string; region: string }

const signed = km.signClusterPayload<JoinMessage>({
  nodeId: 'node-a',
  region: 'us-east-1',
});
// signed.nodeId    → 'node-a'
// signed.signature → hex string
// signed.signedBy  → public key PEM
// signed.signedAt  → epoch ms

// On the receiving node:
const ok = km.verifyClusterPayload(signed); // true if signature matches
```

### Symmetric encryption (AES-256-GCM)

Use a shared secret (e.g. a cluster-wide passphrase) to encrypt at-rest data.
Every call generates a random IV and salt so the same plaintext produces
different ciphertext each time.

```ts
import { EncryptedPayload, MalformedEncryptedPayloadError } from 'distributed-core';

const payload: EncryptedPayload = km.encrypt('secret-token', sharedKey);
// payload: { encrypted, iv, tag, salt }  (all hex-encoded)

// Decrypt with the same key
const plaintext = km.decrypt(payload, sharedKey);

// Payloads written before v0.3.4 (missing `salt`) throw MalformedEncryptedPayloadError:
try {
  km.decrypt(legacyPayload, sharedKey);
} catch (e) {
  if (e instanceof MalformedEncryptedPayloadError) {
    // Re-encrypt the value with the current encrypt() to migrate.
  }
}
```

`KeyManager.deriveKey(password, salt)` is available if you need a
deterministic PBKDF2-derived key from a passphrase:

```ts
const derived = KeyManager.deriveKey('my-passphrase', hexSalt);
```

## RotatingKeyManager — scheduled rotation with grace period

`RotatingKeyManager` wraps `KeyManager` and maintains a versioned key history.
Signing always uses the current (newest) key; verification tries the current
key first, then falls back to previously-active keys that are still within the
`gracePeriodMs` window.

```ts
import { RotatingKeyManager } from 'distributed-core';

const rkm = new RotatingKeyManager({
  algorithm: 'rsa',
  keySize: 2048,
  maxRetainedKeys: 3,       // keep up to 3 previous keys (default: 3)
  gracePeriodMs: 300_000,   // 5-minute grace period (default)
});
```

### Rotate keys

```ts
// Schedule rotation (example: every 24h)
setInterval(() => {
  rkm.rotate();
  // Old key is now "previous"; new key pair is auto-generated.
  // Peers still verifying with the old key will succeed for gracePeriodMs.

  broadcastNewPublicKeys(rkm.getVerificationKeys());
}, 24 * 60 * 60 * 1000);
```

### Sign with the current key

```ts
const result = rkm.sign('message');
const signed  = rkm.signClusterPayload({ nodeId: 'node-a', op: 'heartbeat' });
```

### Verify against current + previous keys

```ts
// Tries current key first, then previous keys within grace period
const verifyResult = rkm.verify('message', signature);
// verifyResult.isValid → true / false

const ok = rkm.verifyClusterPayload(signed);
// → false if signedBy key is not in getVerificationKeys()
```

`verifyClusterPayload` first checks that `payload.signedBy` is one of the
currently-valid public keys (current + non-expired previous) before running
the cryptographic check. A payload signed by a key that has been rotated out
and whose grace period has expired will be rejected even if the signature
bytes are mathematically correct.

### Distribute public keys via gossip

When a peer sends you a payload, you need their *current* verification keys to
accept it. The simplest pattern is to include the sender's verification keys
in every gossip message:

```ts
// Sender
const gossipMsg = {
  nodeId: localNodeId,
  verificationKeys: rkm.getVerificationKeys(), // [currentPubKey, ...recentPrevPubKeys]
  payload: rkm.signClusterPayload({ event: 'heartbeat', ts: Date.now() }),
};

// Receiver
const senderKeys = gossipMsg.verificationKeys;
const ok = senderKeys.includes(gossipMsg.payload.signedBy)
  && KeyManager.verify(
       JSON.stringify({ event: 'heartbeat', ts: gossipMsg.payload.ts }),
       gossipMsg.payload.signature,
       gossipMsg.payload.signedBy
     ).isValid;
```

Or delegate entirely to `RotatingKeyManager.verifyClusterPayload()` after
loading the sender's keys into a temporary instance.

### Inspect key state

```ts
const pubKey: string      = rkm.getPublicKey();     // current public key PEM
const privKey: string     = rkm.getPrivateKey();     // current private key PEM
const keyKm: KeyManager   = rkm.getCurrentKeyManager(); // underlying instance
const retainedCount       = rkm.getRetainedKeyCount();  // # of previous keys kept
const createdAt           = rkm.getCurrentKeyCreatedAt(); // epoch ms

// All valid public keys (current + non-expired previous)
const allValid: string[]  = rkm.getVerificationKeys();
```

## Operational notes

- **Grace period is wall-clock**, not message-age. If you rotate at 00:00 UTC
  with a 5-minute grace period, messages signed before 00:05 UTC are still
  accepted. After 00:05 UTC the old key is rejected regardless of when the
  message was created.
- **`maxRetainedKeys`** caps the number of previous key versions in memory.
  If you rotate faster than the grace period, lower it to 1; if you have
  long-lived in-flight messages, raise it or increase `gracePeriodMs`.
- **Key persistence** — neither `KeyManager` nor `RotatingKeyManager` persists
  keys to disk. Export PEM via `getPrivateKey()` / `getPublicKey()` and store
  securely (K8s Secret, Vault) if persistence across restarts is required.
- **Bad PEM at construction** — `KeyManager` throws `InvalidKeyError`
  immediately on construction with invalid PEM, so you catch configuration
  errors at startup rather than on the first sign/verify call.

---

## SignedPubSubManager — sign-on-publish, verify-on-subscribe

`SignedPubSubManager` wraps any `PubSubManager` instance to automatically sign
every published message with `KeyManager` and verify signatures on the receive
side. Drop it in wherever you want asymmetric authentication of PubSub traffic.

```ts
import {
  SignedPubSubManager, KeyManager, PubSubManager,
} from 'distributed-core';
import type { SignedPubSubManagerConfig } from 'distributed-core';

const km = new KeyManager();  // generates RSA key pair
const inner = new PubSubManager(/* ... */);

// Build a registry of peer public keys (distribute via your config/gossip)
const peerKeys = new Map([
  ['node-2', node2PublicKeyPEM],
  ['node-3', node3PublicKeyPEM],
]);

const signed = new SignedPubSubManager(inner, km, 'node-1', {
  strictMode: true,   // default — reject unsigned messages
  publicKeys: peerKeys,
});
```

**Publish** — signs the payload and wraps it in a `SignedMessage` envelope:

```ts
await signed.publish('cluster/events', { type: 'NODE_UP', nodeId: 'node-4' });
// Subscriber receives the raw { type, nodeId } payload with signature verified
```

**Subscribe** — handler receives the original payload (not the envelope);
rejected messages never reach the handler in `strictMode`:

```ts
const subId = signed.subscribe('cluster/events', (topic, payload, meta) => {
  // payload is the original object; meta.publisherNodeId is set
  console.log(`Message from ${meta.publisherNodeId}`, payload);
});

// Monitor rejections
signed.on('message:rejected', ({ topic, reason, publisherNodeId }) => {
  logger.warn('PubSub message rejected', { topic, reason, publisherNodeId });
  // reason: 'no-signature' | 'no-public-key' | 'invalid-signature'
});

signed.unsubscribe(subId);
```

**Stats:**

```ts
const stats = signed.getStats();
// { ...PubSubStats, signedPublished: number, verified: number, rejected: number }
```

`strictMode: false` delivers unsigned messages to handlers anyway while still
emitting `message:rejected` — useful during a migration period before all nodes
are upgraded to sign their traffic.

**Cleanup:**
```ts
signed.destroy(); // tears down inner PubSubManager and removes listeners
```

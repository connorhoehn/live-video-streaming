# Pattern — payload compression (MessageCompressor)

`MessageCompressor` is a stateless gzip utility for large message payloads.
Call `compress` before sending; call `decompress` on the receiver side using
the `compressed` flag returned by `compress`. If the payload is below the
threshold, compression is skipped and the original buffer is returned
unchanged.

Use it when individual payloads may be large (snapshots, bulk state, binary
blobs) and you want to reduce wire bytes without pulling in a full batch
pipeline.

---

## When to use

| Scenario | Guidance |
|---|---|
| Payloads regularly exceed 10 KB (e.g. state snapshots, batch exports) | Use `MessageCompressor` — default 10 KB threshold is appropriate |
| Payloads are small (< 1 KB) | Skip — gzip overhead costs more than it saves |
| Many small messages to the same peer | Use `MessageBatcher` with `enableCompression` instead |
| Compressing a single queue message before `enqueue()` | `MessageCompressor.compress()` → store `compressed` flag in metadata |

---

## Compress a payload

```typescript
import { MessageCompressor, DEFAULT_COMPRESSION_THRESHOLD } from 'distributed-core';

const { data, compressed } = MessageCompressor.compress(Buffer.from(largeJson));
// data: compressed Buffer (or original if below 10 KB)
// compressed: true/false — MUST be stored with the data

// Custom threshold: compress only above 50 KB
const result = MessageCompressor.compress(buf, { threshold: 50 * 1024 });
```

---

## Decompress on receive

```typescript
const original = MessageCompressor.decompress(data, compressed);
// If compressed=false, returns data unchanged
const text = original.toString('utf8');
```

The `compressed` flag **must travel with the payload**. Passing `true` for
uncompressed data calls `gunzipSync` on garbage and throws.

---

## Wire pattern — envelope with compression flag

Store `compressed` in the envelope metadata so receivers know how to decode:

```typescript
// Sender
const payload = Buffer.from(JSON.stringify(snapshot));
const { data, compressed } = MessageCompressor.compress(payload);

await queue.enqueue(data, { compressed });   // metadata carries the flag

// Receiver
queue.on('message', ({ payload, metadata }) => {
  const raw = MessageCompressor.decompress(
    payload as Buffer,
    (metadata?.compressed as boolean) ?? false,
  );
  const snapshot = JSON.parse(raw.toString('utf8'));
});
```

---

## Wire pattern — string payloads

`compress` also accepts a `string`; it converts to UTF-8 internally:

```typescript
const { data, compressed } = MessageCompressor.compress(JSON.stringify(obj));
// data is always a Buffer regardless of input type
```

---

## Default threshold

`DEFAULT_COMPRESSION_THRESHOLD` is `10_240` (10 KB). Import it if you want to
reference the library default rather than hard-coding the constant:

```typescript
import { DEFAULT_COMPRESSION_THRESHOLD } from 'distributed-core';
console.log(DEFAULT_COMPRESSION_THRESHOLD); // 10240
```

---

## MessageCompressor vs. MessageBatcher compression

| Concern | Primitive |
|---|---|
| One-off large payload (snapshot, export, blob) | `MessageCompressor` |
| High-frequency small messages coalesced per peer | `MessageBatcher` with `enableCompression: true` |
| Compression at WAL segment level | `WALConfig.compressionEnabled` (future hook) |

---

## Source

`src/utils/compression.ts`

/**
 * Bloom filter for SSTable negative-lookup optimization.
 *
 * Uses a double-hashing scheme derived from MurmurHash3-like mixing to
 * avoid native dependencies. The two base hashes h1 and h2 are combined
 * as h_i = h1 + i*h2 (Kirsch-Mitzenmacker optimization) to simulate k
 * independent hash functions.
 *
 * Serialization format:
 *   [numHashFunctions: 1 byte][bitArrayLength: 4 bytes LE][bitArray: N bytes]
 */

export class BloomFilter {
  private readonly bits: Uint8Array;
  private readonly numBits: number;
  private readonly numHashFunctions: number;

  private constructor(bits: Uint8Array, numBits: number, numHashFunctions: number) {
    this.bits = bits;
    this.numBits = numBits;
    this.numHashFunctions = numHashFunctions;
  }

  /**
   * Create an empty bloom filter sized for `expectedItems` with the given
   * bits-per-key ratio.
   */
  static create(expectedItems: number, bitsPerKey: number = 10): BloomFilter {
    const numBits = Math.max(64, expectedItems * bitsPerKey);
    const numBytes = Math.ceil(numBits / 8);
    // Optimal k = (m/n) * ln2 ≈ bitsPerKey * 0.693
    const numHashFunctions = Math.max(1, Math.min(30, Math.round(bitsPerKey * 0.693)));
    return new BloomFilter(new Uint8Array(numBytes), numBits, numHashFunctions);
  }

  /** Add a key to the filter. */
  add(key: Buffer): void {
    const [h1, h2] = this.hash(key);
    for (let i = 0; i < this.numHashFunctions; i++) {
      const bit = ((h1 + i * h2) >>> 0) % this.numBits;
      this.bits[bit >>> 3] |= 1 << (bit & 7);
    }
  }

  /** Check if a key may be in the set. False positives possible; no false negatives. */
  mayContain(key: Buffer): boolean {
    const [h1, h2] = this.hash(key);
    for (let i = 0; i < this.numHashFunctions; i++) {
      const bit = ((h1 + i * h2) >>> 0) % this.numBits;
      if ((this.bits[bit >>> 3]! & (1 << (bit & 7))) === 0) {
        return false;
      }
    }
    return true;
  }

  /** Serialize to a Buffer for embedding in SSTable footer. */
  serialize(): Buffer {
    // Format: [numHashFunctions: 1][numBits: 4 LE][bitArray: N bytes]
    const header = Buffer.alloc(5);
    header.writeUInt8(this.numHashFunctions, 0);
    header.writeUInt32LE(this.numBits, 1);
    return Buffer.concat([header, Buffer.from(this.bits)]);
  }

  /** Deserialize a bloom filter from a Buffer. */
  static deserialize(buf: Buffer): BloomFilter {
    const numHashFunctions = buf.readUInt8(0);
    const numBits = buf.readUInt32LE(1);
    const bits = new Uint8Array(buf.subarray(5));
    return new BloomFilter(bits, numBits, numHashFunctions);
  }

  /**
   * MurmurHash3-inspired 32-bit hash producing two independent hashes.
   * We run the mixer twice with different seeds to get h1 and h2.
   */
  private hash(key: Buffer): [number, number] {
    return [murmur3(key, 0x9747b28c), murmur3(key, 0xc6a4a793)];
  }
}

/**
 * MurmurHash3 (32-bit) — simplified single-pass implementation for
 * bloom filter use. No native dependencies.
 */
function murmur3(key: Buffer, seed: number): number {
  const len = key.length;
  let h = seed ^ len;
  const c1 = 0xcc9e2d51;
  const c2 = 0x1b873593;

  // Process 4-byte chunks
  const nblocks = len >>> 2;
  for (let i = 0; i < nblocks; i++) {
    let k = key.readUInt32LE(i * 4);
    k = Math.imul(k, c1);
    k = (k << 15) | (k >>> 17);
    k = Math.imul(k, c2);
    h ^= k;
    h = (h << 13) | (h >>> 19);
    h = Math.imul(h, 5) + 0xe6546b64;
  }

  // Process remaining bytes
  const tail = nblocks * 4;
  let k1 = 0;
  switch (len & 3) {
    case 3:
      k1 ^= key[tail + 2]! << 16;
    // falls through
    case 2:
      k1 ^= key[tail + 1]! << 8;
    // falls through
    case 1:
      k1 ^= key[tail]!;
      k1 = Math.imul(k1, c1);
      k1 = (k1 << 15) | (k1 >>> 17);
      k1 = Math.imul(k1, c2);
      h ^= k1;
  }

  // Finalization mix
  h ^= len;
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b);
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35);
  h ^= h >>> 16;

  return h >>> 0; // Ensure unsigned
}

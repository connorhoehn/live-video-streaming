/**
 * Message compression utilities for large payloads.
 *
 * Provides gzip compression/decompression with configurable threshold.
 * Used by message-queue, websocket-gateway, and other consumers to
 * reduce network/storage costs for large messages.
 */

import { gzipSync, gunzipSync } from 'zlib';

/** Default threshold (bytes) above which compression is applied. */
export const DEFAULT_COMPRESSION_THRESHOLD = 10 * 1024; // 10KB

/** Result of compress() operation. */
export interface CompressionResult {
  /** Compressed or original data. */
  readonly data: Buffer;
  /** True if data was compressed, false if passed through. */
  readonly compressed: boolean;
}

/** Options for compress(). */
export interface CompressionOptions {
  /** Threshold (bytes) above which to compress. Default: 10KB. */
  threshold?: number;
}

/**
 * MessageCompressor provides stateless compression/decompression for
 * message payloads. Compresses only if payload exceeds threshold.
 */
export class MessageCompressor {
  /**
   * Compress payload if it exceeds threshold. Returns original data
   * if below threshold.
   *
   * @param payload - Data to compress (Buffer or string)
   * @param options - Compression options (threshold, etc.)
   * @returns CompressionResult with data and compressed flag
   */
  static compress(
    payload: Buffer | string,
    options?: CompressionOptions,
  ): CompressionResult {
    const threshold = options?.threshold ?? DEFAULT_COMPRESSION_THRESHOLD;
    const buf = typeof payload === 'string' ? Buffer.from(payload, 'utf8') : payload;

    if (buf.length < threshold) {
      // Below threshold: pass through
      return { data: buf, compressed: false };
    }

    // Above threshold: gzip compress
    const compressed = gzipSync(buf);
    return { data: compressed, compressed: true };
  }

  /**
   * Decompress data if compressed flag is true. Returns original data
   * unchanged if compressed=false.
   *
   * @param data - Data to decompress (must be Buffer)
   * @param compressed - True if data is gzip-compressed
   * @returns Decompressed Buffer
   */
  static decompress(data: Buffer, compressed: boolean): Buffer {
    if (!compressed) {
      // Not compressed: return as-is
      return data;
    }

    // Compressed: gunzip
    return gunzipSync(data);
  }
}

/**
 * Unit tests for MessageCompressor (compression utilities).
 *
 * Coverage:
 *   - compress: below-threshold passthrough
 *   - compress: above-threshold compression
 *   - compress: accepts string or Buffer input
 *   - decompress: round-trip fidelity
 *   - decompress: passthrough when compressed=false
 *   - empty payload handling
 *   - custom threshold
 */

import { MessageCompressor, DEFAULT_COMPRESSION_THRESHOLD } from '../../../src/utils/compression';

describe('MessageCompressor', () => {
  describe('compress', () => {
    it('passes through payload below threshold', () => {
      const small = Buffer.from('hello world');
      expect(small.length).toBeLessThan(DEFAULT_COMPRESSION_THRESHOLD);

      const result = MessageCompressor.compress(small);
      expect(result.compressed).toBe(false);
      expect(result.data).toEqual(small);
    });

    it('compresses payload above threshold', () => {
      const large = Buffer.alloc(15 * 1024, 'a'); // 15KB
      expect(large.length).toBeGreaterThan(DEFAULT_COMPRESSION_THRESHOLD);

      const result = MessageCompressor.compress(large);
      expect(result.compressed).toBe(true);
      // Compressed data should be smaller (for repetitive content)
      expect(result.data.length).toBeLessThan(large.length);
    });

    it('accepts string input', () => {
      const str = 'hello world';
      const result = MessageCompressor.compress(str);
      expect(result.compressed).toBe(false);
      expect(result.data.toString('utf8')).toBe(str);
    });

    it('accepts Buffer input', () => {
      const buf = Buffer.from('hello world');
      const result = MessageCompressor.compress(buf);
      expect(result.compressed).toBe(false);
      expect(result.data).toEqual(buf);
    });

    it('respects custom threshold', () => {
      const payload = Buffer.alloc(500, 'a'); // 500 bytes

      // With 1KB threshold: should pass through
      const result1 = MessageCompressor.compress(payload, { threshold: 1024 });
      expect(result1.compressed).toBe(false);

      // With 100-byte threshold: should compress
      const result2 = MessageCompressor.compress(payload, { threshold: 100 });
      expect(result2.compressed).toBe(true);
    });

    it('handles empty payload', () => {
      const empty = Buffer.alloc(0);
      const result = MessageCompressor.compress(empty);
      expect(result.compressed).toBe(false);
      expect(result.data.length).toBe(0);
    });

    it('handles empty string', () => {
      const result = MessageCompressor.compress('');
      expect(result.compressed).toBe(false);
      expect(result.data.length).toBe(0);
    });
  });

  describe('decompress', () => {
    it('decompresses compressed data (round-trip)', () => {
      const original = Buffer.alloc(15 * 1024, 'a'); // 15KB
      const compressed = MessageCompressor.compress(original);
      expect(compressed.compressed).toBe(true);

      const decompressed = MessageCompressor.decompress(
        compressed.data,
        compressed.compressed,
      );
      expect(decompressed).toEqual(original);
    });

    it('passes through when compressed=false', () => {
      const data = Buffer.from('hello world');
      const result = MessageCompressor.decompress(data, false);
      expect(result).toEqual(data);
    });

    it('round-trip fidelity for small payloads', () => {
      const original = Buffer.from('hello world');
      const compressed = MessageCompressor.compress(original);
      expect(compressed.compressed).toBe(false);

      const decompressed = MessageCompressor.decompress(
        compressed.data,
        compressed.compressed,
      );
      expect(decompressed).toEqual(original);
    });

    it('round-trip fidelity for large payloads', () => {
      const original = Buffer.alloc(20 * 1024, 'b'); // 20KB
      const compressed = MessageCompressor.compress(original);
      expect(compressed.compressed).toBe(true);

      const decompressed = MessageCompressor.decompress(
        compressed.data,
        compressed.compressed,
      );
      expect(decompressed).toEqual(original);
    });

    it('round-trip fidelity for JSON payload', () => {
      const obj = {
        data: Array(1000).fill({ id: 'item', value: 'repeated data' }),
      };
      const original = Buffer.from(JSON.stringify(obj), 'utf8');
      expect(original.length).toBeGreaterThan(DEFAULT_COMPRESSION_THRESHOLD);

      const compressed = MessageCompressor.compress(original);
      expect(compressed.compressed).toBe(true);

      const decompressed = MessageCompressor.decompress(
        compressed.data,
        compressed.compressed,
      );
      expect(decompressed).toEqual(original);
      expect(JSON.parse(decompressed.toString('utf8'))).toEqual(obj);
    });

    it('handles empty compressed payload', () => {
      const empty = Buffer.alloc(0);
      const result = MessageCompressor.decompress(empty, false);
      expect(result.length).toBe(0);
    });
  });
});

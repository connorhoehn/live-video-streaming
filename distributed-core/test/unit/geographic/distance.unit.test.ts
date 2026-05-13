/**
 * Unit tests for geographic distance utility functions.
 *
 * Pure math functions; no external deps.
 *
 * Covers:
 *   - calculateDistance(): same point, antipodal symmetry, known reference distance
 *   - parseCoordinates(): valid input, comma-format, invalid format, NaN, out-of-range
 *   - findClosestNode(): empty targets, single target, correct winner among multiple
 */

import {
  calculateDistance,
  parseCoordinates,
  findClosestNode,
} from '../../../src/geographic/distance';
import type { Coordinates } from '../../../src/geographic/distance';

// ─── calculateDistance() ─────────────────────────────────────────────────────

describe('calculateDistance()', () => {
  it('returns 0 for identical coordinates', () => {
    const nyc: Coordinates = { lat: 40.7128, lng: -74.0060 };
    expect(calculateDistance(nyc, nyc)).toBe(0);
  });

  it('is symmetric — distance(A, B) === distance(B, A)', () => {
    const london: Coordinates = { lat: 51.5074, lng: -0.1278 };
    const paris: Coordinates = { lat: 48.8566, lng: 2.3522 };
    const d1 = calculateDistance(london, paris);
    const d2 = calculateDistance(paris, london);
    expect(Math.abs(d1 - d2)).toBeLessThan(0.001);
  });

  it('returns a value close to the known London–Paris distance (~340 km)', () => {
    const london: Coordinates = { lat: 51.5074, lng: -0.1278 };
    const paris: Coordinates = { lat: 48.8566, lng: 2.3522 };
    const dist = calculateDistance(london, paris);
    expect(dist).toBeGreaterThan(330);
    expect(dist).toBeLessThan(350);
  });

  it('returns a value close to the known NYC–LA distance (~3940 km)', () => {
    const nyc: Coordinates = { lat: 40.7128, lng: -74.0060 };
    const la: Coordinates = { lat: 34.0522, lng: -118.2437 };
    const dist = calculateDistance(nyc, la);
    expect(dist).toBeGreaterThan(3900);
    expect(dist).toBeLessThan(4000);
  });

  it('handles antipodal points (max distance ≈ half Earth circumference, ~20015 km)', () => {
    const north: Coordinates = { lat: 90, lng: 0 };
    const south: Coordinates = { lat: -90, lng: 0 };
    const dist = calculateDistance(north, south);
    expect(dist).toBeGreaterThan(19_000);
    expect(dist).toBeLessThan(21_000);
  });
});

// ─── parseCoordinates() ──────────────────────────────────────────────────────

describe('parseCoordinates()', () => {
  it('parses a valid "lat,lng" string', () => {
    const result = parseCoordinates('40.7128,-74.0060');
    expect(result).toEqual({ lat: 40.7128, lng: -74.0060 });
  });

  it('trims whitespace around values', () => {
    const result = parseCoordinates('  51.5074 ,  -0.1278  ');
    expect(result).not.toBeNull();
    expect(result!.lat).toBeCloseTo(51.5074);
  });

  it('returns null for an empty string', () => {
    expect(parseCoordinates('')).toBeNull();
  });

  it('returns null when there is no comma', () => {
    expect(parseCoordinates('40.7128')).toBeNull();
  });

  it('returns null when there are too many commas', () => {
    expect(parseCoordinates('40.7128,-74.0060,0')).toBeNull();
  });

  it('returns null when lat is NaN', () => {
    expect(parseCoordinates('abc,-74.0060')).toBeNull();
  });

  it('returns null when lng is NaN', () => {
    expect(parseCoordinates('40.7128,xyz')).toBeNull();
  });

  it('returns null when lat is out of range (> 90)', () => {
    expect(parseCoordinates('91,0')).toBeNull();
  });

  it('returns null when lat is out of range (< -90)', () => {
    expect(parseCoordinates('-91,0')).toBeNull();
  });

  it('returns null when lng is out of range (> 180)', () => {
    expect(parseCoordinates('0,181')).toBeNull();
  });

  it('returns null when lng is out of range (< -180)', () => {
    expect(parseCoordinates('0,-181')).toBeNull();
  });
});

// ─── findClosestNode() ───────────────────────────────────────────────────────

describe('findClosestNode()', () => {
  const origin: Coordinates = { lat: 51.5074, lng: -0.1278 }; // London

  it('returns null for empty targets array', () => {
    expect(findClosestNode(origin, [])).toBeNull();
  });

  it('returns null when targets is null-ish', () => {
    expect(findClosestNode(origin, null as any)).toBeNull();
  });

  it('returns the only target when there is exactly one', () => {
    const paris: Coordinates = { lat: 48.8566, lng: 2.3522 };
    const result = findClosestNode(origin, [{ id: 'paris', coordinates: paris }]);
    expect(result).not.toBeNull();
    expect(result!.id).toBe('paris');
  });

  it('returns the closest node among multiple targets', () => {
    const paris: Coordinates = { lat: 48.8566, lng: 2.3522 };     // ~340 km
    const berlin: Coordinates = { lat: 52.5200, lng: 13.4050 };   // ~930 km
    const amsterdam: Coordinates = { lat: 52.3676, lng: 4.9041 }; // ~360 km

    const result = findClosestNode(origin, [
      { id: 'paris', coordinates: paris },
      { id: 'berlin', coordinates: berlin },
      { id: 'amsterdam', coordinates: amsterdam },
    ]);

    expect(result!.id).toBe('paris');
  });

  it('result includes the computed distance in km', () => {
    const paris: Coordinates = { lat: 48.8566, lng: 2.3522 };
    const result = findClosestNode(origin, [{ id: 'paris', coordinates: paris }]);
    expect(result!.distance).toBeGreaterThan(300);
    expect(result!.distance).toBeLessThan(400);
  });
});

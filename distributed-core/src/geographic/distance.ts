/**
 * Distance calculation utilities for geographic routing
 */

export interface Coordinates {
  lat: number;
  lng: number;
}

/**
 * Calculate the great circle distance between two points using the Haversine formula
 * @param coord1 First coordinate
 * @param coord2 Second coordinate
 * @returns Distance in kilometers
 */
export function calculateDistance(coord1: Coordinates, coord2: Coordinates): number {
  const R = 6371; // Earth's radius in kilometers
  const dLat = toRadians(coord2.lat - coord1.lat);
  const dLng = toRadians(coord2.lng - coord1.lng);

  const a = Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(toRadians(coord1.lat)) * Math.cos(toRadians(coord2.lat)) *
    Math.sin(dLng / 2) * Math.sin(dLng / 2);

  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return R * c;
}

/**
 * Convert degrees to radians
 */
function toRadians(degrees: number): number {
  return degrees * (Math.PI / 180);
}

/**
 * Parse coordinate string into Coordinates object
 * @param coordString Coordinate string in format "lat,lng"
 * @returns Coordinates object or null if invalid
 */
export function parseCoordinates(coordString: string): Coordinates | null {
  if (!coordString || typeof coordString !== 'string') {
    return null;
  }

  const parts = coordString.split(',');
  if (parts.length !== 2) {
    return null;
  }

  const lat = parseFloat(parts[0].trim());
  const lng = parseFloat(parts[1].trim());

  if (isNaN(lat) || isNaN(lng)) {
    return null;
  }

  if (lat < -90 || lat > 90 || lng < -180 || lng > 180) {
    return null;
  }

  return { lat, lng };
}

/**
 * Find the closest node from a list of coordinates
 * @param origin Origin coordinates
 * @param targets Array of target coordinates with identifiers
 * @returns Closest target or null if none found
 */
export function findClosestNode(
  origin: Coordinates,
  targets: Array<{ id: string; coordinates: Coordinates }>
): { id: string; coordinates: Coordinates; distance: number } | null {
  if (!targets || targets.length === 0) {
    return null;
  }

  let closest = targets[0];
  let minDistance = calculateDistance(origin, closest.coordinates);

  for (let i = 1; i < targets.length; i++) {
    const distance = calculateDistance(origin, targets[i].coordinates);
    if (distance < minDistance) {
      minDistance = distance;
      closest = targets[i];
    }
  }

  return {
    id: closest.id,
    coordinates: closest.coordinates,
    distance: minDistance
  };
}

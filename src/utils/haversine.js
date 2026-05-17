/**
 * Haversine Distance Utility
 *
 * Calculates great-circle distance between two lat/lon points.
 * Used by GTFS stop detection, engine routing, and fallback timetables.
 *
 * Copyright (c) 2026 Angus Bergman
 * SPDX-License-Identifier: AGPL-3.0-or-later
 * Dual-licensed under AGPL-3.0 and commercial terms — see LICENSE
 */

/**
 * Calculate haversine distance between two points in metres
 * @param {number} lat1 - Latitude of point 1
 * @param {number} lon1 - Longitude of point 1
 * @param {number} lat2 - Latitude of point 2
 * @param {number} lon2 - Longitude of point 2
 * @returns {number} Distance in metres
 */
export function haversine(lat1, lon1, lat2, lon2) {
  const R = 6371000; // Earth radius in metres
  const phi1 = lat1 * Math.PI / 180;
  const phi2 = lat2 * Math.PI / 180;
  const dPhi = (lat2 - lat1) * Math.PI / 180;
  const dLambda = (lon2 - lon1) * Math.PI / 180;
  const a = Math.sin(dPhi / 2) ** 2 + Math.cos(phi1) * Math.cos(phi2) * Math.sin(dLambda / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

/**
 * v5.17.2 X (RC5): initial bearing from point 1 to point 2 in degrees clockwise from north.
 * Used by direction-aware mode selection to reject candidates whose travel direction
 * is opposite to the bearing toward the destination (the v5.17.1 deploy-verify
 * "Tram 58 → Hawksburn south of work" anti-pattern). Returns 0..360.
 *
 * Generic geometry; no city-specific knowledge. Pairs with `directionAlignsWith` below.
 */
export function bearing(lat1, lon1, lat2, lon2) {
  const phi1 = lat1 * Math.PI / 180;
  const phi2 = lat2 * Math.PI / 180;
  const dLambda = (lon2 - lon1) * Math.PI / 180;
  const y = Math.sin(dLambda) * Math.cos(phi2);
  const x = Math.cos(phi1) * Math.sin(phi2) - Math.sin(phi1) * Math.cos(phi2) * Math.cos(dLambda);
  const theta = Math.atan2(y, x);
  return (theta * 180 / Math.PI + 360) % 360;
}

/**
 * v5.17.2 X (RC5): true when bearing(stopFrom→stopTo) is within ±90° of
 * bearing(stopFrom→destination). Encodes "this leg's direction broadly aligns
 * with the destination" — rejects candidates that travel away from the user's
 * end goal. The 90° tolerance allows for routes that curve or take indirect
 * paths (e.g. tram routes that detour through suburbs); only flat-out
 * wrong-direction candidates fail. Returns null when any input lat/lon is
 * non-finite — caller treats null as "cannot determine, pass through".
 */
export function directionAlignsWith(fromLat, fromLon, toLat, toLon, destLat, destLon) {
  if (![fromLat, fromLon, toLat, toLon, destLat, destLon].every(Number.isFinite)) return null;
  const legBearing = bearing(fromLat, fromLon, toLat, toLon);
  const destBearing = bearing(fromLat, fromLon, destLat, destLon);
  let delta = Math.abs(legBearing - destBearing);
  if (delta > 180) delta = 360 - delta;
  return delta <= 90;
}

export default haversine;

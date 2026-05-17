// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Angus Bergman
// Dual-licensed under AGPL-3.0 and commercial terms — see LICENSE

/**
 * NSW GTFS Reference Data — Sydney Trains + Sydney Light Rail (Trams)
 *
 * v5.17.30 W19 — initial scaffolding for state-keyed GTFS reference parity.
 * Major Sydney CBD + suburban interchange stations only. Fallback path
 * (haversine + mode_average_speeds via fallback-timetables.js) remains
 * unchanged for unmapped stops. Generic by construction — engine consumers
 * call `getGtfsReferenceForState('NSW')` from kvPrefs.state dynamically.
 *
 * THIRD-PARTY DATA ATTRIBUTION:
 * Transit data: Transport for NSW Open Data (CC BY 4.0)
 *
 * Coverage tier: BASIC (major stations only). Future expansion can add
 * full GTFS feed parity equivalent to vic/gtfs-reference.js.
 */

/**
 * NSW Major Train Stations — Sydney Trains network
 * Key: GTFS station code (from parent_station)
 * Value: { name, platforms[], lat, lon }
 */
export const NSW_METRO_STATIONS = {
  'CTL': {
    name: 'Central',
    platforms: ['200060', '200070', '200080', '200090'],
    lat: -33.883,
    lon: 151.207,
  },
  'TWH': {
    name: 'Town Hall',
    platforms: ['200094', '200095', '200096', '200097'],
    lat: -33.873,
    lon: 151.206,
  },
  'WYN': {
    name: 'Wynyard',
    platforms: ['200098', '200099', '200100'],
    lat: -33.866,
    lon: 151.206,
  },
  'CIR': {
    name: 'Circular Quay',
    platforms: ['200103', '200104'],
    lat: -33.861,
    lon: 151.211,
  },
  'STJ': {
    name: 'St James',
    platforms: ['200101', '200102'],
    lat: -33.870,
    lon: 151.211,
  },
  'NTH': {
    name: 'North Sydney',
    platforms: ['206710', '206720'],
    lat: -33.840,
    lon: 151.207,
  },
  'CHA': {
    name: 'Chatswood',
    platforms: ['207210', '207220', '207230'],
    lat: -33.797,
    lon: 151.183,
  },
  'PAR': {
    name: 'Parramatta',
    platforms: ['213140', '213150', '213160'],
    lat: -33.817,
    lon: 151.005,
  },
};

/**
 * NSW Light Rail Stops — Sydney CBD + South East + Inner West
 * Key: GTFS stop_id
 * Value: { name, route_number, lat, lon }
 */
export const NSW_TRAM_STOPS_WITH_COORDS = [
  { id: '2000339', name: 'Circular Quay Light Rail', route_number: 'L2', lat: -33.861, lon: 151.211 },
  { id: '2000340', name: 'Wynyard Light Rail', route_number: 'L2', lat: -33.865, lon: 151.205 },
  { id: '2000400', name: 'Town Hall Light Rail', route_number: 'L2', lat: -33.873, lon: 151.206 },
  { id: '2000420', name: 'Central Chalmers St Light Rail', route_number: 'L2', lat: -33.884, lon: 151.207 },
  { id: '2000620', name: 'Randwick Light Rail', route_number: 'L2', lat: -33.916, lon: 151.244 },
  { id: '2000820', name: 'Glebe Light Rail (Inner West L1)', route_number: 'L1', lat: -33.881, lon: 151.180 },
];

// State coverage tier indicator — consumers can branch on this if richer
// behaviour is needed when only basic data is available.
export const NSW_REFERENCE_COVERAGE_TIER = 'basic';

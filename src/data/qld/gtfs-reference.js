// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Angus Bergman
// Dual-licensed under AGPL-3.0 and commercial terms — see LICENSE

/**
 * QLD GTFS Reference Data — Queensland Rail (TransLink) + Brisbane CityCat
 *
 * v5.17.30 W19 — initial scaffolding for state-keyed GTFS reference parity.
 * Major Brisbane CBD + suburban interchange stations only. Fallback path
 * (haversine + mode_average_speeds via fallback-timetables.js) remains
 * unchanged for unmapped stops. Generic by construction — engine consumers
 * call `getGtfsReferenceForState('QLD')` from kvPrefs.state dynamically.
 *
 * THIRD-PARTY DATA ATTRIBUTION:
 * Transit data: TransLink Queensland Open Data (CC BY 4.0)
 *
 * Coverage tier: BASIC (major stations + ferry terminals).
 */

/**
 * QLD Major Train Stations — Queensland Rail / SE Queensland network
 * Key: GTFS station code
 * Value: { name, platforms[], lat, lon }
 */
export const QLD_METRO_STATIONS = {
  'CTL': {
    name: 'Central',
    platforms: ['600101', '600102', '600103', '600104', '600105', '600106'],
    lat: -27.466,
    lon: 153.026,
  },
  'RMA': {
    name: 'Roma Street',
    platforms: ['600200', '600201', '600202', '600203'],
    lat: -27.466,
    lon: 153.018,
  },
  'STH': {
    name: 'South Brisbane',
    platforms: ['600300', '600301'],
    lat: -27.482,
    lon: 153.020,
  },
  'SGT': {
    name: 'South Bank',
    platforms: ['600320', '600321'],
    lat: -27.480,
    lon: 153.020,
  },
  'FOR': {
    name: 'Fortitude Valley',
    platforms: ['600400', '600401'],
    lat: -27.456,
    lon: 153.034,
  },
  'BWN': {
    name: 'Bowen Hills',
    platforms: ['600420', '600421'],
    lat: -27.447,
    lon: 153.034,
  },
};

/**
 * QLD Ferry Terminals — Brisbane CityCat / CityFerry routes
 * Key: GTFS stop_id
 * Value: { id, name, route_number, lat, lon }
 */
export const QLD_FERRY_STOPS_WITH_COORDS = [
  { id: '317001', name: 'North Quay Ferry', route_number: 'F1', lat: -27.471, lon: 153.020 },
  { id: '317020', name: 'South Bank Ferry', route_number: 'F1', lat: -27.481, lon: 153.022 },
  { id: '317040', name: 'Riverside Ferry', route_number: 'F1', lat: -27.464, lon: 153.029 },
  { id: '317060', name: 'New Farm Park Ferry', route_number: 'F1', lat: -27.466, lon: 153.046 },
];

// State coverage tier indicator
export const QLD_REFERENCE_COVERAGE_TIER = 'basic';

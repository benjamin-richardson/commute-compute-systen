/**
 * GTFS Stop Names — Shared Module
 *
 * Central mapping of GTFS stop IDs to official Transport Victoria stop names.
 * Used by api/screen.js (e-ink renderer) and api/commutecompute.js (admin API).
 *
 * Per DEVELOPMENT-RULES Section 23.1.1 - Actual stop names for display.
 *
 * V15.0: All stop IDs are now GTFS-verified via src/data/vic/gtfs-reference.js
 * (auto-generated from Transport Victoria static GTFS). Previous stop IDs were
 * fabricated and did not match GTFS-RT feeds.
 *
 * Copyright (c) 2026 Angus Bergman
 * SPDX-License-Identifier: AGPL-3.0-or-later
 * Dual-licensed under AGPL-3.0 and commercial terms — see LICENSE
 */

import { VIC_METRO_STATIONS, VIC_TRAM_STOPS, VIC_BUS_STOPS, VIC_SUBURB_STOPS, VIC_TRAM_STOPS_WITH_COORDS, VIC_BUS_STOPS_WITH_COORDS } from './vic/gtfs-reference.js';
import { haversine } from '../utils/haversine.js';
import { findNearestStop } from './fallback-timetables.js';
// Phase 4 J1 (v5.17.0): reachability-weighted scoring for the resolver tier.
// `findNearestStops` consults the TripPattern reachability set when picking
// among multiple train candidates so a Metro Tunnel-only station does not
// beat the universal Flinders Street platform purely on Haversine distance
// (the v5.16.18 "Town Hall over Flinders" anti-pattern).
import { getStopReachabilityWeight, getStopClass } from '../services/gtfs-reachability.js';

/**
 * GTFS Stop ID to actual stop NAME mapping
 * Auto-generated from verified GTFS reference data:
 * - Metro: every platform ID maps to its station name
 * - Tram: direct stop ID to stop name
 * - Bus: direct stop ID to stop name
 */
export const GTFS_STOP_NAMES = (() => {
  const names = {};
  // Metro: every platform ID maps to its station name
  for (const station of Object.values(VIC_METRO_STATIONS)) {
    for (const pid of station.platforms) {
      names[pid] = station.name;
    }
  }
  // Tram: direct stop ID to name
  for (const [sid, name] of Object.entries(VIC_TRAM_STOPS)) {
    names[sid] = name;
  }
  // Bus: direct stop ID to name
  for (const [sid, name] of Object.entries(VIC_BUS_STOPS)) {
    names[sid] = name;
  }
  return names;
})();

/**
 * Strip route number suffix from GTFS stop names (e.g. "Tivoli Rd/Toorak Rd #129" → "Tivoli Rd/Toorak Rd")
 * Route numbers are GTFS metadata, not part of the official stop name.
 */
export function cleanStopName(name) {
  if (!name) return name;
  return name.replace(/\s+#\d+$/, '');
}

/**
 * Look up actual stop name by GTFS stop ID
 * @param {string} stopId - GTFS stop ID
 * @returns {string|null} Official stop name or null
 */
export function getStopNameById(stopId) {
  if (!stopId) return null;
  const id = String(stopId);
  if (GTFS_STOP_NAMES[id]) return cleanStopName(GTFS_STOP_NAMES[id]);
  // Station code lookup (3-letter codes like 'SYR' → 'South Yarra Station')
  if (VIC_METRO_STATIONS[id]) return cleanStopName(VIC_METRO_STATIONS[id].name);
  return null;
}

/**
 * v5.17.52 M1 — Resolve a transit line to its canonical CBD terminus station name.
 *
 * RC: founder cycle 21 turn surfaced train leg titles showing generic "City"
 * instead of a specific station name. Cycle 20 sample-18 evidence:
 *   alightingStop.name: 'City' (scrubbed)
 *   alightingStop.stopId: '26554' (Town Hall — Metro Tunnel only, unreachable from Frankston)
 *   alightingStop.source: 'reachability-corrected-headsign'
 * The v5.17.34 Y5 reachability check correctly rejected Town Hall (Metro Tunnel
 * only) on a Frankston train, falling through to generic 'City'. M1 adds a
 * line-aware canonical CBD terminus fallback BEFORE the generic 'City' scrub
 * fires — every VIC metro line terminates at Flinders Street Station directly
 * OR via City Loop, so it is always reachable + safe.
 *
 * Generic by construction: state-keyed lookup; returns null when no canonical
 * terminus mapping exists for the state (preserving the existing 'City'
 * fallback behaviour for unmapped states like NSW/QLD/etc.).
 *
 * @param {string} lineName - Transit line name (e.g., 'Frankston', 'Sandringham')
 * @param {string} state - User's state code (e.g., 'VIC')
 * @returns {string|null} Canonical CBD terminus station name, or null
 */
export function getLineCanonicalCbdTerminus(lineName, state) {
  if (!lineName || !state) return null;
  const _state = String(state).toUpperCase();
  // VIC: every metro line terminates at Flinders Street Station directly OR
  // via City Loop. Universal canonical CBD terminus per VIC_GTFS_REFERENCE.
  // Reachable from any VIC metro line (Frankston/Sandringham/Cranbourne/
  // Pakenham/Lilydale/Belgrave/Alamein/Glen Waverley/Hurstbridge/Mernda/
  // Werribee/Williamstown/Sunbury/Craigieburn/Upfield).
  if (_state === 'VIC') return 'Flinders Street Station';
  // NSW/QLD/SA/WA/TAS/NT/ACT — no canonical mapping yet; return null so
  // the existing 'City' fallback preserves prior behaviour. Future cycles
  // can add per-state canonical terminus mappings without breaking the
  // generic-by-construction contract.
  return null;
}

/**
 * v5.8.2 (C4-gate): Look up coordinates for a stop ID across all three
 * Victorian GTFS datasets. Returns { lat, lon } or null if unknown. Used by
 * the override distance gate in api/commutecompute.js to reject station
 * overrides whose resolved stop is too far from the current home address.
 */
export function getStopCoordsById(stopId) {
  if (!stopId) return null;
  const id = String(stopId);
  // Train: 3-letter station codes (e.g. 'SYR', 'FSS')
  if (VIC_METRO_STATIONS[id]?.lat != null && VIC_METRO_STATIONS[id]?.lon != null) {
    return { lat: VIC_METRO_STATIONS[id].lat, lon: VIC_METRO_STATIONS[id].lon };
  }
  // Tram: numeric stop IDs in coord-enriched dataset
  const tramStop = VIC_TRAM_STOPS_WITH_COORDS.find(s => String(s.id) === id);
  if (tramStop?.lat != null && tramStop?.lon != null) {
    return { lat: tramStop.lat, lon: tramStop.lon };
  }
  // Bus: numeric stop IDs in coord-enriched dataset
  const busStop = VIC_BUS_STOPS_WITH_COORDS.find(s => String(s.id) === id);
  if (busStop?.lat != null && busStop?.lon != null) {
    return { lat: busStop.lat, lon: busStop.lon };
  }
  return null;
}

/**
 * Melbourne suburb to station/stop mapping
 * Per DEVELOPMENT-RULES Section 23.1.1 - Auto-detect stop IDs from address
 *
 * AUTO-GENERATED from GTFS .txt stop files via generate-gtfs-reference.js.
 * Covers ALL 226 metro stations + nearest tram/bus stops by coordinates.
 * No hardcoding — regenerate with: node scripts/generate-gtfs-reference.js
 *
 * trainStation: 3-letter GTFS station code (resolved to platform IDs at runtime)
 * tram: nearest tram stop ID within 1km (by haversine distance)
 * bus: nearest bus stop ID within 500m (by haversine distance)
 */
export const MELBOURNE_STOP_IDS = VIC_SUBURB_STOPS;

/**
 * State-specific suburb-to-stop mappings for non-VIC capital cities.
 * Used as fallback when coordinate detection returns null.
 * Format matches MELBOURNE_STOP_IDS: suburb name (lowercase) → { trainStation, tram/lightrail, bus, stationName }
 */
const STATE_SUBURB_STOPS = {
  NSW: {
    'sydney': { trainStation: '10101100', busStop: '209310', stationName: 'Central Station' },
    'circular quay': { trainStation: '10101124', stationName: 'Circular Quay' },
    'town hall': { trainStation: '10101120', stationName: 'Town Hall' },
    'wynyard': { trainStation: '10101123', stationName: 'Wynyard' },
    'martin place': { trainStation: '10101126', stationName: 'Martin Place' },
    'kings cross': { trainStation: '10101128', stationName: 'Kings Cross' },
    'redfern': { trainStation: '10101130', stationName: 'Redfern' },
    'north sydney': { trainStation: '10101132', stationName: 'North Sydney' },
    'chatswood': { trainStation: '10101210', stationName: 'Chatswood' },
    'parramatta': { trainStation: '10101320', busStop: '209314', stationName: 'Parramatta' },
    'strathfield': { trainStation: '10101211', stationName: 'Strathfield' },
    'bondi junction': { trainStation: '10101610', busStop: '209313', stationName: 'Bondi Junction' },
    'epping': { trainStation: '10101214', stationName: 'Epping' },
    'hornsby': { trainStation: '10101216', stationName: 'Hornsby' },
    'hurstville': { trainStation: '10101612', stationName: 'Hurstville' },
    'blacktown': { trainStation: '10101324', stationName: 'Blacktown' },
    'penrith': { trainStation: '10101326', stationName: 'Penrith' },
    'liverpool': { trainStation: '10101328', stationName: 'Liverpool' },
    'campbelltown': { trainStation: '10101616', stationName: 'Campbelltown' },
    'macquarie park': { trainStation: '10101222', stationName: 'Macquarie Park' },
    'olympic park': { trainStation: '10101322', stationName: 'Olympic Park' },
    'newcastle': { trainStation: '10102100', stationName: 'Newcastle Interchange' },
    'wollongong': { trainStation: '10103100', stationName: 'Wollongong' },
  },
  QLD: {
    'brisbane': { trainStation: '600014', busStop: '001040', stationName: 'Central' },
    'roma street': { trainStation: '600015', stationName: 'Roma Street' },
    'fortitude valley': { trainStation: '600016', stationName: 'Fortitude Valley' },
    'south bank': { trainStation: '600030', stationName: 'South Bank' },
    'south brisbane': { trainStation: '600031', stationName: 'South Brisbane' },
    'toowong': { trainStation: '600236', stationName: 'Toowong' },
    'indooroopilly': { trainStation: '600237', stationName: 'Indooroopilly' },
    'bowen hills': { trainStation: '600012', stationName: 'Bowen Hills' },
    'milton': { trainStation: '600235', stationName: 'Milton' },
    'caboolture': { trainStation: '600050', stationName: 'Caboolture' },
    'helensvale': { trainStation: '600080', stationName: 'Helensvale' },
    'robina': { trainStation: '600082', stationName: 'Robina' },
    'gold coast': { trainStation: '600080', stationName: 'Helensvale' },
    'surfers paradise': { busStop: '001700', stationName: 'Surfers Paradise' },
  },
  SA: {
    'adelaide': { trainStation: '9100001', tram: '9200001', busStop: '9300050', stationName: 'Adelaide' },
    'glenelg': { trainStation: '9100300', tram: '9200030', stationName: 'Glenelg' },
    'north adelaide': { trainStation: '9100009', stationName: 'North Adelaide' },
    'goodwood': { trainStation: '9100010', stationName: 'Goodwood' },
    'mitcham': { trainStation: '9100013', stationName: 'Mitcham' },
    'blackwood': { trainStation: '9100014', stationName: 'Blackwood' },
    'gawler': { trainStation: '9100020', stationName: 'Gawler Central' },
    'seaford': { trainStation: '9100021', stationName: 'Seaford' },
    'noarlunga': { trainStation: '9100022', stationName: 'Noarlunga Centre' },
    'elizabeth': { trainStation: '9100023', stationName: 'Elizabeth' },
    'salisbury': { trainStation: '9100024', stationName: 'Salisbury' },
  },
  WA: {
    'perth': { trainStation: '99T2001', busStop: '10001', stationName: 'Perth Station' },
    'fremantle': { trainStation: '99T2140', busStop: '10051', stationName: 'Fremantle' },
    'joondalup': { trainStation: '99T2072', busStop: '10052', stationName: 'Joondalup' },
    'subiaco': { trainStation: '99T2010', stationName: 'Subiaco' },
    'leederville': { trainStation: '99T2011', stationName: 'Leederville' },
    'stirling': { trainStation: '99T2012', stationName: 'Stirling' },
    'midland': { trainStation: '99T2021', stationName: 'Midland' },
    'armadale': { trainStation: '99T2031', stationName: 'Armadale' },
    'mandurah': { trainStation: '99T2034', stationName: 'Mandurah' },
    'rockingham': { trainStation: '99T2035', stationName: 'Rockingham' },
    'cockburn': { trainStation: '99T2032', stationName: 'Cockburn Central' },
  },
  TAS: {
    'hobart': { busStop: '20001', stationName: 'Hobart CBD' },
    'sandy bay': { busStop: '20004', stationName: 'Sandy Bay' },
    'glenorchy': { busStop: '20005', stationName: 'Glenorchy' },
    'kingston': { busStop: '20007', stationName: 'Kingston' },
    'launceston': { busStop: '21001', stationName: 'Launceston CBD' },
    'burnie': { busStop: '22001', stationName: 'Burnie CBD' },
    'devonport': { busStop: '23001', stationName: 'Devonport' },
  },
  ACT: {
    'canberra': { lightrail: '3000001', busStop: '3100001', stationName: 'Alinga Street' },
    'civic': { lightrail: '3000001', busStop: '3100002', stationName: 'Civic' },
    'gungahlin': { lightrail: '3000015', busStop: '3100055', stationName: 'Gungahlin Place' },
    'woden': { lightrail: '3000021', busStop: '3100050', stationName: 'Woden' },
    'belconnen': { busStop: '3100051', stationName: 'Belconnen' },
    'tuggeranong': { busStop: '3100052', stationName: 'Tuggeranong' },
    'dickson': { lightrail: '3000008', busStop: '3100053', stationName: 'Dickson' },
    'barton': { busStop: '3100056', stationName: 'Barton' },
  },
  NT: {
    'darwin': { busStop: '4000001', stationName: 'Darwin City' },
    'casuarina': { busStop: '4000004', stationName: 'Casuarina' },
    'palmerston': { busStop: '4000005', stationName: 'Palmerston' },
    'alice springs': { busStop: '4100001', stationName: 'Alice Springs' },
  }
};

/**
 * v5.9.6 (BB1): Resolve a metro station code (e.g. a 3-letter station
 * identifier from VIC_METRO_STATIONS) to representative latitude/longitude
 * coordinates. Used when a user applies a station override via
 * `cc:station_overrides` — the override must be treated as a first-class
 * engine input so downstream walk-leg computations use the correct target
 * coordinates, not the stale home-nearest station coordinates.
 *
 * Turnkey across every VIC metro station present in the static dataset.
 * Zero hardcoded station codes, names, or suburb identifiers — the lookup
 * iterates the dataset by the caller-supplied code. If the code is absent
 * from VIC_METRO_STATIONS or lacks coordinates (and cannot be resolved via
 * its first platform ID), the function returns null and callers fall back
 * to their existing auto-detect path.
 *
 * @param {string} stationCode - Station identifier key in VIC_METRO_STATIONS
 * @returns {{ lat: number, lon: number }|null}
 */
export function lookupMetroStationCoords(stationCode) {
  if (!stationCode) return null;
  const entry = VIC_METRO_STATIONS[stationCode];
  if (!entry) return null;
  if (entry.lat != null && entry.lon != null) {
    return { lat: entry.lat, lon: entry.lon };
  }
  // Fallback: resolve the first platform identifier to a stop in the coord
  // dataset. Handles legacy entries that lack direct lat/lon fields.
  const firstPlatform = entry.platforms?.[0];
  if (firstPlatform) {
    const stop = VIC_TRAM_STOPS_WITH_COORDS.find(s => s.id === firstPlatform);
    if (stop?.lat != null && stop?.lon != null) {
      return { lat: stop.lat, lon: stop.lon };
    }
  }
  return null;
}

/**
 * v5.17.24 R3 — name-based metro station lookup for Q2 transfer-point
 * alighting fallback. v5.17.23 Q2's `_resolveOriginCoords` in
 * api/commutecompute.js depends on `leg.originStopId` / `leg.boardingStopId`
 * to resolve coords. Cycle 1 + cycle 2 evidence: ALL 19 tram-train samples
 * shipped `_transferPointResolutionFailed: 'no-coords-for-next-transit-origin'`
 * because train legs ship `originStation: "South Yarra Station"` (string) but
 * `originStopId: null` and `boardingStopId: null` on the planner output.
 *
 * R3 enables Step 2 fallback: when stopId-based lookups return null AND
 * `leg.originStation` is a non-null string, search VIC_METRO_STATIONS by
 * `station.name` (case-insensitive, normalised via cleanStopName). Returns
 * `{ code, lat, lon, name }` or null.
 *
 * Generic by construction: state-aware via the imported VIC_METRO_STATIONS
 * registry; cleanStopName normalises naming variations (suffix "Station"
 * vs no suffix, capitalisation, surrounding whitespace); falls through
 * gracefully when no match.
 *
 * @param {string} name - Free-form station name string (e.g. "South Yarra Station")
 * @returns {{ code: string, lat: number, lon: number, name: string }|null}
 */
export function lookupMetroStationByName(name) {
  if (!name || typeof name !== 'string') return null;
  const cleaned = cleanStopName(name).toLowerCase().trim();
  if (cleaned.length === 0) return null;
  for (const [code, station] of Object.entries(VIC_METRO_STATIONS)) {
    if (!station || !station.name) continue;
    const stationCleaned = cleanStopName(station.name).toLowerCase().trim();
    if (stationCleaned === cleaned
        || stationCleaned === cleaned + ' station'
        || cleaned === stationCleaned + ' station'
        || stationCleaned.replace(/\s*station\s*$/, '') === cleaned.replace(/\s*station\s*$/, '')) {
      const coords = lookupMetroStationCoords(code);
      if (coords && Number.isFinite(coords.lat) && Number.isFinite(coords.lon)) {
        return { code, lat: coords.lat, lon: coords.lon, name: station.name };
      }
    }
  }
  return null;
}

/**
 * v5.9.6 (BB1): Find the closest tram stop to a target coordinate. Used
 * when a station override changes the user's alighting point — the engine
 * must re-select the tram stop nearest to the new target (train station,
 * in practice) so the walk leg between tram and train is minimised and
 * the rendered walk duration is accurate.
 *
 * Pure geographic search — iterates VIC_TRAM_STOPS_WITH_COORDS and returns
 * the entry with the smallest haversine distance within `maxRadiusMetres`.
 * Route membership is deliberately NOT enforced here because the static
 * dataset does not store per-stop route associations; the engine's
 * downstream GTFS-RT cascade re-verifies route membership at runtime via
 * the live feed. This keeps the helper turnkey across the entire tram
 * network and avoids fragile name-pattern heuristics.
 *
 * @param {number} lat - Target latitude (typically a train station)
 * @param {number} lon - Target longitude
 * @param {Object} options - { maxRadiusMetres = 500 }
 * @returns {{ id, name, lat, lon, distance }|null}
 */
export function findNearestTramStopNearCoords(lat, lon, options = {}) {
  if (lat == null || lon == null) return null;
  const maxRadiusMetres = options.maxRadiusMetres || 500;
  let nearest = null;
  let nearestDist = Infinity;
  for (const stop of VIC_TRAM_STOPS_WITH_COORDS) {
    if (stop.lat == null || stop.lon == null) continue;
    const dist = haversine(lat, lon, stop.lat, stop.lon);
    if (dist > maxRadiusMetres) continue;
    if (dist < nearestDist) {
      nearest = {
        id: stop.id,
        name: cleanStopName(stop.name),
        lat: stop.lat,
        lon: stop.lon,
        distance: Math.round(dist)
      };
      nearestDist = dist;
    }
  }
  return nearest;
}

/**
 * Find nearest stops by coordinates from GTFS reference data
 * Searches VIC_METRO_STATIONS (with coords), VIC_TRAM_STOPS_WITH_COORDS,
 * and VIC_BUS_STOPS_WITH_COORDS for the closest stop of each mode.
 *
 * @param {number} lat - Latitude
 * @param {number} lon - Longitude
 * @param {Object} options - { radiusMeters: 1500 }
 * @returns {Object} { train: { id, name, lat, lon, distance, platforms }, tram: { id, name, lat, lon, distance, routeNumber }, bus: { id, name, lat, lon, distance } }
 *
 * v5.9.1 (U1 / CR-1): lat/lon fields MUST be included on every returned stop.
 * The v5.9.0 dynamic route engine (src/engines/dynamic-routes.js) reads
 * `.lat`/`.lon` off these objects to compute haversine walk legs. Omitting
 * them causes every route template to abort and the rendered dashboard to
 * display an empty journey area.
 */
export function findNearestStops(lat, lon, options = {}) {
  const radius = options.radiusMeters || 1500;
  const result = {};
  // v5.9.8 (DD3): collect all train candidates within the radius so the
  // winning margin can be surfaced in diagnostics. Purely observability —
  // the actual min-distance selection is unchanged and lives in the loop
  // below. A 27 m margin between two nearby stations is catastrophically
  // wrong when the input coord itself is drifting; exposing the margin
  // lets the admin panel and verification swarm spot such flips before
  // they affect routing decisions.
  const _trainCandidates = [];

  // Train: search VIC_METRO_STATIONS (now with coords)
  // Phase 4 J1 (v5.17.0): collect every candidate within radius. The winner is
  // selected below by reachability-weighted score, NOT pure distance.
  for (const [code, station] of Object.entries(VIC_METRO_STATIONS)) {
    if (!station.lat || !station.lon) continue;
    const dist = haversine(lat, lon, station.lat, station.lon);
    if (dist <= radius) {
      _trainCandidates.push({
        id: code,
        name: cleanStopName(station.name),
        lat: station.lat,
        lon: station.lon,
        distance: dist,
        platforms: station.platforms,
      });
    }
  }
  // Phase 4 J1: reachability-weighted train selection.
  // Each candidate's score = (reachabilityWeight × 1000) − distanceMetres.
  // Universal-class stops (e.g. Flinders Street) outrank exclusive-class stops
  // (e.g. Town Hall, metro_tunnel-only) even when the exclusive stop is closer
  // on the haversine ground. Tie-breaks fall through to distance via the score
  // formula. Generic via `setReachabilityClasses` for non-Vic deployments.
  if (_trainCandidates.length > 0) {
    let best = null;
    let bestScore = -Infinity;
    let runnerUp = null;
    let runnerUpScore = -Infinity;
    for (const cand of _trainCandidates) {
      const w = getStopReachabilityWeight(cand.id);
      const score = w * 1000 - cand.distance;
      cand._reachabilityWeight = w;
      cand._reachabilityClass = getStopClass(cand.id);
      cand._score = score;
      if (score > bestScore) {
        runnerUp = best;
        runnerUpScore = bestScore;
        best = cand;
        bestScore = score;
      } else if (score > runnerUpScore) {
        runnerUp = cand;
        runnerUpScore = score;
      }
    }
    // v5.17.5 AV (RC: PTV/GTFS stop-ID format mismatch): the
    // reachability classes (METRO_TUNNEL_STOP_IDS, CITY_LOOP_STOP_IDS)
    // are populated with GTFS platform IDs (e.g. "26554"); but
    // `best.id` here is the PTV station code (e.g. "THL"). Prefer the
    // first GTFS platform ID for `id` so downstream reachability
    // predicates (lineServesStop, lineNameServesStop, classifyStop)
    // see the same key the class registry uses. The PTV code is
    // preserved as `_ptvCode` for diagnostic + display continuity.
    // Generic by construction — works regardless of state because
    // GTFS platforms are universal. See DEVELOPMENT-RULES §36.10.
    result.train = {
      id: (best.platforms && best.platforms[0]) || best.id,
      _ptvCode: best.id,
      name: best.name,
      lat: best.lat,
      lon: best.lon,
      distance: best.distance,
      platforms: best.platforms,
    };
    // Phase 4 J1 diagnostic: the resolver-tier decision is preserved on the
    // result so downstream consumers (the API handler, deploy-verify swarm)
    // can confirm a reachable stop was picked.
    result._trainReachability = {
      candidates: _trainCandidates.length,
      selectedId: best.id,
      selectedClass: best._reachabilityClass,
      selectedWeight: best._reachabilityWeight,
      selectedDistanceM: Math.round(best.distance),
      selectedScore: Math.round(best._score),
      runnerUpId: runnerUp ? runnerUp.id : null,
      runnerUpClass: runnerUp ? runnerUp._reachabilityClass : null,
      runnerUpWeight: runnerUp ? runnerUp._reachabilityWeight : null,
      runnerUpDistanceM: runnerUp ? Math.round(runnerUp.distance) : null,
      runnerUpScore: runnerUp ? Math.round(runnerUp._score) : null,
      weightingPolicy: 'reachability-weighted',
    };
  }

  // Tram: search VIC_TRAM_STOPS_WITH_COORDS
  // V5.5.5: Collect nearest stop PER ROUTE at intersections where multiple routes
  // have nearby stops. Prevents wrong-route selection when one route's stop is
  // 1m closer than another's. The primary result uses most-frequent or preferred route.
  const tramByRoute = {};
  for (const stop of VIC_TRAM_STOPS_WITH_COORDS) {
    const dist = haversine(lat, lon, stop.lat, stop.lon);
    if (dist <= radius) {
      const routeMatch = stop.name?.match(/#(\d+)/);
      const routeNum = routeMatch?.[1] || 'unknown';
      if (!tramByRoute[routeNum] || dist < tramByRoute[routeNum].distance) {
        tramByRoute[routeNum] = { id: stop.id, name: cleanStopName(stop.name), lat: stop.lat, lon: stop.lon, distance: dist, routeNumber: routeNum === 'unknown' ? null : routeNum };
      }
    }
  }
  // Pick the nearest overall as primary result (backward compat)
  const tramEntries = Object.values(tramByRoute).sort((a, b) => a.distance - b.distance);
  if (tramEntries.length > 0) {
    result.tram = tramEntries[0];
    // Expose all routes at this location for better route selection
    result.tramRoutes = tramEntries;
  }

  // Bus: search VIC_BUS_STOPS_WITH_COORDS
  for (const stop of VIC_BUS_STOPS_WITH_COORDS) {
    const dist = haversine(lat, lon, stop.lat, stop.lon);
    if (dist <= radius && (!result.bus || dist < result.bus.distance)) {
      result.bus = { id: stop.id, name: cleanStopName(stop.name), lat: stop.lat, lon: stop.lon, distance: dist };
    }
  }

  // v5.9.8 (DD3): pure-observability debug block — winning margin between
  // the top train candidate and the second-nearest. A small margin combined
  // with a large input-coord drift (see DD1/DD2) is the fingerprint of the
  // v5.9.7-era bug where a corrupt stored home coord flipped the preferred
  // station. Diagnostic only; no routing decision reads this field.
  if (_trainCandidates.length > 0) {
    const sorted = _trainCandidates.slice().sort((a, b) => a.distance - b.distance);
    const top = sorted[0];
    const second = sorted[1] || null;
    result._debug = {
      train: {
        winnerId: top.id,
        winnerDistanceM: Math.round(top.distance),
        secondId: second?.id || null,
        secondDistanceM: second ? Math.round(second.distance) : null,
        marginM: second ? Math.round(second.distance - top.distance) : null,
        candidateCount: _trainCandidates.length
      }
    };
  }

  return result;
}

/**
 * Find multiple nearest stops by coordinates from GTFS reference data
 * Returns top N stops per mode sorted by distance — used for station
 * preference dropdowns so users can select from nearby alternatives.
 *
 * @param {number} lat - Latitude
 * @param {number} lon - Longitude
 * @param {Object} options - { radiusMeters: 1500, count: 3 }
 * @returns {Object} { train: [{ id, name, lat, lon, distance, platforms }], tram: [{ id, name, lat, lon, distance }], bus: [{ id, name, lat, lon, distance }] }
 *
 * v5.9.1 (U1 / CR-1): lat/lon fields MUST be included on every entry so the
 * dynamic route engine (src/engines/dynamic-routes.js) can read them when
 * resolving location tokens. Same invariant as findNearestStops above.
 */
export function findNearestStopsMultiple(lat, lon, options = {}) {
  const radius = options.radiusMeters || 1500;
  const count = options.count || 3;
  const trains = [];
  const trams = [];
  const buses = [];

  // Train: search VIC_METRO_STATIONS
  // Phase 4 J1 (v5.17.0): collect candidates with reachability metadata so the
  // dropdown sort below can rank universal-class stops above exclusive-class
  // ones — mirroring the auto-select policy in findNearestStops.
  for (const [code, station] of Object.entries(VIC_METRO_STATIONS)) {
    if (!station.lat || !station.lon) continue;
    const dist = haversine(lat, lon, station.lat, station.lon);
    if (dist <= radius) {
      trains.push({
        id: code,
        name: cleanStopName(station.name),
        lat: station.lat,
        lon: station.lon,
        distance: Math.round(dist),
        platforms: station.platforms,
        reachabilityClass: getStopClass(code),
        reachabilityWeight: getStopReachabilityWeight(code),
      });
    }
  }

  // Tram: search VIC_TRAM_STOPS_WITH_COORDS
  for (const stop of VIC_TRAM_STOPS_WITH_COORDS) {
    const dist = haversine(lat, lon, stop.lat, stop.lon);
    if (dist <= radius) {
      trams.push({ id: stop.id, name: cleanStopName(stop.name), lat: stop.lat, lon: stop.lon, distance: Math.round(dist) });
    }
  }

  // Bus: search VIC_BUS_STOPS_WITH_COORDS
  for (const stop of VIC_BUS_STOPS_WITH_COORDS) {
    const dist = haversine(lat, lon, stop.lat, stop.lon);
    if (dist <= radius) {
      buses.push({ id: stop.id, name: cleanStopName(stop.name), lat: stop.lat, lon: stop.lon, distance: Math.round(dist) });
    }
  }

  // Sort by distance and take top N.
  // Phase 4 J1: train sort uses (reachabilityWeight × 1000 - distance) so the
  // dropdown surfaces universal stops (e.g. Flinders Street) above exclusive
  // stops (e.g. Town Hall) even when the exclusive stop is geographically
  // closer. Tram and bus sorts stay distance-only (Phase 4 scope is trains).
  trains.sort((a, b) => {
    const scoreA = (a.reachabilityWeight || 1) * 1000 - a.distance;
    const scoreB = (b.reachabilityWeight || 1) * 1000 - b.distance;
    return scoreB - scoreA;
  });
  trams.sort((a, b) => a.distance - b.distance);
  buses.sort((a, b) => a.distance - b.distance);

  return {
    train: trains.slice(0, count),
    tram: trams.slice(0, count),
    bus: buses.slice(0, count)
  };
}

/**
 * Auto-detect stop IDs from home address (or coordinates)
 * Per DEVELOPMENT-RULES Section 23.1.1 - detectTrainStopId() fallback
 *
 * PRIMARY: If coords are provided, uses coordinate-based nearest-stop detection
 * from GTFS reference data (all 226 stations + 1637 tram + 4151 bus stops).
 *
 * FALLBACK: Searches ALL 226 GTFS-derived suburb entries (auto-generated from .txt stop files).
 * Returns station codes for trains (resolved to platform IDs by opendata-client.js)
 * and direct stop IDs for trams/buses.
 *
 * @param {string} address - Home address string
 * @param {Object|null} coords - Optional { lat, lon } for coordinate-based detection
 * @param {string} state - Australian state code (e.g. 'VIC', 'NSW'). Defaults to 'VIC'.
 * @returns {Object} Stop IDs and detected suburb info
 */
/**
 * v5.17.3 AF (RC: U2 wire bypass on coord branches) — `_trainReachability`
 * payload builder. The v5.17.2 U2 fix landed only on the suburb-name branch
 * of `detectStopIdsFromAddress`, so the v5.17.2 deploy-verify saw
 * `workStopResolution: null` on 30/30 samples whenever the work address
 * resolved via the coord path (the common case for a CBD address).
 *
 * AF extends the diagnostic to ALL resolver branches (VIC coord, non-VIC
 * coord, non-VIC suburb, VIC suburb) using the same `getStopClass` +
 * `getStopReachabilityWeight` helpers. `source` is the branch tag so
 * deploy-verify can audit which path resolved the work stop.
 *
 * Generic by construction — `getStopClass` and `getStopReachabilityWeight`
 * are class-aware via `setReachabilityClasses()`. Non-Vic deployments
 * receive the diagnostic shape with their own classification.
 *
 * See DEVELOPMENT-RULES §36.8.
 */
function buildTrainReachabilityDiag(stopId, source, distanceM = null) {
  if (!stopId) return null;
  const _cls = getStopClass(stopId);
  const _w = getStopReachabilityWeight(stopId);
  return {
    candidates: 1,
    selectedId: stopId,
    selectedClass: _cls,
    selectedWeight: _w,
    selectedDistanceM: distanceM,
    selectedScore: _w * 1000 - (Number.isFinite(distanceM) ? distanceM : 0),
    runnerUpId: null,
    runnerUpClass: null,
    runnerUpWeight: null,
    runnerUpDistanceM: null,
    runnerUpScore: null,
    weightingPolicy: 'reachability-weighted',
    source,
  };
}

export function detectStopIdsFromAddress(address, coords = null, state = 'VIC') {
  // Non-VIC states: coordinate-based detection from fallback data, then suburb name matching
  if (state !== 'VIC') {
    // Try coordinates first (preferred — more accurate)
    if (coords?.lat && coords?.lon) {
      const nearestTrain = findNearestStop(state, coords.lat, coords.lon, 'train') || findNearestStop(state, coords.lat, coords.lon, 'metro');
      const nearestTram = findNearestStop(state, coords.lat, coords.lon, 'tram') || findNearestStop(state, coords.lat, coords.lon, 'lightrail');
      const nearestBus = findNearestStop(state, coords.lat, coords.lon, 'bus');
      const nearestFerry = findNearestStop(state, coords.lat, coords.lon, 'ferry');
      return {
        trainStopId: nearestTrain?.id || null,
        tramStopId: nearestTram?.id || null,
        tramRouteNumber: null,
        busStopId: nearestBus?.id || null,
        ferryStopId: nearestFerry?.id || null,
        detectedSuburb: null,
        stationName: nearestTrain?.name || nearestTram?.name || null,
        line: null,
        source: 'coordinates-fallback',
        // v5.17.3 AF: surface reachability diagnostic on non-VIC coord branch.
        _trainReachability: buildTrainReachabilityDiag(nearestTrain?.id, 'coordinates-fallback'),
      };
    }

    // Suburb name matching for non-VIC states
    const stateSuburbs = STATE_SUBURB_STOPS[state];
    if (stateSuburbs && address) {
      const addrLower = address.toLowerCase();
      const suburbKeys = Object.keys(stateSuburbs).sort((a, b) => b.length - a.length);
      for (const suburb of suburbKeys) {
        if (addrLower.includes(suburb)) {
          const ids = stateSuburbs[suburb];
          return {
            trainStopId: ids.trainStation || null,
            tramStopId: ids.tram || ids.lightrail || null,
            tramRouteNumber: null,
            busStopId: ids.busStop || null,
            detectedSuburb: suburb,
            stationName: ids.stationName || null,
            line: null,
            source: 'suburb-state',
            // v5.17.3 AF: surface reachability diagnostic on non-VIC suburb branch.
            _trainReachability: buildTrainReachabilityDiag(ids.trainStation, 'suburb-state'),
          };
        }
      }
    }

    return { trainStopId: null, tramStopId: null, tramRouteNumber: null, busStopId: null, detectedSuburb: null, stationName: null, line: null, source: null };
  }

  // VIC PRIMARY: coordinate-based detection from full GTFS reference data
  if (coords?.lat && coords?.lon) {
    const nearest = findNearestStops(coords.lat, coords.lon);
    return {
      trainStopId: nearest.train?.id || null,
      tramStopId: nearest.tram?.id || null,
      tramRouteNumber: nearest.tram?.routeNumber || null,
      tramRoutes: nearest.tramRoutes?.map(t => t.routeNumber).filter(Boolean) || [],
      busStopId: nearest.bus?.id || null,
      detectedSuburb: null,
      stationName: nearest.train?.name || null,
      line: null,
      source: 'coordinates',
      // v5.17.3 AF: surface reachability diagnostic on VIC coord branch.
      // findNearestStops already emits its own _trainReachability via Phase
      // 4 J1 scoring; pass-through if present, otherwise build from helper.
      _trainReachability: nearest._trainReachability
        || buildTrainReachabilityDiag(nearest.train?.id, 'coordinates'),
    };
  }

  // FALLBACK: existing suburb name matching
  if (!address) return { trainStopId: null, tramStopId: null, tramRouteNumber: null, busStopId: null, detectedSuburb: null, stationName: null, line: null, source: null };

  const addressLower = address.toLowerCase();

  // Search auto-generated VIC_SUBURB_STOPS (226 suburbs from GTFS)
  // Longest suburb name match first to prevent partial matches
  const suburbs = Object.keys(MELBOURNE_STOP_IDS).sort((a, b) => b.length - a.length);

  for (const suburb of suburbs) {
    if (addressLower.includes(suburb)) {
      const ids = MELBOURNE_STOP_IDS[suburb];
      const _trainStopId = ids.trainStation || null;
      // v5.17.2 U2 (RC2): suburb-name resolver path now surfaces the same
      // `_trainReachability` payload that the coord-path `findNearestStops`
      // emits. Without it, `_liveDataDiag.workStopResolution` was absent on
      // every v5.17.1 sample (workStopResolution=0/30) because suburb-name
      // resolution bypasses `findNearestStops` entirely. The diagnostic is
      // single-candidate (no scoring; the suburb-name match is unique) —
      // populated so deploy-verify gate 10a can confirm reachability
      // awareness reaches every resolver path. Generic via getStopClass /
      // getStopReachabilityWeight (DEVELOPMENT-RULES §36.7).
      let _trainReachability = null;
      if (_trainStopId) {
        const _cls = getStopClass(_trainStopId);
        const _w = getStopReachabilityWeight(_trainStopId);
        _trainReachability = {
          candidates: 1,
          selectedId: _trainStopId,
          selectedClass: _cls,
          selectedWeight: _w,
          selectedDistanceM: null, // suburb-name match — no distance metric
          selectedScore: _w * 1000,
          runnerUpId: null,
          runnerUpClass: null,
          runnerUpWeight: null,
          runnerUpDistanceM: null,
          runnerUpScore: null,
          weightingPolicy: 'reachability-weighted',
          source: 'suburb-name',
        };
      }
      return {
        trainStopId: _trainStopId,
        tramStopId: ids.tram || null,
        tramRouteNumber: null,
        busStopId: ids.bus || null,
        detectedSuburb: suburb,
        stationName: ids.stationName || null,
        line: null,
        source: 'suburb',
        _trainReachability,
      };
    }
  }

  // Per DEVELOPMENT-RULES Section 23.1.1: No hardcoded defaults
  return {
    trainStopId: null,
    tramStopId: null,
    tramRouteNumber: null,
    busStopId: null,
    detectedSuburb: null,
    stationName: null,
    line: null,
    source: null
  };
}

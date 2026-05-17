// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Angus Bergman
// Dual-licensed under AGPL-3.0 and commercial terms — see LICENSE

/**
 * State-keyed GTFS reference index — v5.17.30 W19.
 *
 * Founder mandate: "anyone with any combination of commute config" requires
 * equal first-class support for any state's GTFS reference data. Until
 * v5.17.30, only VIC had a populated reference module
 * (src/data/vic/gtfs-reference.js); NSW + QLD users fell back to haversine
 * + mode_average_speeds via fallback-timetables.js (functional but
 * suboptimal).
 *
 * W19 scaffolds NSW + QLD reference modules at BASIC coverage tier (major
 * CBD + suburban interchange stations). Engine consumers call
 * `getGtfsReferenceForState(kvPrefs.state)`. When non-null, can use it for
 * stop lookups; when null (SA/WA/TAS/NT/ACT), falls through to existing
 * fallback-timetables path — no behaviour change for those users.
 *
 * Generic by construction: state lookup driven dynamically by kvPrefs.state.
 * Adding a new state requires only a new src/data/<state>/gtfs-reference.js
 * + an entry in GTFS_REFERENCE_BY_STATE below.
 */

import * as VIC from './vic/gtfs-reference.js';
import * as NSW from './nsw/gtfs-reference.js';
import * as QLD from './qld/gtfs-reference.js';

export const GTFS_REFERENCE_BY_STATE = {
  VIC, // 226 metro stations + 1637 trams + 3920 buses (full coverage)
  NSW, // basic: major Sydney CBD + suburban stations (W19 scaffolding)
  QLD, // basic: major Brisbane CBD + ferry terminals (W19 scaffolding)
  // SA, WA, TAS, NT, ACT — fall back to fallback-timetables.js
  // (haversine + mode_average_speeds). Add modules here when expanding.
};

/**
 * Returns the GTFS reference module for the given state, or null when no
 * module exists (caller must fall back to fallback-timetables.getStopsForState).
 *
 * @param {string} state — 2-3 letter state code (VIC, NSW, QLD, SA, WA, ...)
 * @returns {object|null} reference module exports OR null
 */
export function getGtfsReferenceForState(state) {
  if (!state || typeof state !== 'string') return null;
  const upper = state.toUpperCase();
  return GTFS_REFERENCE_BY_STATE[upper] || null;
}

/**
 * Coverage tier indicator for the given state.
 * Returns 'full' | 'basic' | 'fallback-only'.
 *
 * - 'full': comprehensive station + stop data (e.g. VIC)
 * - 'basic': major interchange stations only (e.g. NSW, QLD)
 * - 'fallback-only': no reference module; uses fallback-timetables haversine
 */
export function getGtfsReferenceCoverageTier(state) {
  const ref = getGtfsReferenceForState(state);
  if (!ref) return 'fallback-only';
  // Read tier from the module itself if it exposes a *_REFERENCE_COVERAGE_TIER
  // export. Otherwise default to 'basic'.
  for (const key of Object.keys(ref)) {
    if (key.endsWith('_REFERENCE_COVERAGE_TIER')) {
      return ref[key];
    }
  }
  return 'basic';
}

/**
 * Returns the list of state codes that have a populated reference module.
 * Used by deploy-verify multi-state coverage assertions.
 */
export function getStatesWithReference() {
  return Object.keys(GTFS_REFERENCE_BY_STATE);
}

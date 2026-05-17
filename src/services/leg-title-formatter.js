/**
 * Leg Title Formatter — Shared between API and renderer
 *
 * v5.9.0 (T11): Previously the leg title was built twice — once in
 * api/commutecompute.js::buildLegTitle and again in ccdash-renderer.js::
 * getLegTitle — with subtly different logic. This module is the single
 * source of truth for every journey leg's display title.
 *
 * Also the home for:
 *   - T5 / B6: unconditional `\s+Station$` strip on tram destinations
 *     (trams do not enter stations; they stop at tram stops near stations)
 *   - T6 / B8: `Line` suffix handling for trains with a line name
 *   - Fallback defaults when live data has not populated a title yet
 *
 * Copyright (c) 2026 Angus Bergman
 * SPDX-License-Identifier: AGPL-3.0-or-later
 * Dual-licensed under AGPL-3.0 and commercial terms — see LICENSE
 */

/** Capitalise the first letter of a string. */
function cap(s) {
  return s ? s.charAt(0).toUpperCase() + s.slice(1) : '';
}

/** Strip a trailing " Station" from a destination name. Tram legs should
 *  never carry " Station" because trams stop at tram stops — not inside
 *  train stations. Used by trams and buses only; trains keep " Station". */
function stripStation(name) {
  if (!name || typeof name !== 'string') return name;
  return name.replace(/\s+Station\s*$/i, '').trim();
}

/**
 * v5.17.31 W32 — surface alighting stop in title.
 *
 * Picks the most-specific display destination for a leg title, preferring
 * `leg.alightingStop?.name` over `leg.destinationName` when the alighting
 * stop is more specific than a generic "City"/"CBD" fallback.
 *
 * RC: v5.17.30 admin DDP rendered "Route 58 → City" + "Frankston Line to
 * City" — the alightingStop block (per v5.17.19 O2) carried the actual
 * transfer point (e.g. "South Yarra Station", "Toorak Rd / Chapel St")
 * but the title formatter never read it. Founder mandate (v5.17.31 cycle):
 * "fully turnkey, for any user with any combination including alighting
 * stops for transit legs" — user must KNOW where to alight, not just
 * generic "City".
 *
 * Priority cascade:
 *   1. alightingStop.name (when populated AND more specific than destinationName)
 *   2. destinationName (current behaviour preserved)
 *   3. fallback "City"
 *
 * "More specific" = alightingStop.name is NOT in {'City', 'CBD'} AND
 * destinationName IS in {'City', 'CBD', null, undefined}. When both are
 * specific (e.g. both = "Parliament"), defer to destinationName which is
 * the post-FINAL-write-site canonical (preserves v5.17.20 P0a + v5.17.4
 * AN reachability corrections).
 *
 * Generic by construction: works for any leg.type. No mode-specific
 * hardcoding.
 *
 * See DEVELOPMENT-RULES s28.34-supersede3.
 */
function pickDisplayDestination(leg) {
  // Read leg.alightingStop?.name (W32 source-of-truth for alighting display).
  const _alightName = leg?.alightingStop?.name;
  const _destName = leg?.destinationName;
  // Generic = City / CBD / null / undefined — these are placeholder
  // scrub fallbacks (P0a structural / reachability-corrected) that
  // hide the actual alighting point.
  const _isGenericName = (n) => (n === 'City' || n === 'CBD' || n == null);
  // Promote alightingStop.name when it's specific and destinationName
  // is generic (the P0a scrub case).
  if (_alightName
      && !_isGenericName(_alightName)
      && _isGenericName(_destName)) {
    return _alightName;
  }
  // v5.17.31 W32 — return falsy when no candidate so callers can fall
  // through their existing `|| leg.destination?.name || 'City'` chain
  // (preserves v5.17.21 Q0 destinationName-first priority cascade).
  return _destName || null;
}

/** Extract a short name from a location object or address string. */
function extractName(location) {
  if (!location) return null;
  if (location.name) return location.name;
  if (typeof location === 'string') {
    const parts = location.split(',');
    return parts[0]?.trim() || location;
  }
  if (location.address) {
    const parts = location.address.split(',');
    return parts[0]?.trim() || location.address;
  }
  return null;
}

/**
 * Canonical leg title formatter.
 * Produces the single display title used by both the API JSON response
 * and the server-side renderer.
 *
 * @param {Object} leg - A journey leg object
 * @returns {string} The formatted title
 */
export function formatLegTitle(leg) {
  if (!leg || !leg.type) return 'Continue';

  switch (leg.type) {
    case 'walk': {
      const dest = leg.to || leg.destination?.name;
      if (leg.destinationName) return `Walk to ${leg.destinationName}`;
      if (dest === 'cafe' && leg.cafeName) return `Walk to ${leg.cafeName}`;
      if (dest === 'cafe') return 'Walk to Cafe';
      if (dest === 'work') return `Walk to ${leg.workName || 'Office'}`;
      if (dest?.toLowerCase() === 'tram stop' && leg.stopName) return `Walk to ${leg.stopName}`;
      if ((dest?.toLowerCase() === 'train platform' || dest?.toLowerCase() === 'station') && leg.stationName) return `Walk to ${leg.stationName}`;
      if (dest?.toLowerCase() === 'tram stop') return 'Walk to Tram Stop';
      if (dest?.toLowerCase() === 'train platform' || dest?.toLowerCase() === 'station') return `Walk to ${leg.stationName || 'Station'}`;
      if (leg.stationName) return `Walk to ${leg.stationName}`;
      if (leg.stopName) return `Walk to ${leg.stopName}`;
      return `Walk to ${cap(dest) || 'Station'}`;
    }

    case 'coffee': {
      const cafeName = extractName(leg.location) || leg.cafeName || leg.name || 'Cafe';
      return `Coffee at ${cafeName}`;
    }

    case 'train': {
      // v5.9.0 (T6 / B8): Prefer the lineName that the T6 stability lock
      // has populated (from either live GTFS-RT this cycle or the KV-locked
      // preferredTrainLine from the last good detection). Fall back to the
      // explicit destination when no line name is known.
      //
      // v5.11.1: Title cosmetic — strip trailing " Station" from the
      // destination and append " Line" to the line name (idempotent — skip
      // if already suffixed). Raw leg.destinationName is left untouched; the
      // transform is display-only.
      // v5.17.31 W32 — prefer alightingStop.name over destinationName when
      // the latter is generic (City/CBD). Uses pickDisplayDestination helper.
      const rawDest = pickDisplayDestination(leg) || leg.destination?.name || 'City';
      const destName = stripStation(rawDest);
      const rawLine = leg.lineName || '';
      const line = rawLine && !/\sLine$/i.test(rawLine) ? `${rawLine} Line` : rawLine;
      // v5.17.52 M2 — Use → arrow for visual consistency with tram pattern
      // (`Route 58 → South Yarra Railway Station/Toorak Rd`). RC: founder
      // cycle 21 turn explicitly noted alighting station should be in train
      // leg titles. M1 (engine-side) now resolves the specific station name
      // (e.g. "Flinders Street Station" via line-canonical CBD terminus
      // fallback) instead of generic "City"; M2 makes the train title visual
      // format consistent with tram so `Frankston Line → Flinders Street
      // Station` reads as the founder's familiar arrow pattern. Same character
      // budget; preserves prior `${line}` and `${destName}` token semantics.
      return line ? `${line} → ${destName}` : `Train → ${destName}`;
    }

    case 'tram': {
      // v5.9.0 (T5 / B5 + B6): Tram destination names must never contain
      // " Station". Trams stop at tram stops NEAR stations, not inside them.
      // Arrow indicator distinguishes "alight near" from "terminates at" —
      // the destination is the user's transfer point, not the tram terminus.
      //
      // v5.15.9 CC-FIX-9A-3: prefer the display-only composite
      // `_multiServiceDisplayRoute` (e.g. "6/58+2") when the upstream
      // multi-service title builder populated it. Fall back to the scalar
      // canonical `routeNumber` when only one route serves the stop pair.
      // The canonical identity field `routeNumber` is always a scalar
      // (post-CC-FIX-9A-1); the composite lives on the display-only field.
      //
      // v5.17.21 Q0 (RC: v5.17.20 cycle 1 surfaced tram title bypass \u2014
      // 30/30 tram-train samples shipped `Route 58 -> Hawksburn` despite
      // the v5.17.20 P0a structural fallback correctly setting
      // `alightingStop.name='City'` and `destinationName='City'`. The
      // pre-v5.17.21 priority `leg.destination?.name || leg.destinationName`
      // read the STALE nested object (which P0a didn't update) before
      // the corrected scalar. Train at the train branch already used the
      // correct priority `destinationName || destination?.name`. Q0 flips
      // tram + bus to match. See DEVELOPMENT-RULES \u00a7s28.34-supersede2.
      // v5.17.31 W32 \u2014 prefer alightingStop.name over destinationName when
      // the latter is the generic "City"/"CBD" scrub from P0a structural
      // fallback. Tram alighting is the transfer point (e.g. transfer-
      // resolved "South Yarra Station" or named tram-stop "Toorak Rd /
      // Chapel St"). User must KNOW where to alight.
      const rawDest = pickDisplayDestination(leg) || leg.destination?.name || 'City';
      const destName = stripStation(rawDest);
      const displayRoute = leg._multiServiceDisplayRoute ?? leg.routeNumber;
      const num = displayRoute ? `Route ${displayRoute}` : (leg.lineName || 'Tram');
      return `${num} \u2192 ${destName}`;
    }

    case 'bus': {
      // v5.15.9 CC-FIX-9A-3: same display/identity split as the tram case.
      // v5.17.21 Q0: same priority flip as tram (destinationName first).
      // v5.17.31 W32: same alighting-stop preference as tram + train.
      const rawDest = pickDisplayDestination(leg) || leg.destination?.name || 'City';
      const destName = stripStation(rawDest);
      const displayRoute = leg._multiServiceDisplayRoute ?? leg.routeNumber;
      const num = displayRoute ? `Bus ${displayRoute}` : 'Bus';
      return `${num} to ${destName}`;
    }

    default:
      return leg.title || 'Continue';
  }
}

export default formatLegTitle;

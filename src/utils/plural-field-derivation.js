/**
 * Copyright (c) 2026 Angus Bergman
 * SPDX-License-Identifier: AGPL-3.0-or-later
 * Dual-licensed under AGPL-3.0 and commercial terms — see LICENSE
 *
 * Plural-field derivation helpers — v5.15.3 AA-FIX
 *
 * v5.15.0 J1 introduced `acceptableRouteIds[]` and
 * `acceptableAlightingStopIds[]` on every transit leg. v5.15.1's deploy-verify
 * caught a projection gap: when (a) user plural prefs are empty AND
 * (b) the scalar `leg.routeNumber` / `leg.destinationStopId` is null on the
 * degenerate path, the existing fallback chain yielded `[]`. Empty arrays on
 * the wire are a J1 contract breach — the leg claims no route or alighting
 * stop is acceptable, when in fact the live feed carries the resolved values.
 *
 * v5.15.2 added a chained derivation for bus/tram through scalar + trip-
 * metadata tiers. v5.15.3 closes the last gap on train legs: train route_ids
 * have no trailing digits, so upstream `getRouteNumber()` returns null on
 * every train departure; and train legs on the degenerate path carry only a
 * station-name string (no scalar or nested stopId). The v5.15.3 tier chain
 * therefore also accepts `routeId` / `lineName` (canonical train identifiers)
 * alongside `routeNumber`, and terminates in a GTFS-static name→stopId lookup
 * for the alighting tier.
 *
 * These helpers extend the fallback chain so that when the scalars are null
 * but resolved live-trip metadata on `liveData.allDepartures[*]` carries a
 * usable value, the array is populated from that. If every tier produces
 * empty, the caller surfaces `_…DerivationFailed = true` so the deploy-
 * verify swarm sees the gap explicitly rather than silently mis-shipping an
 * empty array.
 *
 * The plural-ids fallback is a chained derivation from resolved trip
 * metadata — never a hardcoded fill, never a silent []. No route numbers,
 * stop ids, or station names are hardcoded anywhere in this module; every
 * derivation flows from `liveData` (GTFS-RT), `leg` metadata (journey-
 * planner output), or user prefs (Redis).
 */

import { lookupStationIdByName } from '../data/gtfs-static.js';

/**
 * Deduplicate + stringify a list of candidate ids, discarding null/undefined
 * and empty strings. Preserves first-seen order.
 */
function uniqueStringArray(values) {
  const out = [];
  const seen = new Set();
  for (const v of values) {
    if (v == null || v === '') continue;
    const s = String(v);
    if (seen.has(s)) continue;
    seen.add(s);
    out.push(s);
  }
  return out;
}

/**
 * resolveRouteNumberFromLiveData(liveData) → string|null
 *
 * A live transit leg can carry routeNumber on the top-level liveData OR on
 * the matched departure entries; walk both, preferring the explicit
 * routeNumber when present.
 *
 * Tier chain:
 *   1. liveData.routeNumber              — top-level resolved scalar
 *   2. liveData.allDepartures[*].routeNumber — first-present on any matched
 *      departure (common on trains where top-level route is filled
 *      lazily but per-departure entries carry the route from the feed)
 */
export function resolveRouteNumberFromLiveData(liveData) {
  if (!liveData) return null;
  if (liveData.routeNumber) return String(liveData.routeNumber);
  const all = Array.isArray(liveData.allDepartures) ? liveData.allDepartures : [];
  for (const d of all) {
    if (d?.routeNumber) return String(d.routeNumber);
  }
  return null;
}

/**
 * deriveAcceptableRouteIds({ leg, liveData, options })
 *   → { value: string[], derivationFailed: boolean, _derivationTierUsed: string }
 *
 * Tier chain (stability-ordered; v5.15.7 CC-FIX-1a):
 *   1.  options.plural[modeClass].ids — non-empty user plural prefs.
 *   2a. [leg._engineRouteNumber, leg._engineRouteId, leg._engineLineName]
 *       — stable engine-stamp scalars captured pre-cascade at
 *       api/commutecompute.js:917 (v5.15.6 BB-FIX-1a). These fields are
 *       populated before the cascade mutates leg.routeNumber, so they
 *       reflect the engine's original journey-plan pick regardless of what
 *       the cascade later overwrites onto the leg.
 *   2b. [leg.routeNumber, leg.routeId, leg.lineName] — backward-compat
 *       fallback for callers (fixtures, older tests) that do not stamp
 *       the _engine* fields. GATED: only fires when all three engine-stamp
 *       fields are null/undefined, never as a union alongside them.
 *   3.  liveData.allDepartures[*].{routeNumber,routeId,lineName} — demoted
 *       safety-belt fallback when every stable source is null. Marked
 *       `_derivationTierUsed: 'trip-flatmap-unstable'` so deploy-verify can
 *       assert Tier 3 never fires in steady state.
 *
 * v5.15.7 CC-FIX-1a closes a circular dependency: flat `leg.routeNumber` is
 * cascade-mutated at api/commutecompute.js:5131 (the tram cascade's final
 * write-back), so reading it in the same tier as the engine stamps caused
 * `acceptableRouteIds[]` to accumulate BOTH the engine stamp AND the
 * cascade's post-mutation pick. The field was stable (BB-FIX held) but
 * wrong: the fingerprint agreed across samples because the cascade's wrong
 * pick was stably wrong within a 5-min lock window, and the union pattern
 * `['stamp', 'cascade-pick']` presented as a valid plural set to the
 * fingerprint hasher. Splitting Tier 2 into 2a (engine-stamp) and 2b
 * (leg-scalar-unstamped) ensures a stamped leg is NEVER read for its
 * cascade-mutated scalar — the stamp alone is authoritative.
 *
 * Stability contract: Tier 1, Tier 2a, Tier 2b are deterministic per
 * journey shape across feed refreshes. Tier 3 is NOT — it depends on the
 * cascade-narrowed liveData.allDepartures[] at this request. Tier 3
 * exists only to prevent empty-array emission; any production sample
 * landing on Tier 3 indicates the engine stamps were lost between stamp
 * site and derivation call.
 *
 * derivationFailed is true iff every tier produced empty. Callers should
 * surface this on _liveDataDiag.legs[i] so it is observable downstream.
 * _derivationTierUsed is one of:
 *   'plural-prefs' | 'engine-stamp' | 'leg-scalar-unstamped'
 *     | 'trip-flatmap-unstable' | 'none'
 */
export function deriveAcceptableRouteIds({ leg, liveData, options }) {
  // v5.15.3 AA-FIX-1: train route_ids ("2-FKN", "2-PKM", ...) have no
  // trailing digits, so `getRouteNumber` returns null on every train
  // departure. Accepting `routeId` and `lineName` alongside `routeNumber`
  // gives trains a canonical identifier to populate `acceptableRouteIds[]` —
  // bus and tram paths are unaffected because `routeNumber` remains the
  // first-preferred scalar and the helper deduplicates.
  const modeClass = leg?.type;
  const pluralIds = options?.plural?.[modeClass]?.ids;
  if (Array.isArray(pluralIds) && pluralIds.length > 0) {
    return {
      value: uniqueStringArray(pluralIds),
      derivationFailed: false,
      _derivationTierUsed: 'plural-prefs',
    };
  }
  // v5.15.7 CC-FIX-1a: Tier 2a — engine-stamp-only. Pre-cascade stamps from
  // api/commutecompute.js:917 (v5.15.6 BB-FIX-1a) are authoritative when
  // present. Flat `leg.routeNumber` is INTENTIONALLY OMITTED here: it is
  // cascade-mutated at api/commutecompute.js:5131, and reading it in the
  // same tier produced a `[stamp, cascade-pick]` union that was stable but
  // wrong (Phase 4.3 device-visible leak — `acceptableRouteIds: ['48',
  // 'Route 48']` under a cascade that had overwritten the stamp with its
  // own feed-majority pick).
  const engineStampTier = uniqueStringArray([
    leg?._engineRouteNumber,
    leg?._engineRouteId,
    leg?._engineLineName,
  ]);
  if (engineStampTier.length > 0) {
    return {
      value: engineStampTier,
      derivationFailed: false,
      _derivationTierUsed: 'engine-stamp',
    };
  }
  // v5.15.7 CC-FIX-1a: Tier 2b — backward-compat unstamped path. Fires ONLY
  // when all three engine-stamp fields are null/undefined (distinguishable
  // from the "stamped but mutated" case above). Preserves behaviour for
  // fixtures and older callers that do not stamp pre-cascade. Distinct tier
  // label lets deploy-verify assert production legs always land on Tier 1,
  // Tier 2a, or Tier 3 — never Tier 2b in steady state.
  const legScalarTier = uniqueStringArray([
    leg?.routeNumber,
    leg?.routeId,
    leg?.lineName,
  ]);
  if (legScalarTier.length > 0) {
    return {
      value: legScalarTier,
      derivationFailed: false,
      _derivationTierUsed: 'leg-scalar-unstamped',
    };
  }
  // v5.15.6 BB-FIX-1b-1: Tier 3 demoted to unstable safety-belt. Still
  // populates the array so callers never ship []; the tier label flags
  // the emission as non-deterministic for deploy-verify.
  const all = Array.isArray(liveData?.allDepartures) ? liveData.allDepartures : [];
  const tripTier = uniqueStringArray(
    all.flatMap(d => [d?.routeNumber, d?.routeId, d?.lineName])
  );
  if (tripTier.length > 0) {
    return {
      value: tripTier,
      derivationFailed: false,
      _derivationTierUsed: 'trip-flatmap-unstable',
    };
  }
  return { value: [], derivationFailed: true, _derivationTierUsed: 'none' };
}

/**
 * deriveAcceptableAlightingStopIds({ leg, liveData, options })
 *   → { value: string[], derivationFailed: boolean }
 *
 * Tier chain:
 *   1. options.plural[modeClass].stopIds — non-empty user plural prefs
 *   2. [leg.destinationStopId] — scalar tier
 *   3. leg.destinationStation?.stopId / .id / leg.destinationStop?.id /
 *      .stopId — renderer-display-facing stop objects that the journey-
 *      planner populates on transit legs (see journey-planner.js:334,
 *      :561, :647, :700)
 *
 * derivationFailed is true iff every tier produced empty.
 */
export function deriveAcceptableAlightingStopIds({ leg, liveData: _liveData, options }) {
  // v5.15.3 AA-FIX-2: train legs on the degenerate path carry only a station
  // name string; nested Tier 3 reads `leg.destinationStation.stopId` etc.
  // which are null on this journey shape. Tier 4 resolves the name through
  // GTFS-static stops — never a hardcoded table, never a guess. If
  // `lookupStationIdByName` is unavailable (import failure), Tier 4 silently
  // skips and the helper falls through to the existing derivationFailed:
  // true path.
  //
  // v5.15.4 AA-FIX-2b-1: the engine emits `leg.destination = { name, stopId }`
  // as a nested object; the flat `destinationName` scalar is only populated
  // post-helper at the baseLeg layer. Reading the nested field closes the
  // fixture-vs-production shape gap that left AA-FIX-2 dormant on every
  // production leg.
  const modeClass = leg?.type;
  const pluralStopIds = options?.plural?.[modeClass]?.stopIds;
  if (Array.isArray(pluralStopIds) && pluralStopIds.length > 0) {
    return { value: uniqueStringArray(pluralStopIds), derivationFailed: false };
  }
  const scalarTier = uniqueStringArray([leg?.destinationStopId]);
  if (scalarTier.length > 0) {
    return { value: scalarTier, derivationFailed: false };
  }
  const nestedTier = uniqueStringArray([
    leg?.destinationStation?.stopId,
    leg?.destinationStation?.id,
    leg?.destinationStop?.id,
    leg?.destinationStop?.stopId,
    leg?.destination?.stopId,
    leg?.destination?.id,
  ]);
  if (nestedTier.length > 0) {
    return { value: nestedTier, derivationFailed: false };
  }
  if (typeof lookupStationIdByName === 'function') {
    const rawName =
      leg?.destinationStopName ||
      leg?.destinationName ||
      leg?.destination?.name;
    const nameTier = lookupStationIdByName(rawName, modeClass);
    if (nameTier) {
      return { value: uniqueStringArray([nameTier]), derivationFailed: false };
    }
  }
  return { value: [], derivationFailed: true };
}

/**
 * v5.17.20 P0b — Filter `acceptableRouteIds` to routes that ALSO serve the
 * leg's alighting stop.
 *
 * Founder directive (v5.17.20): "any combination of journeys including
 * where a user can take several lines/routes on their journey (ie two
 * routes serve their boarding and alighting stops)."
 *
 * Cycle 1 evidence: founder's Tivoli/Toorak boarding stop is served by
 * Routes 8 (south to Toorak terminus) AND 58 (north to city). The pre-
 * v5.17.20 derivation returned BOTH whenever they served the boarding
 * stop, with no filter for whether each route also reached the alighting.
 * Result: a route that genuinely doesn't serve the alighting was
 * incorrectly "acceptable".
 *
 * Filter contract:
 * - `acceptableRouteIds.length <= 1` OR null `alightingStopId` → unchanged
 *   (no filter needed / cannot validate)
 * - For each routeId, call `lineServesStop(routeId, alightingStopId)`:
 *   - true → keep, false → drop, null (unknown) → keep (don't over-filter)
 * - If filter would empty the array → return ORIGINAL (defensive)
 *
 * Generic by construction — no hardcoded user, line, or stop identity.
 */
export function filterAcceptableRoutesByAlighting(acceptableRouteIds, alightingStopId, lineServesStop) {
  if (!Array.isArray(acceptableRouteIds) || acceptableRouteIds.length <= 1) {
    return { filtered: acceptableRouteIds, droppedRouteIds: [], filterApplied: false };
  }
  if (alightingStopId == null || typeof lineServesStop !== 'function') {
    return { filtered: acceptableRouteIds, droppedRouteIds: [], filterApplied: false };
  }
  const _alightingStopIdStr = String(alightingStopId);
  const dropped = [];
  const filtered = acceptableRouteIds.filter(routeId => {
    if (!routeId) return false;
    let _reach = null;
    try {
      _reach = lineServesStop(String(routeId), _alightingStopIdStr);
    } catch (_e) {
      return true; // classifier failure → preserve route
    }
    if (_reach === false) {
      dropped.push(String(routeId));
      return false;
    }
    return true; // true OR null → keep
  });
  if (filtered.length === 0) {
    return {
      filtered: acceptableRouteIds,
      droppedRouteIds: [],
      filterApplied: false,
      _filterFallbackReason: 'all-routes-dropped-defensive-preserve-original',
    };
  }
  return {
    filtered,
    droppedRouteIds: dropped,
    filterApplied: dropped.length > 0,
  };
}

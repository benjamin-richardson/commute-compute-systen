// Copyright (c) 2026 Angus Bergman
// SPDX-License-Identifier: AGPL-3.0-or-later
// Dual-licensed under AGPL-3.0 and commercial terms — see LICENSE

/**
 * gtfs-reachability — TripPattern-style reachability service for CC v5.17.0.
 *
 * The OpenTripPlanner / RAPTOR canonical pattern: build a (route_id, direction_id) →
 * Set<stop_id> reachability map at boot from `stop_times.txt`, and reject candidate
 * journeys whose legs claim a destination not in that set.
 *
 * CC's repo bundles only `*-stops.txt` (not full schedule). This service therefore
 * uses two layers:
 *
 * 1. **Static seeded layer** (`seedReachability`): per-deployment classification of
 *    stops into network classes (e.g. metro-tunnel vs city-loop in Victoria). The
 *    seed comes from the existing `METRO_TUNNEL_LINE_CODES` / `METRO_TUNNEL_STOP_IDS`
 *    / `CITY_LOOP_STOP_IDS` constants in `opendata-client.js`. For other deployments
 *    the setup wizard would populate the same structural sets from local data.
 *
 * 2. **Runtime-learned layer** (`observeTripStop`): augments the seed with live
 *    observations from GTFS-RT. When the engine sees trip T (route R) stop at S,
 *    it records `R serves S` in a process-level cache. Eventually the seed becomes
 *    redundant and reachability is fully data-driven from the live feed.
 *
 * Both layers expose the same query API: `lineServesStop(routeId, stopId)`.
 *
 * Generic by construction: the predicate "this line's class can reach this stop's
 * class" works for any GTFS feed once the deployment provides the class
 * partitioning. Melbourne is one such partitioning; Sydney/Brisbane/Perth users
 * provide their own via setup-wizard.
 */

import {
  METRO_TUNNEL_LINE_CODES,
  METRO_TUNNEL_LINE_NAMES,
  METRO_TUNNEL_STOP_IDS,
  CITY_LOOP_STOP_IDS,
} from './opendata-client.js';

// Network-class partitioning for Victoria (the bundled CC deployment).
// Other deployments override via setReachabilityClasses() at boot.
//
// v5.17.2 U1: each class now carries a `lineNames` Set in addition to
// `lineCodes`. The names dimension lets `lineNameServesStop(name, stopId)`
// classify legs that emit only a human-readable line name (engine-plan paths
// where routeId is null). Both dimensions reference the SAME canonical
// per-deployment line list — `lineCodes` is the GTFS-RT routeId-suffix view,
// `lineNames` is the public-facing label view. Setup-wizard for non-Vic
// deployments populates BOTH sets from the same source.
const DEFAULT_NETWORK_CLASSES = {
  // Each class lists the line-codes that serve it AND the stop-ids of its core
  // stations. A line is "in class X" if its code is in classes[X].lineCodes
  // OR its name is in classes[X].lineNames. A stop is "in class X" if its id
  // is in classes[X].stopIds. A line CAN reach a stop if both belong to the
  // same class OR if the stop is in a class whose lineCodes set is empty
  // (= all-lines-can-reach, e.g. suburban stations served by every metro line).
  metro_tunnel: {
    lineCodes: METRO_TUNNEL_LINE_CODES,
    lineNames: METRO_TUNNEL_LINE_NAMES,
    stopIds: METRO_TUNNEL_STOP_IDS,
  },
  city_loop: {
    // No fixed lineCodes/lineNames — many city-loop lines serve city-loop
    // stops. The critical constraint is the CONVERSE: stops in city_loop are
    // NOT served by metro_tunnel-only lines. Empty Sets mean "any line not in
    // another class's lineCodes/lineNames serves these stops".
    lineCodes: new Set(),
    lineNames: new Set(),
    stopIds: CITY_LOOP_STOP_IDS,
  },
};

let activeClasses = DEFAULT_NETWORK_CLASSES;

// Runtime observations: routeId-to-Set-of-stop-ids learned from live GTFS-RT.
const observedReachability = new Map();

/**
 * Override the default network-class partitioning. Setup-wizard for non-Victorian
 * deployments calls this with their own structural sets at boot.
 */
export function setReachabilityClasses(classes) {
  if (classes && typeof classes === 'object') {
    activeClasses = classes;
  }
}

/**
 * Extract the GTFS line code suffix (`*-XXX:` or `*-XXXX:`) from a routeId.
 * Returns null when the input is not a string or has no suffix.
 */
export function extractLineCode(routeId) {
  if (typeof routeId !== 'string') return null;
  const m = routeId.match(/-([A-Z]{3,5}):?$/);
  return m ? m[1] : null;
}

/**
 * Observe that a trip on routeId stops at stopId. Augments the runtime layer.
 * Idempotent; safe to call repeatedly.
 */
export function observeTripStop(routeId, stopId) {
  if (!routeId || !stopId) return;
  const r = String(routeId);
  const s = String(stopId);
  if (!observedReachability.has(r)) observedReachability.set(r, new Set());
  observedReachability.get(r).add(s);
}

/**
 * Class of a line code given the active partitioning. Returns the class name
 * (e.g. 'metro_tunnel', 'city_loop') or null when the code doesn't match any
 * class with a lineCodes membership.
 */
function classifyLine(lineCode) {
  if (!lineCode) return null;
  for (const [name, def] of Object.entries(activeClasses)) {
    if (def.lineCodes && def.lineCodes.has(lineCode)) return name;
  }
  return null;
}

/**
 * v5.17.2 U1: classify a line by its public-facing name (e.g. "Pakenham").
 * Used when routeId is null on engine-plan paths — the leg only carries
 * `leg.lineName`. Walks the same activeClasses partitioning that classifyLine
 * uses, but indexes on the `lineNames` Set instead of `lineCodes`.
 */
function classifyLineByName(name) {
  if (!name) return null;
  for (const [className, def] of Object.entries(activeClasses)) {
    if (def.lineNames && def.lineNames.has(name)) return className;
  }
  return null;
}

/**
 * Class of a stop id given the active partitioning.
 */
function classifyStop(stopId) {
  if (!stopId) return null;
  const s = String(stopId);
  for (const [name, def] of Object.entries(activeClasses)) {
    if (def.stopIds && def.stopIds.has(s)) return name;
  }
  return null;
}

/**
 * Phase 4 J1 (v5.17.0): reachability weight for resolver-tier scoring.
 *
 * Returns a numeric weight that resolver-tier address-to-stop functions use
 * to score candidates. Universal-class stops (members of a class whose
 * `lineCodes` set is empty — i.e. any line not in another exclusive class
 * can reach them) outrank exclusive-class stops which outrank unclassified
 * stops. The classifyStop output is the structural source of truth; this
 * function only encodes the policy.
 *
 * Weight scale:
 * - 1000 (HIGH)   — universal class: no exclusive lineCodes restriction
 * - 100  (MEDIUM) — exclusive class: lineCodes set is non-empty
 * - 1    (LOW)    — unclassified: insufficient class data for this stop
 *
 * Usage at the resolver tier (`src/data/gtfs-stop-names.js::findNearestStops`):
 * `score = getStopReachabilityWeight(stopId) * 1000 - distanceMetres` so a
 * universal stop with a 1km distance penalty still beats an exclusive stop
 * at 100m. The 1000× multiplier expresses the policy that reachability
 * dominates distance.
 *
 * Generic via `setReachabilityClasses()` — non-Vic deployments override the
 * class partitioning and the weighting follows automatically.
 */
export function getStopReachabilityWeight(stopId) {
  const stopClass = classifyStop(stopId);
  if (!stopClass) return 1;
  const def = activeClasses[stopClass];
  if (def && def.lineCodes && def.lineCodes.size > 0) return 100;
  return 1000;
}

/**
 * Phase 4 J1 (v5.17.0): expose classifyStop for resolver-tier diagnostic
 * surfaces. The resolver records which class each candidate belongs to so
 * the deploy-verify swarm can cross-reference the picked stop against the
 * runner-up's class.
 */
export function getStopClass(stopId) {
  return classifyStop(stopId);
}

/**
 * Returns true / false / null for whether a line can reach a stop.
 *
 * - true: the runtime layer has observed routeId stop at stopId, OR the line and
 *   stop share a network class.
 * - false: the line and stop belong to different exclusive classes
 *   (e.g. line is metro_tunnel-only, stop is city_loop-only).
 * - null: cannot determine (insufficient classification data).
 */
export function lineServesStop(routeId, stopId) {
  if (!routeId || !stopId) return null;
  const lineCode = extractLineCode(routeId);

  // Runtime layer: did we see this trip stop here in live data?
  const observed = observedReachability.get(String(routeId));
  if (observed && observed.has(String(stopId))) return true;

  // Static layer: class membership via lineCode.
  return _classCheck(classifyLine(lineCode), stopId);
}

/**
 * v5.17.2 U1 (RC1 closure): predicate fallback for legs where routeId is null
 * but `leg.lineName` is present. The engine-plan path emits transit legs with
 * `routeId: null` + `lineName: "Frankston"` (or "Pakenham", "Sandringham", etc.)
 * before any GTFS-RT match has run. The Phase 1 A5 + Phase 2 A4 reachability
 * filters call `lineServesStop(routeId, stopId)` which returns null on these
 * legs (no routeId → no lineCode → graceful pass-through). The bad destination
 * surfaces because the predicate never fires.
 *
 * `lineNameServesStop` indexes the same network-class partitioning by
 * `lineNames` (parallel to `lineCodes`), so a leg with only `lineName` can
 * still be classified. Returns the same true/false/null tri-state as
 * `lineServesStop`, with identical semantics.
 *
 * The recommended caller pattern is:
 *
 *   let r = lineServesStop(routeId, stopId);
 *   if (r === null && leg.lineName) {
 *     r = lineNameServesStop(leg.lineName, stopId);
 *   }
 *   if (r === false) { override destination / reject candidate }
 *
 * Generic via `setReachabilityClasses()` — non-Vic deployments populate both
 * `lineCodes` and `lineNames` per class from their own canonical source.
 *
 * See DEVELOPMENT-RULES §36.6.
 */
export function lineNameServesStop(lineName, stopId) {
  if (!lineName || !stopId) return null;
  return _classCheck(classifyLineByName(lineName), stopId);
}

/**
 * Internal helper: shared class-membership check used by both
 * `lineServesStop` (lineCode-indexed) and `lineNameServesStop` (lineName-
 * indexed). Takes a line CLASS NAME (e.g. 'metro_tunnel' or 'city_loop' or
 * null) and a stop ID, returns the same true/false/null tri-state.
 */
function _classCheck(lineClass, stopId) {
  const stopClass = classifyStop(stopId);
  if (!stopClass) {
    // Stop not classified: cannot determine.
    return null;
  }
  const stopClassDef = activeClasses[stopClass];
  if (stopClassDef && stopClassDef.lineCodes && stopClassDef.lineCodes.size > 0) {
    // Exclusive stop class: line MUST be in this class.
    return lineClass === stopClass;
  }
  // Permissive stop class (lineCodes empty): any line reaches it UNLESS the
  // line is in a DIFFERENT exclusive class (e.g. metro_tunnel-only line cannot
  // be assumed to serve city_loop stops).
  if (lineClass) {
    const lineClassDef = activeClasses[lineClass];
    if (lineClassDef && lineClassDef.lineCodes && lineClassDef.lineCodes.size > 0
        && lineClass !== stopClass) {
      return false;
    }
  }
  return true;
}

/**
 * Convenience: classify a leg's line+stop. Returns one of:
 *   'compatible'  — line can reach stop (observed or class-matching)
 *   'incompatible'— line cannot reach stop (different exclusive classes)
 *   'unknown'     — insufficient data
 */
export function legLineStopCompat(routeId, stopId) {
  const r = lineServesStop(routeId, stopId);
  if (r === true) return 'compatible';
  if (r === false) return 'incompatible';
  return 'unknown';
}

/**
 * Suggest a fallback stop-id from the active classes that the given line
 * CAN reach. Used by engine-plan correction when the imputed destination
 * is structurally incompatible. Returns null when no fallback is available
 * (e.g. classes lack lineCodes/stopIds).
 */
export function suggestReachableStop(routeId) {
  const lineCode = extractLineCode(routeId);
  if (!lineCode) return null;
  const lineClass = classifyLine(lineCode);
  // Pick a stop from the line's own class first.
  if (lineClass && activeClasses[lineClass]?.stopIds) {
    const arr = Array.from(activeClasses[lineClass].stopIds);
    if (arr.length > 0) return arr[0];
  }
  // Otherwise, pick from a permissive class (lineCodes.size === 0).
  for (const def of Object.values(activeClasses)) {
    if (def.lineCodes && def.lineCodes.size === 0 && def.stopIds && def.stopIds.size > 0) {
      const arr = Array.from(def.stopIds);
      return arr[0];
    }
  }
  return null;
}

/**
 * Reset runtime observations. Used by tests; not intended for production code.
 */
export function _resetObservations() {
  observedReachability.clear();
}

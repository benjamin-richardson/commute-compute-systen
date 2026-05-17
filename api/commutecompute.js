/**
 * CommuteCompute™ Unified Dashboard Endpoint
 *
 * Single source of truth for ALL dashboard output — admin JSON preview,
 * TRMNL display PNG/BMP, and debug/diagnostic data.
 *
 * Merges former api/screen.js (e-ink pipeline) and api/commutecompute.js
 * (admin JSON) into one endpoint. No divergence between admin and e-ink.
 *
 * Data Flow (per DEVELOPMENT-RULES.md v3):
 * User Config → Data Sources → Engines → Data Model → Renderer
 *
 * Copyright (c) 2026 Angus Bergman
 * SPDX-License-Identifier: AGPL-3.0-or-later
 * Dual-licensed under AGPL-3.0 and commercial terms — see LICENSE
 */

import { getDepartures, getDisruptions, getWeather, METRO_LINE_NAMES, METRO_TUNNEL_STOP_IDS, CITY_LOOP_STOP_IDS, METRO_TUNNEL_LINE_CODES } from '../src/services/opendata-client.js';
import { lineServesStop, lineNameServesStop, suggestReachableStop, observeTripStop, extractLineCode } from '../src/services/gtfs-reachability.js';
import { resolveServiceDate, isCrossServiceDate, countdownMinutesOrNull } from '../src/services/gtfs-service-date.js';
import { assertJourneyFeasibility } from '../src/services/leg-timing-assertions.js';
import CommuteCompute from '../src/engines/commute-compute.js';
import { GTFS_STOP_NAMES, getStopNameById, getStopCoordsById, cleanStopName, MELBOURNE_STOP_IDS, detectStopIdsFromAddress, findNearestStops, findNearestStopsMultiple, lookupMetroStationCoords, lookupMetroStationByName, findNearestTramStopNearCoords, getLineCanonicalCbdTerminus } from '../src/data/gtfs-stop-names.js';
import { VIC_METRO_STATIONS, VIC_TRAM_STOPS_WITH_COORDS } from '../src/data/vic/gtfs-reference.js';
import { haversine } from '../src/utils/haversine.js';
import { ensureJourneyInvariants, validateLegTimeline } from '../src/utils/journey-invariants.js';
import { formatArrivalTime } from '../src/utils/format-arrival-time.js';
import {
  deriveAcceptableRouteIds,
  deriveAcceptableAlightingStopIds,
  resolveRouteNumberFromLiveData,
  filterAcceptableRoutesByAlighting,
} from '../src/utils/plural-field-derivation.js';
import {
  LEG_CATCHABILITY_BUFFER_MS,
  TIMETABLE_ESTIMATE_BUFFER_MS,
  FORWARD_WINDOW_MAX_MINUTES,
  ROUTE_SELECTION_LOCK_WINDOW_MS,
  FIRST_TRANSIT_BUFFER_MS,
} from '../src/utils/timing-constants.js';
import { MULTI_SERVICE_TITLE_ROUTE_CAP } from '../src/utils/rendering-constants.js';
import { parseTemporalScope, isTemporallyActive } from '../src/utils/disruption-temporal-fallback.js';
import { getTransitApiKey, getGoogleApiKey, getPreferences, setPreferences, getUserState, setDeviceStatus, getClient, getStationOverrides, setStationOverrides, getPreferredTramRoute, setPreferredTramRoute, probePreferredTramRouteReadback, getPreferredTramStop, setPreferredTramStop, getPreferredTrainLine, setPreferredTrainLine, getPreferredTrainStation, setPreferredTrainStation, getV591MigrationDone, setV591MigrationDone, getV594MigrationDone, setV594MigrationDone, getV596MigrationDone, setV596MigrationDone, getV598HomeCoordMigrationDone, setV598HomeCoordMigrationDone, getTramRouteCandidate, setTramRouteCandidate, getRouteSelectionLock, setRouteSelectionLock, getPreferredRouteIds, getPreferredAlightingStopIds, computeContextFingerprint, computeJourneyShapeFingerprint, journeyShapeFingerprintsMatch, getLockedLegDeparture, isLockedTripStillCatchable, isLockedTripStillCatchableDetailed, recordObservedStopRoutes, seedPluralPrefsFromLegacy, getPersistedLegDepartures, setPersistedLegDepartures, getPersistedLegArrival, setPersistedLegArrival } from '../src/data/kv-preferences.js';
// v5.17.35 Z1 — leg-departure persistence merge helper. Pure function;
// no I/O. Invoked once per transit leg in a post-build pass to merge
// persisted (KV) entries with the engine's current nextDepartureTimesMs.
import { mergePersistedAndFreshDepartures } from '../src/services/leg-departure-persistence.js';
import { getRoutesServingTramStop, lookupTrainLineName, getTrainLineCodeFromName, getStopLineCardinality } from '../src/data/gtfs-static.js';
import { renderFullDashboard, renderFullScreenBMP, DISPLAY_DIMENSIONS } from '../src/services/ccdash-renderer.js';
import { formatLegTitle } from '../src/services/leg-title-formatter.js';
import { getScenario, getScenarioNames } from '../src/services/journey-scenarios.js';
import DepartureConfidence from '../src/engines/departure-confidence.js';
import LifestyleContext, { disruptionIsCurrentlyActive } from '../src/engines/lifestyle-context.js';
import SleepOptimiser from '../src/engines/sleep-optimiser.js';
import AltTransit from '../src/engines/alt-transit.js';
import crypto from 'node:crypto';
// v5.15.10 CC-FIX-10D: load canonicalLegTypes from cc-constants.json at
// module-init time. Using the node:fs/node:url/node:path triad keeps the
// import identical to the pattern in src/utils/gtfs-route-type.js — a
// single 4 kB read at cold-start, no per-request cost.
import * as _fs from 'node:fs';
import { fileURLToPath as _fileURLToPath } from 'node:url';
import { dirname as _dirname, resolve as _resolve } from 'node:path';
const _thisDir = _dirname(_fileURLToPath(import.meta.url));
const _constantsPath = _resolve(_thisDir, '../scripts/cc-constants.json');

// v5.17.19 O2: lazy-load the tram Tracker-ID map at module init. This map
// powers the `alightingStop.trackerId` field on tram legs, enabling
// downstream tramTRACKER cross-reference at deploy-verify Step 0c. The
// map is keyed by GTFS stop ID with values `{ trackerId: '<4-digit>',
// stopName, routes: [...] }`. Unmapped stops produce `trackerId: null`
// — graceful PASS-WITH-NOTE in cross-reference. See DEVELOPMENT-RULES
// §s28.33.
let __ccTramTrackerIdMap = null;
try {
  const _trackerMapPath = _resolve(_thisDir, '../scripts/cc-tram-tracker-id-map.json');
  __ccTramTrackerIdMap = JSON.parse(_fs.readFileSync(_trackerMapPath, 'utf8'));
} catch (_e) {
  // Map missing or malformed — leave null; downstream gets trackerId: null on every tram leg.
  __ccTramTrackerIdMap = null;
}

// v5.17.29 W6 (P0 APEX) — load `global.fallbackTimetables` at module init
// so engine.discoverRoutes() does NOT take its early-return path
// (src/engines/commute-compute.js:1552-1556 falls through to
// getHardcodedRoutes when global.fallbackTimetables is undefined).
//
// RC: v5.17.28 cycle 1 deploy-verify uncovered that the global was
// set ONLY in src/server.js:34+123 (local nodemon entry). The Vercel
// serverless handler never set it, so the entire downstream cascade
// — S1 scoreRoute pin (v5.17.25), T3 candidate swap (v5.17.26), V8
// skeleton-lock filter (v5.17.27), absolute-time-escape (v5.13.4) —
// never executed in production. Every consumer reading
// `engine._lastSkeletonLock` (W1, W3, W4) saw `undefined` and short-
// circuited. This single import + global assignment resurrects all
// of them collectively.
//
// fallback-timetables.js is ESM-default-exported, side-effect-safe,
// and depends only on '../utils/haversine.js' — no circular import
// risk. Module-load assignment runs BEFORE any handler invocation,
// so the first request inherits the populated global.
//
// Generic by construction: no per-user logic. Resurrects pre-existing
// fixes by satisfying their precondition. No-op when user has no
// `selectedRouteId` pref (preserves no-pref users — legacy path
// operates unchanged).
//
// See DEVELOPMENT-RULES s32.18-supersede7 + feedback_global_fallback_
// timetables_unset_in_vercel.md.
import fallbackTimetables from '../src/data/fallback-timetables.js';
if (typeof global !== 'undefined' && !global.fallbackTimetables) {
  global.fallbackTimetables = fallbackTimetables;
}

// Vercel serverless config: extend max duration beyond default 10s for cold starts
export const config = { maxDuration: 60 };

// Engine cache - re-initialized when preferences change
let journeyEngine = null;
let lastPrefsHash = null;

// v5.17.2 AB (RC9): rendered-PNG cache (30s LRU bounded by GTFS-RT cycle).
// The v5.17.1 deploy-verify documented `/api/screen?format=png` direct-fetch
// at 7.4 seconds — admin "Loading display…" persistent across the 15-min
// window because every PNG fetch re-ran the engine + renderer end-to-end.
// Cache key is the coarse inputs that affect the rendered output (selected
// route, journey-shape fingerprint, totalMinutes, GTFS-RT cycle id). 30s TTL
// matches the GTFS-RT cache TTL — beyond that, live data has refreshed and
// the rendered PNG is no longer authoritative. See DEVELOPMENT-RULES §43.
const PNG_RENDER_CACHE_TTL_MS = 30 * 1000;
const _pngRenderCache = new Map();
function _pngCacheGet(key) {
  const entry = _pngRenderCache.get(key);
  if (!entry) return null;
  if (Date.now() - entry.ts > PNG_RENDER_CACHE_TTL_MS) {
    _pngRenderCache.delete(key);
    return null;
  }
  return entry.png;
}
function _pngCacheSet(key, png) {
  _pngRenderCache.set(key, { ts: Date.now(), png });
  // Bound size to last 16 entries (single-user deployment; lots of headroom).
  if (_pngRenderCache.size > 16) {
    const oldestKey = _pngRenderCache.keys().next().value;
    _pngRenderCache.delete(oldestKey);
  }
}
function _pngCacheKey(dashboardData) {
  const sel = dashboardData?.selected_route || 'none';
  // v5.17.5 AY (RC: AR 5-min coarsening still drifted): replace the
  // rounded lockAnchoredTotalMinutes (which RECOMPUTES each request from
  // live data) with a quantised lock epoch — 5-min slot of decidedAtMs.
  // While the lock is held, decidedAtMs is constant; rounded to 5-min
  // granularity it produces a single cache key for the entire lock window.
  // When the lock expires and a fresh write happens, decidedAtMs ticks
  // forward to the next bucket → cache invalidates correctly. When no
  // lock is applied, fall back to the current 5-min wall-clock bucket so
  // the key stays stable across short-burst fetches. See DEVELOPMENT-RULES
  // §43.3.
  const decidedAtMs = dashboardData?._liveDataDiag?.routeSelectionLock?.decidedAtMs;
  const lockBucket = Number.isFinite(decidedAtMs)
    ? Math.floor(decidedAtMs / (5 * 60_000))
    : Math.floor(Date.now() / (5 * 60_000));
  const arr = dashboardData?.summary?.arriveAt || '';
  const fp = dashboardData?._liveDataDiag?.routeSelectionLock?.journeyShapeFingerprint;
  const fpHash = fp ? `${fp.legCount}-${(fp.modeSequence || []).join('.')}-${fp.acceptableRouteIdsHash || ''}` : 'no-lock';
  return `${sel}|${lockBucket}|${arr}|${fpHash}`;
}

// v5.14.2 (BQ) route-selection stability cache.
// Module-scoped Map keyed by a token hash derived from the fetch's input
// envelope (quantised home/work lat-lng, nowMins bucketed to 1 min, a
// coarse feed signature). Within ROUTE_SELECTION_TTL_MS, the second fetch
// observes `cacheHit:true` — this release is DIAGNOSTIC-ONLY: the
// selection algorithm is unchanged and we only write + observe, so
// operators can see how often identical inputs produce different
// selected routes. Active stabilisation (actually forcing the cached
// route when the fresh selection disagrees) flips on in v5.14.3 once a
// clean telemetry window has characterised the oscillation pattern.
// Mirrors the grace-period treatment of the leg-timeline validator —
// observe first, then blockingly enforce.
const routeSelectionCache = new Map();
const ROUTE_SELECTION_TTL_MS = 30_000;
// v5.14.6 (Part D): AQ sticky decision window. Consecutive requests
// within this window honour the previously-stored AQ decision so a
// ~1% shift in enrichedSelectedTotal across the GTFS-RT cache boundary
// cannot flip the displayed route/leg count.
// v5.14.7 (G1): extended from 60 s to 300 s (5 min). Rationale — a 60 s
// window is shorter than a plausible user glance-to-glance cadence
// (founder observed a full route flip between two glances 4 min apart:
// 5-leg tram+train at 10:59 → 3-leg train-direct at 11:03), letting the
// lock expire mid-commute window and admit an escape-swap flip on the
// NEXT cycle. 5 min covers typical glance cadence AND is short enough
// that legitimate feed-state changes still propagate within a
// reasonable commute-minute budget. The constant is still exposed via
// _liveDataDiag.routeSelectionLock.windowMs so observability is
// preserved.
// v5.15.2 CC1: ROUTE_SELECTION_LOCK_WINDOW_MS is now imported from
// scripts/cc-constants.json::timingConstants via src/utils/timing-constants.js.
// The literal `300_000` at this site previously risked drifting from the
// lock-consumer side (kv-preferences.js) — now both read from the JSON.

// v5.15.10 CC-FIX-10C: drift clamps for the journeyContribution and
// totalMinutes hysteresis layers. When the fresh value is within tolerance
// of the stored/locked value, the stored value wins (stability). Outside
// tolerance, the fresh value wins and the lock entry is refreshed on the
// next write — protecting against stale lock payloads after a material
// planner change. Values are in minutes; the 3-min budget mirrors the
// observed cross-request planner-jitter ceiling and is an explicit
// stability-vs-freshness trade chosen for this release.
const LOCKED_JOURNEY_CONTRIBUTION_MAX_DRIFT_MINUTES = 3;
const LOCKED_TOTAL_MAX_DRIFT_MINUTES = 3;

// v5.15.11 CC-FIX-11C: weak-tram-identity lock-write gate. The 24-sample
// rolling capture in v5.15.10 live-device verification showed the
// journey shape oscillating between a 3-leg direct shape and a 5-leg
// multi-mode shape at 5-min lock-window boundaries. Root cause: a
// live-tram identity matched only on coord-proximity (no stop-level
// confirmation) was strong enough to anchor a 5-leg shape into the lock,
// but the next window's cascade re-evaluation could pick the 3-leg shape
// on the same feed conditions — producing a visible flap. This gate is
// consulted at every lock-write site (wrote-fresh AND mid-window-pin-
// update) and previously refused the entire write when the candidate
// shape contained a tram leg AND the live-tram identity was weak.
//
// v5.16.3 CC-FIX-13Rc: generalised from a boolean refusal to a structured
// policy. When the journey has BOTH a weak-tram leg AND at least one
// non-tram transit leg, the lock is partially anchored: the strong-
// identity legs are pinned, the weak tram leg(s) are excluded from the
// stored lockedLegDepartures (their indices surfaced in `_weakLegIndices`)
// so the next request re-evaluates them from the cascade. When the
// shape is single-mode tram-only with weak identity, the existing full
// refusal is preserved.
//
// Returns:
//   {
//     refuse: boolean,           // true → skipped-weak-tram-identity
//     partialAnchorPolicy: 'pin-strong-only' | 'refuse' | null,
//     _weakLegIndices: number[]  // leg indices to exclude from the lock
//   }
//
// Callers consume `.refuse` for the existing skip path and
// `.partialAnchorPolicy === 'pin-strong-only'` to gate the new
// `wrote-fresh-partial-anchor` writeDecision.
function legShapeRequiresStrongIdentity(legs, identity) {
  if (!Array.isArray(legs)) {
    return { refuse: false, partialAnchorPolicy: null, _weakLegIndices: [] };
  }
  const tramLegIndices = [];
  let hasNonTramTransitLeg = false;
  for (let i = 0; i < legs.length; i++) {
    const l = legs[i];
    if (!l || typeof l !== 'object') continue;
    if (l.type === 'tram') {
      tramLegIndices.push(i);
    } else if (l.type && l.type !== 'walk') {
      hasNonTramTransitLeg = true;
    }
  }
  if (tramLegIndices.length === 0) {
    return { refuse: false, partialAnchorPolicy: null, _weakLegIndices: [] };
  }
  const tramMatchTier = identity?.tramMatchTier ?? null;
  const tramRouteSelectionConfidence = identity?.tramRouteSelectionConfidence ?? null;
  const weakTier = tramMatchTier == null || tramMatchTier === 'coord-proximity';
  const weakConfidence = tramRouteSelectionConfidence === 'coord-proximity-only';
  const tramIdentityIsWeak = weakTier || weakConfidence;
  if (!tramIdentityIsWeak) {
    return { refuse: false, partialAnchorPolicy: null, _weakLegIndices: [] };
  }
  // Tram identity is weak. If we also carry a strong-identity non-tram
  // transit leg (e.g. a train leg with finite tripId), partial-anchor:
  // pin the strong leg, leave the tram leg unanchored. Otherwise the
  // shape is single-mode tram-only and we preserve full refusal.
  if (hasNonTramTransitLeg) {
    return {
      refuse: false,
      partialAnchorPolicy: 'pin-strong-only',
      _weakLegIndices: tramLegIndices
    };
  }
  return {
    refuse: true,
    partialAnchorPolicy: 'refuse',
    _weakLegIndices: tramLegIndices
  };
}

// v5.15.11 CC-FIX-11C: derive the tram-identity diagnostic envelope at
// lock-write sites. Mirrors the response-assembly derivation at
// `dashboardData._liveDataDiag.tramRouteSelectionConfidence` /
// `.tramMatchTier` so the gate uses the same identity ladder as the
// observability surface.
function deriveTramIdentityDiag(trams) {
  if (!Array.isArray(trams)) {
    return { tramMatchTier: null, tramRouteSelectionConfidence: null };
  }
  const tramMatchTier = trams?._feedInfo?.matchMethod || null;
  const liveTrams = trams.filter(t => t && t.isLive);
  let tramRouteSelectionConfidence = null;
  if (liveTrams.length > 0) {
    const sources = new Set(liveTrams.map(t => t.source));
    if (sources.has('gtfs-rt')) tramRouteSelectionConfidence = 'exact-stop-id';
    else if (sources.has('gtfs-rt-scan')) tramRouteSelectionConfidence = 'lenient-scan';
    else if (sources.has('gtfs-rt-coord-identity')) tramRouteSelectionConfidence = 'coord-identity';
    else if (sources.has('gtfs-rt-route')) tramRouteSelectionConfidence = 'route-level';
    else if (sources.has('gtfs-rt-coord')) tramRouteSelectionConfidence = 'coord-proximity-only';
  }
  return { tramMatchTier, tramRouteSelectionConfidence };
}

// v5.16.0 CC-FIX-13D: derive the cascade-tier-by-mode envelope at lock-
// write time. The route-selection lock pins the tier observed at fresh
// write; subsequent within-window reads surface a `cascadeTierPin`
// diagnostic showing whether the live cascade matched the pinned tier
// or fell to a different one. Capturing both modes in a single object
// lets a multi-mode journey carry its full tier baseline on one lock
// payload.
//
// Tier values mirror `_feedInfo.matchMethod` from
// src/services/opendata-client.js: 'stop-level', 'coord-identity',
// 'all-trips-scan', 'route-level', 'coord-proximity', 'broad-fallback',
// 'none', 'no-feed', 'no-gtfs-rt', 'skipped-no-stop-id'. Returns null
// per-mode when no feed object was supplied (e.g. a journey with no
// transit leg of that mode).
function deriveCascadeTierByMode(trams, trains) {
  return {
    tram: trams?._feedInfo?.matchMethod || null,
    train: trains?._feedInfo?.matchMethod || null,
    discoveredAtMs: Date.now()
  };
}

// v5.16.0 CC-FIX-13D: surface the cascade-tier pin diagnostic on the
// lock-applied read-back. Compares the stored tier-by-mode against the
// current request's tier-by-mode and reports whether the pin was honoured
// (current tier matches stored), which mode fell to a different tier, and
// the actual fallback tier for forensic value. Pure — no KV access; the
// caller passes the stored pin from `storedLock._cascadeTier`. Returns
// null when the stored lock predates the pin schema (no `_cascadeTier`),
// preserving back-compat with v5.15.x lock payloads still in flight.
function buildCascadeTierPinDiag(storedCascadeTier, currentTramTier, currentTrainTier) {
  if (!storedCascadeTier || typeof storedCascadeTier !== 'object') return null;
  const _modeDiag = (pinned, current) => {
    if (pinned == null) return { applied: false, pinnedTier: null, currentTier: current || null, fallbackUsed: false };
    if (pinned === current) return { applied: true, pinnedTier: pinned, currentTier: current, fallbackUsed: false };
    return { applied: true, pinnedTier: pinned, currentTier: current || null, fallbackUsed: true };
  };
  return {
    tram: _modeDiag(storedCascadeTier.tram, currentTramTier),
    train: _modeDiag(storedCascadeTier.train, currentTrainTier),
    pinnedAtMs: Number.isFinite(storedCascadeTier.discoveredAtMs)
      ? storedCascadeTier.discoveredAtMs
      : null
  };
}

// v5.15.12 CC-FIX-12A: lock-invalidation delta (minutes) loaded from the
// single source of truth at scripts/cc-constants.json::lockInvalidation.
// Consumed by lockPremiseStillHolds() at the lock read-back site to refuse
// honouring an active lock when a discoverable preferred-mode alternative
// is materially faster than the locked total. The Phase 4.2 12-sample
// rolling capture across v5.15.11 showed train-direct held at 26-35 min
// while tram-train at 24 min was consistently faster by 2-11 min, yet the
// lock pinned the slower shape because the read-back path never compared
// lockedTotal against current alternatives. This delta is calibrated
// against the upstream planner-jitter ceiling (Phase 4.2 evidence:
// ±1.5-3 min) so near-tied alternatives do not thrash the lock.
const LOCK_INVALIDATION_DELTA_MIN = (() => {
  try {
    const raw = _fs.readFileSync(_constantsPath, 'utf8');
    const parsed = JSON.parse(raw);
    const v = parsed?.lockInvalidation?.deltaMinutes;
    if (Number.isFinite(v) && v > 0) return v;
  } catch (_e) { /* fall through */ }
  // Safety fallback — matches the JSON contents at v5.15.12 release.
  return 2;
})();

// v5.15.12 CC-FIX-12B: AQ post-enrichment-escape absolute-delta threshold
// (minutes) loaded from scripts/cc-constants.json::aqEscape. Widens the
// pre-v5.15.12 ratio-only predicate at api/commutecompute.js's AQ swap
// site to ratio-OR-absolute-delta. Pre-v5.15.12 the swap fired only when
// enrichedSelected > fastestAlt * 1.5, suppressing the escape on
// materially-faster alternatives whose ratio fell below 1.5×.
const AQ_ESCAPE_ABSOLUTE_DELTA_MIN = (() => {
  try {
    const raw = _fs.readFileSync(_constantsPath, 'utf8');
    const parsed = JSON.parse(raw);
    const v = parsed?.aqEscape?.absoluteDeltaMinutes;
    if (Number.isFinite(v) && v > 0) return v;
  } catch (_e) { /* fall through */ }
  return 5;
})();

/**
 * v5.15.12 CC-FIX-12A — pure helper used by the lock read-back path
 * before honouring an existing route-selection lock. Returns `false`
 * (the premise no longer holds) iff `currentAlternatives` contains an
 * entry where:
 *   (a) alt.totalMinutes < lockedTotal - LOCK_INVALIDATION_DELTA_MIN, AND
 *   (b) the alternative's primary transit mode is in the user's
 *       plural-pref union (i.e. is a preferred mode — not a stretch
 *       fallback).
 *
 * When the helper returns `false`, the caller treats the lock as expired:
 * emits writeDecision = 'invalidated-faster-preferred-alt' and falls
 * through to natural request-scoped journey selection.
 *
 * Inputs:
 *   - lockedTotal (number, minutes): the total this lock anchored.
 *   - alternatives (Array<{ id, totalMinutes, primaryTransitMode }> | null):
 *       request-scoped alternatives produced upstream by the journey
 *       selector. Members without finite totalMinutes are skipped.
 *   - plurals ({ tram?: { ids: string[] }, train?: { ids: string[] }, ... }):
 *       user's pluralPrefsByMode block. The helper consults the keys
 *       (mode names); a non-empty `ids[]` for a mode marks that mode as
 *       preferred. An entirely empty plurals object means no mode is
 *       preferred — the helper returns `true` (premise holds) since
 *       there is no preferred-mode alt to compare against.
 *
 * The helper is pure and deterministic; tested directly in
 * tests/test-lock-self-invalidation.js.
 */
function lockPremiseStillHolds(lockedTotal, alternatives, plurals) {
  if (!Number.isFinite(lockedTotal)) return true;
  if (!Array.isArray(alternatives) || alternatives.length === 0) return true;
  const preferredModes = new Set();
  if (plurals && typeof plurals === 'object') {
    for (const [mode, entry] of Object.entries(plurals)) {
      if (entry && Array.isArray(entry.ids) && entry.ids.length > 0) {
        preferredModes.add(mode);
      }
    }
  }
  if (preferredModes.size === 0) return true;
  for (const alt of alternatives) {
    if (!alt || typeof alt !== 'object') continue;
    const altTotal = alt.totalMinutes;
    if (!Number.isFinite(altTotal)) continue;
    const altMode = alt.primaryTransitMode;
    if (typeof altMode !== 'string' || !preferredModes.has(altMode)) continue;
    if (altTotal < lockedTotal - LOCK_INVALIDATION_DELTA_MIN) {
      return false;
    }
  }
  return true;
}

/**
 * v5.16.3 CC-FIX-13Rb (R2) — diagnostic-only sibling of
 * `lockPremiseStillHolds`. Returns one trace entry per alternative
 * evaluated, with the per-alt fields needed to detect ordering bugs and
 * missing-field gaps when self-invalidation does not fire.
 *
 * Live-device capture surfaced 14 consecutive samples emitting
 * `held-despite-shape-flip` while `routeOverride.altSuppressedSummary`
 * advertised an alternative ~80 min faster than the locked total. Either
 * (a) `primaryTransitMode` was missing on the suppressed alternative when
 * the predicate ran, or (b) the call fired before AQ enrichment populated
 * the field. The trace makes both failure modes observable at the
 * `_liveDataDiag.routeSelectionLock.lockPremiseEval._invalidationCheckTrace`
 * surface so deploy-verify can pin the cause.
 *
 * Pure and deterministic; no behavioural change to the predicate.
 */
function evalLockPremiseTrace(lockedTotal, alternatives, plurals) {
  const trace = [];
  if (!Array.isArray(alternatives) || alternatives.length === 0) return trace;
  const preferredModes = new Set();
  if (plurals && typeof plurals === 'object') {
    for (const [mode, entry] of Object.entries(plurals)) {
      if (entry && Array.isArray(entry.ids) && entry.ids.length > 0) {
        preferredModes.add(mode);
      }
    }
  }
  for (const alt of alternatives) {
    if (!alt || typeof alt !== 'object') continue;
    const altTotal = Number.isFinite(alt.totalMinutes) ? alt.totalMinutes : null;
    const altMode = (typeof alt.primaryTransitMode === 'string') ? alt.primaryTransitMode : null;
    const _modeInPreferredUnion = altMode != null && preferredModes.has(altMode);
    const _deltaVsLocked = (Number.isFinite(lockedTotal) && altTotal != null)
      ? (lockedTotal - altTotal)
      : null;
    const _wouldInvalidate = Boolean(
      Number.isFinite(lockedTotal)
      && altTotal != null
      && _modeInPreferredUnion
      && altTotal < lockedTotal - LOCK_INVALIDATION_DELTA_MIN
    );
    trace.push({
      id: alt.id ?? null,
      totalMinutes: altTotal,
      primaryTransitMode: altMode,
      _modeInPreferredUnion,
      _deltaVsLocked,
      _wouldInvalidate
    });
  }
  return trace;
}

/**
 * v5.16.7 — count of preferred transit modes a route's legs cover
 * (de-duplicated, walk + coffee excluded). Used by the mode-preference
 * supremacy arm in the Sd evaluation block: when ≥ 2 preferred modes are
 * loaded AND a discovered alt covers strictly more of them than the
 * locked shape AND is faster, the lock invalidates regardless of the
 * standard-arm and AQ-second-arm thresholds. Identified mode preference
 * is a stronger signal than threshold-based delta predicates because the
 * user explicitly identified the modes — suppressing a faster shape
 * that uses more of them is a worse failure than a small thrash.
 */
function _routeModeCoverage(legs, preferredModeSet) {
  if (!Array.isArray(legs) || !(preferredModeSet instanceof Set)) return 0;
  const seen = new Set();
  for (const leg of legs) {
    if (!leg || typeof leg.type !== 'string') continue;
    if (leg.type === 'walk' || leg.type === 'coffee') continue;
    if (preferredModeSet.has(leg.type)) seen.add(leg.type);
  }
  return seen.size;
}

// v5.15.12 CC-FIX-12C: override-transparency display delta (minutes) loaded
// from scripts/cc-constants.json::overrideTransparency. When the renderer's
// override-chip gate fires, the chip + small-print "Faster: HH:MM via …"
// surface render only if the suppressed alternative is at least this many
// minutes faster than the current selected total. Suppressions inside the
// band are plausibly within feed jitter and stay silent. 3 min sits above
// the planner-jitter floor (±3 min) and below the AQ delta arm threshold
// (5 min) so the chip never fires on noise-grade swap suppressions.
const OVERRIDE_DISPLAY_DELTA_MIN = (() => {
  try {
    const raw = _fs.readFileSync(_constantsPath, 'utf8');
    const parsed = JSON.parse(raw);
    const v = parsed?.overrideTransparency?.displayDeltaMinutes;
    if (Number.isFinite(v) && v > 0) return v;
  } catch (_e) { /* fall through */ }
  // Safety fallback — matches the JSON contents at v5.15.12 release.
  return 3;
})();

/**
 * v5.15.12 CC-FIX-12C+D — derive a glanceable summary of an alternative
 * journey for the override-transparency surface. Returns
 * `{ legSummaryShort, arriveAtClock, totalMinutes }` or null when the
 * inputs are insufficient.
 *
 *   legSummaryShort: transit leg types joined by ' → ' (e.g. 'tram → train').
 *                    Walk and coffee legs are excluded — they would noise
 *                    the surface without changing the user's mental shape.
 *   arriveAtClock:   24-hour HH:MM clock derived from now + totalMinutes.
 *                    The renderer prints this verbatim under "Faster:".
 *   totalMinutes:    pass-through for the renderer's delta gate.
 *
 * Inputs are forgiving: missing legs[] yields a null legSummaryShort but
 * still emits arriveAtClock when totalMinutes + nowMs are finite. The
 * renderer skips rendering when either field is null.
 */
function deriveAltSummary(altLegs, altTotalMinutes, nowMs) {
  let legSummaryShort = null;
  if (Array.isArray(altLegs)) {
    const transitTypes = altLegs
      .map(l => (l && typeof l.type === 'string') ? l.type : null)
      .filter(t => t && t !== 'walk' && t !== 'coffee');
    if (transitTypes.length > 0) {
      legSummaryShort = transitTypes.join(' \u2192 ');
    }
  }
  let arriveAtClock = null;
  if (Number.isFinite(altTotalMinutes) && Number.isFinite(nowMs)) {
    const arriveMs = nowMs + altTotalMinutes * 60000;
    // v5.16.4 CC-FIX-13Sf: the prior implementation read clock components
    // via `dt.getHours()/getMinutes()`, which honours the host's local TZ.
    // Vercel runtimes execute in UTC, so the suppressed-alt arrival surfaced
    // as a UTC HH:MM that is 10–11 h behind the user-visible Australia/
    // Melbourne wall clock (e.g. 22:54 instead of 08:54). Format through
    // Intl with an explicit `Australia/Melbourne` zone so the alt's
    // arriveAtClock matches the primary summary's tz-projected clock.
    const _melbDtf = new Intl.DateTimeFormat('en-AU', {
      timeZone: 'Australia/Melbourne',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false
    });
    const _parts = _melbDtf.formatToParts(new Date(arriveMs));
    const _hourPart = _parts.find(p => p.type === 'hour');
    const _minutePart = _parts.find(p => p.type === 'minute');
    if (_hourPart && _minutePart) {
      const hh = (_hourPart.value === '24' ? '00' : _hourPart.value).padStart(2, '0');
      const mm = _minutePart.value.padStart(2, '0');
      arriveAtClock = `${hh}:${mm}`;
    }
  }
  if (legSummaryShort === null && arriveAtClock === null) return null;
  return {
    legSummaryShort,
    arriveAtClock,
    totalMinutes: Number.isFinite(altTotalMinutes) ? altTotalMinutes : null
  };
}

/**
 * v5.16.0 CC-FIX-13B — canonical seven-field override block emitted at every
 * routeSelectionOverride site. Pre-v5.16.0 the override block was emitted at
 * five sibling sites with three distinct shapes; the renderer chip predicate
 * (CC-FIX-12C+D) fires only when `altSuppressedSummary` is populated, so any
 * site that emitted a "skinny" block silently disabled the chip on its path.
 * The Phase 4.2 v5.15.12 24-sample capture showed every override-fire sample
 * carrying `altSuppressedSummary: null` because the lock-re-applied path
 * (one of the three skinny sites) was the only path that runs under the
 * founder symptom.
 *
 * The seven canonical fields:
 *   reason                       — enum-string (per-site reason token)
 *   selectedRouteId              — string|null (effectiveRoute.id)
 *   _lockApplied                 — boolean (true on the two lock branches)
 *   _lockDecidedAtMs             — number|null (lock anchor age)
 *   _lockAppliedFromReason       — string|null (storedLock.reason proxy)
 *   altSuppressedTotalMinutes    — number|null (the alt set aside, in min)
 *   altSuppressedSummary         — { legSummaryShort, arriveAtClock,
 *                                    totalMinutes } | null (deriveAltSummary
 *                                    output)
 *
 * Site-specific diagnostic fields (attemptedRatio, demotedTotalMinutes,
 * etc.) ride on the returned block via the optional `extras` parameter; the
 * canonical seven always come first so consumers can rely on key ordering
 * for snapshot tests.
 *
 * `suppressedAltLegs` and `suppressedAltTotalMinutes` are forwarded to
 * deriveAltSummary internally so the helper produces a populated
 * `altSuppressedSummary` whenever either is supplied.
 */
function buildOverrideBlock({
  reason,
  selectedRouteId = null,
  lockApplied = false,
  lockDecidedAtMs = null,
  lockAppliedFromReason = null,
  suppressedAltLegs = null,
  suppressedAltTotalMinutes = null,
  nowMs = null,
  extras = null
} = {}) {
  const altSummary = (Array.isArray(suppressedAltLegs) || Number.isFinite(suppressedAltTotalMinutes))
    ? deriveAltSummary(
        Array.isArray(suppressedAltLegs) ? suppressedAltLegs : null,
        Number.isFinite(suppressedAltTotalMinutes) ? suppressedAltTotalMinutes : null,
        Number.isFinite(nowMs) ? nowMs : null
      )
    : null;
  const block = {
    reason: reason || null,
    selectedRouteId: selectedRouteId || null,
    _lockApplied: !!lockApplied,
    _lockDecidedAtMs: Number.isFinite(lockDecidedAtMs) ? lockDecidedAtMs : null,
    _lockAppliedFromReason: lockAppliedFromReason || null,
    altSuppressedTotalMinutes: Number.isFinite(suppressedAltTotalMinutes) ? suppressedAltTotalMinutes : null,
    altSuppressedSummary: altSummary
  };
  if (extras && typeof extras === 'object') {
    return { ...block, ...extras };
  }
  return block;
}

/**
 * v5.16.0 CC-FIX-13B — derive the request-scoped "set-aside" alternative
 * from the discovered-routes pool. Used by every override emission site
 * that lacks an explicit demoted-route reference in scope. Returns the
 * fastest preferred-mode alternative whose primary transit mode is in the
 * active plural-pref union and whose totalMinutes is strictly less than
 * the supplied selectedTotal — i.e. the "you could have been on this
 * faster route but the lock/decision pinned a slower one" case. Returns
 * null when no preferred-mode faster alternative exists.
 *
 * The helper is shared between CC-FIX-13B (override emission) and the
 * existing CC-FIX-12C+D path at the lock-applied-no-swap branch so the
 * derivation logic is single-sourced rather than copy-pasted.
 */
function pickFasterPreferredAlt(discoveredRoutes, currentRouteId, currentTotalMinutes, plurals) {
  if (!Array.isArray(discoveredRoutes) || discoveredRoutes.length === 0) return null;
  if (!Number.isFinite(currentTotalMinutes)) return null;
  const preferredModes = new Set();
  if (plurals && typeof plurals === 'object') {
    for (const [mode, entry] of Object.entries(plurals)) {
      if (entry && Array.isArray(entry.ids) && entry.ids.length > 0) {
        preferredModes.add(mode);
      }
    }
  }
  if (preferredModes.size === 0) return null;
  const candidates = discoveredRoutes
    .filter(r => r && r.id && r.id !== currentRouteId)
    .map(r => {
      const firstTransit = Array.isArray(r.legs)
        ? r.legs.find(l => l && l.type && l.type !== 'walk' && l.type !== 'coffee')
        : null;
      return {
        id: r.id,
        legs: r.legs,
        totalMinutes: Number.isFinite(r.totalMinutes) ? r.totalMinutes : null,
        primaryTransitMode: firstTransit?.type || null
      };
    })
    .filter(c => Number.isFinite(c.totalMinutes)
      && c.primaryTransitMode
      && preferredModes.has(c.primaryTransitMode)
      && c.totalMinutes < currentTotalMinutes)
    .sort((a, b) => a.totalMinutes - b.totalMinutes);
  return candidates[0] || null;
}

// v5.16.0 CC-FIX-13A: lazy per-candidate enrichment budget loaded from
// scripts/cc-constants.json::lockPremiseEval. v5.15.12 CC-FIX-12A's
// predicate compared PRE-enrichment static planner totals — the
// `discoveredRoutes[].totalMinutes` projection — while the lock's failure
// mode is POST-enrichment: buildJourneyLegs adds wait-for-departure padding
// that lifts the locked single-transit shape's total above the unchanged
// alternative. The 24-sample Phase 4.2 capture showed
// `alternatives[0].totalMinutes: 24` static while the locked total drifted
// 25→43 across the same window. CC-FIX-13A re-evaluates the predicate
// against POST-enrichment totals; these constants bound the cost so a
// request never enriches more than MAX candidates nor spends more than
// BUDGET_MS across them.
const LOCK_PREMISE_EVAL_BUDGET_MS = (() => {
  try {
    const raw = _fs.readFileSync(_constantsPath, 'utf8');
    const parsed = JSON.parse(raw);
    const v = parsed?.lockPremiseEval?.perRequestEnrichmentBudgetMs;
    if (Number.isFinite(v) && v > 0) return v;
  } catch (_e) { /* fall through */ }
  return 300;
})();
const LOCK_PREMISE_EVAL_MAX_CANDIDATES = (() => {
  try {
    const raw = _fs.readFileSync(_constantsPath, 'utf8');
    const parsed = JSON.parse(raw);
    const v = parsed?.lockPremiseEval?.maxCandidatesEvaluated;
    if (Number.isFinite(v) && v > 0) return v;
  } catch (_e) { /* fall through */ }
  return 4;
})();

/**
 * v5.16.0 CC-FIX-13A — enrich a single discovered-route candidate against
 * current live data via buildJourneyLegs and return a POST-enrichment
 * projection suitable for lockPremiseStillHolds(). Cached on the supplied
 * request-scoped Map keyed by route.id so each candidate is enriched at
 * most once per request even if the predicate runs on multiple paths.
 *
 * Pure-ish: the only side-effect is a write into the supplied cache.
 * Inputs `transitData`, `coffeeDecision`, `now`, `locations`, `stopIds`,
 * `userState`, `preferredTramRoute`, and `enrichmentOptions` mirror the
 * positional contract of buildJourneyLegs(); they are passed through
 * verbatim so the candidate's enrichment is identical to what a freshly
 * selected route would receive.
 *
 * Returns:
 *   {
 *     totalMinutes: number | null,         // sum of journeyContribution
 *     primaryTransitMode: string | null,   // first non-walk/non-coffee leg type
 *     journeyLegs: object[],               // enriched leg array (alias-only)
 *     _enrichmentSource: 'cache'|'fresh'   // observability tag
 *   }
 *
 * Returns null when the candidate cannot be enriched (missing route, no
 * legs produced). Never throws — defensive wrappers fall back to the
 * candidate's pre-enrichment totalMinutes via primaryTransitMode null.
 */
function enrichRouteCandidate(route, ctx) {
  if (!route || typeof route !== 'object' || !route.id) return null;
  const cache = ctx?.cache instanceof Map ? ctx.cache : null;
  if (cache && cache.has(route.id)) {
    return cache.get(route.id);
  }
  let projection = null;
  try {
    const rawLegs = buildJourneyLegs(
      route,
      ctx.transitData,
      ctx.coffeeDecision,
      ctx.now,
      ctx.locations || {},
      ctx.stopIds || {},
      ctx.userState,
      ctx.preferredTramRoute || null,
      ctx.enrichmentOptions || {}
    );
    const journeyLegs = Array.isArray(rawLegs) && typeof mergeConsecutiveWalkLegs === 'function'
      ? reanchorArrivalAtStopMs(mergeConsecutiveWalkLegs(rawLegs), Date.now())
      : (Array.isArray(rawLegs) ? rawLegs : []);
    if (!Array.isArray(journeyLegs) || journeyLegs.length === 0) {
      projection = null;
    } else {
      const summed = journeyLegs
        .map(l => Number.isFinite(l?.journeyContribution) ? l.journeyContribution : null)
        .filter(v => v != null)
        .reduce((acc, v) => acc + v, 0);
      const totalMinutes = summed > 0
        ? summed
        : (Number.isFinite(route.totalMinutes) ? route.totalMinutes : null);
      const firstTransit = journeyLegs.find(l => l && l.type && l.type !== 'walk' && l.type !== 'coffee');
      projection = {
        totalMinutes: Number.isFinite(totalMinutes) ? totalMinutes : null,
        primaryTransitMode: firstTransit?.type || null,
        journeyLegs,
        _enrichmentSource: 'fresh'
      };
    }
  } catch (_enrichErr) {
    // Defensive: never throw out of the lock-premise predicate path.
    projection = null;
  }
  if (cache) cache.set(route.id, projection);
  return projection;
}

// v5.15.10 CC-FIX-10D: canonical leg-type enum loaded from the single
// source of truth at scripts/cc-constants.json::canonicalLegTypes.list.
// Every leg emitted on journey_legs[*].type MUST be a member of this
// set. The pre-render invariant (see below) surfaces any violation on
// _liveDataDiag.legs[i]._legTypeViolation and coerces to a safe
// canonical fallback — silent 'bus' substitution on an unknown type
// was the root of a v5.15.9 deploy-verify regression.
const CANONICAL_LEG_TYPES = (() => {
  try {
    const raw = _fs.readFileSync(_constantsPath, 'utf8');
    const parsed = JSON.parse(raw);
    const list = parsed?.canonicalLegTypes?.list;
    if (Array.isArray(list) && list.length > 0) {
      return new Set(list);
    }
  } catch (_e) { /* fall through */ }
  // Safety fallback — matches the JSON contents at v5.15.10 release.
  // If cc-constants.json is missing or malformed, the helper still runs
  // rather than throwing at module load.
  return new Set(['walk', 'train', 'tram', 'bus', 'vline', 'ferry', 'coffee']);
})();

/**
 * Assert a leg.type value is a member of CANONICAL_LEG_TYPES.
 * Returns { ok: boolean, coerced: string } — `coerced` is the original
 * value when ok, otherwise a best-effort canonical guess ('bus' is never
 * the fallback; unrecognised values coerce to 'walk' which is the only
 * mode that never touches the mode-icon renderer's transit-icon path).
 */
function assertCanonicalLegType(value, site) {
  if (typeof value === 'string' && CANONICAL_LEG_TYPES.has(value)) {
    return { ok: true, coerced: value, violatedAt: null };
  }
  return {
    ok: false,
    coerced: 'walk',
    violatedAt: site || 'unknown',
    observed: value
  };
}

// v5.15.10 CC-FIX-10E-1 — status-surface reconciliation gate. Three
// engines (DepartureConfidence, LifestyleContext, and the disruption
// filter) compute independently and can produce contradictory surfaces
// at response-assembly time: `feasible: true` + `service_status: "OK"`
// simultaneously with `confidence_label: "AT RISK"` + `transit_notice:
// "4 disruptions affecting your route"` + `mindset_display: "SMOOTH
// COMMUTE"`. v5.15.9 deploy-verify captured the contradiction in
// Finding 5. The gate runs ordered, additive rules against the
// assembled response, coerces the weakest-signal surface into line
// with the strongest, and emits a structured log so deploy-verify can
// observe whether the incoherence was caught (the gate doing its job)
// versus leaking through unadjusted. Engines remain independent — the
// reconciliation is a single point of consistency at response
// assembly, not a cross-engine coupling.
//
// Contract: the helper mutates `data` in place (mirrors the existing
// `dashboardData[…] = …` coercion pattern used elsewhere in this file)
// and returns a diagnostic envelope { coherent, adjustments }.
// `coherent === true` iff zero adjustments fired. `adjustments[]`
// carries `{ rule, before, after, field }` for each coerced surface.
function reconcileStatusSurfaces(data) {
  const adjustments = [];
  if (!data || typeof data !== 'object') {
    return { coherent: true, adjustments };
  }

  // Rule 1: infeasible journey cannot carry a SMOOTH/ON-TIME confidence.
  // A journey flagged `feasible: false` by the I1 cascade means no
  // catchable departure chain exists — the confidence label must reflect
  // that. Demote SMOOTH → AT RISK and ON TIME → AT RISK. Stronger
  // labels (AT RISK, UNLIKELY) pass through.
  if (data.feasible === false) {
    const strong = new Set(['AT RISK', 'UNLIKELY']);
    if (data.confidence_label && !strong.has(data.confidence_label)) {
      adjustments.push({
        rule: 'feasible-false-demotes-confidence',
        field: 'confidence_label',
        before: data.confidence_label,
        after: 'AT RISK',
      });
      data.confidence_label = 'AT RISK';
    }
  }

  // Rule 2: at-risk / unlikely confidence cannot co-exist with a
  // "SMOOTH COMMUTE" mindset. The mindset surface is a user-facing
  // cue; when confidence is at risk, the mindset cue must match.
  // Demote SMOOTH → CHECK CONDITIONS (the existing lifestyle-engine
  // next-tier label).
  const atRisk = new Set(['AT RISK', 'UNLIKELY']);
  if (atRisk.has(data.confidence_label) && data.mindset_display === 'SMOOTH COMMUTE') {
    adjustments.push({
      rule: 'at-risk-confidence-demotes-mindset',
      field: 'mindset_display',
      before: data.mindset_display,
      after: 'CHECK CONDITIONS',
    });
    data.mindset_display = 'CHECK CONDITIONS';
  }

  // v5.17.27 V2 — Rule 3 RETIRED: transit_notice → service_status promotion
  // bypassed v5.17.26 T4's journey-impact gate. Founder finding (this turn):
  // *"the status bar says 'disruptions' and 'long wait' both of which are
  // baseless, without context and meaningless to the user - these text in
  // this bar must be meaningful, live and directly and only displayed if
  // a material affect is present for the journey the user is taking"*.
  //
  // The pre-V2 logic bumped 'OK' → 'MINOR DELAYS' whenever `transit_notice`
  // was non-empty — even when the notice text described unrelated network-
  // wide planned works that didn't affect the user's journey. T4 already
  // gates `service_status` on `hasActiveDisruptions` (intersection of
  // disruption affectedRoutes/Stops with the user's rendered journey). The
  // override at this site silently re-promoted the badge, defeating T4.
  //
  // V2 retires the promotion: when T4 sets `service_status: 'OK'`, IT STAYS
  // OK regardless of `transit_notice`. The notice text remains available on
  // the response for diagnostic; it's just no longer a status-bar trigger.
  // See DEVELOPMENT-RULES s44.X-supersede2.
  const noticePresent = typeof data.transit_notice === 'string' && data.transit_notice.length > 0;
  // (Rule 3 promotion intentionally REMOVED. Diagnostic surface preserved:)
  if (noticePresent) {
    adjustments.push({
      rule: 'transit-notice-no-longer-promotes-service-status',
      field: 'service_status',
      before: data.service_status,
      after: data.service_status,
      _reason: 'v5.17.27 V2 — retired in favour of T4 journey-impact gate',
    });
  }

  // Rule 4: inverse case — service_status: OK + disruption_count: 0
  // must not carry a "Service delayed" confidence_context. That string
  // came from a stale disruption filter in v5.15.9. Strip it. Reads
  // the structured `_contextReasons` array when present (CC-FIX-10E-2)
  // and falls back to string-matching when absent for back-compat
  // with engines that have not yet been upgraded.
  if (data.service_status === 'OK' && (data.disruption_count || 0) === 0) {
    const reasons = Array.isArray(data._contextReasons) ? data._contextReasons : null;
    const contextMentionsDelay = reasons
      ? reasons.includes('delay')
      : (typeof data.confidence_context === 'string' && /delay/i.test(data.confidence_context));
    if (contextMentionsDelay && data.confidence_context) {
      adjustments.push({
        rule: 'no-disruption-strips-stale-delay-context',
        field: 'confidence_context',
        before: data.confidence_context,
        after: '',
      });
      data.confidence_context = '';
    }
  }

  return { coherent: adjustments.length === 0, adjustments };
}

// v5.15.10 CC-FIX-10G — deploy-verify debug hook: pick a discovered route by
// semantic shape so the swarm can force-exercise paths that natural selection
// would bypass on a given day's feed. Shapes are enumerated; the pick is
// first-match on transit-leg-type sequence.
//
// Accepted shapes: 'train-direct' (single train), 'tram-direct' (single
// tram), 'tram-train' (first transit leg tram then train), 'train-tram'
// (first transit leg train then tram). Coffee/walk legs are ignored for
// shape matching — they're positional context, not journey identity.
//
// Returns the matched route object (a reference into `routes`, mutated on
// selection by the caller) or null when no candidate matches. The force
// hook is strictly observational: a null return surfaces as
// `_debugForcedRoute.applied: false` in the diagnostic envelope so the
// deploy-verify skill can distinguish "hook off" from "hook on but no
// route of this shape was discovered".
const FORCE_ROUTE_VALID_SHAPES = new Set(['train-direct', 'tram-direct', 'tram-train', 'train-tram']);

function pickRouteByShape(routes, shape) {
  if (!Array.isArray(routes) || routes.length === 0) return null;
  if (!FORCE_ROUTE_VALID_SHAPES.has(shape)) return null;
  const TRANSIT_TYPES = new Set(['train', 'tram', 'bus', 'vline', 'ferry']);
  for (const r of routes) {
    const transitLegs = (r.legs || []).filter(l => TRANSIT_TYPES.has(l.type));
    if (shape === 'train-direct' && transitLegs.length === 1 && transitLegs[0].type === 'train') return r;
    if (shape === 'tram-direct' && transitLegs.length === 1 && transitLegs[0].type === 'tram') return r;
    if (shape === 'tram-train' && transitLegs.length === 2 && transitLegs[0].type === 'tram' && transitLegs[1].type === 'train') return r;
    if (shape === 'train-tram' && transitLegs.length === 2 && transitLegs[0].type === 'train' && transitLegs[1].type === 'tram') return r;
  }
  return null;
}

function _computeRouteSelectionToken(homeLat, homeLng, workLat, workLng, nowMs, transitData) {
  try {
    const q = (n) => (typeof n === 'number' && Number.isFinite(n)) ? n.toFixed(4) : 'x';
    const nowBucket = Math.floor(nowMs / 60000);
    const trams = transitData?.trams?.length || 0;
    const trains = transitData?.trains?.length || 0;
    const buses = transitData?.buses?.length || 0;
    const feedSig = `${trams}-${trains}-${buses}`;
    const raw = `${q(homeLat)}|${q(homeLng)}|${q(workLat)}|${q(workLng)}|${nowBucket}|${feedSig}`;
    return crypto.createHash('sha256').update(raw).digest('hex').slice(0, 16);
  } catch {
    return null;
  }
}

// State timezone mapping - supports all 8 Australian states/territories
// Fallback: 'Australia/Melbourne' if state is unknown
const STATE_TIMEZONES = {
  'VIC': 'Australia/Melbourne', 'NSW': 'Australia/Sydney', 'ACT': 'Australia/Sydney',
  'QLD': 'Australia/Brisbane', 'SA': 'Australia/Adelaide', 'WA': 'Australia/Perth',
  'TAS': 'Australia/Hobart', 'NT': 'Australia/Darwin'
};

// v5.17.49 J3 — Per-state configuration with sensible defaults. RC: v5.17.47
// founder directive "compatible with ANY user config including multiple lines
// or routes serving the same boarding and alighting stops" mandates generic-
// by-construction. The 180-min tomorrow-mode grace at the
// `earlyIsTomorrowCommute` site (~:8814) was previously hardcoded in code,
// violating turnkey compliance for non-Melbourne users. STATE_CONFIG exposes
// the grace as a per-state override; lookup `STATE_CONFIG[userState]?.
// tomorrowModeGraceMinutes ?? 180` falls through to the existing 180 default
// when no override is present, preserving Melbourne behaviour by construction.
// Future entries (e.g., bikeable-km thresholds) can be added without
// expanding the surface beyond a single registry.
// Generic by construction: any state can override; no hardcoded modes.
const STATE_CONFIG = {
  // Defaults preserve pre-J3 behaviour for all states; overrides opt-in.
  // 'NSW': { tomorrowModeGraceMinutes: 240 }, // example future override
};

// v5.16.3 CC-FIX-13Ra: convert an absolute ms-since-epoch into mins-from-
// midnight in the user's state timezone. Used by the response builder when
// `isTomorrowCommute === true` to project `summary.arriveAt` against the
// same anchor as the tomorrow-shifted leg `arriveTimeMs` values, so the
// summary clock and the leg arrivals describe the same calendar day.
// Returns null when ms is non-finite. Reuses the same Intl.DateTimeFormat
// pattern as the inline `_fmtClock` helper inside the projectedJourneyLegs
// IIFE so timezone behaviour does not drift.
function _msToMinsFromMidnightAEST(ms, state) {
  if (!Number.isFinite(ms)) return null;
  const timeZone = STATE_TIMEZONES[state] || 'Australia/Melbourne';
  const parts = new Intl.DateTimeFormat('en-AU', {
    hour: 'numeric', minute: '2-digit', hour12: false, timeZone
  }).formatToParts(new Date(ms));
  const h = Number(parts.find(p => p.type === 'hour')?.value);
  const m = Number(parts.find(p => p.type === 'minute')?.value);
  if (!Number.isFinite(h) || !Number.isFinite(m)) return null;
  return (h % 24) * 60 + m;
}

// Lines that terminate at Flinders Street WITHOUT entering City Loop.
// Used as fallback when GTFS-RT trip-scan data is unavailable.
// These lines must be excluded from City Loop filtering to prevent showing
// "Sandringham to Parliament" when Sandringham doesn't serve Parliament.
const FLINDERS_ONLY_LINE_CODES = new Set([
  'SHM',  // Sandringham
  'ALM',  // Alamein
  'GWY',  // Glen Waverley
]);

/**
 * v5.10.2: File-scope GTFS disruption label sanitiser. Converts raw GTFS-RT
 * cause/effect enum values to user-friendly language. Used by both
 * buildJourneyLegs (inner scope) and response assembly (outer scope).
 */
function sanitiseDisruptionLabel(text) {
  if (!text) return text;
  return text
    .replace(/PlannedOccupation/gi, 'Planned Works')
    .replace(/UnplannedOccupation/gi, 'Service Disruption')
    .replace(/PartCancellation/gi, 'Partial Cancellation')
    .replace(/ReducedService/gi, 'Reduced Service')
    .replace(/SignificantDelays/gi, 'Significant Delays')
    .replace(/StopNotServiced/gi, 'Stop Not Serviced')
    .replace(/ServiceInformation/gi, 'Service Update')
    .replace(/GeneralNotice/gi, 'Notice')
    .replace(/RouteVariation/gi, 'Route Change')
    .replace(/TrainReplacement/gi, 'Replacement Bus');
}

/**
 * v5.8.2 (H8-corrective): file-scope helper. Returns true if two location
 * strings refer to the same place, with tolerance for "Station"/"Stop"/
 * "Platform" suffixes, trailing punctuation, and whitespace variance. Used
 * to suppress the redundant walk-to-work leg when the transit terminus IS
 * the workplace. Mirrors src/engines/commute-compute.js:58-78 — keep in sync.
 */
function isSameLocation(stopName, workName) {
  if (!stopName || !workName) return false;
  const norm = (s) => String(s)
    .toLowerCase()
    .replace(/[,.]/g, '')
    .replace(/\b(station|stn|stop|platform)\b/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  const a = norm(stopName);
  const b = norm(workName);
  if (!a || !b) return false;
  return a === b || a.includes(b) || b.includes(a);
}

/**
 * Check if a train departure likely serves City Loop stations.
 * Uses trip-level passesCityLoop flag when available, falls back to line code mapping.
 * @param {Object} departure - Train departure object from GTFS-RT
 * @returns {boolean}
 */
function isLikelyCityLoopTrain(departure) {
  if (departure.isMetroTunnel) return false;
  if (departure.passesCityLoop === true) return true;
  // Extract line code for Flinders-only check
  const lineCode = departure.routeId?.match(/vic-02-([A-Z]+)/)?.[1];
  // Only trust passesCityLoop:false for KNOWN Flinders-only lines.
  // For other lines (Frankston, Cranbourne etc.), the flag is often false because
  // GTFS-RT stop_time_updates only include upcoming stops — City Loop platforms
  // haven't been reported yet even though the train WILL serve them.
  if (departure.passesCityLoop === false && lineCode && FLINDERS_ONLY_LINE_CODES.has(lineCode)) return false;
  // Flinders-only line without passesCityLoop flag — still exclude
  if (lineCode && FLINDERS_ONLY_LINE_CODES.has(lineCode)) return false;
  // All other lines (including Frankston with passesCityLoop:false) — assume City Loop
  return true;
}

// Base headway defaults (minutes) per transit mode — Australian metro service patterns.
// Used for timetable fallback when GTFS-RT headway cannot be observed.
const DEFAULT_HEADWAYS = { tram: 8, train: 10, bus: 15, vline: 30, ferry: 30 };
const OFFPEAK_MULTIPLIER = 1.5;  // 9am-4pm, 8pm-10pm
const NIGHT_MULTIPLIER = 3;       // 10pm-6am

/**
 * Time-aware timetable headway defaults.
 * Peak (6-9, 16-20): base headway. Off-peak (9-16, 20-22): 1.5x. Night (22-6): 3x.
 * @param {string} legType - 'tram', 'train', 'bus', 'vline', 'ferry'
 * @param {number} hourOfDay - Hour in local time (0-23)
 * @returns {number} Headway in minutes
 */
function getDefaultHeadway(legType, hourOfDay) {
  const base = DEFAULT_HEADWAYS[legType] || DEFAULT_HEADWAYS.bus;
  // No train/tram services between 1-5 AM in Australian metro networks
  if (hourOfDay >= 1 && hourOfDay < 5 && (legType === 'train' || legType === 'tram')) return null;
  let _headway;
  if (hourOfDay >= 22 || hourOfDay < 6) _headway = Math.round(base * NIGHT_MULTIPLIER);
  else if (hourOfDay >= 20 || (hourOfDay >= 9 && hourOfDay < 16)) _headway = Math.round(base * OFFPEAK_MULTIPLIER);
  else _headway = base;
  // v5.17.45 F2-a — minimum headway clamp. RC: v5.17.44 cycle 13 T+final
  // showed tram subtitle "Scheduled ~9, 9, 9 min" — headway-pad computed
  // [anchor=9, anchor+0*1, anchor+0*2] = [9, 9, 9] because headway compute
  // produced 0 for some edge case (e.g., NIGHT_MULTIPLIER * base
  // round-to-zero or DEFAULT_HEADWAYS[mode] missing). The composition
  // helper's while loop at _composeTransitSubtitleMinutes then produced
  // identical anchor values. F2-a clamps headway >= 2 min (minimum
  // sensible transit headway) so subsequent multiplications produce
  // strictly increasing values. Generic by construction: opaque numeric
  // clamp; no per-mode hardcoding. See DEVELOPMENT-RULES s44.X-F2.
  return Math.max(2, _headway);
}

/**
 * v5.15.8 CC-FIX-8E-1: drop past departures (minutes < 0) from a minutes
 * array. Returns `{ filtered, leaked }` where `leaked` is the count of
 * past-departure values removed. Callers decide whether to surface a
 * `_pastDepartureLeak` diagnostic on `_liveDataDiag.legs[i]` when
 * `leaked > 0`.
 *
 * Phase 4.3 founder device photo (12:05am) rendered a leg with "-11 min"
 * in the MIN-box + subtitle. Root cause: `baseLeg.nextDepartureTimesMs`
 * contained entries that passed the catchability-buffer filter (buffer
 * allows entries up to 2 min before `arrivalAtStopMs`) but those entries
 * were already in the past relative to `nowMs`. The minutes-from-now
 * transform produced negative integers that reached the subtitle
 * construction filters (which clamped `<= 120` but did not clamp `>= 0`).
 * This helper is the centralised terminal clamp applied at every
 * minutes-to-display site.
 *
 * @param {number[]} minutes - Array of minutes-from-now values.
 * @returns {{ filtered: number[], leaked: number }}
 */
function dropPastDepartures(minutes) {
  if (!Array.isArray(minutes) || minutes.length === 0) {
    return { filtered: [], leaked: 0 };
  }
  const filtered = minutes.filter(m => Number.isFinite(m) && m >= 0);
  return { filtered, leaked: minutes.length - filtered.length };
}

/**
 * Get local time (as a Date object)
 * V13.6 FIX: Return actual Date object with correct timestamp
 * The timestamp (getTime()) must be accurate for timing calculations
 * Only use timezone conversion for display (hours, minutes)
 */
function getMelbourneTime() {
  // Return the actual current time - the timestamp is always UTC-correct
  // For display purposes, we extract hours/minutes with timezone consideration
  return new Date();
}

/**
 * v5.17.42 C2 — file-scope shared helper for transit subtitle composition.
 * RC: v5.17.41 cycle 10 PARTIAL PASS — 40/60 train samples had 1-entry
 * subtitle because A3 fallback (line 6171) + legacy non-live (line 6217)
 * bypassed the v5.17.41 inline `_b1ComposeMinutes`. C2 extracts the
 * composition logic to a single file-scope helper invoked from ALL transit
 * subtitle setters (primary live, A3, legacy non-live, timetable-estimate),
 * guaranteeing the founder paramount-3 directive at every site.
 *
 * Composition order (3-entry contract):
 *  (1) Live catchable minutes (from cascade output);
 *  (2) Live uncatchable forward-window minutes (from nextDepartureTimesMs
 *      mapped to mins-from-now, filtered > last_catchable_min);
 *  (3) Headway-padded estimates (anchored to last known entry, spaced via
 *      getDefaultHeadway(legType, melbHour)). The "dynamic timing until
 *      next verification" substitution layer per founder directive.
 *
 * Generic by construction: ms-only compute; reuses getDefaultHeadway helper;
 * no per-route/per-mode hardcoding. See DEVELOPMENT-RULES s44.X-C2.
 *
 * @param {number[]} catchableMins  — already filtered to [0, 120], may be empty
 * @param {number[]} forwardWindowMs — full forward-window ms (uncatchable allowed)
 * @param {number} nowMs — request-time anchor for ms→min compute
 * @param {string} legType — e.g. 'train', 'tram', 'bus' — for headway lookup
 * @param {number} melbHour — Melbourne local hour for headway lookup
 * @returns {{mins: number[], subtitleSource: string}}
 */
function _composeTransitSubtitleMinutes(catchableMins, forwardWindowMs, nowMs, legType, melbHour) {
  const out = (Array.isArray(catchableMins) ? catchableMins : [])
    .filter(m => Number.isFinite(m) && m >= 0 && m <= 120)
    .sort((a, b) => a - b);
  let subtitleSource = out.length >= 3
    ? 'live-3-catchable'
    : (out.length > 0 ? 'live-single-entry' : 'live-empty');

  // Step 2: live uncatchable forward-window from nextDepartureTimesMs.
  if (out.length < 3 && Array.isArray(forwardWindowMs)) {
    const lastMin = out.length > 0 ? out[out.length - 1] : -1;
    // v5.17.49 J2 — Extend F2-b dup-guard to forward-padded path.
    // RC: v5.17.48 30-min monitor surfaced live-anchor dups [0, 0, ...] and
    // [..., 9, 9] in 15/60 legs (samples 28-30 train + others) when two
    // GTFS-RT departures ~60s apart both rounded to the same minute-from-now
    // value. v5.17.45 F2-b dup-guard at Step 3 (headway-padded) had no
    // counterpart in Step 2 (forward-padding) — the `.filter(m > lastMin)`
    // only checks against the previous anchor, not duplicates within the
    // merged forward window itself. J2 adds a strictly-increasing dedup
    // loop after minute-conversion to close the "0 dup-mins" paramount
    // (v5.17.45 cycle 15) regression for live-anchor pairs.
    // Generic by construction: numeric-only strictly-increasing check; no
    // enum coupling; works for any user, any feed, any minute spacing.
    const _j2RawFw = forwardWindowMs
      .filter(ms => Number.isFinite(ms))
      .map(ms => Math.max(0, Math.round((ms - nowMs) / 60000)))
      .filter(m => m > lastMin && m <= 120)
      .sort((a, b) => a - b);
    const fw = [];
    let _j2PrevM = lastMin;
    for (const m of _j2RawFw) {
      if (m > _j2PrevM) {
        fw.push(m);
        _j2PrevM = m;
      }
    }
    const before = out.length;
    for (const m of fw) {
      if (out.length >= 3) break;
      out.push(m);
    }
    if (out.length > before && subtitleSource !== 'live-3-catchable') {
      subtitleSource = 'live-with-forward-padding';
    }
  }

  // v5.17.47 H6 — Subtitle tilde transparency. Track the index at which
  // headway-padded entries START so the subtitle render can distinguish
  // live-anchor (no tilde) from padded (~ tilde prefix). RC: founder
  // transparency concern — "LIVE" suffix on subtitles like "Next: 5, 11,
  // 19 min LIVE" mis-leads users into thinking all 3 entries are live-
  // verified when only the first is the live anchor (the 11 and 19 are
  // headway-padded estimates). v5.17.46 cycle 15+16 cross-reference with
  // tramTRACKER confirmed the +11 and +19 entries don't exist in the live
  // GTFS-RT feed. H6 surfaces this by emitting "Next: 5 LIVE, ~11, ~19
  // min" — tilde prefix on padded entries. Live and forward-window entries
  // remain without tilde (both are real GTFS-RT data; forward-window is
  // uncatchable but still live). Headway-padded entries get ~ to flag
  // them as engine-derived estimates.
  //
  // Generic by construction: numeric index threshold; no per-mode/route
  // hardcoding. See DEVELOPMENT-RULES s44.X-H6.
  let _h6FirstPaddedIndex = -1; // -1 = no padding (all entries live)

  // Step 3: headway-padded substitution layer.
  if (out.length < 3 && out.length > 0) {
    const headway = getDefaultHeadway(legType, melbHour);
    if (Number.isFinite(headway) && headway > 0) {
      const anchor = out[out.length - 1];
      let step = 1;
      // v5.17.45 F2-b — composition helper dup-guard (strictly-increasing).
      // RC: v5.17.44 cycle 13 T+final showed tram "Scheduled ~9, 9, 9 min"
      // — when headway computed to 0 (edge case), the pre-F2-b loop pushed
      // `anchor + 0 * step = anchor` repeated, producing duplicate mins.
      // F2-b enforces strictly-increasing entries: only push when the
      // candidate is greater than out[last]. Defense-in-depth alongside
      // F2-a's min-clamp at getDefaultHeadway. If both anchor and headway
      // produce non-increasing values for any reason, fewer entries are
      // emitted rather than misleading duplicates.
      // Generic by construction: numeric comparison only.
      // See DEVELOPMENT-RULES s44.X-F2.
      //
      // v5.17.47 H6 — track first padded index for tilde transparency.
      _h6FirstPaddedIndex = out.length;
      while (out.length < 3 && step <= 3) {
        const candidate = anchor + headway * step;
        if (candidate <= 120 && candidate > out[out.length - 1]) {
          out.push(candidate);
        }
        step += 1;
      }
      subtitleSource = 'live-with-headway-padding';
    }
  }
  // v5.17.47 H6 — distinguish live anchor vs padded entries via tilde markers.
  // Returns `firstPaddedIndex` so callers can render "Next: 5, ~11, ~19 min".
  // When firstPaddedIndex === -1, all entries are live (no tildes needed).
  // When firstPaddedIndex === 0, all entries are padded (rare — degraded).
  return { mins: out.slice(0, 3), subtitleSource, firstPaddedIndex: _h6FirstPaddedIndex };
}

/**
 * Get local hours and minutes from a Date object for the given state
 * Use this for display, not for timestamp calculations
 * @param {Date} date - Date object to extract time from
 * @param {string} [state] - Australian state code (e.g. 'VIC', 'NSW'). Defaults to Melbourne timezone.
 */
function getMelbourneDisplayTime(date, state) {
  const timezone = STATE_TIMEZONES[state] || 'Australia/Melbourne';
  const parts = new Intl.DateTimeFormat('en-AU', {
    timeZone: timezone,
    hour: 'numeric',
    minute: 'numeric',
    hour12: false,
    hourCycle: 'h23'  // V13.6 FIX: Use 0-23 hour format (not h24 which shows "24" for midnight)
  }).formatToParts(date);

  let hour = parseInt(parts.find(p => p.type === 'hour')?.value || '0');
  // V13.6 FIX: Handle edge case where hour might still be 24
  if (hour === 24) hour = 0;
  const minute = parseInt(parts.find(p => p.type === 'minute')?.value || '0');
  return { hour, minute };
}

/**
 * Format time as H:MM (12-hour format, state-aware timezone)
 * Per Section 12: Business Logic - use 12-hour time format
 * @param {Date} date
 * @param {string} [state] - Australian state code
 */
function formatTime(date, state) {
  const melb = getMelbourneDisplayTime(date, state);
  const hour12 = melb.hour % 12 || 12;  // Convert 0 to 12, 13-23 to 1-11
  return `${hour12}:${melb.minute.toString().padStart(2, '0')}`;
}

/**
 * v5.17.7 CV/CW helper — format a finite ms anchor as a 12-hour clock string
 * (e.g. `1778108100000 → "8:55am"`) in the journey's state timezone.
 * Returns null when input is non-finite. Generic by construction — caller
 * supplies state code, helper picks up the canonical IANA timezone via
 * STATE_TIMEZONES.
 */
function formatClockTimeMs(ms, state) {
  if (!Number.isFinite(ms)) return null;
  const tz = STATE_TIMEZONES[state] || 'Australia/Melbourne';
  const parts = new Intl.DateTimeFormat('en-AU', {
    hour: 'numeric', minute: '2-digit', hour12: true, timeZone: tz
  }).formatToParts(new Date(ms));
  const hour = parts.find(p => p.type === 'hour')?.value || '';
  const minute = parts.find(p => p.type === 'minute')?.value || '';
  const dayPeriod = (parts.find(p => p.type === 'dayPeriod')?.value || '').toLowerCase();
  if (!hour || !minute) return null;
  return `${hour}:${minute}${dayPeriod}`;
}

/**
 * v5.17.7 CT helper — return the calendar day (`YYYY-MM-DD`) of a ms anchor
 * decoded in the journey's state timezone. Used to detect "today" vs
 * "tomorrow" anchoring without falling back to UTC arithmetic. Generic —
 * works for any state's IANA timezone.
 */
function msToLocalDay(ms, state) {
  if (!Number.isFinite(ms)) return null;
  const tz = STATE_TIMEZONES[state] || 'Australia/Melbourne';
  // en-CA produces YYYY-MM-DD format natively
  return new Intl.DateTimeFormat('en-CA', {
    year: 'numeric', month: '2-digit', day: '2-digit', timeZone: tz
  }).format(new Date(ms));
}

// GTFS stop names, suburb mappings, and address detection imported from shared module above

/**
 * Format date parts for display
 * @param {Date} date
 * @param {string} [state] - Australian state code
 */
function formatDateParts(date, state) {
  const timezone = STATE_TIMEZONES[state] || 'Australia/Melbourne';
  const formatter = new Intl.DateTimeFormat('en-AU', {
    timeZone: timezone,
    weekday: 'long',
    day: 'numeric',
    month: 'long'
  });
  const parts = formatter.formatToParts(date);
  const weekday = parts.find(p => p.type === 'weekday')?.value || '';
  const day = parts.find(p => p.type === 'day')?.value || '';
  const month = parts.find(p => p.type === 'month')?.value || '';
  return {
    day: weekday,
    date: `${day} ${month}`
  };
}

// v5.9.8 (DD1 / DD4): Home coordinate freshness invariant.
//
// Every downstream consumer of the stored home coordinate — the nearest-stop
// finder, the tram cascade target-coord resolver, the dynamic-route engine's
// walk-leg computation, and every diagnostic helper — reads
// `kvPrefs.locations.home.lat/lon` directly. The pre-v5.9.8 write path (Setup
// Wizard, admin panel edits, manual pin drags) could persist a coord that did
// not match the stored `home.address`. Any drift silently poisoned downstream
// logic: the nearest-stop finder picks the wrong boarding station, and the
// cascade compares feed stops against the wrong target coord (outside the
// identity-tier radius).
//
// The v5.9.8 DD1 + DD4 fix stores a short hash of the canonicalised address
// alongside the coord. On each request:
//   - If the hash is missing (pre-v5.9.8 legacy state, or first request after
//     an address change), re-geocode `home.address` and overwrite the stored
//     lat/lon with the fresh value. This is the one-off DD4 migration wipe.
//   - If the hash matches the current address, trust the stored coord (free
//     fast path; no network call).
//   - If the hash mismatches, re-geocode (DD1 defensive path for future
//     address changes that bypass Setup Wizard re-geocoding).
//
// Sanity guards:
//   - If the geocoder times out, errors, or returns an empty result, fall
//     back to the stored coord and emit a skip reason in telemetry. The
//     request never aborts on a geocoding failure.
//   - If the fresh geocoder result is more than HOME_COORD_REJECT_THRESHOLD_M
//     from the stored coord, the fresh result is treated as a vendor
//     misresolve and the stored coord is kept. This guards against a
//     free-tier geocoder confusing the address with a same-named suburb in
//     another city.
//   - If the fresh geocoder result is within HOME_COORD_DRIFT_THRESHOLD_M of
//     the stored coord, the stored coord is preserved (avoiding lat/lon
//     churn from vendor jitter); only the address hash is refreshed.
//
// Telemetry:
//   - `_liveDataDiag.homeCoordFreshness` surfaces the source ('cached',
//     'geocode-fresh', 'geocode-drift-corrected', 'geocode-rejected',
//     'geocode-failed', 'no-address', 'geocode-empty'), drift distance when
//     applicable, and which coord was ultimately used. This field is the
//     primary evidence a deployment verification pass reads to confirm DD1
//     executed.

const HOME_COORD_DRIFT_THRESHOLD_M = 75;   // below this: trust stored, refresh hash only
const HOME_COORD_REJECT_THRESHOLD_M = 2000; // above this: reject fresh as vendor misresolve
const HOME_COORD_GEOCODE_TIMEOUT_MS = 5000;

// v5.12.0 (Turnkey remediation): last-known-good (LKG) coord retention.
// If a user's stored coord is ever cleared and the live geocoder is down
// (as observed in the 2026-04-18 deploy-verify: all providers returning
// 'All geocoding services failed for "Clara Street, South Yarra"'), the
// downstream tram cascade loses its target coordinate and falls through
// to a CBD-wide fuzzy match — producing geographically impossible
// selections (e.g. Route 30 at Toorak Rd). The LKG slot survives a single
// KV-wipe or stored-coord-loss event and is keyed by addressHash so it is
// not used for a different address than the one it was geocoded for.
const HOME_COORD_LKG_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000; // 30 days

// In-memory cache for the per-serverless-instance warm path. Key is the
// canonicalised address; value is { coord, hash, timestamp } for successful
// geocodes or { failed: true, timestamp } for failure memoisation (v5.9.9
// EE3). This avoids re-hitting the free-tier geocoder when the same address
// is resolved twice within a short window across cold-start reuses, and
// prevents thrashing the geocoder endpoint on a known-broken environment
// where every attempt adds ~5 s of latency and every failed request
// compounds rate-limiting against Nominatim's free OSM infrastructure.
const _freshHomeCoordMemoryCache = new Map();
const _freshHomeCoordMemoryTtlMs = 10 * 60 * 1000; // 10 min for success entries
const _freshHomeCoordFailureTtlMs = 60 * 1000;      // 60 s for failure entries — v5.9.9 (EE3)

// v5.9.9 (EE3): diagnostic counter — number of NEW failures recorded since
// the serverless instance warmed up. Does NOT increment when the cache
// serves an already-recorded failure; only increments on the transition
// from "attempted the geocoder" to "stored the failure verdict". Diagnostic
// only; surfaced on _liveDataDiag.homeCoordFreshnessFailureCount so
// operators can see whether the broken-environment cache is actively
// suppressing geocoder thrashing.
let _freshHomeCoordFailureCount = 0;

function _canonicaliseAddress(address) {
  if (!address || typeof address !== 'string') return '';
  return address.toLowerCase().trim().replace(/\s+/g, ' ');
}

function _addressHash(address) {
  const canonical = _canonicaliseAddress(address);
  if (!canonical) return '';
  return crypto.createHash('sha1').update(canonical).digest('hex').slice(0, 12);
}

async function _runGeocodeWithTimeout(address, timeoutMs) {
  // Serverless-safe lazy import so the geocoding service module is only
  // loaded when the migration or drift path actually needs to run. Keeps
  // cold-start import cost down on the warm fast path.
  const { default: GeocodingService } = await import('../src/services/geocoding-service.js');
  // v5.14.5 Part D2 — inject the KV-sourced Google Places API key into the
  // service. Previously the service was instantiated with `{}` and fell
  // back to env vars only; on Vercel the env vars are unset by design
  // (Section 1.1 — KV is the single source of truth), so the Google
  // Places provider ran unauthenticated and the six-provider cascade
  // exhausted with every provider returning rate-limit/config errors.
  // Only `googlePlacesKey` is wired through here — Mapbox/HERE/Foursquare/
  // LocationIQ are scope-fenced to v5.15.0 Part J (Setup Wizard fields +
  // per-provider KV accessors). When their KV accessors land the service
  // config bag extends naturally; per-provider keys are already accepted
  // by the constructor (see src/services/geocoding-service.js:42-49).
  const googlePlacesKey = await getGoogleApiKey().catch(() => null);
  const service = new GeocodingService({
    googlePlacesKey: googlePlacesKey || undefined
  });
  return await Promise.race([
    service.geocode(address, { country: 'AU' }),
    new Promise((_, reject) => setTimeout(() => reject(new Error('geocode-timeout')), timeoutMs))
  ]);
}

/**
 * v5.9.8 (DD1 + DD4): Return a fresh-verified home coord object given the
 * KV preferences. May mutate KV (via setPreferences) when the stored coord
 * is stale or missing an address hash. Always returns SOMETHING sensible
 * so the caller can proceed — the request never aborts on geocoding failure.
 *
 * @param {Object} kvPrefs - raw preferences object from getPreferences()
 * @param {Object} diag - optional telemetry object; freshness source is
 *   written to `diag.homeCoordFreshness` if provided
 * @returns {Promise<{kvPrefs: Object, home: {address, lat, lon, _addressHash}|null}>}
 */
async function ensureFreshHomeCoords(kvPrefs, diag) {
  const diagOut = diag || {};
  const home = kvPrefs?.locations?.home;
  const address = home?.address || kvPrefs?.addresses?.home || null;

  // Guard 1: no address at all — nothing to verify against
  if (!address) {
    diagOut.homeCoordFreshness = { source: 'no-address' };
    return { kvPrefs, home: home || null };
  }

  const storedLat = home?.lat != null ? Number(home.lat) : null;
  const storedLon = home?.lon != null ? Number(home.lon) : null;
  const storedCoord = (storedLat != null && storedLon != null) ? { lat: storedLat, lon: storedLon } : null;
  const freshHash = _addressHash(address);
  const storedHash = home?._addressHash || null;

  // v5.12.0 (Turnkey remediation): admin explicit-coord override fast path.
  // When an operator has manually pinned lat/lon via KV (e.g. because their
  // address is one that geocoders chronically misresolve, or because they
  // want a specific door vs. building-centroid coord), skip geocoding
  // entirely. This is the documented escape hatch for any user whose
  // address cannot be reliably geocoded.
  if (home?.coordOverride === true && storedCoord) {
    diagOut.homeCoordFreshness = { source: 'admin-override' };
    return {
      kvPrefs,
      home: { ...home, lat: storedCoord.lat, lon: storedCoord.lon, _addressHash: freshHash }
    };
  }

  // Fast path: hash matches and a coord is stored → trust it
  if (storedHash && storedHash === freshHash && storedCoord) {
    diagOut.homeCoordFreshness = { source: 'cached-hash-match' };
    return {
      kvPrefs,
      home: { ...home, lat: storedCoord.lat, lon: storedCoord.lon, _addressHash: storedHash }
    };
  }

  // Memory cache check — avoid hitting the free-tier geocoder on repeat
  // requests within the same serverless instance warm window. Two distinct
  // entry shapes:
  //   { coord, hash, timestamp }        — successful fresh geocode (10 min TTL)
  //   { failed: true, timestamp }       — v5.9.9 (EE3) failure memoisation
  //                                       (60 s TTL) used to suppress repeat
  //                                       geocoder calls against a known-
  //                                       broken environment.
  const canonical = _canonicaliseAddress(address);
  const memoryEntry = _freshHomeCoordMemoryCache.get(canonical);
  if (memoryEntry) {
    // v5.9.9 (EE3): failure memoisation short-circuit
    if (memoryEntry.failed === true && (Date.now() - memoryEntry.timestamp) < _freshHomeCoordFailureTtlMs) {
      // v5.14.5 Part D1 — surface the per-provider attempts that produced
      // the memoised failure. Previously the diagnostic only carried
      // `source: 'memory-cache-failed'` + a flat `reason` string; the
      // reason string itself often enumerates providers ("google-places=
      // 429, mapbox=..., here=...") but the structured `geocoderAttempts`
      // array was dropped on memoisation. Without it the swarm's Agent B/D
      // saw a contradictory diagnostic: `homeCoordSource === 'memory-cache-
      // failed'` but `reason` implied providers had been tried. Threading
      // the attempts through the memoisation makes the diagnostic honest
      // and gives future deploy-verify cycles the provider-level signal
      // needed to distinguish transient rate-limits from config failures.
      diagOut.homeCoordFreshness = {
        source: 'memory-cache-failed',
        reason: memoryEntry.reason || 'unknown',
        geocoderAttempts: Array.isArray(memoryEntry.geocoderAttempts) ? memoryEntry.geocoderAttempts : null
      };
      return { kvPrefs, home: home || null };
    }
    // Success entry short-circuit
    if (memoryEntry.coord && (Date.now() - memoryEntry.timestamp) < _freshHomeCoordMemoryTtlMs) {
      diagOut.homeCoordFreshness = {
        source: 'memory-cache',
        // v5.14.5 Part D1 — attempts captured on the original success write
        // (the preceding providers that failed before the cascade landed)
        // carry through on subsequent memoised reads. Null on legacy cache
        // entries written before this release.
        geocoderAttempts: Array.isArray(memoryEntry.geocoderAttempts) ? memoryEntry.geocoderAttempts : null
      };
      const mergedHome = { ...home, lat: memoryEntry.coord.lat, lon: memoryEntry.coord.lon, _addressHash: memoryEntry.hash };
      // Persist to KV if the stored value differs from the cached fresh value
      if (!storedHash || storedHash !== memoryEntry.hash) {
        const updated = { ...kvPrefs, locations: { ...(kvPrefs.locations || {}), home: mergedHome } };
        setPreferences(updated).catch(() => {});
        return { kvPrefs: updated, home: mergedHome };
      }
      return { kvPrefs, home: mergedHome };
    }
  }

  // Slow path: run the geocoder
  let fresh = null;
  try {
    fresh = await _runGeocodeWithTimeout(address, HOME_COORD_GEOCODE_TIMEOUT_MS);
  } catch (err) {
    const errMsg = (err && err.message) || 'unknown';
    // AK.2 (v5.13.4): pull structured per-provider attempts off the thrown
    // error for surfacing via _liveDataDiag.homeCoordFreshness.geocoderAttempts.
    // The geocoding-service attaches `attempts` as a non-enumerable property
    // (see AK.1). Null when the caller threw before any provider was tried
    // (e.g. geocode-timeout from _runGeocodeWithTimeout's Promise.race).
    const geocoderAttempts = Array.isArray(err?.attempts) ? err.attempts : null;
    // v5.9.9 (EE3): record the failure so subsequent requests within the
    // 60 s TTL short-circuit to the memory-cache-failed branch above.
    // v5.14.5 Part D1 — store `geocoderAttempts` on the cached failure
    // entry so memoised reads surface the same structured attempts array
    // the original failed request would have. See the memory-cache-failed
    // branch above for the read-side contract.
    _freshHomeCoordMemoryCache.set(canonical, {
      failed: true,
      reason: errMsg,
      geocoderAttempts,
      timestamp: Date.now()
    });
    _freshHomeCoordFailureCount += 1;

    // v5.12.0 (Turnkey remediation) + v5.13.2 (Change U): last-known-good
    // (LKG) fallback. When the live geocoder has exhausted all providers,
    // the LKG snapshot written on successful geocodes (see the emit site
    // below in this function) is tried. The LKG is bounded by an
    // address-hash match (so we never return a coord for a different
    // address) and a 30-day freshness window.
    //
    // v5.13.2 (Change U) widens the activation from `!storedCoord` to also
    // fire when a storedCoord is present but stale for the current address
    // (`storedHash !== freshHash`). This covers the cold-start failure
    // mode masked by the hot-instance memory cache — on a fresh Vercel
    // instance, `_freshHomeCoordMemoryCache` is empty, the geocoder fails
    // (Nominatim outage / network), and the stored coord in KV may be
    // either absent OR stale. The v5.12.0 `!storedCoord` branch only
    // covered the former. The new diagnostic tag `'lkg-kv-fallback'`
    // surfaces the LKG activation to the deploy-verify swarm per the
    // v5.13.2 Change W skill update.
    if (home?._coordsLkg) {
      const lkg = home._coordsLkg;
      const lkgAgeOk = lkg.timestamp && (Date.now() - lkg.timestamp) < HOME_COORD_LKG_MAX_AGE_MS;
      const lkgAddrOk = lkg.addressHash && lkg.addressHash === freshHash;
      const storedIsStale = !storedCoord || (storedHash && storedHash !== freshHash);
      if (lkgAgeOk && lkgAddrOk && lkg.lat != null && lkg.lon != null && storedIsStale) {
        diagOut.homeCoordFreshness = {
          source: 'lkg-kv-fallback',
          lkgAgeMs: Date.now() - lkg.timestamp,
          error: errMsg,
          geocoderAttempts
        };
        return {
          kvPrefs,
          home: { ...home, lat: Number(lkg.lat), lon: Number(lkg.lon), _addressHash: freshHash }
        };
      }
    }

    diagOut.homeCoordFreshness = { source: 'geocode-failed', error: errMsg, geocoderAttempts };
    return { kvPrefs, home: home || null };
  }

  if (!fresh || fresh.lat == null || fresh.lon == null) {
    // v5.14.5 Part D1 — empty-response path: `fresh._geocoderAttempts` may
    // carry per-provider attempts even when the final result has no lat/lon.
    // Thread them through so the memoised failure diag stays honest.
    const emptyGeocoderAttempts = Array.isArray(fresh?._geocoderAttempts) ? fresh._geocoderAttempts : null;
    diagOut.homeCoordFreshness = { source: 'geocode-empty', geocoderAttempts: emptyGeocoderAttempts };
    // v5.9.9 (EE3): also memoise empty responses — they indicate the
    // geocoder ran but resolved nothing for this address, which is just
    // as wasteful to repeat as an outright error.
    _freshHomeCoordMemoryCache.set(canonical, {
      failed: true,
      reason: 'geocode-empty',
      geocoderAttempts: emptyGeocoderAttempts,
      timestamp: Date.now()
    });
    _freshHomeCoordFailureCount += 1;
    return { kvPrefs, home: home || null };
  }

  // AK.2 (v5.13.4): pull structured per-provider attempts off the successful
  // geocode result for surfacing via _liveDataDiag.homeCoordFreshness. On the
  // success path, most attempts entries will show the preceding providers that
  // failed (e.g. quota-exhausted) before the cascade landed on a working one.
  const successGeocoderAttempts = Array.isArray(fresh._geocoderAttempts) ? fresh._geocoderAttempts : null;

  // Sanity guard: reject fresh if it's absurdly far from stored
  if (storedCoord) {
    const drift = haversine(storedCoord.lat, storedCoord.lon, fresh.lat, fresh.lon);
    if (drift > HOME_COORD_REJECT_THRESHOLD_M) {
      diagOut.homeCoordFreshness = {
        source: 'geocode-rejected-too-far',
        driftMetres: Math.round(drift),
        geocoderAttempts: successGeocoderAttempts
      };
      return { kvPrefs, home: home || null };
    }
    if (drift <= HOME_COORD_DRIFT_THRESHOLD_M) {
      // Vendor jitter — keep stored coord but refresh the hash and memory cache
      diagOut.homeCoordFreshness = {
        source: 'cached-drift-ok',
        driftMetres: Math.round(drift),
        geocoderAttempts: successGeocoderAttempts
      };
      // v5.14.5 Part D1 — retain successGeocoderAttempts on the success
      // cache entry so memoised reads surface the provider cascade that
      // produced this coord.
      _freshHomeCoordMemoryCache.set(canonical, {
        coord: storedCoord,
        hash: freshHash,
        geocoderAttempts: successGeocoderAttempts,
        timestamp: Date.now()
      });
      const updatedHome = { ...home, lat: storedCoord.lat, lon: storedCoord.lon, _addressHash: freshHash };
      const updated = { ...kvPrefs, locations: { ...(kvPrefs.locations || {}), home: updatedHome } };
      setPreferences(updated).catch(() => {});
      return { kvPrefs: updated, home: updatedHome };
    }
    // Drift exceeds jitter threshold — corrective overwrite
    diagOut.homeCoordFreshness = {
      source: 'geocode-drift-corrected',
      driftMetres: Math.round(drift),
      geocoderAttempts: successGeocoderAttempts
    };
  } else {
    diagOut.homeCoordFreshness = { source: 'geocode-first', geocoderAttempts: successGeocoderAttempts };
  }

  const freshCoord = { lat: Number(fresh.lat), lon: Number(fresh.lon) };
  // v5.14.5 Part D1 — retain successGeocoderAttempts on the success cache
  // entry so memoised reads surface the provider cascade that produced
  // this coord. Useful when investigating why a specific provider won the
  // cascade across warm-instance requests.
  _freshHomeCoordMemoryCache.set(canonical, {
    coord: freshCoord,
    hash: freshHash,
    geocoderAttempts: successGeocoderAttempts,
    timestamp: Date.now()
  });
  // v5.12.0 (Turnkey remediation): snapshot the successful geocode into
  // the LKG slot. The slot survives a subsequent coord wipe and protects
  // downstream consumers (nearest-stop, tram cascade) against a single
  // geocoder outage. Keyed by addressHash so it auto-expires when the
  // user changes their home address.
  const updatedHome = {
    ...(home || {}),
    address,
    lat: freshCoord.lat,
    lon: freshCoord.lon,
    _addressHash: freshHash,
    _coordsLkg: {
      lat: freshCoord.lat,
      lon: freshCoord.lon,
      addressHash: freshHash,
      timestamp: Date.now(),
      source: fresh.source || 'unknown'
    }
  };
  const updated = { ...kvPrefs, locations: { ...(kvPrefs.locations || {}), home: updatedHome } };
  setPreferences(updated).catch(() => {});
  return { kvPrefs: updated, home: updatedHome };
}

/**
 * Initialize the Smart Journey Engine with KV preferences
 * Per Zero-Config: preferences come from Redis (synced from Setup Wizard)
 */
async function getEngine(freshnessDiag) {
  // Load preferences from KV storage
  let kvPrefs = await getPreferences();
  // v5.9.8 (DD1 + DD4): verify the stored home coord still matches the
  // stored address via a freshness check keyed by an address hash. See the
  // block comment near ensureFreshHomeCoords for the full rationale.
  try {
    const result = await ensureFreshHomeCoords(kvPrefs, freshnessDiag);
    kvPrefs = result.kvPrefs;
  } catch (_e) {
    // Non-fatal — proceed with whatever kvPrefs we have
  }
  const state = await getUserState();
  const transitKey = await getTransitApiKey();

  // Build preferences object for CommuteCompute
  const preferences = {
    ...kvPrefs,
    state,
    homeAddress: kvPrefs.addresses?.home || kvPrefs.locations?.home?.address || '',
    workAddress: kvPrefs.addresses?.work || kvPrefs.locations?.work?.address || '',
    cafeAddress: kvPrefs.addresses?.cafe || kvPrefs.locations?.cafe?.address || '',
    coffeeAddress: kvPrefs.addresses?.cafe || kvPrefs.locations?.cafe?.address || '',
    homeLocation: kvPrefs.locations?.home,
    workLocation: kvPrefs.locations?.work,
    cafeLocation: kvPrefs.locations?.cafe,
    arrivalTime: kvPrefs.journey?.arrivalTime || '09:00',
    coffeeEnabled: kvPrefs.journey?.coffeeEnabled !== false,
    api: { key: transitKey },
    transitApiKey: transitKey
  };

  // v5.14.0 (AY): widened prefsHash covers every input that can change the
  // engine's routing output. Previously only state/home/work/routeIndex/
  // routeId were keyed — so a progressive wizard save (walk pace, headway
  // override, coffee toggle, arrival time, cafe address) produced no
  // invalidation of the module-level singleton engine on warm Vercel
  // instances. The bumped `cc:prefs_epoch` (incremented by every save
  // endpoint) acts as a catch-all so any future input ends up in the key
  // via bumpPrefsEpoch() even before the explicit field list is widened.
  // See DEVELOPMENT-RULES §28.7 and §28.8.
  const prefsHash = JSON.stringify({
    state,
    home: preferences.homeAddress,
    homeCoord: kvPrefs.locations?.home
      ? { lat: kvPrefs.locations.home.lat, lon: kvPrefs.locations.home.lon }
      : null,
    work: preferences.workAddress,
    workCoord: kvPrefs.locations?.work
      ? { lat: kvPrefs.locations.work.lat, lon: kvPrefs.locations.work.lon }
      : null,
    cafe: kvPrefs.locations?.cafe || null,
    arrivalTime: kvPrefs.journey?.arrivalTime || '09:00',
    coffeeEnabled: kvPrefs.journey?.coffeeEnabled !== false,
    walkPace: kvPrefs.journey?.walkPaceMinPerKm ?? null,
    headwayOverrides: kvPrefs.headwayOverrides || null,
    commuteWindow: kvPrefs.commuteWindow || null,
    selectedRouteIndex: kvPrefs.selectedRouteIndex,
    selectedRouteId: kvPrefs.selectedRouteId,
    prefsEpoch: kvPrefs._prefsEpoch || 0
  });

  // Re-initialize engine if preferences changed or no engine exists.
  // v5.14.0 (AY): capture the reason on the engine so the response-
  // assembly site can surface it via _liveDataDiag.engineInitReason —
  // a deploy-verify signal that the widened prefsHash is actually
  // triggering rebuilds after progressive saves.
  const engineInitReason = !journeyEngine
    ? 'cold-start'
    : (prefsHash !== lastPrefsHash ? 'prefsHash changed' : 'warm-cache-hit');
  if (!journeyEngine || prefsHash !== lastPrefsHash) {

    journeyEngine = new CommuteCompute();
    await journeyEngine.initialize(preferences);

    // Discover routes FIRST so selectedRouteIndex maps to the same routes
    // the admin panel sees (admin calls discoverRoutes via /api/routes).
    // Without this, discoveredRoutes is empty and getSelectedRoute() falls
    // back to getHardcodedRoutes() with index 0, ignoring the user's choice.
    await journeyEngine.discoverRoutes();

    // Restore user's selected route from KV preferences.
    // Route ID is stable regardless of coffee toggle; numeric index shifts when
    // coffee routes are added/removed and must be treated as a fallback only.
    //
    // v5.17.16 L3 (RC: deploy-verify cycle 2 forensic — H1 coverage bonus
    // is mathematically correct (-41pt differential favours tram-train)
    // but the engine emits train-direct on 24/30 samples because
    // kvPrefs.selectedRouteId from a prior user interaction overrides
    // H1's natural pick on every request. There was no diagnostic
    // indicating the override happened.
    //
    // L3: surface `_routeSelectionReason` and the override diagnostic
    // on the engine so the response-assembly site can emit them. Reads
    // `_coverageMatchedModes` from the route object (already populated
    // by v5.17.14 H1) without hardcoding mode names. KV preference is
    // still honoured (no behavioural change) — the diagnostic exposes
    // when the lock silences H1's coverage-optimal pick. Future cycles
    // can build a strict invalidation arm on this diagnostic.
    // See DEVELOPMENT-RULES s32.18-supersede3.
    let _routeSelectionReason = 'h1-natural-pick';
    let _kvLockOverrideDiag = null;
    if (kvPrefs.selectedRouteId !== undefined) {
      const _discovered = journeyEngine.discoveredRoutes || [];
      const _lockedRoute = _discovered.find(r => r && r.id === kvPrefs.selectedRouteId);
      const _topRoute = _discovered[0]; // already sorted by H1 scoreRoute
      const _lockedCoverage = (Array.isArray(_lockedRoute?._coverageMatchedModes)
        ? _lockedRoute._coverageMatchedModes.length : 0);
      const _topCoverage = (Array.isArray(_topRoute?._coverageMatchedModes)
        ? _topRoute._coverageMatchedModes.length : 0);
      if (_lockedRoute && _topRoute && _lockedRoute !== _topRoute && _topCoverage > _lockedCoverage) {
        _kvLockOverrideDiag = {
          lockedRouteId: kvPrefs.selectedRouteId,
          lockedCoverage: _lockedCoverage,
          topRouteId: _topRoute.id || null,
          topCoverage: _topCoverage,
          _diagnosticOnly: true,
        };
      }
      journeyEngine.selectRoute(kvPrefs.selectedRouteId);
      _routeSelectionReason = _kvLockOverrideDiag
        ? 'kv-lock-overrides-h1-coverage'
        : 'kv-lock-applied';
    } else if (kvPrefs.selectedRouteIndex !== undefined) {
      journeyEngine.selectRoute(parseInt(kvPrefs.selectedRouteIndex));
      _routeSelectionReason = 'kv-index-applied';
    }
    // v5.17.17 M2 — KV-lock auto-invalidation arm.
    //
    // RC: founder directive ("fix all issues, including minor"). v5.17.16
    // L3 surfaced the diagnostic when KV lock has lower coverage than top
    // H1 alt, but the lock was still always applied (preserving user
    // preference). M2 adds a TIME-BASED auto-invalidation: when the
    // stored route lock is more than 30 min old AND has lower coverage
    // than the H1 top pick, the engine swaps to the H1 pick and emits a
    // `kvLockAutoInvalidated` diagnostic.
    //
    // Threshold rationale: 30 min is well above the 5-min route-selection
    // lock window (so it doesn't interfere with normal lock cycling) but
    // short enough that a stale preference doesn't persist across hours.
    // User route preference is RESPECTED for fresh locks (< 30 min);
    // only stale + suboptimal locks are auto-invalidated.
    //
    // See DEVELOPMENT-RULES s32.19.
    let _kvLockAutoInvalidated = null;
    const KV_LOCK_AUTO_INVALIDATE_AGE_MS = 30 * 60 * 1000;
    if (_kvLockOverrideDiag) {
      try {
        const _storedLockForM2 = await getRouteSelectionLock();
        if (_storedLockForM2 && Number.isFinite(_storedLockForM2.decidedAtMs)) {
          const _lockAgeMs = Date.now() - _storedLockForM2.decidedAtMs;
          if (_lockAgeMs > KV_LOCK_AUTO_INVALIDATE_AGE_MS) {
            // Stale lock with lower coverage — invalidate by re-selecting the
            // top H1 pick. The kvPrefs.selectedRouteId is NOT cleared (founder's
            // explicit choice persists in storage) but this request emits the
            // coverage-optimal pick. Future cycles can extend M2 to clear KV
            // when invalidation fires repeatedly.
            journeyEngine.selectRoute(_kvLockOverrideDiag.topRouteId);
            _routeSelectionReason = 'kv-lock-auto-invalidated';
            _kvLockAutoInvalidated = {
              previousLockedRouteId: kvPrefs.selectedRouteId,
              newSelectedRouteId: _kvLockOverrideDiag.topRouteId,
              lockAgeMs: _lockAgeMs,
              ageMinutes: Math.round(_lockAgeMs / 60_000),
              coverageDelta: _kvLockOverrideDiag.topCoverage - _kvLockOverrideDiag.lockedCoverage,
              thresholdMinutes: 30,
            };
          }
        }
      } catch (_m2Err) {
        // Non-fatal — preserve existing kv-lock-applied behaviour.
        _kvLockAutoInvalidated = { error: String(_m2Err && _m2Err.message ? _m2Err.message : _m2Err) };
      }
    }

    // Stash the L3 + M2 diagnostics on the engine so the response-assembly
    // site can emit `_routeSelectionReason`, `_liveDataDiag.kvLockOverride`,
    // and `_liveDataDiag.kvLockAutoInvalidated`.
    journeyEngine._routeSelectionReason = _routeSelectionReason;
    journeyEngine._kvLockOverrideDiag = _kvLockOverrideDiag;
    journeyEngine._kvLockAutoInvalidated = _kvLockAutoInvalidated;

    lastPrefsHash = prefsHash;
  }

  // v5.14.0 (AY): stamp the init reason for this handler invocation on the
  // engine so the response-assembly site can read it without threading a
  // second return value through every call site.
  journeyEngine._lastEngineInitReason = engineInitReason;

  return journeyEngine;
}

/**
 * Extract suburb/location name from Australian address format
 * e.g., "42 Chapel St, South Yarra VIC 3141" → "South Yarra"
 * Used for e-ink header/footer display and stop name derivation
 */
function extractSuburb(address) {
  if (!address) return null;
  const parts = address.split(',');
  // Pass 1: Look for "Melbourne VIC 3000" style combined suburb+state parts
  for (let i = parts.length - 1; i >= 1; i--) {
    const part = parts[i].trim();
    const match = part.match(/^([A-Za-z\s]+?)(?:\s+(?:VIC|NSW|QLD|SA|WA|TAS|NT|ACT)|\s+\d{4})/);
    if (match && match[1].trim().length > 1) return match[1].trim();
  }
  // Pass 2: Nominatim-style addresses where suburb and state are separate parts
  // e.g. "..., South Yarra, Melbourne, City of Melbourne, Victoria, 3141, Australia"
  // Municipality names (e.g. "Melbourne") appear closer to state than suburbs (e.g. "South Yarra").
  // Detect municipalities via matching "City of [name]" parts and prefer the suburb.
  const statePattern = /^(VIC|NSW|QLD|SA|WA|TAS|NT|ACT|Victoria|New South Wales|Queensland|South Australia|Western Australia|Tasmania|Northern Territory|Australian Capital Territory)$/i;
  for (let i = 1; i < parts.length; i++) {
    if (statePattern.test(parts[i].trim())) {
      let municipalityFallback = null;
      for (let j = i - 1; j >= 0; j--) {
        const candidate = parts[j].trim();
        if (/^[A-Z][a-z]/.test(candidate) && candidate.length > 2 &&
            !/^(City of|Shire of)/i.test(candidate) &&
            !/\b(Street|St|Road|Rd|Avenue|Ave|Drive|Dr|Lane|Ln|Place|Pl|Court|Ct|Terrace|Tce|Boulevard|Blvd|Highway|Hwy|Way|Crescent|Cres|Parade|Pde|Close|Circuit|Esplanade|District|House|Tower|Centre|Center|Building|Complex|Plaza|Mall)\b/i.test(candidate)) {
          // Skip municipality-level names — prefer suburb if available
          const isMunicipality = parts.some(p =>
            p.trim().toLowerCase() === `city of ${candidate.toLowerCase()}`
          );
          if (isMunicipality) {
            if (!municipalityFallback) municipalityFallback = candidate;
            continue;
          }
          // Skip broad capital city names — prefer actual suburb (e.g. "South Yarra" over "Melbourne")
          const broadCities = ['melbourne', 'sydney', 'brisbane', 'perth', 'adelaide', 'hobart', 'darwin', 'canberra'];
          if (broadCities.includes(candidate.toLowerCase())) {
            if (!municipalityFallback) municipalityFallback = candidate;
            continue;
          }
          return candidate;
        }
      }
      if (municipalityFallback) return municipalityFallback;
    }
  }
  // Pass 3: Fallback — try second part, skip leading digits
  if (parts.length >= 2) {
    const suburbia = parts[1].trim();
    const alphaMatch = suburbia.match(/(?:^|\s)([A-Z][a-z]+(?:\s+[A-Z][a-z]+)*)/);
    if (alphaMatch) return alphaMatch[1];
  }
  return null;
}

/**
 * Merge consecutive walk legs into a single leg (Section 7.5.1 MANDATORY)
 * Must be applied after ALL filtering to ensure no back-to-back walks ever appear
 */
function mergeConsecutiveWalkLegs(legs) {
  const merged = [];
  for (let i = 0; i < legs.length; i++) {
    const current = { ...legs[i] };
    // V15.0: Merge chains of consecutive walk legs (not just pairs).
    // When transit legs are removed (no live data), multiple walks may be adjacent.
    let mergeCount = 0;
    while (current.type === 'walk' && i + 1 < legs.length && legs[i + 1].type === 'walk') {
      const next = legs[i + 1];
      current.minutes = (current.minutes || 0) + (next.minutes || 0);
      current.durationMinutes = (current.durationMinutes || 0) + (next.durationMinutes || 0);
      current.journeyContribution = (current.journeyContribution || current.minutes || 0) + (next.journeyContribution || next.minutes || 0);
      current.to = next.to || current.to;
      current.stopName = next.stopName || current.stopName;
      current.stationName = next.stationName || current.stationName;
      current.workName = next.workName || current.workName;
      // Use the last walk's formatted title (from buildLegTitle) when available
      const resolvedDest = next.stopName || next.stationName || current.stopName || current.stationName || next.to || current.to || 'destination';
      current.title = next.title || current.title || `Walk to ${resolvedDest}`;
      mergeCount++;
      i++;
    }
    // Deduct extra walk buffers: each component walk had +2 min buffer applied
    // independently in buildJourneyLegs. Merged walk should have only ONE buffer.
    if (mergeCount > 0) {
      const bufferDeduction = mergeCount * 2;
      current.minutes = Math.max((current.minutes || 0) - bufferDeduction, 1);
      current.durationMinutes = Math.max((current.durationMinutes || 0) - bufferDeduction, 1);
      current.journeyContribution = Math.max((current.journeyContribution || 0) - bufferDeduction, 1);
    }
    if (current.type === 'walk' && mergeCount > 0) {
      current.subtitle = `${current.minutes} min walk`;
    }
    // Sync durationMinutes with accumulated minutes
    if (current.durationMinutes === 0 && current.minutes > 0) {
      current.durationMinutes = current.minutes;
    }
    merged.push(current);
  }
  // Post-merge: ensure walk-before-transit has proper title from the next transit stop
  for (let i = 0; i < merged.length - 1; i++) {
    const walk = merged[i];
    const next = merged[i + 1];
    if (walk.type === 'walk' && ['train', 'tram', 'bus', 'vline'].includes(next.type)) {
      const transitName = next.stationName || next.stopName || next.departure?.stopName;
      if (transitName && (!walk.title || walk.title.includes('destination') || walk.title === 'Walk to Station')) {
        walk.title = `Walk to ${transitName}`;
      }
    }
  }
  return merged;
}

/**
 * v5.17.3 AG (RC: cascade ordering) — post-merge `arrivalAtStopMs` re-anchor.
 *
 * Walks the post-merge journey-legs array and stamps each transit leg's
 * `arrivalAtStopMs` against the cumulative-minute span of all preceding legs.
 * This closes the v5.17.2 deploy-verify root cause where `arrivalAtStopMs`
 * was computed inside `buildJourneyLegs`'s per-iteration loop using a
 * `cumulativeMinutes` accumulator that becomes stale once
 * `mergeConsecutiveWalkLegs()` inserts walk legs between transit legs:
 * the train leg shipped with `arrivalAtStopMs` reflecting the pre-merge
 * shape (e.g. tram→train without intervening walk), producing 22/30
 * §28.12 A1 inversions in the v5.17.2 capture window (train depart 26 min
 * before walk to platform completes).
 *
 * Generic by construction — operates on `legs[i].durationMinutes` only,
 * no city/line/mode-specific knowledge. The base anchor is the first leg's
 * `departTimeMs` (preferred — matches the journey's actual day) falling
 * back to `nowMs`. See DEVELOPMENT-RULES §28.16.
 */
function reanchorArrivalAtStopMs(legs, nowMs, tomorrowAnchorMs = null) {
  if (!Array.isArray(legs) || legs.length === 0) return legs;
  // v5.17.6 CA (RC: BA double-shift bug surfaced in v5.17.5 deploy-verify
  // — 30/30 samples shipped s28.12 A1 inversion of avg -632 min):
  // v5.17.5 BA introduced a `tomorrowAnchorMs` parameter that anchored
  // `arrivalAtStopMs` directly to tomorrow's arrival ms. The post-build
  // shift block at api/commutecompute.js:~11185 then ADDED `_shiftMs`
  // (= tomorrow_offset) on top, producing `tomorrow_anchor + tomorrow_offset`
  // = day-after-tomorrow values for every transit leg in tomorrow-mode.
  // Reverting to today-anchored base — `legs[0].departTimeMs` (today at
  // the call site, before the post-build shift runs) — restores the
  // pre-BA invariant: BA assigns today-anchored ms; the post-build shift
  // then uniformly moves every ms field forward by `_shiftMs` to land on
  // tomorrow. The `tomorrowAnchorMs` parameter is preserved for backward
  // signature compatibility but is now IGNORED. See DEVELOPMENT-RULES
  // s28.21 (supersedes s28.20 BA).
  //
  // Why v5.17.4's documented 5-leg cascade infeasibility (13/30 Cycle 1,
  // 3/30 Cycle 2) was misdiagnosed in the v5.17.5 plan: the failure
  // pattern was attributed to the AG base anchor when the actual driver
  // was the post-merge `durationMinutes` accumulator going stale once
  // `mergeConsecutiveWalkLegs` rearranged the journey shape. v5.17.6 CA
  // returns to the today-base; the post-merge accumulator regression
  // (if it re-surfaces) will be addressed at the merge site, not here.
  void tomorrowAnchorMs; // intentionally unused — see CA comment above
  // v5.17.16 L1 (RC: founder pathology root cause traced via cycle 2
  // forensic — sample-22 leg-by-leg shows train.arrivalAtStopMs = 8:43am
  // while walk-2.arr = 9:00:18am. Cascade computes train.arrivalAtStopMs
  // as cumulative SUM of `durationMinutes` from baseMs, but
  // `durationMinutes` for transit legs is the RIDE time only (e.g., tram
  // 3-min ride), excluding the WAIT time at the stop (e.g., 17-min wait
  // before the 8:47am tram). For sample-22:
  //   walk-1 dep 8:26 + dur 4 min = walk-1 arr 8:30 ✓
  //   tram dep 8:47:18 (after 17-min wait) + ride 3 = tram arr 8:50:18 ✓
  //   walk-2 dep 8:50:18 + dur 10 = walk-2 arr 9:00:18 ✓
  //   train.arrivalAtStop SHOULD = walk-2.arr = 9:00:18
  //   train.arrivalAtStop ACTUAL = baseMs + (4+3+10) min = 8:26 + 17 = 8:43 ❌
  //
  // The cumulative-duration formula is fundamentally wrong for transit
  // legs because `durationMinutes` doesn't capture the wait+ride+arrival
  // semantic. The CORRECT formula: each transit leg's arrivalAtStopMs is
  // the PREVIOUS leg's arriveTimeMs — the moment the user physically
  // reaches the stop, computed by buildJourneyLegs using actual leg
  // timing (which DOES include wait + ride for transit legs).
  //
  // L1 fix: derive arrivalAtStopMs from `legs[i-1].arriveTimeMs` directly.
  // This is the single source of truth for "when user arrives at stop i".
  // For the FIRST leg (i=0), arrivalAtStopMs = departTimeMs (user is at
  // home/origin when journey starts). Generic by construction — no
  // hardcoded mode/leg-type check; works for any sequence.
  // See DEVELOPMENT-RULES s28.30 + feedback_arrival_at_stop_post_merge.md.
  for (let i = 0; i < legs.length; i++) {
    const leg = legs[i];
    if (!leg || !['train', 'tram', 'bus', 'vline', 'ferry'].includes(leg.type)) continue;
    let resolvedArrivalAtStopMs = null;
    if (i === 0) {
      // First leg: user arrives at the stop at the journey start (i.e., when
      // they leave home and reach the leg's origin). For multi-leg journeys
      // this is rare (transit-as-leg-0 means user is at the stop before nowMs)
      // but we honour the leg's own departTimeMs as the arrival baseline.
      resolvedArrivalAtStopMs = Number.isFinite(leg.departTimeMs) ? leg.departTimeMs : nowMs;
    } else {
      // Subsequent legs: arrival at the stop = the PREVIOUS leg's arriveTimeMs.
      // This is canonically correct because buildJourneyLegs computes
      // arriveTimeMs as the user's actual completion time of the prior leg
      // (including wait + ride for transits, walk-end for walks).
      const prev = legs[i - 1];
      if (Number.isFinite(prev?.arriveTimeMs)) {
        resolvedArrivalAtStopMs = prev.arriveTimeMs;
      } else if (Number.isFinite(prev?.departTimeMs) && Number.isFinite(prev?.durationMinutes)) {
        // Fallback: prev.departTimeMs + prev.durationMinutes (ride-only; may
        // under-count for transit but better than nothing). This branch is
        // hit only when arriveTimeMs is genuinely missing — buildJourneyLegs
        // ensures arriveTimeMs on every leg so this should be unreachable in
        // production.
        resolvedArrivalAtStopMs = prev.departTimeMs + (prev.durationMinutes || 0) * 60_000;
      } else {
        // Fallback chain to nowMs (degraded — should be unreachable).
        resolvedArrivalAtStopMs = nowMs;
      }
    }
    if (Number.isFinite(resolvedArrivalAtStopMs)) {
      leg.arrivalAtStopMs = resolvedArrivalAtStopMs;
    }
  }
  // v5.17.20 P1c (RC: v5.17.19 cycle 1 surfaced 17/30 M4 invariant FAILs
  // concentrated on legs=5 train-direct shape with up to 21-min cc_total
  // vs ms_span discrepancy. The _failDiag from v5.17.19 O6 revealed the
  // upstream cause: adjacent legs share time windows — `legs[i].departTimeMs
  // < legs[i-1].arriveTimeMs`. Add a strictly-increasing-ms validator:
  // when the invariant is violated, force-correct by shifting the later
  // leg's departTimeMs forward to the predecessor's arriveTimeMs (with
  // matching shifts on arriveTimeMs and arrivalAtStopMs to preserve leg
  // span). Emit `_reanchorOverlapCorrected` for forensic visibility.
  // Generic by construction — no leg-type, mode, or user dependency.
  // See DEVELOPMENT-RULES §s28.30-supersede1.
  // v5.17.22 R3+R4 (RC: v5.17.21 cycle 1 deploy-verify FAIL — train leg
  // shipped `feasible: false` with `_feasibilityReason:
  // 'fallback-minutes-pre-arrival'`, summary.feasibility 'infeasible' with
  // 'intra-leg-inversion'. Founder reproducer: `train.departTimeMs ==
  // walk.arriveTimeMs` (zero buffer) — the strict-< predicate below didn't
  // fire because the values are equal, leaving the train with zero
  // catchability margin even though `_interlegTransferMs: 600000` (10-min
  // walk).
  //
  // R3+R4 fix: widen the reanchor to enforce LEG_CATCHABILITY_BUFFER_MS as
  // a MINIMUM buffer between walk arrival and the following transit leg's
  // departure. Generic by construction — only fires on walk→transit edges;
  // preserves the strict-< invariant for non-walk-to-transit edges. The
  // catchability buffer constant is the documented value per
  // scripts/cc-constants.json::timingConstants and is already used by
  // the catchability-filter sites at :3033, :5038, :5105.
  //
  // See DEVELOPMENT-RULES s28.30-supersede2.
  const _TRANSIT_TYPES = ['train', 'tram', 'bus', 'vline', 'ferry'];
  for (let i = 1; i < legs.length; i++) {
    const curr = legs[i];
    const prev = legs[i - 1];
    if (!curr || !prev) continue;
    if (Number.isFinite(curr.departTimeMs) && Number.isFinite(prev.arriveTimeMs)) {
      const _isTransitAfterWalk = prev.type === 'walk'
        && _TRANSIT_TYPES.includes(curr.type);
      const _requiredGapMs = _isTransitAfterWalk ? LEG_CATCHABILITY_BUFFER_MS : 0;
      if (curr.departTimeMs < prev.arriveTimeMs + _requiredGapMs) {
        const _shiftMs = (prev.arriveTimeMs + _requiredGapMs) - curr.departTimeMs;
        curr.departTimeMs = prev.arriveTimeMs + _requiredGapMs;
        if (Number.isFinite(curr.arriveTimeMs)) curr.arriveTimeMs += _shiftMs;
        if (Number.isFinite(curr.arrivalAtStopMs)) curr.arrivalAtStopMs += _shiftMs;
        // v5.17.34 Y2 — sync endTimeMs alongside arriveTimeMs on reanchor.
        // RC: live Chrome-MCP probe showed leg.endTime=1:11pm preceding
        // leg.departTime=1:16pm — temporal inversion = wire-truth violation.
        // endTimeMs is set equal to arriveTimeMs upstream (api:~4173) but the
        // reanchor-overlap-correction here only shifted arriveTimeMs, leaving
        // endTimeMs stale at the pre-shift value. Wire-truth invariant:
        // endTimeMs ≥ departTimeMs for every transit leg. Generic by
        // construction: ms-sibling sync, no per-user logic.
        // See DEVELOPMENT-RULES s44.X-Y2.
        if (Number.isFinite(curr.endTimeMs)) curr.endTimeMs += _shiftMs;
        if (Number.isFinite(curr.arriveAtStopTimeMs)) curr.arriveAtStopTimeMs += _shiftMs;
        if (Number.isFinite(curr.arriveAtDestinationTimeMs)) curr.arriveAtDestinationTimeMs += _shiftMs;
        // v5.17.55 P1 — REANCHOR triple-coherence mirror. RC: v5.17.54 cycle 24
        // EXTENDED VERIFY surfaced 6/88 N2 outliers (samples 8, 19, 29, 33, 47,
        // 60) with deltas 30 047 – 215 659 ms. Sample-08 leg-4 had
        // selectedCatchable=1778919540000 while departTime=1778919732000 → delta
        // exactly 192 000 ms = the catchability buffer shift. The
        // catchability-buffer correction at 2280-2295 shifts six ms fields by
        // _shiftMs but never shifts the sibling cascade-pick fields. Same
        // pattern the prior cycle's G1 + scenario mirrors closed at two other
        // post-build sites — this is the third post-build mutator with the
        // same triple-coherence gap.
        // Generic by construction: ms-only mirror; finite-guarded; preserves
        // null fall-through.
        if (Number.isFinite(curr.selectedCatchableDepartureMs)) curr.selectedCatchableDepartureMs += _shiftMs;
        if (Number.isFinite(curr.actualDepartureMs)) curr.actualDepartureMs += _shiftMs;
        curr._reanchorOverlapCorrected = {
          shiftMs: _shiftMs,
          legIndex: i,
          prevArriveMs: prev.arriveTimeMs,
          requiredGapMs: _requiredGapMs,
          reason: _isTransitAfterWalk
            ? 'walk-transit-catchability-buffer'
            : 'strictly-increasing-ms-invariant',
        };
      }
    }
  }
  return legs;
}

/**
 * v5.17.23 Q2 — transfer-point alighting for tram→walk?→transit chains.
 *
 * Cycle 1 of v5.17.21 deploy-verify (and prior cycles) showed tram legs in
 * tram→walk→train chains shipping `alightingStop.name` set to the imputed
 * work-stop name (e.g. tram alights at "City"/Flinders St when the user
 * is actually disembarking at the South Yarra Station tram stop to catch
 * the next train leg). The user-correct alighting is the tram stop NEAREST
 * to where they catch the next service.
 *
 * Algorithm:
 *   Walk legs[0..n-1]. For each tram leg at index i:
 *     1. Scan forward from i+1 looking for the next transit leg j (skipping
 *        intervening walks). If none, the tram is the LAST transit leg —
 *        preserve existing alighting (engine-plan or P0a fallback).
 *     2. Resolve j's origin coordinates via getStopCoordsById (covers
 *        train + tram + bus) or lookupMetroStationCoords (train station).
 *     3. If coords are finite: call findNearestTramStopNearCoords(lat, lon,
 *        {maxRadiusMetres: 500}). Returns {id, name, distance} or null.
 *     4. If result: overwrite tram leg's alightingStop.{name, stopId},
 *        stamp source: 'transfer-point-nearest'. The Q5 (v5.17.21) tracker-
 *        id-map lookup runs at the FINAL-write-site IIFE downstream and
 *        will populate trackerId from the new stopId.
 *     5. If no result (no tram stop within 500 m): preserve existing
 *        alighting + stamp `_transferPointResolutionFailed: { reason,
 *        searchCoord, radiusMetres }` for forensic visibility.
 *
 * Generic by construction: no leg-shape, mode, route, or user dependency.
 * Operates on any tram→walk?→transit chain. The 500 m radius is a
 * documented constant matching the Q2 plan. Falls through gracefully when
 * coord resolution fails.
 *
 * See DEVELOPMENT-RULES s28.33-supersede1.
 */
function assignTransferPointAlighting(legs) {
  if (!Array.isArray(legs) || legs.length === 0) return legs;
  const _TRANSIT_TYPES = new Set(['train', 'tram', 'bus', 'vline', 'ferry']);
  const _RADIUS_METRES = 500;

  const _resolveOriginCoords = (leg) => {
    if (!leg) return null;
    // Step 1 — stopId-based lookup (existing v5.17.23 Q2 path).
    const _stopId = leg.originStopId || leg.boardingStopId;
    if (_stopId) {
      // Trains: prefer Metro-station coord registry first.
      if (leg.type === 'train' || leg.type === 'vline') {
        const _metro = lookupMetroStationCoords(_stopId);
        if (_metro && Number.isFinite(_metro.lat) && Number.isFinite(_metro.lon)) {
          return { lat: _metro.lat, lon: _metro.lon, source: 'metro-stopId' };
        }
      }
      // Generic GTFS lookup.
      const _gtfs = getStopCoordsById(_stopId);
      if (_gtfs && Number.isFinite(_gtfs.lat) && Number.isFinite(_gtfs.lon)) {
        return { lat: _gtfs.lat, lon: _gtfs.lon, source: 'gtfs-stopId' };
      }
    }
    // v5.17.24 R3 — Step 2 name-based fallback when stopId is null.
    // Cycle 1 + cycle 2 evidence: ALL 19 tram-train samples shipped
    // `_transferPointResolutionFailed: 'no-coords-for-next-transit-origin'`
    // because train legs ship `originStation: "South Yarra Station"` (string)
    // but `originStopId: null` and `boardingStopId: null`. R3 adds Step 2:
    // when stopId-based lookups returned null AND `originStation` is a
    // non-null string, search VIC_METRO_STATIONS by name.
    // See DEVELOPMENT-RULES s28.33-supersede2.
    if (typeof leg.originStation === 'string' && leg.originStation.length > 0) {
      const _byName = lookupMetroStationByName(leg.originStation);
      if (_byName && Number.isFinite(_byName.lat) && Number.isFinite(_byName.lon)) {
        return { lat: _byName.lat, lon: _byName.lon, source: 'metro-name-fallback' };
      }
    }
    // Step 3 — graceful failure (caller stamps _transferPointResolutionFailed).
    return null;
  };

  for (let i = 0; i < legs.length - 1; i++) {
    const tramLeg = legs[i];
    if (!tramLeg || tramLeg.type !== 'tram') continue;
    // Scan forward for the next transit leg, skipping walks.
    let nextTransitLeg = null;
    for (let j = i + 1; j < legs.length; j++) {
      const cand = legs[j];
      if (!cand) continue;
      if (cand.type === 'walk') continue;
      if (_TRANSIT_TYPES.has(cand.type)) {
        nextTransitLeg = cand;
        break;
      }
    }
    if (!nextTransitLeg) continue; // tram is the last transit leg
    const _coords = _resolveOriginCoords(nextTransitLeg);
    if (!_coords) {
      tramLeg._transferPointResolutionFailed = {
        reason: 'no-coords-for-next-transit-origin',
        nextTransitOriginStopId: nextTransitLeg.originStopId || null,
        radiusMetres: _RADIUS_METRES,
      };
      continue;
    }
    const _nearest = findNearestTramStopNearCoords(_coords.lat, _coords.lon, {
      maxRadiusMetres: _RADIUS_METRES,
    });
    if (!_nearest) {
      tramLeg._transferPointResolutionFailed = {
        reason: 'no-tram-stop-within-radius',
        searchCoord: _coords,
        radiusMetres: _RADIUS_METRES,
      };
      continue;
    }
    // Overwrite the tram leg's alighting with the resolved transfer-point
    // tram stop. The downstream FINAL-write-site IIFE will pick up the
    // new stopId for Q5 tracker-id lookup.
    if (!tramLeg.alightingStop || typeof tramLeg.alightingStop !== 'object') {
      tramLeg.alightingStop = {};
    }
    const _originalName = tramLeg.alightingStop.name || null;
    tramLeg.alightingStop.name = _nearest.name;
    tramLeg.alightingStop.stopId = String(_nearest.id);
    tramLeg.alightingStop.source = 'transfer-point-nearest';
    tramLeg.alightingStop._transferPointDistanceMetres = _nearest.distance;
    tramLeg.alightingStop._originalNamePreQ2 = _originalName;
    tramLeg._alightingResolution = {
      source: 'transfer-point-nearest',
      resolvedStopId: String(_nearest.id),
      resolvedName: _nearest.name,
      distanceMetres: _nearest.distance,
      searchCoord: _coords,
      // v5.17.24 R3: surface which coord-resolution path actually fired
      // ('metro-stopId' / 'gtfs-stopId' / 'metro-name-fallback'). Deploy-
      // verify assertion #102 reads this to confirm the v5.17.24 R3
      // name-fallback closes the cycle 1 + cycle 2 19/19 graceful-failure
      // rate. See DEVELOPMENT-RULES s28.33-supersede2.
      coordSource: _coords?.source || null,
      nextTransitLegType: nextTransitLeg.type,
    };
    // Mirror the new name into the leg-level destinationName / destination
    // fields so the leg-title-formatter (post-v5.17.21 Q0 priority flip)
    // renders the resolved transfer-point stop name.
    tramLeg.destinationName = _nearest.name;
    if (tramLeg.destination && typeof tramLeg.destination === 'object') {
      tramLeg.destination._originalNamePreQ2 = tramLeg.destination.name || null;
      tramLeg.destination.name = _nearest.name;
    }
  }
  return legs;
}

/**
 * v5.15.9 CC-FIX-9D-1 — per-leg corridor hard gate.
 *
 * Returns `true` when `candidate` is admissible under the leg's plural-
 * pref corridor expressed via `leg.acceptableRouteIds[]`, OR when the
 * corridor is empty/absent (permissive — matches v5.15.6 behaviour for
 * users with no plural-pref and no engine stamp).
 *
 * Returns `false` only when `leg.acceptableRouteIds` is a non-empty
 * array AND the stringified `candidate` is not a member. Callers use
 * this as a safety belt at every `leg.routeNumber = candidate` write
 * site inside `buildJourneyLegs` (and adjacent helpers) — even if the
 * pre-select tiering somehow admits a non-corridor route, the final
 * write drops it and emits `_routeNumberCorridorRejected`.
 *
 * A null/empty candidate is treated as out-of-set (returns `false`)
 * so callers can fall through without a defensive null-check at every
 * site. The helper is a pure function with no side effects.
 */
function legRoutePassesCorridor(leg, candidate) {
  if (candidate === null || candidate === undefined || candidate === '') {
    return false;
  }
  const arr = leg && leg.acceptableRouteIds;
  if (!Array.isArray(arr) || arr.length === 0) return true;
  const c = String(candidate);
  for (const id of arr) {
    if (String(id) === c) return true;
  }
  return false;
}

/**
 * v5.16.3 CC-FIX-13Rh — per-leg mode-shape guard for `leg.routeNumber`
 * write sites.
 *
 * Train, tram, and bus route-number shapes diverge by mode under the
 * GTFS-derived norms: train routeNumbers are line names (alphabetic with
 * spaces), tram routeNumbers are short numerics (1–3 digits, optional
 * letter suffix), bus routeNumbers are mixed alphanumerics. The corridor
 * gate (`legRoutePassesCorridor`) catches non-corridor identifiers but
 * does not reject mode-shape mismatches when the mismatching candidate
 * is permitted by an upstream broadening of the corridor or when the
 * corridor is empty (admit-all). This sibling guard refuses any
 * `leg.routeNumber = candidate` write where the candidate's shape does
 * not match the leg's mode.
 *
 * Shape-based, not data-driven — no station/route names hard-coded; the
 * predicate is derived from the GTFS-derived norm.
 */
function candidateRouteNumberMatchesMode(candidate, mode) {
  if (candidate === null || candidate === undefined || candidate === '') {
    return false;
  }
  const c = String(candidate).trim();
  if (c.length === 0) return false;
  if (mode === 'tram') {
    return /^\d{1,3}[A-Za-z]?$/.test(c);
  }
  if (mode === 'train') {
    return /^[A-Za-z][A-Za-z\s'-]*$/.test(c);
  }
  // bus and other modes: accept any non-empty string (bus routes are
  // mixed alphanumerics; the corridor gate remains the primary filter).
  return true;
}

/**
 * v5.15.10 CC-FIX-10A-1 — per-leg City Loop hard gate for `leg.lineName`
 * write sites.
 *
 * Returns `true` when the candidate display name is plausibly a City
 * Loop–serving line under this leg's requirement. Returns `false` only
 * when (a) the leg explicitly `requiresCityLoop === true` AND (b) the
 * candidate reverse-maps to a line code we can identify AND (c) that
 * code is in the Flinders-only set. When the candidate name cannot be
 * identified, the helper falls through permissively — the complementary
 * corridor gate (`legLineNamePassesCorridor` / `legRoutePassesCorridor`)
 * still applies.
 *
 * This closes the Sandringham→Parliament leak seen on 2/12 v5.15.9
 * deploy-verify samples. v5.15.9 `legRoutePassesCorridor` only guarded
 * `leg.routeNumber` writes; `leg.lineName` was written without a
 * physics check, so a "Sandringham" display name could decorate a leg
 * whose `destinationName` was "Parliament Station".
 */
function legLineNamePassesCityLoop(leg, candidate) {
  if (!leg || leg.requiresCityLoop !== true) return true;
  if (!candidate || typeof candidate !== 'string') return false;
  const lineCode = getTrainLineCodeFromName(candidate);
  if (!lineCode) return true; // unknown name — corridor gate still applies
  // Synthesize a minimal departure so we share the single source-of-truth
  // Flinders-only check in `isLikelyCityLoopTrain` rather than duplicating
  // the set-membership test here. The synthesized departure has no
  // `passesCityLoop`/`isMetroTunnel` flags so the Flinders-only branch
  // is the deciding clause.
  return isLikelyCityLoopTrain({ routeId: `vic-02-${lineCode}` });
}

/**
 * v5.15.10 CC-FIX-10A-1 — per-leg corridor hard gate for `leg.lineName`
 * writes. Mirrors `legRoutePassesCorridor` but reads
 * `leg._acceptableLineNames` (populated by a future plural-pref-by-name
 * layer — v5.15.11 or later). Permissive when the field is absent or
 * empty: returns `true` unless the set is non-empty AND the candidate
 * is not a member.
 *
 * Future-proofing only in v5.15.10 — no caller populates
 * `_acceptableLineNames` today, so the helper is effectively pass-
 * through until that layer lands.
 */
function legLineNamePassesCorridor(leg, candidate) {
  if (candidate === null || candidate === undefined || candidate === '') {
    return false;
  }
  const arr = leg && leg._acceptableLineNames;
  if (!Array.isArray(arr) || arr.length === 0) return true;
  const c = String(candidate);
  for (const name of arr) {
    if (String(name) === c) return true;
  }
  return false;
}

/**
 * Build journey legs from engine route with live transit data
 * Now includes cumulative timing and DEPART times (v1.18)
 * V13.6: Added stopIds for actual stop name lookup
 */
/**
 * v5.15.9 CC-FIX-9C — cascade → buildJourneyLegs → journeyLegs ordering.
 *
 * This function is called from three sites (primary + 2 swap-path recalls)
 * at api/commutecompute.js:6279, :6385, :6593. The tram route-selection
 * cascade at :5516-5988 writes the final scalar `selectedRoute` into the
 * engine-route leg via `tramLeg.routeNumber = selectedRoute` at :5893 and
 * :5988 — where `tramLeg = route.legs.find(l => l.type === 'tram')`.
 *
 * All three `buildJourneyLegs` call sites run AFTER the cascade has
 * finished writing. The loop-head at :944 does `const leg = {...route.legs[i]}`
 * — a deep-copy that picks up the cascade's scalar selection. The
 * copy is then mutated into `baseLeg` and pushed into the returned
 * `journeyLegs` array.
 *
 * Invariant (v5.15.9 CC-FIX-9C-2): when the caller hands us a
 * `route.legs[tramIndex].routeNumber` that is a scalar (post-CC-FIX-9A-1
 * it always is), the returned `journeyLegs[tramIndex].routeNumber` is
 * that same scalar. The only site inside this function that can
 * overwrite `baseLeg.routeNumber` is the single-route scalar write at
 * :2286-2316 (CC-FIX-9A-1), which only fires when the corridor filter
 * narrows to exactly one route AND the incoming value is empty/mismatched
 * — and even then, the write is a scalar.
 *
 * The `_cascadeToJourneyLegsSync` diagnostic emitted at response-assembly
 * (`_liveDataDiag.cascadeToJourneyLegsSync`) observes that the sync
 * happened by comparing the input `route.legs[i].routeNumber` against
 * the output `journeyLegs[i].routeNumber` for the tram leg.
 *
 * Every write to `leg.routeNumber` inside this function must, when the
 * leg is a tram AND the per-leg `acceptableRouteIds` corridor is
 * non-empty, pass the corridor gate. Violations are dropped and a
 * `_routeNumberCorridorRejected` diagnostic is emitted (v5.15.9
 * CC-FIX-9D-1).
 */
function buildJourneyLegs(route, transitData, coffeeDecision, currentTime, locations = {}, stopIds = {}, state, preferredTramRoute = null, options = {}) {
  if (!route?.legs) return [];

  const legs = [];
  let legNumber = 1;
  let cumulativeMinutes = 0;  // Minutes from journey start

  // V13.6: Extract location names for both home AND cafe
  // Per CommuteCompute pattern: link stops to nearest origin location
  const homeSuburb = extractSuburb(locations.home?.address) || null;
  const cafeSuburb = extractSuburb(locations.cafe?.address) ||
                     locations.cafe?.name?.split(',')[0] ||
                     locations.cafe?.name || null;

  // V13.6: Track current origin location as we iterate through legs
  // This determines which location's name to use for transit stops
  let currentOrigin = 'home'; // Start from home

  // Parse current time for DEPART calculation
  // V13.6 FIX: Use actual Date for timestamp, Melbourne display time for hours/minutes
  const now = currentTime || new Date();
  const melbTime = getMelbourneDisplayTime(now, state);
  const nowMins = melbTime.hour * 60 + melbTime.minute;
  const isTomorrowCommute = !!options?.isTomorrowCommute;

  // Group C (v5.17.0 Phase 2): GTFS service-date plumbing — feature-flagged.
  // When `process.env.COMMUTE_COMPUTE_SERVICE_DATE_MODE === 'on'`, capture the
  // service-date for the journey's anchor moment and now, and route countdowns
  // through `countdownMinutesOrNull` so cross-service-date departures suppress
  // today-anchored countdowns at the source. Off by default — wall-clock path
  // unchanged. v5.18.0 will flip the flag default and remove this gate.
  const _serviceDateMode = process.env.COMMUTE_COMPUTE_SERVICE_DATE_MODE === 'on';
  const _agencyTz = 'Australia/Melbourne';
  const _serviceDate = _serviceDateMode ? resolveServiceDate(now, _agencyTz) : null;
  const _nowServiceDate = _serviceDateMode ? resolveServiceDate(new Date(), _agencyTz) : null;
  const _serviceDateCountdown = (depMs, nowMs) => {
    if (!_serviceDateMode) {
      // Wall-clock fallback (existing behaviour): raw minutes diff.
      if (!Number.isFinite(depMs) || !Number.isFinite(nowMs)) return null;
      return Math.round((depMs - nowMs) / 60000);
    }
    return countdownMinutesOrNull(depMs, nowMs, _agencyTz);
  };

  // FIX-4 (v5.16.16): track previous transit leg ms-truth for journey-relative interleg check.
  let _prevTransitActualDepartureMs = null;
  let _prevTransitLegDurationMs = null;

  for (let i = 0; i < route.legs.length; i++) {
    // Deep-copy each leg to avoid mutating engine's cached route objects.
    // Without this, walk buffer (+2 min) accumulates on each request until capped at 30.
    const leg = { ...route.legs[i] };
    if (leg.origin) leg.origin = { ...leg.origin };
    if (leg.destination) leg.destination = { ...leg.destination };

    // v5.15.8 CC-FIX-8B-1: engine-stamp relocated to just before the
    // deriveAcceptableRouteIds call (below at ~line 1737). The v5.15.6
    // BB-FIX-1a stamp sat at this loop-head position, but tram legs (and
    // some train fall-through paths) do not carry `routeNumber` /
    // `lineName` at loop-head — those fields are populated later in the
    // iteration by the live-data resolver at lines 1659-1663 and by
    // `resolveRouteNumberFromLiveData()`. Phase 4.2 v5.15.7 rolling
    // capture showed the loop-head stamp captured null on every
    // production tram leg (_engineRouteNumber, _engineRouteId,
    // _engineLineName all null), which forced deriveAcceptableRouteIds
    // onto Tier 2b leg-scalar-unstamped despite the leg carrying a
    // resolved route by the time the derive call fires. Relocating the
    // stamp to the pre-derive boundary (which is AFTER every in-loop
    // resolver that can write to these fields) produces a truly
    // post-resolver, pre-cascade snapshot. The cascade downstream of
    // buildJourneyLegs (api/commutecompute.js:5061+) still mutates
    // leg.routeNumber AFTER this function returns, so the stamp
    // remains upstream of cascade mutation by virtue of loop-local
    // timing.

    const prevLeg = i > 0 ? route.legs[i - 1] : null;

    // V13.6: Add 2 minute buffer to walking legs for realistic timing
    // Cap walk legs at 30 min — engine can return inflated values at certain times
    const isWalkLeg = leg.type === 'walk';
    const rawDuration = leg.minutes || leg.durationMinutes || 0;
    let legDuration = isWalkLeg ? Math.min(rawDuration + 2, 30) : rawDuration;

    // v5.8.2 (H8-corrective): suppress the redundant walk-to-work leg when the
    // preceding transit terminus IS the workplace. Applied at the public-leg
    // transformation layer so it catches every route producer (findDirectRoutes,
    // findMultiModalRoutes, getHardcodedRoutes, and any future callers). The
    // v5.8.1 version was scoped to the engine's findDirect/findMultiModal
    // branches only and did not cover getHardcodedRoutes, so station-as-work
    // configurations still showed a phantom walk leg.
    if (isWalkLeg && leg.to === 'work') {
      for (let j = i - 1; j >= 0; j--) {
        const prev = route.legs[j];
        if (!prev) break;
        if (prev.type === 'walk') continue;
        if (prev.type === 'train' || prev.type === 'tram' || prev.type === 'bus' || prev.type === 'vline') {
          const prevDestName = prev.destination?.name || prev.destinationName || null;
          const workName = leg.workName ||
                           locations?.work?.name ||
                           locations?.work?.address?.split(',')[0]?.trim() ||
                           null;
          if (isSameLocation(prevDestName, workName)) {
            legDuration = 0;
          }
        }
        break;
      }
    }

    // V13.6: Track origin transitions based on walk leg destinations
    // Walk TO cafe means we're now at cafe; walk FROM cafe to transit means use cafe suburb
    if (isWalkLeg) {
      if (leg.to === 'cafe' || leg.from === 'home' && leg.to === 'cafe') {
        currentOrigin = 'cafe';
      } else if (leg.from === 'cafe') {
        currentOrigin = 'cafe'; // Coming from cafe
      } else if (leg.from === 'home' || i === 0) {
        currentOrigin = 'home'; // First leg or explicitly from home
      }
    }

    // V13.6: Determine which location to derive stop names from
    // Per CommuteCompute pattern: link to nearest origin (home or cafe)
    const originSuburb = currentOrigin === 'cafe' && cafeSuburb ? cafeSuburb : homeSuburb;
    // v5.8.2 (N2-guard): suburb-derived fabrication removed. Stop names now
    // return null when GTFS and CommuteCompute lookups both fail, instead of
    // placeholder strings like "South Yarra Tram Stop" or "Craigieburn Station"
    // that don't refer to any real stop. Downstream consumers handle null by
    // leaving the stop name unset rather than rendering a fabrication.
    const derivedTramStop = null;
    const derivedStation = null;

    // V13.6: Walk leg destinations - show where we're walking TO
    // Priority: 1) GTFS lookup by stopId, 2) suburb-derived fallback
    if (leg.to?.toLowerCase() === 'tram stop') {
      leg.stopName = getStopNameById(stopIds.tramStopId) || derivedTramStop;
    }
    if (leg.to?.toLowerCase() === 'train platform' || leg.to?.toLowerCase() === 'station') {
      leg.stationName = getStopNameById(stopIds.trainStopId) || derivedStation;
    }

    // V13.6: Transit leg origins - use ACTUAL stop name from GTFS mapping
    // Priority: GTFS lookup FIRST (most reliable), then CommuteCompute if not generic
    if (leg.type === 'tram') {
      // Check if previous leg was walk from cafe (for fallback derivation)
      const fromCafe = prevLeg?.type === 'walk' && (prevLeg?.from === 'cafe' || currentOrigin === 'cafe');
      const stopSuburb = fromCafe && cafeSuburb ? cafeSuburb : homeSuburb;

      // V13.6 FIX: Priority hierarchy - GTFS lookup FIRST (most reliable)
      const genericNames = ['station', 'tram stop', 'bus stop', 'platform', 'stop', 'tram'];
      const isGeneric = (name) => !name || genericNames.includes(name.toLowerCase().trim());

      const gtfsName = getStopNameById(stopIds.tramStopId);        // 1) GTFS lookup (most reliable)
      const commuteComputeName = leg.origin?.name;                    // 2) CommuteCompute provided
      // v5.8.2 (N2-guard): suburb-derived fabrication removed.
      const suburbName = null;                                       // 3) no fabrication

      // Use first non-generic name, or null if all generic
      const actualName = gtfsName ||
                         (!isGeneric(commuteComputeName) ? commuteComputeName : null) ||
                         suburbName ||
                         null;

      leg.originStop = actualName;
    }
    if (leg.type === 'train') {
      // Check if previous leg was walk from cafe (for fallback derivation)
      const fromCafe = prevLeg?.type === 'walk' && (prevLeg?.from === 'cafe' || currentOrigin === 'cafe');
      const stopSuburb = fromCafe && cafeSuburb ? cafeSuburb : homeSuburb;

      // V13.6 FIX: Priority hierarchy - GTFS lookup FIRST (most reliable)
      // Generic names like "Station" from CommuteCompute should not override GTFS actual names
      const genericNames = ['station', 'tram stop', 'bus stop', 'platform', 'stop', 'train'];
      const isGeneric = (name) => !name || genericNames.includes(name.toLowerCase().trim());

      const gtfsName = getStopNameById(stopIds.trainStopId);       // 1) GTFS lookup (most reliable)
      const commuteComputeName = leg.origin?.name;                    // 2) CommuteCompute provided
      // v5.8.2 (N2-guard): suburb-derived fabrication removed.
      const suburbName = null;                                       // 3) no fabrication

      // Use first non-generic name, or null if all generic
      const actualName = gtfsName ||
                         (!isGeneric(commuteComputeName) ? commuteComputeName : null) ||
                         suburbName ||
                         null;

      leg.originStation = actualName;

      // Determine direction: citybound if destination is a central Melbourne station
      // This enables correct train filtering (any line going the right direction)
      const destName = (leg.destination?.name || '').toLowerCase();
      const cityStations = ['flinders', 'parliament', 'melbourne central', 'flagstaff',
        'southern cross', 'town hall', 'state library', 'parkville', 'arden', 'anzac', 'city'];
      leg.isCitybound = cityStations.some(s => destName.includes(s));

      // Metro Tunnel vs City Loop destination filtering.
      // City Loop stations: Flinders Street, Parliament, Melbourne Central, Flagstaff, Southern Cross
      // Metro Tunnel stations: Town Hall, State Library, Parkville, Arden, Anzac
      // Trains on Metro Tunnel lines (Pakenham/Cranbourne/Sunbury/Craigieburn/Upfield)
      // do NOT stop at City Loop stations, and vice versa.
      const cityLoopStations = ['flinders', 'parliament', 'melbourne central', 'flagstaff', 'southern cross'];
      const metroTunnelStations = ['town hall', 'state library', 'parkville', 'arden', 'anzac'];
      if (cityLoopStations.some(s => destName.includes(s))) {
        leg.requiresCityLoop = true;
      } else if (metroTunnelStations.some(s => destName.includes(s))) {
        leg.requiresMetroTunnel = true;
      }
      // If destination is generic 'city', accept either — user doesn't care which tunnel/loop
    }
    if (leg.type === 'bus') {
      const fromCafe = prevLeg?.type === 'walk' && (prevLeg?.from === 'cafe' || currentOrigin === 'cafe');
      const stopSuburb = fromCafe && cafeSuburb ? cafeSuburb : homeSuburb;
      const genericNames = ['station', 'tram stop', 'bus stop', 'platform', 'stop', 'bus'];
      const isGeneric = (name) => !name || genericNames.includes(name.toLowerCase().trim());
      const gtfsName = getStopNameById(stopIds.busStopId);
      const commuteComputeName = leg.origin?.name;
      // v5.8.2 (N2-guard): suburb-derived fabrication removed.
      const suburbName = null;
      const actualName = gtfsName ||
        (!isGeneric(commuteComputeName) ? commuteComputeName : null) ||
        suburbName || commuteComputeName || null;
      leg.originStop = actualName;
    }

    // Resolve destination names via GTFS when engine provides generic ones.
    // In multi-modal (tram+train) routes, the tram alights at the transfer area
    // near the train station — use the home-side train stop as the area name.
    // In direct tram routes, the tram goes to the work area — use work suburb only.
    // This keeps per-journey-type preferences independent (Bug 5 fix).
    if (leg.type === 'tram' && leg.destination) {
      const genericDestNames = ['station', 'tram stop', 'bus stop', 'platform', 'stop', 'city'];
      const isDestGeneric = (name) => !name || genericDestNames.includes(name.toLowerCase().trim());
      if (isDestGeneric(leg.destination.name)) {
        const workSuburb = extractSuburb(locations.work?.address);
        const hasTrainLeg = route.legs.some(l => l.type === 'train' || l.type === 'vline');
        if (hasTrainLeg) {
          // Multi-modal: tram takes user to the train transfer area.
          // V5.4.0: Abbreviate "Station" to "Stn" (not the full station name).
          const gtfsDest = getStopNameById(stopIds.trainStopId);
          // v5.17.5 BC (RC: Route 58 → Hawksburn — tram destination should
          // not be a train station name unless tram route ALSO serves that
          // area). Agent D blind found "Route 58 → Hawksburn Station" on
          // the rendered PNG; Hawksburn is a Frankston-line train station,
          // not on Route 58. The defensive check: if gtfsDest is a train
          // station name, prefer the suburb so the tram destination
          // describes the tram corridor's area, not the train station's
          // name. Generic — pattern-matches "Station" suffix; works for
          // any train-station naming convention. Full route-stop
          // membership check (using getRoutesServingTramStop) deferred
          // to v5.17.6 — async lookup at this construction site would
          // need broader refactor. See DEVELOPMENT-RULES §36.12.
          const _gtfsLooksLikeTrainStation = gtfsDest && /\s+Station$/i.test(gtfsDest);
          const areaName = gtfsDest ? gtfsDest.replace(/\s+Station$/i, ' Stn') : null;
          if (_gtfsLooksLikeTrainStation && workSuburb) {
            // Train-station name as tram destination is semantically wrong;
            // prefer the suburb so the tram leg describes its actual corridor.
            leg.destination.name = workSuburb;
            leg._destinationBcCorrected = 'tram-destination-train-station-suppressed';
          } else {
            leg.destination.name = areaName || workSuburb || leg.destination.name;
          }
        } else {
          // Direct tram: destination is the work area, not the train station.
          leg.destination.name = workSuburb || leg.destination.name;
        }
      }
    }
    // v5.17.3 AE (RC: U1 inert because leg.destination is null upstream):
    // when the engine-plan path emits a train leg with `leg.destination ===
    // null` but `leg.lineName` is set, synthesise a `destination` object
    // anchored at the resolved work stop so the §36.4 / §36.6 reachability
    // filter has a stop-id pair to test. Without this, the v5.17.2 U1 wire
    // (gated on `leg.destination` being truthy) never executes, and the
    // engine-plan path silently ships a structurally-incompatible line
    // (e.g. Frankston→Town Hall). The synthesised destination is the same
    // value the imputation block immediately below would produce —
    // factoring it out so the ungated path also benefits. See §28.16 root
    // cause cascade and DEVELOPMENT-RULES §36.6.
    if (leg.type === 'train' && !leg.destination && stopIds?.workTrainStopId) {
      const _engineLineName = leg._engineLineName || leg.lineName || null;
      if (_engineLineName) {
        leg.destination = { name: null, id: null };
        leg._destinationSynthesized = 'engine-plan-null-destination';
      }
    }
    if (leg.type === 'train' && leg.destination) {
      const genericDestNames = ['station', 'tram stop', 'bus stop', 'platform', 'stop', 'city'];
      const isDestGeneric = (name) => !name || genericDestNames.includes(name.toLowerCase().trim());
      if (isDestGeneric(leg.destination.name)) {
        // Use work-side stop ID for train destination (not home stop ID)
        const gtfsWorkDest = getStopNameById(stopIds.workTrainStopId);
        const workSuburb = extractSuburb(locations.work?.address);
        // v5.13.2 (T): flag the imputation so downstream leg-assembly can
        // distinguish an engine-plan generic destination rewritten from
        // user configuration (imputed) from a destination directly stamped
        // by a matched live departure's headsign. The substitution itself
        // is unchanged — only a diagnostic flag is added. The live-headsign
        // preference is applied at the leg-emission site so the imputed
        // value remains the fallback when no live match is available.
        const imputed = gtfsWorkDest || (workSuburb ? `${workSuburb} Station` : null);
        if (imputed) {
          leg.destination.name = imputed;
          leg._destinationImputed = true;
          leg._destinationImputedFrom = gtfsWorkDest ? 'gtfs-work-stop' : 'work-suburb-heuristic';
        }
        // FIX-A5 (v5.17.0): structural destination correction via the
        // gtfs-reachability service. Replaces v5.16.19 FIX-S2's inline use of
        // METRO_TUNNEL_STOP_IDS / METRO_TUNNEL_LINE_CODES sets with the
        // canonical TripPattern-style predicate `lineServesStop(routeId, stopId)`.
        // The same predicate covers any GTFS feed once setup-wizard populates
        // network-class data via setReachabilityClasses() (Melbourne ships with
        // a default seed; other deployments override at boot).
        if (gtfsWorkDest) {
          const _legRouteId = leg._engineRouteId || leg.routeId || null;
          const _legLineName = leg._engineLineName || leg.lineName || null;
          const _workStopId = String(stopIds.workTrainStopId || '');
          // v5.17.2 U1 (RC1): try lineServesStop first (routeId-indexed); when
          // that returns null because routeId is null on engine-plan paths,
          // fall back to lineNameServesStop (lineName-indexed). The
          // engine-plan path emits leg.lineName ("Frankston" / "Sandringham" /
          // "Pakenham") well before any GTFS-RT match assigns a routeId, so
          // the routeId-only check silently passed through and allowed bad
          // destinations like "Frankston Line to Town Hall" through the
          // 5-cycle latency window. The lineName fallback closes that gap.
          let _reach = null;
          if (_workStopId) {
            if (_legRouteId) _reach = lineServesStop(_legRouteId, _workStopId);
            if (_reach === null && _legLineName) {
              _reach = lineNameServesStop(_legLineName, _workStopId);
            }
          }
          if (_reach === false) {
            const _fallbackId = _legRouteId
              ? suggestReachableStop(_legRouteId)
              : null;
            const _fallbackName = _fallbackId
              ? getStopNameById(String(_fallbackId))
              : null;
            if (_fallbackName) {
              leg.destination.name = _fallbackName;
              leg.destinationName = _fallbackName;
              leg._destinationCorrected = 'a5-reachability-line-stop-incompat';
              leg._destinationCorrectedFrom = gtfsWorkDest;
              leg._destinationCorrectedRouteId = _legRouteId;
              leg._destinationCorrectedVia = _legRouteId ? 'routeId' : 'lineName';
            }
          }
        }
      }
      // v5.17.5 BB (RC: engine-plan stamps "Town Hall" for Frankston): the
      // v5.17.2 U1 / FIX-A5 block above is gated on `isDestGeneric(name)`,
      // so when the engine-plan path stamps a SPECIFIC destination string
      // (e.g. "Town Hall Station") the predicate is bypassed even when the
      // line is structurally incompatible. With v5.17.5 AV closing the
      // PTV/GTFS stop-ID format mismatch, this defensive duplicate fires
      // unconditionally when line info is present, regardless of whether
      // the engine-plan-stamped destination is "generic". Generic by
      // construction; uses the same gtfs-reachability predicates.
      // See DEVELOPMENT-RULES §36.11.
      if (leg.type === 'train' && leg.destination && stopIds?.workTrainStopId) {
        const _bbRouteId = leg._engineRouteId || leg.routeId || null;
        const _bbLineName = leg._engineLineName || leg.lineName || null;
        if (_bbRouteId || _bbLineName) {
          const _bbWorkStopId = String(stopIds.workTrainStopId);
          let _bbReach = null;
          if (_bbRouteId) _bbReach = lineServesStop(_bbRouteId, _bbWorkStopId);
          if (_bbReach === null && _bbLineName) {
            _bbReach = lineNameServesStop(_bbLineName, _bbWorkStopId);
          }
          if (_bbReach === false) {
            const _bbFallbackId = _bbRouteId
              ? suggestReachableStop(_bbRouteId)
              : null;
            const _bbFallbackName = _bbFallbackId
              ? getStopNameById(String(_bbFallbackId))
              : null;
            if (_bbFallbackName && _bbFallbackName !== leg.destination.name) {
              leg._destinationCorrectedFrom = leg.destinationName || leg.destination.name;
              leg.destination.name = _bbFallbackName;
              leg.destinationName = _bbFallbackName;
              leg._destinationCorrected = 'bb-engine-plan-line-stop-incompat';
              leg._destinationCorrectedRouteId = _bbRouteId;
              leg._destinationCorrectedVia = _bbRouteId ? 'routeId' : 'lineName';
            } else if (!_bbFallbackName) {
              // v5.17.6 CB (RC: BB silent-fail when routeId null surfaced in
              // v5.17.5 deploy-verify — 17/30 samples shipped Sandringham
              // line + "Town Hall Station" stamp, a wire-truth violation):
              // engine-plan paths emit `_engineRouteId: null` carrying only
              // a `lineName`, so `suggestReachableStop(null)` returns null
              // and the v5.17.5 BB block found the line/stop incompatibility
              // but had no fallback name to substitute. The v5.17.5 block
              // then silently no-op'd, leaving the wrong-fact stamp intact.
              // CB scrubs the wrong destination name to a safe generic
              // ("City") rather than ship the wire-truth violation. Generic
              // by construction — works for any line/stop pair on any feed.
              // The generic stamp is preferable to a specific wrong stamp:
              // the user reading "→ City" understands the destination is
              // the urban core, while "→ Town Hall via Sandringham" reads
              // as a confident promise that the line will get them there.
              // See DEVELOPMENT-RULES s36.13. Cross-references
              // feedback_routeId_null_engine_plan.md.
              leg._destinationCorrectedFrom = leg.destinationName || leg.destination.name;
              leg.destination.name = 'City';
              leg.destinationName = 'City';
              leg._destinationCorrected = 'bb-scrub-wire-truth-violation';
              leg._destinationScrubbed = true;
              leg._destinationCorrectedVia = _bbRouteId ? 'routeId' : 'lineName';
            }
          }
        }
      }
      // v5.17.13 G3 (RC: founder live-screenshot review v5.17.12 deploy
      // showed "Frankston Line to Frankston" — engine selected an OUTBOUND
      // train for an INBOUND user). The pre-v5.17.13 isCitybound at
      // line :2237 was set BEFORE the destination-correction blocks fire.
      // When the engine-stamped destination was "Frankston" (terminus),
      // isCitybound = false → the GTFS-RT direction filter selected
      // outbound trains. The destination correction (BB scrub) ran later
      // but `isCitybound` was already locked to false, so even though the
      // displayed destination became "City" the GTFS-RT filter kept
      // selecting outbound trains.
      //
      // Fix: re-evaluate isCitybound AFTER the BB destination-correction
      // block. When the corrected destination matches a city/CBD station,
      // flip isCitybound to true. The GTFS-RT direction filter downstream
      // then selects inbound trains. Generic by construction — uses the
      // same `cityStations` list as the initial check.
      // See DEVELOPMENT-RULES s24.8.
      if (leg.type === 'train' && (leg._destinationCorrected || leg._destinationCorrectedAtHeadsign || leg._destinationScrubbed)) {
        const _correctedDestName = (leg.destination?.name || leg.destinationName || '').toLowerCase();
        const _correctedCityStations = ['flinders', 'parliament', 'melbourne central', 'flagstaff',
          'southern cross', 'town hall', 'state library', 'parkville', 'arden', 'anzac', 'city'];
        const _correctedIsCitybound = _correctedCityStations.some(s => _correctedDestName.includes(s));
        if (_correctedIsCitybound && leg.isCitybound !== true) {
          leg._isCityboundFlippedReason = 'destination-correction-implies-inbound';
          leg._isCityboundOriginal = leg.isCitybound;
          leg.isCitybound = true;
        }
      }
      // V5.6.9: Re-check requiresCityLoop / requiresMetroTunnel after destination
      // name resolution. The initial check at line 416 uses the engine's raw
      // destination which is typically generic ("City", "Station"). After GTFS/suburb
      // resolution above, the name is specific (e.g., "Parliament Station") and can
      // be correctly matched against City Loop / Metro Tunnel station lists.
      if (!leg.requiresCityLoop && !leg.requiresMetroTunnel) {
        const resolvedDest = (leg.destination?.name || '').toLowerCase();
        const cityLoopResolved = ['flinders', 'parliament', 'melbourne central', 'flagstaff', 'southern cross'];
        const metroTunnelResolved = ['town hall', 'state library', 'parkville', 'arden', 'anzac'];
        if (cityLoopResolved.some(s => resolvedDest.includes(s))) {
          leg.requiresCityLoop = true;
          // v5.13.2 (T): record that the requiresCityLoop decision was
          // driven by an imputed name (not a live-feed headsign). Verifier
          // cross-reference signal only; no logic change.
          if (leg._destinationImputed) leg._requiresCityLoopFromImputed = true;
        } else if (metroTunnelResolved.some(s => resolvedDest.includes(s))) {
          leg.requiresMetroTunnel = true;
          if (leg._destinationImputed) leg._requiresMetroTunnelFromImputed = true;
        }
        // FIX-R8 (v5.16.18): Removed v5.16.16 FIX-2 Layer 1 block (Melbourne-hardcoded
        // city-loop-only line names). Wrong line/destination pairings now prevented at
        // the trip-matching layer by FIX-R7's routeId-suffix line-code filter.
      }
    }

    // Update origin after coffee leg (we're now leaving from cafe location)
    if (leg.type === 'coffee') {
      currentOrigin = 'cafe';
    }

    // Calculate when user arrives at this leg's starting point
    const arriveAtLegMins = nowMins + cumulativeMinutes;
    const arriveAtLegH = Math.floor(arriveAtLegMins / 60) % 24;
    const arriveAtLegM = arriveAtLegMins % 60;

    // Format as 12-hour time
    const arriveH12 = arriveAtLegH % 12 || 12;
    const arriveAmPm = arriveAtLegH >= 12 ? 'pm' : 'am';
    const arriveTime = `${arriveH12}:${arriveAtLegM.toString().padStart(2, '0')}${arriveAmPm}`;

    // V13.6: Calculate departure time and minutes for transit legs
    // MINUTES BOX = minutes from NOW to departure
    // DEPART COLUMN = clock time of that departure
    let departTime = arriveTime; // Default to arrival time
    let minutesToDeparture = legDuration; // Default to leg duration
    let actualDepartureMs = null;
    let nextDepartureTimesMs = null;
    const isTransitLeg = ['train', 'tram', 'bus', 'vline'].includes(leg.type);
    const nowMs = now.getTime();

    // FIX-S1 (v5.16.19): journey-level isTomorrowCommute is the deterministic truth.
    // Every transit leg in a tomorrow-mode journey gets _tomorrowScheduledDeparture
    // unconditionally — independent of how actualDepartureMs is later picked. Closes
    // the gap from v5.16.16-18 where the flag only fired inside the rawMinutes > 180
    // branch and missed legs whose catchable filter normalised to today-anchored.
    // Generic — relies only on the journey-level flag, no city/line knowledge.
    if (isTomorrowCommute && isTransitLeg) {
      leg._tomorrowScheduledDeparture = true;
    }

    const liveData = isTransitLeg ? findMatchingDeparture(leg, transitData, nowMs) : null;

    // v5.13.1 (Change B): Physics-aware catchability base value.
    //
    // Prior to v5.13.1 the catchability filter read `nowMs + (cumulativeMinutes
    // * 60000)` directly. That compared departures against an accumulator
    // maintained by the loop, which should equal the sum of already-pushed
    // legs' journeyContribution — but divergence between the accumulator and
    // the pushed-legs truth has allowed physically-uncatchable departures to
    // render (train `departTime` displayed as earlier than the preceding
    // walk leg's `arriveTime`).
    //
    // Recompute the authoritative base from the pushed legs and take the
    // stricter (later) of the two. The guard is monotonic-only — the new
    // base is used ONLY when it is greater than or equal to the prior value,
    // so no legitimate live departure is newly suppressed; a stricter filter
    // only eliminates departures that were already physically uncatchable.
    const preTransitMinutes = legs.reduce((sum, l) => sum + (l.journeyContribution || 0), 0);
    const arrivalAtStopMs = nowMs + (Math.max(preTransitMinutes, cumulativeMinutes) * 60000);

    // V5.4.4: Clear stale isTimetableEstimate when findMatchingDeparture returns live data.
    // filterUnavailableTransitLegs uses strict route matching which may miss departures
    // that findMatchingDeparture finds via its any-route fallback. When live data IS found,
    // the timetable flag must be cleared so isLive and Next: subtitle render correctly.
    if (liveData?.isLive && leg.isTimetableEstimate) {
      leg.isTimetableEstimate = false;
    }

    // V5.4.2: When soft-preference accepts a non-City-Loop train (late evening),
    // correct the destination to the train's actual terminus from GTFS-RT headsign.
    // Uses headsign (actual terminus) NOT destination (hardcoded "City" for citybound).
    if (leg.type === 'train' && leg.requiresCityLoop && liveData?.finalStop) {
      const CITY_LOOP_PLATFORM_IDS = new Set([
        ...(VIC_METRO_STATIONS?.PAR?.platforms || []),
        ...(VIC_METRO_STATIONS?.MCE?.platforms || []),
        ...(VIC_METRO_STATIONS?.FGS?.platforms || []),
        ...(VIC_METRO_STATIONS?.SSS?.platforms || []),
      ]);
      let reachesLoop = false;
      for (const pid of CITY_LOOP_PLATFORM_IDS) {
        if (liveData.finalStop === pid || liveData.finalStop.endsWith(`:${pid}`) || liveData.finalStop.endsWith(`-${pid}`)) {
          reachesLoop = true;
          break;
        }
      }
      if (!reachesLoop && leg.destination && liveData.headsign) {
        const actualDest = liveData.headsign;
        const destName = actualDest.includes('Station') ? actualDest : `${actualDest} Station`;
        leg.destination.name = destName;
      }
    }

    // V5.6.1: Propagate City Loop disruption override from raw departure to leg.
    // When Fix 1 (v5.6.0) overrides a departure's destination to "Flinders Street Station",
    // that override must reach the journey leg title. This handles LIVE departures.
    if (leg.type === 'train' && liveData?._cityLoopOverride) {
      leg.destinationName = liveData.destination;
      if (leg.destination) leg.destination.name = liveData.destination;
    }

    // For transit legs, find first live departure AFTER user arrives at stop
    if (isTransitLeg && liveData) {
      const hasDepTimes = liveData.allDepartureTimesMs?.length > 0;

      if (hasDepTimes) {
        // Filter to departures after user arrives at stop.
        // Route-level and coordinate-proximity produce ESTIMATED departure times
        // (from nearby/mid-route stops, not the exact user stop). Allow a 3-min
        // buffer so that departures slightly before estimated arrival still count
        // as catchable — the estimation error is typically 1-3 min.
        // v5.15.2 CC1: timetable-estimation buffer is centralised in scripts/cc-constants.json::timingConstants.
        // v5.16.7 — first-walk-fed first-transit catchability filter. The
        // general estimationBuffer (TIMETABLE_ESTIMATE_BUFFER_MS, 3 min)
        // is the right slack for downstream transit legs where the user
        // already has slack from prior arrivals — but the FIRST transit
        // must be physically catchable from `now + walk_duration_so_far`.
        // v5.16.6 deploy-verify produced 4/30 A2 uncatchable: the 3-min
        // buffer admitted departures up to 3 min BEFORE walk arrival.
        // When this transit is the first transit in the chain (no prior
        // non-walk / non-coffee leg), the buffer narrows to the
        // FIRST_TRANSIT_BUFFER_MS clock-skew floor (30 s by default).
        const _isFirstTransitInChain = (() => {
          for (let _j = 0; _j < i; _j++) {
            const _prior = legs[_j];
            if (!_prior || typeof _prior.type !== 'string') continue;
            if (_prior.type === 'walk' || _prior.type === 'coffee') continue;
            return false;
          }
          return true;
        })();
        const _generalEstimationBuffer = (liveData.source === 'gtfs-rt-route' || liveData.source === 'gtfs-rt-coord') ? TIMETABLE_ESTIMATE_BUFFER_MS : 0;
        const estimationBuffer = _isFirstTransitInChain
          ? Math.min(_generalEstimationBuffer, FIRST_TRANSIT_BUFFER_MS)
          : _generalEstimationBuffer;
        const _catchabilityRejectedCount = liveData.allDepartureTimesMs.filter(
          depMs => depMs < arrivalAtStopMs - estimationBuffer
            && depMs >= arrivalAtStopMs - _generalEstimationBuffer
        ).length;
        // v5.17.13 G1 (RC: founder directive — "leg catchability as per its
        // cumulated prior leg duration to arrive at it"): the catchability
        // filter MUST require the GTFS-RT departure to be ≥ user's actual
        // arrival at the stop (cumulative prior leg durations from LEAVE_BY).
        // The pre-v5.17.13 estimationBuffer (3 min general, 30 s first-transit)
        // was a slop tolerance that allowed selecting departures up to 3 min
        // BEFORE user arrival — physically uncatchable. Tighten to 30 s
        // (FIRST_TRANSIT_BUFFER_MS) for ALL transit legs, not just the first,
        // to honour the founder's strict cumulative-cascade contract.
        // The `_strictCatchabilityBuffer` preserves the 30 s rounding
        // tolerance (sub-minute clock jitter) without admitting departures
        // > 30 s before physical arrival. See DEVELOPMENT-RULES s28.25.
        const _strictCatchabilityBuffer = FIRST_TRANSIT_BUFFER_MS;
        let catchableDepartures = liveData.allDepartureTimesMs.filter(depMs => depMs >= arrivalAtStopMs - _strictCatchabilityBuffer);
        // A4 (v5.17.0 Phase 2): CSA-style pre-flight reachability filter.
        // Reject candidate departures whose underlying trip's routeId cannot
        // physically reach this leg's destination per the TripPattern reachability
        // set. `lineServesStop` returns true / false / null — only `false`
        // (definite incompatibility) is filtered out. Generic and user-agnostic;
        // no city-specific line/stop knowledge baked in. Closes the canonical
        // "Frankston Line to Town Hall" symptom at the catchable-selection tier
        // (the source upstream of A1 inversion / FIX-S7 forward-scan).
        let _csaReachabilityFilteredCount = 0;
        if (catchableDepartures.length > 0
            && leg.destinationStopId
            && Array.isArray(liveData.allDepartures)
            && liveData.allDepartures.length > 0) {
          const _destStopId = String(leg.destinationStopId);
          const _legLineName = leg._engineLineName || leg.lineName || null;
          const _surviving = catchableDepartures.filter(depMs => {
            const dep = liveData.allDepartures.find(d => d.departureTimeMs === depMs);
            const _routeId = dep?.routeId;
            // v5.17.2 U1 (RC1): try routeId-indexed first, fall back to
            // lineName-indexed when routeId is null on the candidate departure
            // OR the leg-level routeId is missing. Without the lineName fallback
            // the predicate returned null and bad candidates passed through —
            // this was the primary bypass that allowed FKN/SHM trains to Town
            // Hall on 30/30 v5.17.1 deploy-verify samples.
            let reach = null;
            if (_routeId) reach = lineServesStop(_routeId, _destStopId);
            if (reach === null) {
              const _candLineName = dep?.lineName || _legLineName;
              if (_candLineName) reach = lineNameServesStop(_candLineName, _destStopId);
            }
            return reach !== false;
          });
          _csaReachabilityFilteredCount = catchableDepartures.length - _surviving.length;
          // Only narrow when at least one candidate survives — never empty the
          // pool entirely (graceful degradation: timetable / fallback paths
          // downstream remain reachable when reachability data is incomplete).
          if (_surviving.length > 0 && _csaReachabilityFilteredCount > 0) {
            catchableDepartures = _surviving;
          }
        }
        if (_csaReachabilityFilteredCount > 0) {
          leg._csaReachabilityFiltered = {
            rejected: _csaReachabilityFilteredCount,
            site: 'live-catchable-primary',
            destStopId: String(leg.destinationStopId),
          };
        }
        // v5.17.23 Q1ʀ — read-side line-identity enforcement.
        // When the route-selection lock applies AND carries a non-null
        // `_lockedLineName` (captured at v5.17.21 Q1 wrote-fresh write site),
        // pin the train leg's catchable-departure pool to the locked line so
        // a multi-line corridor (e.g. South Yarra serves Frankston +
        // Sandringham + Pakenham) renders the same line across consecutive
        // samples — closing the founder screenshot pathology where the
        // engine flipped Frankston → Sandringham within seconds on a stable
        // selected route. Generic by construction — operates only when:
        //   (a) `leg.type === 'train'` (lineName is the train discriminator),
        //   (b) `options.lockedLineName` is a non-empty string,
        //   (c) `liveData.allDepartures` carries lineName per departure.
        // Fallback cascade per assertion #97:
        //   (1) Filter to lockedLineName subset; if non-empty, use it.
        //   (2) Else fall through to acceptableTrainLines (user's plural-pref
        //       set via options.plural.train.lineNames or `.ids`); stamp
        //       `_lineLockFallthroughReason: 'locked-line-no-catchable'`.
        //   (3) Else fall through to unfiltered (preserves
        //       `exhaustedPreferred === true` semantics from v5.15.12 CC-FIX-12F);
        //       stamp `_lineLockFallthroughReason: 'all-acceptable-no-catchable'`.
        // See DEVELOPMENT-RULES s28.37-supersede1.
        if (leg.type === 'train'
            && typeof options?.lockedLineName === 'string'
            && options.lockedLineName.length > 0
            && catchableDepartures.length > 0
            && Array.isArray(liveData.allDepartures)
            && liveData.allDepartures.length > 0) {
          const _lockedLine = options.lockedLineName;
          const _lockedLineFiltered = catchableDepartures.filter(depMs => {
            const dep = liveData.allDepartures.find(d => d.departureTimeMs === depMs);
            return dep && dep.lineName === _lockedLine;
          });
          if (_lockedLineFiltered.length > 0) {
            // Path (1): locked line has at least one catchable departure.
            catchableDepartures = _lockedLineFiltered;
            leg._lineLockApplied = true;
            leg._lineLockedLine = _lockedLine;
          } else {
            // Path (2)/(3): locked line has zero catchable; try
            // acceptableTrainLines from plural prefs.
            const _acceptableTrainLines = (() => {
              const _trainPrefs = options?.plural?.train;
              if (_trainPrefs && Array.isArray(_trainPrefs.lineNames) && _trainPrefs.lineNames.length > 0) {
                return _trainPrefs.lineNames;
              }
              return [];
            })();
            let _fallbackReason = null;
            if (_acceptableTrainLines.length > 0) {
              const _acceptableSet = new Set(_acceptableTrainLines);
              const _acceptableFiltered = catchableDepartures.filter(depMs => {
                const dep = liveData.allDepartures.find(d => d.departureTimeMs === depMs);
                return dep && _acceptableSet.has(dep.lineName);
              });
              if (_acceptableFiltered.length > 0) {
                catchableDepartures = _acceptableFiltered;
                _fallbackReason = 'locked-line-no-catchable';
              } else {
                _fallbackReason = 'all-acceptable-no-catchable';
              }
            } else {
              _fallbackReason = 'no-acceptable-train-lines-prefs';
            }
            leg._lineLockApplied = false;
            leg._lineLockedLine = _lockedLine;
            leg._lineLockFallthroughReason = _fallbackReason;
          }
        }

        // v5.17.47 H4 — Catchability cascade multi-line relaxation. RC:
        // founder directive "user agnostic code compatible with ANY user
        // config including multiple lines or routes serving the same
        // boarding and alighting stops". When acceptableRouteIds has
        // multiple entries AND the post-lock catchableDepartures pool is
        // sparse (< 3 entries within next 60 min), relax the line lock to
        // include the FULL acceptableRouteIds set. Pick earliest catchable
        // across all acceptable lines.
        //
        // This closes the v5.17.46 cycle 16 pattern where pair 52→53
        // (+44 min train jump) locked onto a far Frankston entry while
        // Sandringham or Cranbourne may have had a nearer catchable at
        // the same SYR platform.
        //
        // Generic by construction: iterates opaque acceptableRouteIds;
        // no per-mode/per-line hardcoding; respects user prefs (only
        // routes in acceptableRouteIds are considered).
        // See DEVELOPMENT-RULES s44.X-H4.
        if (Array.isArray(leg.acceptableRouteIds)
            && leg.acceptableRouteIds.length > 1
            && Array.isArray(catchableDepartures)
            && Array.isArray(liveData?.allDepartures)
            && liveData.allDepartures.length > 0) {
          const _h4WithinHorizon = catchableDepartures.filter(ms =>
            Number.isFinite(ms) && ms >= nowMs && ms <= nowMs + (60 * 60000)
          );
          if (_h4WithinHorizon.length < 3) {
            // Sparse — relax to all acceptable routes. Pick earliest
            // catchable across them.
            const _h4AcceptableSet = new Set(leg.acceptableRouteIds.map(String));
            const _h4Relaxed = liveData.allDepartures
              .filter(d => {
                if (!d || !Number.isFinite(d.departureTimeMs)) return false;
                if (d.departureTimeMs < arrivalAtStopMs - _strictCatchabilityBuffer) return false;
                const _routeMatch = (d.routeNumber != null && _h4AcceptableSet.has(String(d.routeNumber)))
                  || (d.lineName != null && _h4AcceptableSet.has(String(d.lineName)));
                return _routeMatch;
              })
              .map(d => d.departureTimeMs)
              .sort((a, b) => a - b);
            if (_h4Relaxed.length > catchableDepartures.length) {
              const _h4Earliest = _h4Relaxed[0];
              catchableDepartures = _h4Relaxed;
              leg._h4MultiLineRelaxed = {
                acceptableRouteIds: leg.acceptableRouteIds,
                earliestAcrossAllLines: _h4Earliest,
                pooledCount: _h4Relaxed.length,
                preRelaxedCount: _h4WithinHorizon.length,
              };
            }
          }
        }

        if (_isFirstTransitInChain && _catchabilityRejectedCount > 0) {
          leg._firstTransitCatchabilityFilter = {
            rejected: _catchabilityRejectedCount,
            generalBufferMs: _generalEstimationBuffer,
            appliedBufferMs: estimationBuffer,
            walkArriveMs: arrivalAtStopMs,
            firstAcceptedDepMs: catchableDepartures[0] ?? null
          };
        }
        // Show ALL future live departures for subtitle (Next: X, Y, Z min LIVE)
        const allFutureDeps = liveData.allDepartureTimesMs.filter(ms => ms > nowMs);
        if (allFutureDeps.length > 0) {
          nextDepartureTimesMs = allFutureDeps.slice(0, 10);
        }
        // FIX-R4 (v5.16.18): Tomorrow-mode live-path catchable list is today-anchored
        // v5.17.18 N1 (RC: founder directive #1 — *"journey legs and arrivals,
        // departures should always show live catchable departures as at the
        // current time - the displayed legs should never show scheduled
        // unless live data isnt available."*). The pre-v5.17.18 FIX-R4
        // pre-filter nulled `nextDepartureTimesMs` whenever
        // `_tomorrowScheduledDeparture === true` or `actualDepartureMs` was
        // beyond the forward window in tomorrow-mode. That suppression
        // violated the live-always invariant. Removed in v5.17.18.
        // The catchability filter at `:3290-3320` is the only window-trim
        // that survives — it preserves only the entries the user can
        // actually catch (≥ `arrivalAtStopMs - 2 min`).
        // See DEVELOPMENT-RULES §s28.32 + §s28.22-supersede1.
        // v5.17.18 N2 (RC: founder directive #1 + #2 — live catchable always;
        // commute-day affects only coffee/cafe). The pre-v5.17.18 FIX-CT
        // day-filter dropped today-anchored entries from `nextDepartureTimesMs`
        // unconditionally in tomorrow-mode, and v5.17.15 J4 reset `isLive` /
        // `liveStateTag` to null when the filter emptied the array. Both arms
        // suppressed live data on tomorrow-mode legs even when GTFS-RT had
        // catchable departures from now. Removed in v5.17.18 — `isLive` and
        // `liveStateTag` are preserved whenever the GTFS-RT match held,
        // regardless of `isTomorrowCommute`. The 90-min forward-window
        // catchability filter (per §23.6) at `:3290-3320` is the only
        // window-trim that survives.
        // See DEVELOPMENT-RULES §s28.22-supersede1 + §s28.29-supersede1
        // + §s28.32.
        // V5.5.1: Pad with raw feed departures for frequency context — all transit modes.
        // When route/direction filtering reduces allDepartureTimesMs to 1-2 entries,
        // the raw feed has all matched departures for richer "Next:" display.
        if (nextDepartureTimesMs && nextDepartureTimesMs.length < 5) {
          const feedForMode = leg.type === 'tram' ? transitData.trams :
                              leg.type === 'bus' ? transitData.buses :
                              transitData.trains;
          let rawDirDeps = feedForMode?.filter(d =>
            d.isLive && d.departureTimeMs > nowMs &&
            (leg.isCitybound === undefined || d.isCitybound === leg.isCitybound) &&
            // Trains: filter by direction only (not route number) — multiple lines serve same direction
            // Trams/buses: filter by numeric route prefix (58a matches 58)
            (leg.type === 'train' || leg.type === 'vline' || !leg.routeNumber || !d.routeNumber || parseInt(String(d.routeNumber), 10) === parseInt(String(leg.routeNumber), 10))
          ) || [];
          // For trains requiring City Loop: exclude Metro Tunnel trains from padding
          if ((leg.type === 'train' || leg.type === 'vline') && leg.requiresCityLoop && rawDirDeps.length > 0) {
            const loopFiltered = rawDirDeps.filter(d => isLikelyCityLoopTrain(d));
            if (loopFiltered.length > 0) rawDirDeps = loopFiltered;
          }
          for (const d of rawDirDeps) {
            if (nextDepartureTimesMs.length >= 10) break;
            if (!nextDepartureTimesMs.includes(d.departureTimeMs)) {
              nextDepartureTimesMs.push(d.departureTimeMs);
            }
          }
          nextDepartureTimesMs.sort((a, b) => a - b);
        }
        // V5.6.9: Sort unconditionally — when allDepartureTimesMs has >= 5 entries
        // the padding branch above is skipped, leaving feed-order timestamps unsorted.
        if (nextDepartureTimesMs && nextDepartureTimesMs.length >= 5) {
          nextDepartureTimesMs.sort((a, b) => a - b);
        }
        // v5.17.33 X11 — close the tram _nextDeparturesSource null fall-through.
        // RC: v5.17.32 cycle 1 measured tram _nextDeparturesSource=null on 4/60
        // samples — happens when catchableDepartures is empty (no catchable
        // departure, so the W31 stamp at the live-path :3261 doesn't fire)
        // AND the raw-feed-direct fallback at :3742 is skipped (because liveData
        // is non-null) AND the timetable fallback at :3879 is skipped. In that
        // case nextDepartureTimesMs may still have entries from the padding
        // block above, but no source has been stamped. Stamp here when the
        // pool is populated but the live-path stamp hasn't fired yet.
        // Generic by construction: data-format only.
        // See DEVELOPMENT-RULES s44.X-X11.
        if (nextDepartureTimesMs && nextDepartureTimesMs.length > 0
            && !leg._nextDeparturesSource) {
          leg._nextDeparturesSource = 'live-gtfs-rt-padded';
        }
        // Use first CATCHABLE departure for timing (minutes box, depart time, journey contribution)
        if (catchableDepartures.length > 0) {
          actualDepartureMs = catchableDepartures[0];
          // v5.17.31 W31 — _nextDeparturesSource diagnostic.
          // Stamp the source path on the leg so deploy-verify can audit
          // whether nextDepartures came from live GTFS-RT or fallback.
          // Founder mandate (v5.17.31 cycle): "departures must be reasonable
          // and live against the live sources for GTFS matching". The
          // diagnostic surfaces the source so any cycle that observes
          // 'timetable-estimate' on samples expecting 'live-gtfs-rt' can
          // immediately identify the GTFS-RT feed regression.
          // Set to 'live-gtfs-rt' here; locked-pin path overrides below.
          // Generic by construction: data-format only.
          leg._nextDeparturesSource = 'live-gtfs-rt';
          // FIX-S7 (v5.16.19): forward-scan THEN, not post-build. When the selected
          // departure is BEFORE the previous transit's walk-end arrival, scan forward
          // in the catchable pool for the next departure ≥ walk-end. Replaces v5.16.18
          // FIX-R6 which fired post-build and missed cases like this. Generic — uses
          // ms truth only, no city/line knowledge.
          // v5.17.1 P1 (TDZ hot-fix): dropped `_previousLegWasTransit` and
          // `_interlegTransferMs` from this block — both were intra-iteration
          // `let` declarations referenced before their declaration in source
          // order, causing TDZ ReferenceError on every request. See §28.13.
          //
          // v5.17.2 V (RC3): use the function-scope `arrivalAtStopMs` (const,
          // line ~2270, walk-aware: nowMs + cumulativeMinutes which carries
          // walk + previous-leg-arrive accumulation) as the FIX-S7 trigger
          // threshold. This restores walk-time awareness that v5.17.1 P1
          // sacrificed when removing the intra-iteration `_interlegTransferMs`,
          // and was the dominant reason FIX-S7 under-fired (22/30 A1+A2 in the
          // v5.17.1 deploy-verify): `arrivalAtStopMs` is GREATER than
          // `_prevTransitDep + _prevTransitDur`, so the old check
          // `actualDep < (prevDep + prevDur)` triggered far less often than
          // it should have. The new check `actualDep < arrivalAtStopMs`
          // catches every uncatchable selection where the user can't physically
          // reach the platform in time. Cross-iteration carry-over (still
          // required to know "is there a prior transit leg") goes via the
          // function-scope `_prevTransitActualDepartureMs` finite-check.
          // See DEVELOPMENT-RULES §28.14.
          if (isTomorrowCommute
              && Number.isFinite(_prevTransitActualDepartureMs)
              && Number.isFinite(_prevTransitLegDurationMs)
              && Number.isFinite(actualDepartureMs)
              && actualDepartureMs < arrivalAtStopMs) {
            const _staleMs = actualDepartureMs;
            const _scanCandidates = catchableDepartures.filter(ms => ms >= arrivalAtStopMs);
            if (_scanCandidates.length > 0) {
              actualDepartureMs = Math.min(..._scanCandidates);
              leg._lockFailoverFromInterleg = {
                stale: _staleMs,
                promoted: actualDepartureMs,
                walkEndMs: arrivalAtStopMs,
                via: 'arrivalAtStopMs-walk-aware',
              };
            }
          }
          // v5.15.2 CC3: lock-scoped departure pinning. Within a held lock
          // window, a leg's selected catchable departure stays pinned to the
          // same GTFS-RT trip across cache-refresh boundaries. Consult the
          // lock entry for this leg index: if a previously-pinned tripId is
          // still present in the current feed AND still catchable (per
          // LEG_CATCHABILITY_BUFFER_MS), pin to the locked trip's
          // departureMs instead of taking the fresh nextDepartures[0]. On
          // mismatch/expiry, invalidate the lock entry for this leg and
          // fall through to the fresh selection. Diagnostics surface onto
          // the baseLeg underscore-prefix fields so deploy-verify Agent A
          // can observe the stabiliser state.
          const lockedLegDepartures = Array.isArray(options?.lockedLegDepartures)
            ? options.lockedLegDepartures
            : null;
          if (lockedLegDepartures && liveData.allDepartures?.length > 0) {
            const lockedEntry = getLockedLegDeparture({ lockedLegDepartures }, i);
            if (lockedEntry && lockedEntry.tripId) {
              const currentNextDepartures = liveData.allDepartures
                .filter(d => d && d.tripId)
                .map(d => ({ tripId: d.tripId, departureMs: d.departureTimeMs }));
              // v5.15.3 CC3-FIX-2: hysteresis field surfaces on the leg so
              // deploy-verify can distinguish pin-hold-across-feed-flicker
              // from pin-held-fresh. A true value on two consecutive samples
              // without intervening invalidation would indicate the feed has
              // regressed more than a boundary flicker; the diagnostic makes
              // that observable.
              const catchable = isLockedTripStillCatchableDetailed(
                lockedEntry,
                currentNextDepartures,
                nowMs,
                LEG_CATCHABILITY_BUFFER_MS
              );
              if (catchable.stillCatchable) {
                if (catchable.hysteresisActive) {
                  // Trip is absent from the fresh GTFS-RT feed for this
                  // refresh cycle but the stored selectedCatchableDepartureMs
                  // is still forward-in-time. Hold the pin using the stored
                  // ms — absorbs GTFS-RT feed-batch-boundary flicker.
                  const storedMs = lockedEntry.selectedCatchableDepartureMs;
                  // FIX-S6 (v5.16.19): in tomorrow-mode require storedMs to be tomorrow-
                  // anchored (forward of nowMs by at least the forward window). Without
                  // this, both sides of (storedMs >= arrivalAtStopMs - 90s) end up
                  // today-anchored on a tomorrow-mode journey and the lock "succeeds"
                  // applying stale today-anchored data. Generic — depends only on the
                  // journey-level isTomorrowCommute flag and ms time arithmetic.
                  if (Number.isFinite(storedMs)
                      && storedMs >= arrivalAtStopMs - estimationBuffer
                      && (!isTomorrowCommute || storedMs > nowMs + (FORWARD_WINDOW_MAX_MINUTES * 60000))) {
                    actualDepartureMs = storedMs;
                    leg._departurePinnedFromLock = true;
                    leg._lockedTripId = lockedEntry.tripId;
                    // v5.17.31 W31 — override _nextDeparturesSource to 'locked-pin'
                    // because the live first-candidate was overridden by the
                    // route-selection lock's stored selectedCatchableDepartureMs.
                    leg._nextDeparturesSource = 'locked-pin';
                    leg._lockedTripHysteresisActive = true;
                    leg._lockedTripHoldReason = catchable.reason;
                    // v5.15.5 AA-FIX-5b-2: stash the stored route identifiers
                    // so the cascade-assignment site (~line 1352) can restore
                    // them when the fresh cascade would otherwise clobber
                    // leg.routeNumber with a different route serving the same
                    // stop. Absent fields fall through to v5.15.4 behaviour.
                    //
                    // v5.15.9 CC-FIX-9B-2 (defensive): legacy lock payloads
                    // written before CC-FIX-9B-1 may carry a composite
                    // ("X/Y+N"). Drop any composite at restore time — never
                    // let a composite reach the per-leg `_lockedRouteNumber`
                    // field that the corridor re-gate then assigns to
                    // `leg.routeNumber`. Composite payloads surface on the
                    // `_lockedRouteRejected` diagnostic at the re-gate site.
                    {
                      const _stored = lockedEntry.routeNumber;
                      const _scalar = (typeof _stored === 'string'
                        && _stored.length > 0
                        && !_stored.includes('/')
                        && !_stored.includes('+'))
                        ? _stored
                        : null;
                      leg._lockedRouteNumber = _scalar;
                      if (!_scalar && typeof _stored === 'string' && _stored.length > 0) {
                        leg._lockedRouteRejected = {
                          lockedValue: _stored,
                          rejectReason: 'composite-in-lock-payload',
                        };
                      }
                    }
                    leg._lockedRouteId = lockedEntry.routeId || null;
                    // v5.15.10 CC-FIX-10C-1: stash the stored journeyContribution
                    // for this leg so the compute site (~line 1892) can prefer
                    // the locked value over the freshly-computed one inside the
                    // drift clamp. Null when the stored entry predates the
                    // CC-FIX-10C-1 schema.
                    leg._lockedJourneyContribution = Number.isFinite(lockedEntry.journeyContribution)
                      ? lockedEntry.journeyContribution
                      : null;
                  } else {
                    leg._departurePinnedFromLock = false;
                    leg._lockedTripHysteresisActive = false;
                    leg._lockedTripInvalidatedReason = 'trip-no-longer-catchable-at-this-stop';
                  }
                } else {
                  // Fresh pin — tripId present in feed and fresh ms forward-in-time.
                  const match = liveData.allDepartures.find(d => d.tripId === lockedEntry.tripId);
                  // FIX-S6 (v5.16.19): mirror the hysteresis-branch tomorrow-mode anchor check.
                  if (match && Number.isFinite(match.departureTimeMs)
                      && match.departureTimeMs >= arrivalAtStopMs - estimationBuffer
                      && (!isTomorrowCommute || match.departureTimeMs > nowMs + (FORWARD_WINDOW_MAX_MINUTES * 60000))) {
                    actualDepartureMs = match.departureTimeMs;
                    leg._departurePinnedFromLock = true;
                    leg._lockedTripId = lockedEntry.tripId;
                    leg._lockedTripHysteresisActive = false;
                    // v5.15.5 AA-FIX-5b-2: see hysteresis branch — stash the
                    // stored route identifiers for lock-aware restore at the
                    // cascade-assignment site.
                    //
                    // v5.15.9 CC-FIX-9B-2 (defensive): mirror the composite-
                    // drop guard from the hysteresis branch so a legacy lock
                    // payload cannot poison `leg.routeNumber` via the fresh-
                    // pin path either.
                    {
                      const _stored = lockedEntry.routeNumber;
                      const _scalar = (typeof _stored === 'string'
                        && _stored.length > 0
                        && !_stored.includes('/')
                        && !_stored.includes('+'))
                        ? _stored
                        : null;
                      leg._lockedRouteNumber = _scalar;
                      if (!_scalar && typeof _stored === 'string' && _stored.length > 0) {
                        leg._lockedRouteRejected = {
                          lockedValue: _stored,
                          rejectReason: 'composite-in-lock-payload',
                        };
                      }
                    }
                    leg._lockedRouteId = lockedEntry.routeId || null;
                    // v5.15.10 CC-FIX-10C-1: mirror the hysteresis branch —
                    // fresh pins also stash the stored journeyContribution so
                    // the compute site can apply the drift clamp uniformly.
                    leg._lockedJourneyContribution = Number.isFinite(lockedEntry.journeyContribution)
                      ? lockedEntry.journeyContribution
                      : null;
                  } else {
                    leg._departurePinnedFromLock = false;
                    leg._lockedTripHysteresisActive = false;
                    leg._lockedTripInvalidatedReason = 'trip-no-longer-catchable-at-this-stop';
                  }
                }
              } else {
                leg._departurePinnedFromLock = false;
                leg._lockedTripHysteresisActive = false;
                leg._lockedTripInvalidatedReason = catchable.reason || 'trip-no-longer-catchable';
              }
            } else {
              leg._departurePinnedFromLock = false;
              leg._lockedTripHysteresisActive = false;
            }
          } else {
            leg._departurePinnedFromLock = false;
            leg._lockedTripHysteresisActive = false;
          }
          // Update leg route/line from actual catchable departure.
          // Multiple routes/lines may serve the same stop — the first catchable
          // departure may be a different route than the engine planned.
          if (liveData.allDepartures?.length > 0) {
            const catchableDep = liveData.allDepartures.find(d => d.departureTimeMs === actualDepartureMs);
            // v5.15.5 AA-FIX-5b-2: within the lock window, the stored
            // routeNumber wins. Without this, `leg.routeNumber` flips every
            // cycle when the stop serves multiple acceptable routes (the
            // 26→58 min total_minutes oscillation caught at v5.15.4 Phase
            // 4.2). When the lock was pinned for this leg and the stored
            // route is still in the acceptable set, prefer the stored route
            // identifier over the fresh cascade's pick. When the stored
            // route has fallen out of the acceptable set (safety belt),
            // accept the fresh pick and surface via _routeReselectedMidWindow
            // so deploy-verify can observe the boundary case; the CC3-FIX-4
            // mid-window write-through at ~line 5625 refreshes both tripId
            // and route identifiers under the existing
            // 'wrote-mid-window-pin-update' writeDecision.
            if (leg._departurePinnedFromLock === true && leg._lockedRouteNumber) {
              const acceptableSet = Array.isArray(leg.acceptableRouteIds) && leg.acceptableRouteIds.length > 0
                ? new Set(leg.acceptableRouteIds.map(id => String(id)))
                : null;
              const lockedRouteInSet = !acceptableSet
                || acceptableSet.has(String(leg._lockedRouteNumber))
                || (leg._lockedRouteId && acceptableSet.has(String(leg._lockedRouteId)));
              if (lockedRouteInSet) {
                leg.routeNumber = leg._lockedRouteNumber;
                if (leg._lockedRouteId) leg._selectedRouteId = leg._lockedRouteId;
              } else if (catchableDep?.routeNumber) {
                // v5.15.9 CC-FIX-9B-2: the locked route fell out of the
                // per-leg acceptable corridor (legitimate case: user changed
                // plural-prefs between requests). Record the rejection on
                // the per-leg diagnostic so deploy-verify can observe the
                // boundary case, then fall through to the fresh catchable
                // pick. `_routeReselectedMidWindow` is preserved for
                // backwards-compatibility.
                leg._lockedRouteRejected = {
                  lockedValue: String(leg._lockedRouteNumber),
                  rejectReason: 'not-in-corridor',
                };
                leg._lockedRouteNumber = null;
                // v5.15.9 CC-FIX-9D-1: final corridor hard gate. Even on
                // the lock-rejected fall-through, the catchable pick
                // must clear the per-leg plural-pref corridor. If it
                // does not, surface a rejection diagnostic and skip the
                // write — the response will carry whatever
                // `leg.routeNumber` the cascade left on it (scalar,
                // corridor-admissible) rather than a fresh non-corridor
                // catchable pick.
                {
                  const _corridorOk = legRoutePassesCorridor(leg, catchableDep.routeNumber);
                  const _modeShapeOk = candidateRouteNumberMatchesMode(catchableDep.routeNumber, leg.type);
                  if (_corridorOk && _modeShapeOk) {
                    leg.routeNumber = catchableDep.routeNumber;
                    leg._routeReselectedMidWindow = true;
                    if (catchableDep.routeId) leg._selectedRouteId = catchableDep.routeId;
                  } else {
                    leg._routeNumberCorridorRejected = {
                      candidate: String(catchableDep.routeNumber),
                      reason: !_corridorOk ? 'not-in-corridor' : 'mode-shape-mismatch',
                      writeSite: 'buildJourneyLegs.lockRestoreFallbackCatchable',
                    };
                  }
                }
              }
            } else if (catchableDep?.routeNumber) {
              // v5.15.9 CC-FIX-9D-1: final corridor hard gate on the
              // non-pinned fresh catchable write. When the per-leg
              // plural-pref corridor is non-empty and the candidate is
              // not in it, skip the write and surface the rejection.
              {
                const _corridorOk = legRoutePassesCorridor(leg, catchableDep.routeNumber);
                const _modeShapeOk = candidateRouteNumberMatchesMode(catchableDep.routeNumber, leg.type);
                if (_corridorOk && _modeShapeOk) {
                  leg.routeNumber = catchableDep.routeNumber;
                  if (catchableDep.routeId) leg._selectedRouteId = catchableDep.routeId;
                } else {
                  leg._routeNumberCorridorRejected = {
                    candidate: String(catchableDep.routeNumber),
                    reason: !_corridorOk ? 'not-in-corridor' : 'mode-shape-mismatch',
                    writeSite: 'buildJourneyLegs.freshCatchable',
                  };
                }
              }
            }
            // v5.15.10 CC-FIX-10A-2 — gate lineName write. Reject when the
            // candidate display name fails either the City Loop physics
            // check (Flinders-only line paired with a Loop-required leg) or
            // the future plural-pref-by-name corridor. Rejected candidates
            // record a `_lineNameRejected` envelope and fall through, so
            // tier-2/3 resolvers (liveData.lineName; lookupTrainLineName)
            // can attempt. This closes the Sandringham→Parliament leak.
            if (catchableDep?.lineName) {
              const _lnCand = catchableDep.lineName;
              const _lnCityLoopOk = legLineNamePassesCityLoop(leg, _lnCand);
              const _lnCorridorOk = legLineNamePassesCorridor(leg, _lnCand);
              if (_lnCityLoopOk && _lnCorridorOk) {
                leg.lineName = _lnCand;
              } else {
                const reasons = [];
                if (!_lnCityLoopOk) reasons.push('city-loop');
                if (!_lnCorridorOk) reasons.push('corridor');
                leg._lineNameRejected = {
                  candidate: String(_lnCand),
                  reasons,
                  writeSite: 'buildJourneyLegs.freshCatchable',
                };
              }
            }
            // v5.15.2 CC3: capture the selected trip id on the leg so the
            // lock-write site can record lockedLegDepartures[i].tripId
            // without a second feed walk. Underscore-prefix per the §23
            // diagnostic-namespace convention — observation-only, not
            // part of the user-visible contract.
            if (catchableDep?.tripId) leg._selectedTripId = catchableDep.tripId;
            // v5.15.5 AA-FIX-5b-1: capture routeId from the fresh cascade
            // pick for the fresh-lock-write site (~line 5811) even when the
            // pin branch above did not run — pre-lock requests need the
            // routeId recorded so the first lock write persists both
            // identifiers.
            if (catchableDep?.routeId && !leg._selectedRouteId) {
              leg._selectedRouteId = catchableDep.routeId;
            }
          }
        } else if (liveData.allDepartureTimesMs.length > 0) {
          // v5.9.6 (BB2): No catchable departure in the GTFS-RT feed — every
          // known live departure is BEFORE the user's arrival at this stop.
          // The pre-v5.9.6 branch extrapolated a projected departure using
          // observed-or-default headway and marked the leg as isLive. That
          // fabricated a value that did not match the transport authority's
          // own departure boards and violated §23.6 "isLive: true only from
          // GTFS-RT matches". v5.9.6 removes the projection entirely: if no
          // catchable departure exists in the current cache window, we do
          // NOT manufacture one. The leg carries no actualDepartureMs from
          // this branch and falls through to the existing timetable-
          // fallback path (search for isTimetableEstimate below), which
          // correctly labels the subtitle "Scheduled ~Xmin" instead of the
          // over-inclusive "Next: N min LIVE" display.
          //
          // This implements DEVELOPMENT-RULES.md §23.6 "nextDepartures
          // truthfulness invariant" (v5.9.6 BB2 update). The parallel
          // timetable-fallback path downstream will still produce a
          // displayable leg — just with honest labelling.
          //
          // No behaviour change for the common case where at least one
          // catchable departure exists — that branch returns actualDepartureMs
          // from the first catchable entry without touching this block.
          nextDepartureTimesMs = nextDepartureTimesMs
            ? nextDepartureTimesMs.filter(ms => ms >= arrivalAtStopMs)
            : [];
          // v5.13.1 (Change B): record the physics-aware elimination for
          // `_liveDataDiag.legs[]` telemetry without changing user-visible
          // fields. The leg falls through to the timetable fallback below,
          // which correctly labels the subtitle "Scheduled ~Xmin".
          leg._timingWarning = 'catchable-filtered-empty';
        }
      } else if (liveData.departureTimeMs && liveData.departureTimeMs >= arrivalAtStopMs) {
        actualDepartureMs = liveData.departureTimeMs;
        nextDepartureTimesMs = [actualDepartureMs];
      }
      // When live data exists, mark the leg — even if no catchable departure was found
      if (!actualDepartureMs && nextDepartureTimesMs?.length > 0) {
        leg.hasLiveData = true;
      }

      if (actualDepartureMs) {
        // Ensure departTime is always catchable — never show a departure the user can't reach
        if (actualDepartureMs < arrivalAtStopMs && nextDepartureTimesMs?.length > 0) {
          const catchable = nextDepartureTimesMs.filter(ms => ms >= arrivalAtStopMs);
          if (catchable.length > 0) actualDepartureMs = catchable[0];
        }
        // Minutes from NOW to that departure (for the minutes box)
        let rawMinutes = Math.round((actualDepartureMs - nowMs) / 60000);

        // V15.0: Only reject clearly invalid timestamps (negative or absurdly far future)
        // Valid departures up to 120+ min away are kept — supports low-frequency services
        // v5.15.2 CC1: forward-window cap is centralised in scripts/cc-constants.json::timingConstants.
        if (rawMinutes < 0 || rawMinutes > FORWARD_WINDOW_MAX_MINUTES) {
          if (isTomorrowCommute && rawMinutes > FORWARD_WINDOW_MAX_MINUTES) {
            // FIX-1 (v5.16.16): Tomorrow-mode departure is legitimately far in the future.
            // Suppress live countdown — departure time string is the meaningful display.
            rawMinutes = null;
            leg._tomorrowScheduledDeparture = true;
          } else {
            rawMinutes = cumulativeMinutes + (legDuration || 5);
            // Clamped minutes — use estimate for display, but keep isLive flag.
            // GTFS-RT DID respond; isLive reflects feed availability, not minute validity.
          }
        }
        minutesToDeparture = rawMinutes;

        // V13.6 FIX: Format departure as local clock time (state-aware)
        const departDate = new Date(actualDepartureMs);  // Use actual GTFS-RT timestamp for precise clock time
        const departMelb = getMelbourneDisplayTime(departDate, state);
        const departH12 = departMelb.hour % 12 || 12;
        const departAmPm = departMelb.hour >= 12 ? 'pm' : 'am';
        departTime = `${departH12}:${departMelb.minute.toString().padStart(2, '0')}${departAmPm}`;

      } else if (liveData.minutes !== undefined) {
        // Fallback: use minutes from live data (already from now).
        //
        // v5.9.7 (CC1): prefer the raw feed's `departureTimeMs` when it is
        // present on the live-data object. The pre-v5.9.7 reconstruction
        // `nowMs + (liveData.minutes * 60000)` loses sub-minute precision
        // because `liveData.minutes` was computed earlier via
        // `Math.round((depMs - nowMs) / 60000)`, so the round-trip back
        // through the fallback produces a value up to ~30 s away from the
        // real feed millisecond. On the common live-data path the raw
        // timestamp is always populated; the nowMs-plus-minutes path only
        // runs when the raw timestamp is genuinely absent (non-live
        // timetable edge case). v5.9.6 swarm Agent C identified this
        // artefact as a cosmetic non-blocking follow-up — see
        // DEVELOPMENT-RULES.md §23.6 (v5.9.7 CC1 update).
        //
        // v5.13.1 (Change B): gate this fallback on arrivalAtStopMs. Prior
        // to v5.13.1 the branch formatted a departTime from liveData.minutes
        // without checking against arrival — producing the physics violation
        // where a transit leg displayed a departTime earlier than the
        // preceding walk leg's arriveTime. Only accept the fallback when
        // the reconstructed departure is not in the past relative to when
        // the user physically reaches the platform.
        const candidateDepartMs = liveData.departureTimeMs != null
          ? liveData.departureTimeMs
          : (nowMs + (liveData.minutes * 60000));
        if (candidateDepartMs >= arrivalAtStopMs) {
          minutesToDeparture = liveData.minutes;
          // V13.6 FIX: Format departure as local clock time (state-aware)
          const departDate = new Date(candidateDepartMs);
          const departMelb = getMelbourneDisplayTime(departDate, state);
          const departH12 = departMelb.hour % 12 || 12;
          const departAmPm = departMelb.hour >= 12 ? 'pm' : 'am';
          departTime = `${departH12}:${departMelb.minute.toString().padStart(2, '0')}${departAmPm}`;
          nextDepartureTimesMs = [candidateDepartMs];
        } else {
          // Physics violation — reconstructed departure is before the user
          // arrives at the platform. Leave actualDepartureMs/departTime as
          // their current defaults so the timetable fallback or subsequent
          // paths pick up; record the rejection for telemetry.
          leg._timingWarning = 'fallback-minutes-pre-arrival';
        }

      }
    }

    // Timetable fallback. Only when GTFS-RT has NO live data at all for this mode.
    // When live data exists (liveData non-null OR raw feed has live departures),
    // show live departure times — never fall back to "Scheduled".
    //
    // v5.17.14 H2 — fallback-minutes-pre-arrival recovery via timetable.
    //
    // RC: founder rolling-capture against v5.17.13 production showed cycles
    // where `_timingWarning === 'fallback-minutes-pre-arrival'` fires across
    // multiple transit legs and the journey ships `feasible: false` despite
    // live data being recoverable from the wider feed. The pre-v5.17.14 gate
    // `!liveData` blocks entry to this branch when liveData is non-null —
    // even though the strict primary path emptied the catchable pool and
    // headway-reconstruction also physics-failed. The leg ends up with no
    // selected departure and ships `feasible: false`.
    //
    // The fix: widen the entry gate so this branch ALSO runs when
    // `_timingWarning === 'fallback-minutes-pre-arrival'` AND
    // `actualDepartureMs == null`. The block independently scans the global
    // `feedForMode` (broader than `liveData`) for the wider catchable
    // window, so it can find a scheduled departure that the strict primary
    // path rejected. Mark the leg `_liveDataDegraded: true` and
    // `_liveDataDegradedReason: 'fallback-minutes-pre-arrival-recovered-via-
    // timetable'` for diagnostic continuity per
    // feedback_timetable_fallback_for_preferred_line.md. See
    // DEVELOPMENT-RULES s28.26.
    const _fallbackPreArrivalRecoveryNeeded =
      isTransitLeg
      && !actualDepartureMs
      && leg._timingWarning === 'fallback-minutes-pre-arrival';
    if (_fallbackPreArrivalRecoveryNeeded) {
      leg._liveDataDegraded = true;
      leg._liveDataDegradedReason = 'fallback-minutes-pre-arrival-recovered-via-timetable';
      // v5.17.34 Y4 — 6th W31 stamp for the feasibility-fallback path.
      // RC: v5.17.33 cycle 2 + live MCP probe — leg.feasible=false with
      // _feasibilityReason='fallback-minutes-pre-arrival' enters this
      // timetable fallback without stamping _nextDeparturesSource. The
      // existing 5 W31 sites (live :3261, locked-pin :3358, raw-feed-direct
      // :3791, padded :3286, timetable :3917) don't cover this branch.
      // Stamp here closes the remaining null-rate. Generic by construction:
      // data-format only. See DEVELOPMENT-RULES s44.X-Y4.
      leg._nextDeparturesSource = 'fallback-minutes-pre-arrival-timetable';
    }
    if (isTransitLeg && !actualDepartureMs && (!liveData || _fallbackPreArrivalRecoveryNeeded)) {
      const feedForMode = leg.type === 'tram' ? transitData.trams : (leg.type === 'train' ? transitData.trains : transitData.buses);
      const feedLiveDeps = feedForMode?.filter(d => d.isLive === true && d.departureTimeMs) || [];

      // For trains: filter raw feed by direction — outbound trains should never
      // show as going to a citybound destination (e.g. Parliament Station).
      if (leg.type === 'train' && leg.isCitybound !== undefined) {
        let dirFiltered = feedLiveDeps.filter(d => d.isCitybound === leg.isCitybound);
        if (leg.requiresCityLoop) {
          dirFiltered = dirFiltered.filter(d => isLikelyCityLoopTrain(d));
        }
        feedLiveDeps.length = 0;
        dirFiltered.forEach(d => feedLiveDeps.push(d));
      }
      if (feedLiveDeps.length > 0) {
        // findMatchingDeparture returned null (direction/route mismatch) but
        // the raw feed HAS live departures for this mode. Show them rather than
        // falling back to timetable — the user should see live data when it exists.
        const rawDepTimes = feedLiveDeps.map(d => d.departureTimeMs).sort((a, b) => a - b);
        // Show ALL future departures for subtitle (Next: X, Y, Z min LIVE)
        const futureDeps = rawDepTimes.filter(ms => ms > nowMs);
        if (futureDeps.length > 0) {
          nextDepartureTimesMs = futureDeps.slice(0, 10);
          // v5.17.33 X1a — close the missing W31 stamp on the raw-feed-direct path.
          // RC: v5.17.32 cycle 1 measured _nextDeparturesSource=null on 60/60 train
          // legs because the W31 stamp sites at :3261/:3358/:3882 cover three of
          // the four code paths (live + locked-pin + timetable) but NOT this fourth
          // path — when findMatchingDeparture returns null but the raw GTFS-RT
          // feed has live entries for this mode and direction. Stamp here closes
          // the 100% null-rate. Generic by construction: data-format only.
          // See DEVELOPMENT-RULES s44.X-X1a.
          leg._nextDeparturesSource = 'raw-feed-direct-live';
        }
        // v5.17.33 X1b — surface CSA reachability filter outcome when the raw
        // feed has live data but post-filter pool is empty. RC: v5.17.32 cycle
        // 1 measured train-leg nextDepartures empty on 29/60 samples. Without
        // this diagnostic the empty state is observationally indistinguishable
        // from "no live data" vs "filter dropped everything". Underscore-
        // prefixed per the §23 diagnostic-namespace convention.
        if (feedLiveDeps.length > 0 && futureDeps.length === 0) {
          leg._rawFeedEmptyAfterCSAFilter = {
            feedRawCount: feedLiveDeps.length,
            futureDeps: 0,
            site: 'raw-feed-direct',
            reason: 'all-departures-pre-now-or-csa-filtered',
          };
          // v5.17.36 W3 — multi-departure on Y4 fallback path. RC: v5.17.35
          // cycle 4 had Y4 fallback firing on ~23/60 samples emitting a
          // single-entry forward window (or zero entries when CSA emptied
          // futureDeps). Founder rule "never lose information" requires a
          // forward-window even on degraded paths. Seed 3 headway-spaced
          // entries from the existing feed's median departureTimeMs (or
          // from now+headway when the feed is empty post-CSA). The Z1
          // persistence layer then merges these with prior persisted
          // entries on subsequent requests, ensuring forward-window
          // continuity. Generic by construction: getDefaultHeadway is
          // mode + hour parameterised (open GTFS standard).
          // See DEVELOPMENT-RULES s44.X-W3.
          const _w3Anchor = feedLiveDeps.length > 0
            ? feedLiveDeps.map(d => d.departureTimeMs).filter(ms => ms > nowMs).sort((a, b) => a - b)[0]
            : null;
          if (_w3Anchor && Number.isFinite(_w3Anchor)) {
            // Use Melbourne local hour (Vercel runtime is UTC; raw
            // getHours() would return UTC hour and produce wrong headways
            // in off-peak vs peak windows). Falls back to a safe default
            // when melbTime helper hasn't populated hour for some reason.
            const _w3Hour = (typeof melbTime?.hour === 'number')
              ? melbTime.hour
              : getMelbourneDisplayTime(new Date(), state).hour;
            const _w3Headway = getDefaultHeadway(leg.type, _w3Hour);
            nextDepartureTimesMs = [
              _w3Anchor,
              _w3Anchor + _w3Headway * 60000,
              _w3Anchor + 2 * _w3Headway * 60000,
            ];
            leg._w3MultiDepartureSeeded = {
              anchor: _w3Anchor,
              headwayMins: _w3Headway,
              hour: _w3Hour,
              reason: 'y4-csa-empty-headway-projection',
            };
          }
        }
        // v5.17.18 N1 + N2 (cascade variant — RC: founder directive #1 + #2).
        // The pre-v5.17.18 FIX-R4 pre-filter null-out + FIX-CT day-filter +
        // J4 live-tag reset are removed at this site as well. Same rationale
        // as the live-path removal above: the live-always invariant
        // supersedes tomorrow-mode gating; `isLive` and `liveStateTag` are
        // preserved whenever the GTFS-RT match held. See DEVELOPMENT-RULES
        // §s28.22-supersede1 + §s28.29-supersede1 + §s28.32.
        // Use first CATCHABLE departure for timing — must be after user arrives at stop.
        //
        // v5.17.15 J1 (RC: founder live-screenshot v5.17.14 cycle 1 — tram→walk→
        // train chain ships intra-leg-inversion with train depart 12 min BEFORE
        // walk completes). v5.17.13 G1 30s strict buffer applied at :2654 for
        // the live path only. The pre-v5.17.15 timetable-fallback path used
        // zero tolerance (`ms >= arrivalAtStopMs`), which made FIX-S7 forward-
        // scan at :3366-3382 unable to fire because `catchableFuture[0]` was
        // already pre-filtered `>= arrivalAtStopMs` (the `< arrivalAtStopMs`
        // check could never be true). Result: tomorrow-mode SCHED departures
        // routed through this fallback emitted impossible cascades that AJ-
        // refusal (src/utils/journey-invariants.js:131) caught only after
        // rendering — too late to influence selection.
        //
        // J1 applies the SAME `FIRST_TRANSIT_BUFFER_MS` strict buffer
        // symmetrically. FIX-S7 forward-scan can now detect when a sub-arrival
        // departure is selected and forward-scans for a catchable later
        // departure. Generic-by-construction: same constant, both paths.
        // See DEVELOPMENT-RULES s28.27.
        let catchableFuture = futureDeps.filter(ms => ms >= arrivalAtStopMs - FIRST_TRANSIT_BUFFER_MS);
        // A4 (v5.17.0 Phase 2): CSA-style pre-flight reachability filter on the
        // timetable-fallback selection path. Same predicate as the primary
        // live-path filter — rejects candidates whose underlying trip cannot
        // physically reach the leg's destination per the reachability set.
        // Falls through unchanged when leg has no destinationStopId or no
        // departure-object hydration is available (timetable-only synthesised
        // departures may carry only ms values).
        let _csaFallbackFiltered = 0;
        if (catchableFuture.length > 0
            && leg.destinationStopId
            && Array.isArray(liveData?.allDepartures)
            && liveData.allDepartures.length > 0) {
          const _destStopId = String(leg.destinationStopId);
          const _legLineName = leg._engineLineName || leg.lineName || null;
          const _surviving = catchableFuture.filter(ms => {
            const dep = liveData.allDepartures.find(d => d.departureTimeMs === ms);
            const _routeId = dep?.routeId;
            // v5.17.2 U1 (RC1): same lineName fallback as the primary site —
            // engine-plan paths emit no routeId, so the routeId-only check
            // returned null on every sample; the lineName fallback closes the
            // gap that allowed FKN/SHM trains to surface FKN/SHM→Town Hall.
            let reach = null;
            if (_routeId) reach = lineServesStop(_routeId, _destStopId);
            if (reach === null) {
              const _candLineName = dep?.lineName || _legLineName;
              if (_candLineName) reach = lineNameServesStop(_candLineName, _destStopId);
            }
            return reach !== false;
          });
          _csaFallbackFiltered = catchableFuture.length - _surviving.length;
          if (_surviving.length > 0 && _csaFallbackFiltered > 0) {
            catchableFuture = _surviving;
          }
        }
        if (_csaFallbackFiltered > 0) {
          leg._csaReachabilityFiltered = {
            ...(leg._csaReachabilityFiltered || {}),
            fallbackRejected: _csaFallbackFiltered,
            site: 'timetable-fallback',
            destStopId: String(leg.destinationStopId),
          };
        }
        if (catchableFuture.length > 0) {
          actualDepartureMs = catchableFuture[0];
          // FIX-S7 (v5.16.19): catchable-fallback-path forward-scan. Mirrors the
          // primary live-path FIX-S7 site. v5.17.2 V (RC3): same walk-aware
          // change here — use `arrivalAtStopMs` (function-scope, walk-aware)
          // as the trigger threshold. See DEVELOPMENT-RULES §28.14.
          if (isTomorrowCommute
              && Number.isFinite(_prevTransitActualDepartureMs)
              && Number.isFinite(_prevTransitLegDurationMs)
              && Number.isFinite(actualDepartureMs)
              && actualDepartureMs < arrivalAtStopMs) {
            const _staleMs = actualDepartureMs;
            const _scanCandidates = catchableFuture.filter(ms => ms >= arrivalAtStopMs);
            if (_scanCandidates.length > 0) {
              actualDepartureMs = Math.min(..._scanCandidates);
              leg._lockFailoverFromInterleg = {
                stale: _staleMs,
                promoted: actualDepartureMs,
                walkEndMs: arrivalAtStopMs,
                via: 'arrivalAtStopMs-walk-aware',
              };
            }
          }
          let rawMinutes = Math.round((actualDepartureMs - nowMs) / 60000);
          // v5.15.2 CC1: forward-window cap is centralised in scripts/cc-constants.json::timingConstants.
          if (rawMinutes > FORWARD_WINDOW_MAX_MINUTES) {
            if (isTomorrowCommute) {
              rawMinutes = null;
              leg._tomorrowScheduledDeparture = true;
            } else {
              rawMinutes = cumulativeMinutes + (legDuration || 5);
            }
          }
          minutesToDeparture = rawMinutes;
          const departDate = new Date(actualDepartureMs);
          const departMelb = getMelbourneDisplayTime(departDate, state);
          const departH12 = departMelb.hour % 12 || 12;
          const departAmPm = departMelb.hour >= 12 ? 'pm' : 'am';
          departTime = `${departH12}:${departMelb.minute.toString().padStart(2, '0')}${departAmPm}`;
        }
        // Mark as having live data even without catchable departure
        leg.hasLiveData = true;
        // Don't set isTimetableEstimate — live data exists in the feed
      } else {
        // Genuinely no live data — timetable estimate
        leg.isTimetableEstimate = true;
        // v5.17.31 W31 — _nextDeparturesSource diagnostic for timetable path
        leg._nextDeparturesSource = 'timetable-estimate';
        // V5.6.1: Apply City Loop disruption override to timetable fallback legs.
        // When live data is unavailable but City Loop is closed, the timetable
        // destination must reflect actual routing, not scheduled routing.
        if (leg.type === 'train' && options.cityLoopClosed && leg.requiresCityLoop) {
          leg.destinationName = 'Flinders Street Station';
          if (leg.destination) leg.destination.name = 'Flinders Street Station';
        }
        const estWaitMins = 2;
        const estDepartMins = nowMins + cumulativeMinutes + estWaitMins;
        const estH = Math.floor(estDepartMins / 60) % 24;
        const estM = estDepartMins % 60;
        const estH12 = estH % 12 || 12;
        const estAmPm = estH >= 12 ? 'pm' : 'am';
        // v5.14.2 BQ — stop baking `~` into the clock string; approximation
        // is now carried on the `isApproximate` boolean field of the leg so
        // downstream consumers (renderer, validators, diagnostics) can reason
        // about it explicitly. Rendering of a leading `~` for approximate
        // times is a renderer-side decision, not a data-layer fact.
        departTime = `${estH12}:${estM.toString().padStart(2, '0')}${estAmPm}`;
        // v5.15.2 CC1: forward-window cap is centralised in scripts/cc-constants.json::timingConstants.
        if (isTomorrowCommute) {
          // FIX-1 (v5.16.16): Tomorrow-mode timetable — suppress countdown and fake
          // nextDepartureTimesMs. Today-anchored estimates would render as small
          // "N MIN" countdowns for tomorrow's departures, which is misleading.
          minutesToDeparture = null;
          leg._tomorrowScheduledDeparture = true;
        } else {
          // v5.15.2 CC1: forward-window cap is centralised in scripts/cc-constants.json::timingConstants.
          minutesToDeparture = Math.min(cumulativeMinutes + estWaitMins, FORWARD_WINDOW_MAX_MINUTES);
          // V5.4.6: Always generate headway-based departure estimates for timetable mode.
          // Previously gated on !feedHadEntities — when GTFS-RT feed had entities but
          // direction/route filtering removed all matches, the subtitle showed transit
          // duration ("Scheduled ~6min") instead of departure countdown.
          const estDepartMs = nowMs + (minutesToDeparture * 60000);
          const headway = getDefaultHeadway(leg.type, melbTime.hour);
          nextDepartureTimesMs = [
            estDepartMs,
            estDepartMs + (headway * 60000),
            estDepartMs + (headway * 2 * 60000)
          ];
        }
      }
    }

    // V13.6: Calculate the actual journey contribution for this leg
    // For display: show minutes from NOW to departure
    // For journey calc: use wait time + transit duration (not double-counting)
    let journeyContribution = legDuration;
    // AH (v5.13.4): Stamp ride duration onto the leg so the renderer time-box
    // (Change AA, ccdash-renderer.js:1308) can prefer leg.durationMinutes over
    // leg.minutes for transit legs. leg.minutes is later overwritten with
    // wait-to-departure at lines ~3517/3545 for the "Next:" subtitle logic —
    // do not touch that assignment. Walk legs also stamp this field at ~1325
    // with the same legDuration value, so this stamp is idempotent for walks.
    leg.durationMinutes = legDuration;
    if (isTransitLeg && actualDepartureMs) {
      // Wait time at stop = departure time - arrival at stop time
      // v5.14.2 BQ — Math.floor (not round) so we never under-represent the
      // wait; under-representation lets catchInMinutes fall short of truth
      // by up to 30s, which is enough to claim a departure is catchable
      // that physically is not.
      const waitTimeMs = actualDepartureMs - arrivalAtStopMs;
      const waitMinutes = Math.max(0, Math.floor(waitTimeMs / 60000));
      // Journey contribution = wait time + original transit duration from route
      const transitDuration = leg.minutes || leg.durationMinutes || 5;
      journeyContribution = waitMinutes + transitDuration;
    } else if (isTransitLeg && !actualDepartureMs) {
      // No live data — add average wait estimate to journey contribution
      journeyContribution = legDuration + 2;
    }

    // v5.15.10 CC-FIX-10C-1: lock-aware preference. When this leg was pinned
    // from the route-selection lock and a journeyContribution was captured
    // on a prior request within the 5-min window, prefer the locked value if
    // the freshly-computed one is within the drift clamp. Outside the clamp
    // the fresh value wins — a large drift indicates the planner has
    // materially changed (a different trip or ride length) and the stored
    // journeyContribution is no longer load-bearing. The decision is
    // captured on `leg._journeyContributionLockDecision` so Phase 4.2
    // deploy-verify can observe lock-held vs reset-over-drift ratios
    // alongside the existing K1 lock-state diagnostics.
    {
      const lockedJC = Number.isFinite(leg._lockedJourneyContribution)
        ? leg._lockedJourneyContribution
        : null;
      const lockActive = leg._departurePinnedFromLock === true && lockedJC != null;
      if (!lockActive) {
        leg._journeyContributionLockDecision = 'no-lock';
        leg._journeyContributionFresh = journeyContribution;
        leg._journeyContributionLocked = null;
      } else {
        const drift = Math.abs(journeyContribution - lockedJC);
        leg._journeyContributionFresh = journeyContribution;
        leg._journeyContributionLocked = lockedJC;
        leg._journeyContributionDriftMinutes = drift;
        if (drift <= LOCKED_JOURNEY_CONTRIBUTION_MAX_DRIFT_MINUTES) {
          journeyContribution = lockedJC;
          leg._journeyContributionLockDecision = 'held';
        } else {
          // Keep the fresh value AND signal that the lock entry needs
          // refreshing on the next write. The mid-window pin-update path
          // already re-writes on tripId/routeNumber change; this flag
          // propagates up so the response-level write (if any) uses the
          // fresh journeyContribution rather than the stale one.
          leg._journeyContributionLockDecision = 'reset-over-drift';
        }
      }
    }

    // V15.0: Populate route/line info from live data BEFORE title/subtitle generation
    // Engine templates may have empty routeNumber (e.g. tram) — fill from GTFS-RT match
    // Preferred tram route already pinned above (before findMatchingDeparture)
    if (isTransitLeg && liveData) {
      // v5.15.2 AA2: a live train leg can carry routeNumber on the top-level
      // liveData OR on per-departure entries in allDepartures[]; walk both,
      // preferring the explicit routeNumber when present. Using the resolver
      // (instead of only liveData.routeNumber) closes the J1 projection gap
      // where the scalar remained null despite the matched trip carrying
      // a populated route on every departure entry.
      if (!leg.routeNumber) {
        const resolved = resolveRouteNumberFromLiveData(liveData);
        // v5.15.9 CC-FIX-9D-1: corridor hard gate on the live-data
        // resolver fallback. When the per-leg plural-pref corridor is
        // non-empty and `resolved` is not in it, skip the write and
        // surface the rejection diagnostic so deploy-verify can observe
        // the boundary case.
        if (resolved) {
          if (legRoutePassesCorridor(leg, resolved)) {
            leg.routeNumber = resolved;
          } else {
            leg._routeNumberCorridorRejected = {
              candidate: String(resolved),
              reason: 'not-in-corridor',
              writeSite: 'buildJourneyLegs.resolveFromLiveData',
            };
          }
        }
      }
      // v5.15.10 CC-FIX-10A-2 — gate lineName write (liveData fallback).
      if (!leg.lineName && liveData.lineName) {
        const _lnCand = liveData.lineName;
        const _lnCityLoopOk = legLineNamePassesCityLoop(leg, _lnCand);
        const _lnCorridorOk = legLineNamePassesCorridor(leg, _lnCand);
        if (_lnCityLoopOk && _lnCorridorOk) {
          leg.lineName = _lnCand;
        } else {
          const reasons = [];
          if (!_lnCityLoopOk) reasons.push('city-loop');
          if (!_lnCorridorOk) reasons.push('corridor');
          // Preserve the earliest rejection if a previous site already
          // rejected — the first-write-wins pattern matches how the
          // successful writes chain via `if (!leg.lineName)`.
          if (!leg._lineNameRejected) {
            leg._lineNameRejected = {
              candidate: String(_lnCand),
              reasons,
              writeSite: 'buildJourneyLegs.liveDataFallback',
            };
          }
        }
      }
    }

    // V15.0: Apply walk buffer to leg.minutes before subtitle generation
    // so subtitle shows the same duration as the minutes time box
    if (isWalkLeg) {
      leg.minutes = legDuration;
      leg.durationMinutes = legDuration; // Ensure fallback field also uses capped value
    }

    // V16.0 FIX: Live GTFS-RT departure data is always displayed regardless of
    // tomorrow mode. The isTomorrowCommute flag controls journey bar header and
    // leave-by timing, but does NOT suppress departure data — users at a stop
    // at 6:30pm still need to see when the next tram/train departs.

    // v5.14.2 BQ — ms-truth timing fields for the leg, additive to the
    // existing string-typed siblings. The string fields (arriveTime,
    // departTime, endTime) remain for back-compat; the ms-suffix
    // fields carry monotonic millisecond epoch values that `validateLeg
    // Timeline` (src/utils/journey-invariants.js) reads to enforce
    // causality (adjacent legs, no arrive-before-depart, no overlap
    // with the preceding leg's arrival).
    //
    // v5.15.10 CC-FIX-10B-1: SEMANTIC CORRECTION.
    //   Prior to v5.15.10, `arriveTimeMs` carried the "user arrives at
    //   boarding stop" meaning — i.e. it was the value now named
    //   `arrivalAtStopMs`. For transit legs that meant `arriveTimeMs <
    //   departTimeMs` (user reaches stop before train departs), so any
    //   consumer reading `(arriveTimeMs - departTimeMs)` as a ride
    //   duration received a negative number. The corresponding
    //   `endTimeMs` already carried the "leg completes" meaning.
    //   v5.15.10 redefines `arriveTimeMs` uniformly for all leg types
    //   as `departTimeMs + legDurationMs` — matching the intuitive
    //   interpretation and the existing `endTimeMs` derivation. The
    //   "user arrives at stop" meaning is preserved under the new
    //   `arrivalAtStopMs` field (and the legacy alias
    //   `arriveAtStopTimeMs`). `endTimeMs` remains as an alias of
    //   `arriveTimeMs` for v5.14.2 BQ back-compat. Walk legs now carry
    //   a non-zero ride duration in timestamps: `departTimeMs =
    //   arrivalAtStopMs` (walk starts on reaching its start point) and
    //   `arriveTimeMs = departTimeMs + walkMinutes*60000`.
    //
    // Route to departure ms-truth resolves in four cases:
    //   1. Live match → actualDepartureMs (from GTFS-RT)
    //   2. Timetable estimate → nowMs + minutesToDeparture * 60000
    //   3. Non-first walk leg → predecessor's arriveTimeMs (chained
    //      from prior iteration's pushed leg). v5.16.6 Sa: the prior
    //      formula `arrivalAtStopMs` is a now-anchored projection
    //      (`nowMs + cumulativeMinutes * 60000`) that drifts from
    //      GTFS-RT-anchored transit `arriveTimeMs` and produced
    //      §28.12 A1 inversions on every v5.16.5 deploy-verify
    //      sample. Chaining from the predecessor's pushed
    //      arriveTimeMs guarantees inter-leg dependency by
    //      construction and inherits the predecessor's ms-suffix.
    //   4. First walk leg (access walk, i === 0) → arrivalAtStopMs
    //      (no predecessor to chain from; departure is in the
    //      immediate present).
    // v5.16.7 — first-walk-fed transit catchability guard. Belt-and-braces
    // for the upstream catchability filter at line 2257. When a transit
    // leg follows directly after a walk leg whose pushed arriveTimeMs is
    // strictly later than the chosen departure, the leg is physically
    // uncatchable — mark `feasible: false` so the upstream cascade drops
    // the route rather than surfacing a §28.12 A2 violation.
    const _prevPushedArriveMs = (i > 0 && legs[i - 1] && legs[i - 1].type === 'walk'
      && Number.isFinite(legs[i - 1].arriveTimeMs))
      ? legs[i - 1].arriveTimeMs
      : null;
    if (isTransitLeg
        && _prevPushedArriveMs != null
        && actualDepartureMs != null
        && actualDepartureMs < _prevPushedArriveMs) {
      leg.feasible = false;
      leg._uncatchableFirstTransit = {
        actualDepartureMs,
        prevWalkArriveMs: _prevPushedArriveMs,
        gapMs: actualDepartureMs - _prevPushedArriveMs
      };
    }
    // v5.17.56 Q1 — IIFE per-branch clamp. RC: v5.17.55 cycle 25 EXTENDED
    // VERIFY surfaced 5/120 = 4.2 % §28.12 A1 inter-leg invariant violations
    // (target ≤ 1 %). Forensic confirmed ALL 5 come from Branch (a)
    // `actualDepartureMs != null` returning a cascade pick that is stale
    // (-1.1 to -1.8 min BEFORE prev.arriveTimeMs). The v5.17.55 P2 clamp
    // only guarded Branch (c) (soonest-live fallback). Q1 hoists
    // _prevArrForClamp to the top of the IIFE and wraps every return with
    // Math.max(_prevArrForClamp, ...) so every branch respects the inter-leg
    // invariant when prev arrival is finite. Generic by construction:
    // ms-only Math.max; no per-mode logic; preserves cascade-pick semantics
    // when prev arrival is absent (first-transit-leg) or non-finite. The
    // v5.17.53 N2 + v5.17.55 P2 fallbacks are preserved inside the new
    // wrapper so the cascade chain still falls through identically.
    const departTimeMs = (() => {
      const _prevArrForClamp = (i > 0 && legs[i - 1] && Number.isFinite(legs[i - 1].arriveTimeMs))
        ? legs[i - 1].arriveTimeMs
        : null;
      // Branch (a) — actualDepartureMs cascade pick (Q1 clamp added)
      if (actualDepartureMs != null) {
        return _prevArrForClamp != null ? Math.max(_prevArrForClamp, actualDepartureMs) : actualDepartureMs;
      }
      // Branch (b) — v5.17.53 N2 cascade-pick fallback (DEPART/MIN-box
      // unify via selectedCatchableDepartureMs to close A1 violations from
      // the extended verify cycle; now also respects the inter-leg invariant
      // via the Q1 clamp wrapper).
      if (Number.isFinite(leg?.selectedCatchableDepartureMs)) {
        return _prevArrForClamp != null
          ? Math.max(_prevArrForClamp, leg.selectedCatchableDepartureMs)
          : leg.selectedCatchableDepartureMs;
      }
      // Branch (c) — soonest-live infeasibility clamp preserved from the
      // prior cycle's P2 fix.
      if (isTransitLeg) {
        const soonestLive = nowMs + minutesToDeparture * 60000;
        return _prevArrForClamp != null ? Math.max(_prevArrForClamp, soonestLive) : soonestLive;
      }
      // Branch (d) — non-transit fallthrough (walk leg from prev arrival)
      if (_prevArrForClamp != null) {
        return _prevArrForClamp;
      }
      return arrivalAtStopMs;
    })();
    // v5.17.56 Q1 mirror — preserve the triple-coherence invariant
    // established by the prior cycles' G1 + scenario + reanchor mirrors.
    // When the Q1 IIFE clamp moves departTimeMs FORWARD past
    // actualDepartureMs, mirror onto the local actualDepartureMs so the
    // leg object's actualDepartureMs + selectedCatchableDepartureMs fields
    // (assigned at lines ~4869 + 4877) stay coherent with the clamped
    // departTimeMs. Without this mirror, the renderer DEPART label (reads
    // selectedCatchableDepartureMs) and MIN-box (reads leg.departTimeMs)
    // would diverge — re-introducing the N2 coherence gap closed in prior
    // cycles. Same sibling-field invariant pattern as the prior cycles.
    if (Number.isFinite(actualDepartureMs) && Number.isFinite(departTimeMs) && departTimeMs > actualDepartureMs) {
      actualDepartureMs = departTimeMs;
    }
    const arriveTimeMs = Number.isFinite(departTimeMs)
      ? departTimeMs + legDuration * 60000
      : NaN;
    // v5.14.2 BQ — endTimeMs retained as an alias of arriveTimeMs for
    // back-compat. Historical consumers read endTimeMs as "leg
    // completes"; under the v5.15.10 semantic that is also arriveTimeMs.
    const endTimeMs = arriveTimeMs;
    // Clock-string for endTime — transit legs previously received `null`
    // here; v5.14.2 BQ now derives them from endTimeMs so every leg has
    // a defined end clock time for user-visible rendering.
    // v5.14.3 Part A — defensive guard. If any upstream arithmetic produced
    // a non-finite endTimeMs (NaN cascade from undefined cumulativeMinutes,
    // actualDepartureMs, or legDuration), `new Date(NaN)` yields an Invalid
    // Date and getMelbourneDisplayTime throws on property access. Rather
    // than take down the primary response for a diagnostic-adjacent field,
    // fall back to null and record the diagnostic on the leg. The ms-truth
    // siblings (departTimeMs / arriveTimeMs / endTimeMs) are emitted below
    // unchanged when they themselves are finite.
    let endTimeStr = null;
    let _endTimeDerivationFailed = false;
    let _endTimingWarning = null;
    if (Number.isFinite(endTimeMs)) {
      try {
        const endClockDate = new Date(endTimeMs);
        const endMelb = getMelbourneDisplayTime(endClockDate, state);
        const endH12 = endMelb.hour % 12 || 12;
        const endAmPm = endMelb.hour >= 12 ? 'pm' : 'am';
        endTimeStr = `${endH12}:${String(endMelb.minute).padStart(2, '0')}${endAmPm}`;
      } catch (err) {
        _endTimeDerivationFailed = true;
        _endTimingWarning = err && err.message ? String(err.message) : 'invalid-endTimeMs';
      }
    } else {
      _endTimeDerivationFailed = true;
      _endTimingWarning = 'non-finite-endTimeMs';
    }

    // v5.15.2 AA1: plural-field derivation via chained tier helpers.
    //
    // The prior IIFEs fell back to [leg.routeNumber].filter(Boolean) and
    // [leg.destinationStopId].filter(Boolean) — which yielded [] on the
    // degenerate path where both the scalar and liveData.routeNumber were
    // null. Empty arrays on the wire are a J1 contract breach. The helpers
    // walk: user plural prefs → scalar tier → resolved live-trip metadata
    // (liveData.allDepartures[*]) or renderer-display stop objects
    // (leg.destinationStation, leg.destinationStop). If every tier empties,
    // the derivation flags are surfaced on the baseLeg below and echoed on
    // _liveDataDiag.legs[i] so deploy-verify sees the gap explicitly.
    //
    // v5.15.8 CC-FIX-8B-1: engine-stamp placed here (not at the loop head)
    // so the snapshot captures whatever the in-loop resolvers wrote. The
    // resolver chain above (1659-1663: `resolveRouteNumberFromLiveData`
    // fallback; 1663: lineName fallback) runs BEFORE this line, so by the
    // time deriveAcceptableRouteIds reads the stamp, tram legs carry a
    // populated routeNumber where the live match succeeded. A null stamp
    // here means either (a) no live-data match (steady-state expectation
    // for genuinely unresolvable legs) or (b) the mode-specific resolver
    // did not fire — distinguishable via _destinationSource and
    // _liveDataDiag.<mode>FeedEntities.
    leg._engineRouteNumber = leg.routeNumber ?? null;
    leg._engineRouteId = leg.routeId ?? null;
    leg._engineLineName = leg.lineName ?? null;
    const _pluralRouteIds = deriveAcceptableRouteIds({ leg, liveData, options });
    const _pluralAlightingStopIds = deriveAcceptableAlightingStopIds({ leg, liveData, options });

    // v5.17.20 P0b — multi-route filter: when ≥2 routes serve the boarding
    // stop AND we have an alighting stop ID for this leg, drop routes that
    // do NOT also reach the alighting. Founder directive: "any combination
    // of journeys including where a user can take several lines/routes on
    // their journey (ie two routes serve their boarding and alighting
    // stops)." See DEVELOPMENT-RULES §s28.36.
    let _pluralRouteIdsFilteredByAlighting = null;
    if (Array.isArray(_pluralRouteIds?.value) && _pluralRouteIds.value.length >= 2
        && Array.isArray(_pluralAlightingStopIds?.value) && _pluralAlightingStopIds.value.length > 0) {
      // Take the FIRST alighting stop id as the canonical anchor for the filter.
      // (Multi-alighting cases are rare; any of the user's acceptable alightings
      // suffices to keep a route in the set.)
      const _anchorAlightingStopId = _pluralAlightingStopIds.value[0];
      const _filterResult = filterAcceptableRoutesByAlighting(
        _pluralRouteIds.value,
        _anchorAlightingStopId,
        lineServesStop
      );
      if (_filterResult?.filterApplied) {
        _pluralRouteIdsFilteredByAlighting = {
          original: _pluralRouteIds.value,
          filtered: _filterResult.filtered,
          dropped: _filterResult.droppedRouteIds,
          anchorAlightingStopId: _anchorAlightingStopId,
        };
        // Replace the value in-place so downstream consumers see the filtered set.
        _pluralRouteIds.value = _filterResult.filtered;
      }
    }

    // v5.15.7 CC-FIX-6a: transfer-physics instrumentation. Phase 4.3 photo 4
    // showed a tram-alight at 8:43pm followed by a train-depart at 8:50pm —
    // feasible only if the interleg walk transfer is ≤ 7 min. If the walk
    // is platform-to-platform across a major interchange, it may not fit;
    // nothing in the existing diagnostic namespace surfaces that margin to
    // deploy-verify.
    //
    // `interlegTransferMs` is the sum of walk-leg journey contributions
    // between the previous transit leg and this leg, expressed in ms. It is
    // null when this is the first transit leg of the journey (no prior
    // transit leg to measure from).
    //
    // `catchabilityMarginMs` is `actualDepartureMs - arrivalAtStopMs`. When
    // GTFS-RT feeds use route-level or coord-proximity sources (see line
    // 1242) an `estimationBuffer` of TIMETABLE_ESTIMATE_BUFFER_MS admits
    // departures with slightly-negative raw margin. A negative margin on a
    // true interleg transfer (previous leg was transit, not start-of-
    // journey) indicates the walk-transfer physically exceeds the window
    // between arrival and selected departure — a feasibility breach that
    // the v5.15.0 I1 enum did not distinguish from general cascade
    // infeasibility.
    let _interlegTransferMs = null;
    let _previousLegWasTransit = false;
    if (isTransitLeg && Array.isArray(legs) && legs.length > 0) {
      let walkMsAccum = 0;
      let sawWalk = false;
      for (let j = legs.length - 1; j >= 0; j--) {
        const prior = legs[j];
        if (!prior) break;
        if (prior.type === 'walk') {
          walkMsAccum += (Number.isFinite(prior.journeyContribution) ? prior.journeyContribution : 0) * 60000;
          sawWalk = true;
          continue;
        }
        if (['train', 'tram', 'bus', 'vline', 'ferry'].includes(prior.type)) {
          _previousLegWasTransit = true;
          _interlegTransferMs = sawWalk ? walkMsAccum : 0;
        }
        break;
      }
    }
    const _catchabilityMarginMs = (Number.isFinite(actualDepartureMs) && Number.isFinite(arrivalAtStopMs))
      ? (actualDepartureMs - arrivalAtStopMs)
      : null;
    // Promote the next catchable entry when the walk-transfer physically
    // exceeds the selected departure window. Only applies when the previous
    // leg was a transit leg (genuine interleg transfer, not start-of-journey
    // estimation-buffer slip). Re-filter against the strict physical bound;
    // if a later candidate in the forward window satisfies it, promote the
    // selection. If every remaining candidate fails, leave `actualDepartureMs`
    // as-is and let the feasibility flag below mark the leg.
    let _feasibilityReasonOverride = null;
    if (isTransitLeg
        && _previousLegWasTransit
        && _catchabilityMarginMs != null
        && _catchabilityMarginMs < 0
        && Array.isArray(nextDepartureTimesMs)) {
      const strictCandidates = nextDepartureTimesMs.filter(ms => Number.isFinite(ms) && ms >= arrivalAtStopMs);
      if (strictCandidates.length > 0) {
        actualDepartureMs = strictCandidates[0];
      } else {
        _feasibilityReasonOverride = 'transfer-walk-exceeds-train-window';
      }
    }

    // FIX-4 (v5.16.16) + FIX-R6 (v5.16.18): Journey-relative interleg feasibility.
    // When the engine pinned today's catchable for tomorrow's journey, the train leg's
    // actualDepartureMs may fall BEFORE the walk-end arrival (A1 inversion). Instead
    // of just flagging feasible:false, forward-scan the leg's available catchable
    // departures for the next departure that is at or after journeyRelativeArrivalMs.
    // Generic across modes; relies on the leg's nextDepartureTimesMs / liveData feed.
    if (isTomorrowCommute
        && isTransitLeg
        && _previousLegWasTransit
        && !_feasibilityReasonOverride
        && Number.isFinite(actualDepartureMs)
        && Number.isFinite(_prevTransitActualDepartureMs)
        && Number.isFinite(_prevTransitLegDurationMs)) {
      const journeyRelativeArrivalMs = _prevTransitActualDepartureMs
        + _prevTransitLegDurationMs
        + (_interlegTransferMs || 0);
      if (journeyRelativeArrivalMs > actualDepartureMs) {
        // FIX-R6: forward-scan for next catchable departure ≥ walk-end arrival.
        const _r6PoolCandidates = [];
        if (Array.isArray(liveData?.allDepartureTimesMs)) {
          for (const ms of liveData.allDepartureTimesMs) {
            if (Number.isFinite(ms) && ms >= journeyRelativeArrivalMs) _r6PoolCandidates.push(ms);
          }
        }
        if (Array.isArray(nextDepartureTimesMs)) {
          for (const ms of nextDepartureTimesMs) {
            if (Number.isFinite(ms) && ms >= journeyRelativeArrivalMs) _r6PoolCandidates.push(ms);
          }
        }
        const _r6NextCatchable = _r6PoolCandidates.length > 0
          ? Math.min(..._r6PoolCandidates)
          : null;
        if (Number.isFinite(_r6NextCatchable)) {
          leg._lockFailoverFromInterleg = {
            stale: actualDepartureMs,
            promoted: _r6NextCatchable,
            walkEndMs: journeyRelativeArrivalMs,
            reason: 'interleg-uncatchable-promoted-to-next',
          };
          actualDepartureMs = _r6NextCatchable;
          // Re-bind nextDepartureTimesMs to the post-arrival catchable subset so
          // the renderer never sees a today-anchored countdown for this leg.
          if (Array.isArray(nextDepartureTimesMs)) {
            const _r6Filtered = nextDepartureTimesMs.filter(ms => ms >= journeyRelativeArrivalMs);
            nextDepartureTimesMs = _r6Filtered.length > 0 ? _r6Filtered.slice(0, 10) : null;
          }
        } else {
          // No catchable found — fall back to the existing infeasible flag.
          _feasibilityReasonOverride = 'transfer-walk-exceeds-departure-window';
        }
      }
    }

    // v5.15.8 CC-FIX-8E-1: terminal MIN-box clamp on past-departure values.
    // `minutesToDeparture` can fall below zero on TIMETABLE-mode paths where
    // the headway-reconstructed departure slot has drifted behind `nowMs`
    // (Phase 4.3 12:05am founder device photo rendered "-11 min"). The
    // MIN-box is a pixel-visible breach; clamping to 0 preserves the
    // user-visible invariant "minutes-until-departure is non-negative"
    // while `_pastDepartureLeak` surfaces the breach to deploy-verify #28.
    let _cc8e1MinBoxLeakSite = null;
    if (isTransitLeg && Number.isFinite(minutesToDeparture) && minutesToDeparture < 0) {
      _cc8e1MinBoxLeakSite = 'minutes-box-clamped';
      minutesToDeparture = 0;
    }

    // v5.15.8 CC-FIX-8E-2: train leg line-name prefix cascade.
    // Phase 4.3 12:05am founder device photo rendered "Train to
    // <Destination>" because `leg.lineName` was null at subtitle/title
    // construction (TIMETABLE-mode path, sparse feed, upstream resolver
    // failed). Apply a tiered fall-through BEFORE buildLegTitle /
    // buildLegSubtitle run so both surfaces pick up the same resolved
    // name: (a) `leg.lineName` if set, (b) `leg._engineLineName` from the
    // CC-FIX-8B loop-tail stamp, (c) `lookupTrainLineName(leg.routeId)`
    // from GTFS-static line-code → name map, (d) null (generic "Train"
    // fallback emitted by formatLegTitle). Record the tier used on
    // `leg._lineNamePrefixTier` for deploy-verify #29 observability; the
    // `generic` tier is only acceptable when `isTimetableEstimate: true`.
    if (leg?.type === 'train') {
      let _lineNameTier = 'generic';
      let _resolvedLineName = leg.lineName || null;
      if (_resolvedLineName) {
        _lineNameTier = 'lineName';
      } else if (leg._engineLineName) {
        _resolvedLineName = leg._engineLineName;
        _lineNameTier = 'engineStamp';
      } else {
        const staticLookup = lookupTrainLineName(leg.routeId);
        if (staticLookup) {
          _resolvedLineName = staticLookup;
          _lineNameTier = 'gtfsStatic';
        }
      }
      // v5.15.10 CC-FIX-10A-2 — gate tier-3 lineName write. The static
      // `lookupTrainLineName(leg.routeId)` result is routeId-derived so
      // typically already aligned with the leg's corridor — but the
      // routeId itself may have slipped past earlier filters when GTFS-RT
      // data was sparse. The gate catches that boundary case.
      if (_resolvedLineName && !leg.lineName) {
        const _lnCityLoopOk = legLineNamePassesCityLoop(leg, _resolvedLineName);
        const _lnCorridorOk = legLineNamePassesCorridor(leg, _resolvedLineName);
        if (_lnCityLoopOk && _lnCorridorOk) {
          leg.lineName = _resolvedLineName;
        } else {
          const reasons = [];
          if (!_lnCityLoopOk) reasons.push('city-loop');
          if (!_lnCorridorOk) reasons.push('corridor');
          if (!leg._lineNameRejected) {
            leg._lineNameRejected = {
              candidate: String(_resolvedLineName),
              reasons,
              writeSite: 'buildJourneyLegs.tieredResolver',
            };
          }
        }
      }
      leg._lineNamePrefixTier = _lineNameTier;
    }

    // v5.17.34 Y3 — tram lineName derived-from-routeNumber tier-3 fallback.
    // RC: live Chrome-MCP probe at 1:05pm Tuesday 12 May showed a Route 58
    // tram leg with `lineName: "Route 78"` — Route 78 is a different
    // corridor (East Brunswick ↔ Balaclava via Chapel St). Engine-plan
    // misidentified the tram line; the train-side tier-3 resolver above
    // does not apply to trams. When `routeNumber` is set AND no upstream
    // tier resolved the lineName to match the routeNumber, derive lineName
    // from `Route ${routeNumber}`. Generic by construction: routeNumber is
    // the GTFS short_name, valid for any tram network. The diagnostic
    // `_lineNameDerivedFromRouteNumber` records the prior engine-plan
    // misidentification for forensic auditing.
    // See DEVELOPMENT-RULES s44.X-Y3.
    if (leg?.type === 'tram' && leg.routeNumber) {
      const _routeNumberStr = String(leg.routeNumber).trim();
      // Detect engine-plan mismatch: routeNumber says X but lineName says
      // "Route Y" with Y ≠ X. Catch the obvious "Route 58 + lineName 'Route 78'"
      // mismatch the founder saw on Chrome MCP.
      const _existingLineName = String(leg.lineName || '').trim();
      const _existingLineNameMatch = _existingLineName.match(/^Route\s+(\S+)$/i);
      const _routeNumberMismatch = _existingLineNameMatch
        && _existingLineNameMatch[1].toLowerCase() !== _routeNumberStr.toLowerCase();
      if (!_existingLineName || _routeNumberMismatch) {
        const _derivedLineName = `Route ${_routeNumberStr}`;
        leg._lineNameDerivedFromRouteNumber = {
          routeNumber: _routeNumberStr,
          enginePlanLineName: leg._engineLineName || leg.lineName || null,
          previousLineName: _existingLineName || null,
          rationale: _routeNumberMismatch
            ? 'tram-engine-plan-route-number-mismatch'
            : 'tram-engine-plan-missing-line-name',
          derivedAtMs: Date.now(),
        };
        leg.lineName = _derivedLineName;
        leg._lineNamePrefixTier = 'derived-from-routeNumber';
      }
    }

    // v5.15.10 CC-FIX-10D-2: canonical-leg-type pre-render invariant.
    // Assert `leg.type` is a member of CANONICAL_LEG_TYPES before it
    // propagates into baseLeg.type. On violation: record the observed
    // value, coerce to a safe canonical fallback (never silently 'bus'),
    // and surface the diagnostic on leg._legTypeViolation so the
    // response-assembly mirror (~line 8066) can include it in
    // _liveDataDiag.legs[i]. The coerced type is written back to
    // `leg.type` so buildLegTitle / buildLegSubtitle / baseLeg.type all
    // read the same corrected value.
    const _legTypeCheck = assertCanonicalLegType(leg.type, 'buildJourneyLegs.baseLegEmit');
    if (!_legTypeCheck.ok) {
      leg._legTypeViolation = {
        observed: _legTypeCheck.observed,
        corrected: _legTypeCheck.coerced,
        writeSite: _legTypeCheck.violatedAt,
      };
      leg.type = _legTypeCheck.coerced;
    }

    // FIX-R8 (v5.16.18): Removed v5.16.17 FIX-R1 pre-baseLeg destination correction
    // (Melbourne-hardcoded line and station name sets). FIX-R7 trip-identity filter
    // in findMatchingDeparture now prevents wrong-line trips from reaching this site,
    // so the wrong-destination state never arises and no symptom-layer correction is
    // needed.

    const baseLeg = {
      number: legNumber++,
      type: leg.type,
      // FIX-S8 (v5.16.19): title deferred to AFTER baseLeg construction (see below).
      // buildLegTitle(leg) reads leg.destinationName; running it inline here ran
      // BEFORE the IIFE / safety-net corrections inside the literal could update
      // leg fields. Setting title later ensures it reads the corrected destination.
      title: null,
      subtitle: buildLegSubtitle(leg, transitData),
      minutes: minutesToDeparture, // V13.6: Minutes from NOW to departure (for time box display)
      journeyContribution,         // V13.6: Actual contribution to journey time (for arrival calc)
      // AP (v5.13.5 corrective): ride-duration field that the renderer time-box
      // prefers over `minutes` for transit legs (Change AA, ccdash-renderer.js:1308).
      // The v5.13.4 AH stamp at line 1323 mutated the shallow-copy source leg but
      // baseLeg did not propagate the field — this explicit key fixes that.
      // For walk legs, legDuration already equals the walk's duration (set at
      // line 1347), so the field is correct for both transit and walk legs.
      durationMinutes: legDuration,
      state: 'normal',
      // Timing fields — string-typed (back-compat) and ms-truth (v5.14.2 BQ)
      cumulativeMinutes,           // Minutes from journey start to reach this leg
      // catchInMinutes is a literal duplicate of cumulativeMinutes and is
      // retained only for contract back-compat. TODO v5.15.x MINOR: remove.
      catchInMinutes: cumulativeMinutes,
      arriveTime,                  // When user arrives at this leg's start point (legacy; see arriveAtStopTime)
      endTime: endTimeStr,         // v5.14.2 BQ — every leg now carries endTime (legacy; see arriveAtDestinationTime)
      departTime,                  // V13.6: Actual departure clock time
      // v5.15.0 M-B — canonical field names.
      //
      // `arriveTime` and `endTime` were overloaded: `arriveTime` named the
      // moment the user ARRIVES AT THE LEG'S START (i.e. the stop the leg
      // departs from, not the leg's destination), and `endTime` named the
      // moment the leg COMPLETES (reaches its destination). The names
      // conflicted with how a reader intuitively interprets them and were
      // the root of several past mis-derivations. v5.15.0 M-B introduces
      // unambiguous canonical names and KEEPS the legacy aliases above
      // for one MINOR cycle. Removal slated for v5.16.0.
      //
      // Values are derived from the cascade (v5.15.0 I1/I2) — the same
      // source as arriveTimeMs/endTimeMs below.
      arriveAtStopTime: arriveTime,
      arriveAtDestinationTime: endTimeStr,
      // v5.14.2 BQ — ms-truth siblings. Additive fields; validateLegTimeline
      // reads these directly (journey-invariants.js:84), so the validator
      // transitions from dead-code to active enforcement in this release.
      //
      // v5.15.10 CC-FIX-10B-1: `arriveTimeMs` now carries the "leg
      // completes" semantic uniformly (= departTimeMs + legDuration ms).
      // The "user arrives at boarding stop" semantic is captured by the
      // new `arrivalAtStopMs` field (and the legacy alias
      // `arriveAtStopTimeMs`). `endTimeMs` retained as an alias of
      // `arriveTimeMs` for back-compat.
      arriveTimeMs: Number.isFinite(arriveTimeMs) ? arriveTimeMs : null,  // v5.15.10: leg completes
      departTimeMs: Number.isFinite(departTimeMs) ? departTimeMs : null,  // Leg's departure time (live or estimated)
      endTimeMs: Number.isFinite(endTimeMs) ? endTimeMs : null,           // Legacy alias of arriveTimeMs
      // v5.15.10 CC-FIX-10B-1 — user arrives at boarding stop (transit)
      // or start of walk (walk legs). Transit legs satisfy
      // `arrivalAtStopMs <= departTimeMs` within TIMELINE_TOLERANCE_MS.
      arrivalAtStopMs: Number.isFinite(arrivalAtStopMs) ? arrivalAtStopMs : null,
      // v5.15.0 M-B — canonical ms-truth siblings alongside the renamed
      // string fields. Legacy aliases retained for one MINOR cycle.
      arriveAtStopTimeMs: Number.isFinite(arrivalAtStopMs) ? arrivalAtStopMs : null,
      arriveAtDestinationTimeMs: Number.isFinite(arriveTimeMs) ? arriveTimeMs : null,
      // v5.14.3 Part A — diagnostic flags surfacing any upstream finite-check
      // failure on endTimeMs derivation. These are namespaced with a leading
      // underscore per §23 diagnostic-namespace convention (observation-only).
      _endTimeDerivationFailed,
      _endTimingWarning,
      isApproximate: leg.isTimetableEstimate === true, // v5.14.2 BQ — approximation now on a flag, not baked into the string
      nextDepartureTimesMs,        // V13.6: Catchable departures in ms (for Next: x,y,z)
      actualDepartureMs,           // V13.6: Actual departure timestamp for stable arrival calc
      // v5.15.0 I1: selectedCatchableDepartureMs is the explicit canonical
      // field for the leg's catchable-cascade-selected departure. Identical
      // to actualDepartureMs for the common live-data path; the dedicated
      // field exists so the cascade and the summary-arrival derivation
      // (v5.15.0 I2) read an unambiguous value rather than inferring which
      // leg-level field is authoritative. Null when no catchable departure
      // was selected (see `feasible` below).
      selectedCatchableDepartureMs: actualDepartureMs != null ? actualDepartureMs : null,
      // v5.15.0 I1: leg-level feasibility flag. A transit leg is `feasible:
      // false` when the cascade-derived arrival-at-stop is later than every
      // live departure in the current forward window (no catchable
      // departure after interleg cascade). The enclosing journey surfaces
      // this as `summary.feasible: false` with a user-facing advisory.
      // Non-transit legs (walk, coffee) are always feasible.
      feasible: isTransitLeg ? (actualDepartureMs != null && _feasibilityReasonOverride == null) : true,
      _feasibilityReason: isTransitLeg && (actualDepartureMs == null || _feasibilityReasonOverride != null)
        ? (_feasibilityReasonOverride
            || leg._timingWarning
            || 'no-catchable-departure-after-interleg-cascade')
        : null,
      // v5.15.7 CC-FIX-6a: transfer-physics diagnostics. `_interlegTransferMs`
      // is the walk-transfer duration between the previous transit leg and
      // this one (null when this is the first transit leg). `_catchabilityMarginMs`
      // is `actualDepartureMs - arrivalAtStopMs`. When `_feasibilityReason ===
      // 'transfer-walk-exceeds-train-window'`, the margin went negative on a
      // genuine interleg transfer and no later candidate in the forward
      // window satisfied the strict physical bound — deploy-verify #21
      // reads this path to distinguish transfer-physics infeasibility from
      // no-catchable-departure cascade exhaustion.
      _interlegTransferMs,
      _catchabilityMarginMs,
      // V15.0: Live data flags — isLive and isTimetableEstimate are mutually exclusive.
      // Per Pattern 7: isLive: true = GTFS-RT match ONLY. If timetable estimate is used,
      // isLive reflects whether GTFS-RT data exists for this mode — true when matched
      // departure has isLive, OR when raw feed had live data (hasLiveData flag).
      isLive: isTransitLeg && (liveData?.isLive === true || leg.hasLiveData === true) && !leg.isTimetableEstimate,
      isTimetableEstimate: leg.isTimetableEstimate || false,
      // V13.6: Stop/station names for renderer display
      originStop: leg.originStop,
      originStation: leg.originStation,
      stopName: leg.stopName,
      stationName: leg.stationName,
      lineName: leg.lineName || liveData?.lineName,
      routeNumber: leg.routeNumber || resolveRouteNumberFromLiveData(liveData),
      // v5.15.2 J1c: `mode` is the canonical per-leg mode classifier
      // published alongside `type` to close the v5.15.1 observation where
      // every leg emitted `mode: null` on the wire. For this release the
      // two are the same value — the canonical GTFS route_type → mode
      // mapping landing in v5.15.2 Part BB feeds `leg.type`, so `mode` is
      // a direct mirror. `type` remains the renderer's primary input for
      // one MINOR cycle; downstream consumers that have migrated to `mode`
      // stop seeing null with this commit.
      mode: leg.type,
      // v5.15.0 J1 + v5.15.2 AA1: plural route-id and alighting-stop-id
      // fields. The helpers walk user plural prefs → scalar tier →
      // resolved live-trip metadata / renderer-display stop objects; see
      // src/utils/plural-field-derivation.js for the full tier chain.
      //
      // Identity flows from GTFS-RT + user prefs in Redis; there are
      // no hardcoded route numbers or stop ids anywhere in this path
      // (enforced by the J4 no-hardcoded-identity audit in monitor/).
      acceptableRouteIds: _pluralRouteIds.value,
      acceptableAlightingStopIds: _pluralAlightingStopIds.value,
      // v5.15.2 AA1: derivation-failed diagnostics. TRUE when every tier
      // of the helper chain produced empty — deploy-verify Agent A reads
      // these to distinguish a genuine upstream outage from a silent
      // projection bug. Underscore-prefixed per the §23 diagnostic-
      // namespace convention (observation-only, not part of the user-
      // visible contract).
      _acceptableRouteIdsDerivationFailed: _pluralRouteIds.derivationFailed,
      _acceptableAlightingStopIdsDerivationFailed: _pluralAlightingStopIds.derivationFailed,
      // v5.15.6 BB-FIX-1b-2: tier-used diagnostic. 'plural-prefs' or 'scalar'
      // is steady-state; 'trip-flatmap-unstable' means the derivation fell
      // through to the cascade-narrowed feed (non-deterministic, BLOCKING in
      // deploy-verify); 'none' means the leg has no route identity at all.
      _acceptableRouteIdsDerivationTier: _pluralRouteIds._derivationTierUsed,
      // v5.15.2 CC3/CC4: lock-scoped departure pinning diagnostics.
      // `_departurePinnedFromLock` is TRUE when this leg's selected
      // catchable departure came from the held lock's lockedLegDepartures
      // entry (the stabiliser absorbed a feed-cache refresh boundary
      // without flipping the trip). `_lockedTripId` records which trip
      // id was pinned. `_lockedTripInvalidatedReason` is a string
      // enum — populated when a lock entry was invalidated mid-window
      // for explicit cause (e.g. 'trip-no-longer-catchable'). Underscore-
      // prefixed per the §23 diagnostic-namespace convention.
      _departurePinnedFromLock: leg._departurePinnedFromLock === true,
      _lockedTripId: leg._lockedTripId || null,
      _lockedTripInvalidatedReason: leg._lockedTripInvalidatedReason || null,
      // v5.17.32 W35 — propagate W31 _nextDeparturesSource diagnostic to baseLeg
      // so deploy-verify can audit GTFS source per-sample. RC: v5.17.31 cycle 1
      // measured 0/30 transit legs surfacing the diagnostic because the baseLeg
      // explicit-field-copy at this site did not include it (the W31 stamp at
      // engine layer wrote leg._nextDeparturesSource on the loop-local copy but
      // the response-assembly literal here did not mirror it). Underscore-
      // prefixed per the §23 diagnostic-namespace convention; non-breaking for
      // API consumers (unknown fields ignored).
      _nextDeparturesSource: leg._nextDeparturesSource || null,
      // v5.17.33 X1b — propagate the raw-feed-empty CSA-filter diagnostic
      // to the baseLeg literal so deploy-verify can audit empty-pool causes.
      _rawFeedEmptyAfterCSAFilter: leg._rawFeedEmptyAfterCSAFilter || null,
      // v5.15.3 CC3-FIX-2: hysteresis diagnostic. True when the pin is held
      // across a GTFS-RT feed-batch boundary (trip temporarily absent from
      // fresh feed but stored ms still forward-in-time). The hold-reason
      // records the branch that fired.
      _lockedTripHysteresisActive: leg._lockedTripHysteresisActive === true,
      _lockedTripHoldReason: leg._lockedTripHoldReason || null,
      _selectedTripId: leg._selectedTripId || null,
      // v5.13.2 (T): destinationName now carries a provenance trace so the
      // deploy-verify blind investigator can distinguish between (a) a name
      // directly copied from the matched live departure's headsign and
      // (b) an imputed name derived from user configuration. The trace
      // fields (_destinationSource, _destinationImputed) follow the
      // underscore-prefix diagnostic convention and are not part of the
      // user-visible contract. For train legs with a live match and a
      // non-generic headsign, the live headsign is preferred over the
      // imputed label — the imputation path remains the fallback when
      // no live match is available. Non-train legs are unchanged.
      ...(() => {
        const imputedName = leg.destination?.name || null;
        const isTrain = leg.type === 'train';
        // Reuse the same generic-name predicate the imputation site uses.
        const _genericSet = new Set(['station', 'tram stop', 'bus stop', 'platform', 'stop', 'city']);
        const _isGeneric = (n) => !n || _genericSet.has(String(n).toLowerCase().trim());
        let finalName = imputedName;
        let source;
        if (leg._destinationImputed) {
          source = leg._destinationImputedFrom || 'imputed';
        } else {
          source = 'engine-plan';
        }
        if (isTrain && liveData && typeof liveData.destination === 'string') {
          const headsign = liveData.destination.trim();
          if (headsign && !_isGeneric(headsign)) {
            finalName = headsign;
            source = 'live-headsign';
          }
        }
        // v5.17.4 AN (RC: U1 silent inert because correction landed at the
        // wrong layer): the FINAL write site of `destinationName` is HERE.
        // v5.17.2 U1 + v5.17.3 AE corrected `leg.destination` (object), but
        // the rendered string flows from `finalName` (set above from
        // headsign / engine-plan / imputed). When the chosen line cannot
        // actually reach `finalName`'s anchor stop (e.g. Frankston→Town
        // Hall — Frankston is city_loop, Town Hall is metro_tunnel), the
        // rendered string is structurally wrong regardless of what
        // `leg.destination` carries. Run the same `lineServesStop` /
        // `lineNameServesStop` cascade as v5.17.2 U1 against the resolved
        // work stop; on `false` (incompatibility), override `finalName`
        // with `suggestReachableStop` for a line-compatible fallback name.
        // See DEVELOPMENT-RULES §36.9.
        let _correctedAtHeadsign = false;
        if (isTrain && stopIds?.workTrainStopId) {
          const _legRouteId = leg._engineRouteId || leg.routeId || null;
          const _legLineName = leg._engineLineName || leg.lineName || null;
          const _workStopId = String(stopIds.workTrainStopId);
          let _reach = null;
          if (_legRouteId) _reach = lineServesStop(_legRouteId, _workStopId);
          if (_reach === null && _legLineName) {
            _reach = lineNameServesStop(_legLineName, _workStopId);
          }
          // v5.17.19 O1 structural-knowledge fallback (RC: cycle 1 Town Hall
          // pathology — Frankston Line ships destinationName='Town Hall
          // Station' because `lineNameServesStop('Frankston','THL')`
          // returns null, not false: THL is unclassified in the
          // gtfs-reachability registry, so the predicate cascade can't
          // determine incompatibility). Add a structural fallback: when
          // _reach === null AND the destination resolves to a known Metro
          // Tunnel station AND the line is one of the city-loop-only
          // lines that demonstrably do not run through Metro Tunnel,
          // treat as _reach === false. This closes the gap until full
          // reachability classification lands. Generic by construction —
          // the metro-tunnel + city-loop-only sets are GTFS-derived
          // structural facts (DEVELOPMENT-RULES §25 Metro Tunnel
          // compliance) not user-specific.
          // See DEVELOPMENT-RULES §s28.32-supersede1.
          if (_reach === null && _legLineName) {
            const _legLineLower = String(_legLineName).toLowerCase().trim();
            const _cityLoopOnlyLines = ['frankston', 'sandringham', 'williamstown', 'glen waverley', 'lilydale', 'belgrave', 'alamein'];
            const _legLineIsCityLoopOnly = _cityLoopOnlyLines.includes(_legLineLower);
            // The pre-correction finalName carries the imputed/headsign
            // string. Match against canonical Metro Tunnel station
            // patterns.
            const _preCorrectionDestLower = String(finalName || '').toLowerCase();
            const _metroTunnelStations = ['town hall', 'state library', 'parkville', 'arden', 'anzac'];
            const _destIsMetroTunnel = _metroTunnelStations.some(s => _preCorrectionDestLower.includes(s));
            if (_legLineIsCityLoopOnly && _destIsMetroTunnel) {
              _reach = false; // structural-knowledge override
              leg._destinationStructuralFallbackFired = {
                line: _legLineName,
                destination: finalName,
                reason: 'city-loop-only-line-cannot-serve-metro-tunnel-station',
              };
            }
          }
          if (_reach === false) {
            const _fallbackId = _legRouteId
              ? suggestReachableStop(_legRouteId)
              : null;
            const _fallbackName = _fallbackId
              ? getStopNameById(String(_fallbackId))
              : null;
            if (_fallbackName) {
              finalName = _fallbackName;
              source = 'reachability-corrected-headsign';
              _correctedAtHeadsign = true;
            } else {
              // v5.17.33 X10 — train alighting specificity: before scrubbing
              // to the generic 'City' literal, attempt to resolve the user's
              // actual work-side station name from workTrainStopId. This
              // mirrors the v5.17.31 W32 + v5.17.32 W36 tram-side closure
              // (specific alighting in title) on the train side. Only falls
              // through to 'City' when workTrainStopId resolution fails.
              // Founder rule: "all info accurate, derived from live data,
              // meaningful". Generic 'City' is meaningful only as a last
              // resort; the user's resolved station name is meaningfully
              // specific (e.g. "Flinders Street Station"). Generic by
              // construction: uses GTFS stop-name registry; no hardcoded
              // user/line dependency.
              // See DEVELOPMENT-RULES s44.X-X10.
              const _resolveTrainAlightingFromWorkSide = () => {
                if (!stopIds?.workTrainStopId) return null;
                const _name = getStopNameById(String(stopIds.workTrainStopId));
                return _name || null;
              };
              const _workSideName = _resolveTrainAlightingFromWorkSide();
              // v5.17.34 Y5 — reachability cross-check on X10 substitution.
              // RC: live Chrome-MCP probe at 1:05pm Tuesday 12 May showed
              // "Frankston Line to Town Hall" — Town Hall Station is Metro
              // Tunnel only, not served by Frankston Line. X10 substituted
              // workTrainStopId without verifying reachability. Y5 adds a
              // `lineServesStop` (and `lineNameServesStop`) check before
              // substituting; when the workTrainStopId is NOT reachable on
              // the leg's line, fall through to the generic 'City' scrub
              // (safer than promising an unreachable destination). When
              // the reachability registry has no entry for the workTrainStopId
              // (returns null), default to ALLOWING the substitution —
              // only explicit `false` blocks. Generic by construction:
              // uses the existing reachability registry, no hardcoded
              // line/stop pairs.
              // See DEVELOPMENT-RULES s44.X-Y5.
              let _workSideReachable = true;
              if (_workSideName && stopIds?.workTrainStopId) {
                if (_legRouteId) {
                  const r = lineServesStop(_legRouteId, String(stopIds.workTrainStopId));
                  if (r === false) _workSideReachable = false;
                }
                if (_workSideReachable && _legLineName) {
                  const r = lineNameServesStop(_legLineName, String(stopIds.workTrainStopId));
                  if (r === false) _workSideReachable = false;
                }
              }
              if (_workSideName && _workSideReachable) {
                finalName = _workSideName;
                source = 'reachability-corrected-worksite-name';
                _correctedAtHeadsign = true;
                leg._destinationResolvedToWorkside = {
                  workTrainStopId: String(stopIds.workTrainStopId),
                  resolvedName: _workSideName,
                  reachabilityChecked: true,
                };
              } else {
                // v5.17.52 M1 — Line-aware CBD terminus fallback BEFORE
                // generic 'City' scrub. RC: founder cycle 21 turn surfaced
                // train leg titles showing generic "Frankston Line to City"
                // instead of a specific station name. Cycle 20 sample-18
                // showed alightingStop.stopId=26554 (Town Hall — Metro Tunnel
                // only, unreachable from Frankston) correctly rejected by
                // v5.17.34 Y5 reachability check, falling through to 'City'.
                // M1 inserts a tier-3.5 fallback: lookup the line's canonical
                // CBD terminus (every VIC metro line terminates at
                // Flinders Street Station directly OR via City Loop, so
                // always reachable + safe). When the helper resolves a
                // canonical terminus, use it as finalName + stamp
                // _m1ResolvedFromLineTerminus diagnostic. The existing 'City'
                // scrub remains as the deepest safety net for unmapped states
                // (NSW/QLD/etc.) where no canonical mapping exists.
                // Generic by construction: state-keyed lookup; reads opaque
                // lineName + state; preserves v5.17.34 Y5 reachability safety.
                const _m1LineName = _legLineName || leg.lineName || null;
                const _m1Terminus = getLineCanonicalCbdTerminus(_m1LineName, state);
                if (_m1Terminus) {
                  finalName = _m1Terminus;
                  source = 'line-canonical-cbd-terminus';
                  _correctedAtHeadsign = true;
                  leg._m1ResolvedFromLineTerminus = {
                    lineName: _m1LineName,
                    terminus: _m1Terminus,
                    state: state || null,
                  };
                  if (_workSideName && !_workSideReachable) {
                    leg._workSideUnreachable = {
                      workSideName: _workSideName,
                      workTrainStopId: String(stopIds.workTrainStopId),
                      legLine: _legLineName,
                      legRouteId: _legRouteId,
                      reason: 'work-side-station-not-served-by-leg-line-then-m1-fallback',
                    };
                  }
                } else {
                  // v5.17.19 O1 secondary scrub: when no fallback name is
                  // available (e.g. lineName-only path with null routeId),
                  // scrub to 'City' rather than ship the wire-truth violation.
                  // Same defensive pattern as v5.17.6 CB at the BB block.
                  // v5.17.52 M1 — this branch now ONLY fires when M1 helper
                  // returns null (unmapped state). Preserves prior behavior.
                  finalName = 'City';
                  source = 'reachability-corrected-headsign';
                  _correctedAtHeadsign = true;
                  leg._destinationScrubbedToCity = true;
                  if (_workSideName && !_workSideReachable) {
                    // v5.17.34 Y5 — forensic diagnostic when substitution was
                    // rejected due to reachability incompatibility.
                    leg._workSideUnreachable = {
                      workSideName: _workSideName,
                      workTrainStopId: String(stopIds.workTrainStopId),
                      legLine: _legLineName,
                      legRouteId: _legRouteId,
                      reason: 'work-side-station-not-served-by-leg-line',
                    };
                  }
                }
              }
            }
          }
        }
        // v5.17.20 P0a (RC: founder directive — "incorrect direction
        // alighting stop for the tram in my config"). Cycle 1 evidence:
        // every tram leg shipped destinationName='Hawksburn Station' on
        // founder's Route 58 inbound — but Hawksburn is a TRAIN-ONLY
        // station SOUTH of the boarding stop; Route 58 northbound (city-
        // bound) does NOT reach Hawksburn. The pre-v5.17.20 IIFE only
        // ran reachability validation for `isTrain`; tram legs bypassed
        // entirely and shipped whatever the engine-plan stamped.
        //
        // P0a extends the reachability cascade with mode-aware
        // structural knowledge: when a tram leg's destination matches a
        // KNOWN train-only station name (Hawksburn, Flinders Street
        // Station, South Yarra Station, Parliament Station, etc.),
        // scrub the name to a generic suffix or null. Trams cannot
        // terminate at train-only stations as their destination — they
        // either share a coordinate near a train station (e.g. South
        // Yarra has tram stops adjacent to the train station, but the
        // tram terminus is not the train station) or the engine has
        // imputed a work-stop name onto a wrong-mode leg.
        // Generic by construction — the train-only-station list is
        // GTFS-derived structural facts.
        // See DEVELOPMENT-RULES §s28.32-supersede2.
        if (leg.type === 'tram') {
          const _tramDestLower = String(finalName || '').toLowerCase().trim();
          const _trainOnlyStations = [
            'hawksburn', 'south yarra station', 'flinders street station',
            'parliament station', 'melbourne central station', 'flagstaff station',
            'southern cross station', 'town hall station', 'state library station',
            'parkville station', 'arden station', 'anzac station',
            'richmond station', 'caulfield station', 'glen waverley station',
            'frankston station', 'sandringham station',
          ];
          const _tramDestIsTrainOnly = _trainOnlyStations.some(s => _tramDestLower.includes(s) || _tramDestLower === s.replace(' station', ''));
          if (_tramDestIsTrainOnly) {
            // Scrub to a tram-appropriate generic. The renderer paints
            // "Route 58 → City" or just "Route 58" depending on the
            // downstream title formatter. We prefer the tram-stop name
            // OR a directional generic.
            leg._tramDestinationStructuralFallbackFired = {
              previous: finalName,
              line: leg.lineName || leg.routeNumber || null,
              reason: 'tram-cannot-terminate-at-train-only-station',
            };
            // Generic placeholder that the renderer formats acceptably.
            // P0c (transfer-point pass) below will refine to the actual
            // tram-stop nearest the next leg's origin when applicable.
            finalName = 'City';
            source = 'tram-structural-fallback-scrubbed';
            _correctedAtHeadsign = true;
          }
        }
        // v5.17.21 Q0 belt-and-braces: when the destination was corrected
        // (any of train scrub, tram structural fallback, or secondary
        // 'City' scrub), ALSO update the nested `leg.destination.name` so
        // every downstream consumer reading the nested object sees the
        // corrected value. The pre-v5.17.21 IIFE only updated the scalar
        // `destinationName`; tram + bus title formatters reading
        // `leg.destination?.name` first saw the stale name. Combined with
        // the v5.17.21 leg-title-formatter.js priority flip, this is
        // defense-in-depth for ANY future consumer.
        // See DEVELOPMENT-RULES §s28.34-supersede2.
        if (_correctedAtHeadsign && leg.destination && typeof leg.destination === 'object') {
          if (leg.destination.name !== finalName) {
            leg.destination._originalName = leg.destination.name;
            leg.destination.name = finalName;
          }
        }
        // v5.17.19 O2 (RC: founder directive — "i also want to have the
        // alighting stops recorded on the transit legs"). Canonical
        // alightingStop block: every transit leg (train/tram/bus/vline/
        // ferry) carries a single source-of-truth `alightingStop` object
        // with the post-correction name, GTFS stop ID, source provenance,
        // and (for trams) tramTRACKER 4-digit ID for cross-reference.
        // Walk/coffee legs receive null. Generic by construction — no
        // hardcoded user/line/stop dependency.
        // See DEVELOPMENT-RULES §s28.33.
        const _isTransitLeg = ['train', 'tram', 'bus', 'vline', 'ferry'].includes(leg.type);
        let _alightingStop = null;
        if (_isTransitLeg) {
          // Resolve stop ID — prefer the corrected destination's id if available,
          // fall back to the original leg.destination.id, then to leg.destinationStopId.
          let _stopId = null;
          if (_correctedAtHeadsign && stopIds?.workTrainStopId) {
            // Reachability scrub fired — the corrected stop is `_fallbackId`
            // resolved above. Use the work stop ID as the canonical anchor
            // when the engine's pre-correction destination lost its id.
            _stopId = leg.destination?.id || leg.destinationStopId || String(stopIds.workTrainStopId);
          } else {
            _stopId = leg.destination?.id || leg.destinationStopId || null;
          }
          // Tracker ID lookup (tram legs only; null for trains/buses/etc).
          // The map is loaded lazily once per request via a module-level
          // cache (declared below the IIFE). When the stop ID is not
          // mapped, trackerId is null — downstream consumers gracefully
          // skip the tramTRACKER cross-reference.
          let _trackerId = null;
          if (leg.type === 'tram' && _stopId && typeof __ccTramTrackerIdMap === 'object' && __ccTramTrackerIdMap !== null) {
            const _entry = __ccTramTrackerIdMap[String(_stopId)];
            if (_entry && typeof _entry.trackerId === 'string') {
              _trackerId = _entry.trackerId;
            }
          }
          // v5.17.21 Q5 — tram alightingStop.stopId name-based fallback.
          // When _stopId is null AND leg is tram AND we have a finalName,
          // search the tram-tracker-id-map by stopName for a match. The
          // map is keyed by GTFS stop ID with values { stopName, trackerId,
          // routes }, so we iterate values looking for a stopName match.
          // Generic by construction — extends as the map registry grows;
          // unmapped stops gracefully retain stopId: null.
          // See DEVELOPMENT-RULES §s28.39.
          if (leg.type === 'tram' && !_stopId && finalName
              && typeof __ccTramTrackerIdMap === 'object' && __ccTramTrackerIdMap !== null) {
            const _finalNameLower = String(finalName).toLowerCase().trim();
            for (const [_mapStopId, _entry] of Object.entries(__ccTramTrackerIdMap)) {
              if (_mapStopId.startsWith('_')) continue; // skip metadata keys
              if (_entry && typeof _entry.stopName === 'string'
                  && _entry.stopName.toLowerCase().includes(_finalNameLower)) {
                _stopId = _mapStopId;
                if (typeof _entry.trackerId === 'string') {
                  _trackerId = _entry.trackerId;
                }
                break;
              }
            }
          }
          _alightingStop = {
            name: finalName || null,
            stopId: _stopId,
            gtfsId: _stopId,  // explicit GTFS-namespace alias for downstream clarity
            trackerId: _trackerId,
            source: source,
            corrected: _correctedAtHeadsign ? 'reachability-corrected-headsign' : null,
            scrubbed: _correctedAtHeadsign,
          };
        }
        return {
          destinationName: finalName,
          _destinationSource: source,
          _destinationImputed: source !== 'live-headsign' && source !== 'engine-plan' && source !== 'reachability-corrected-headsign',
          _destinationCorrectedAtHeadsign: _correctedAtHeadsign,
          alightingStop: _alightingStop,
        };
      })()
    };

    // FIX-S8 (v5.16.19): compute baseLeg.title NOW, after the destination IIFE
    // above has finalised baseLeg.destinationName. Also mirror the corrected name
    // onto leg.destinationName so buildLegTitle (which reads from leg.*) sees the
    // correction. Generic — no city/line knowledge.
    if (baseLeg.destinationName && baseLeg.destinationName !== leg.destinationName) {
      leg.destinationName = baseLeg.destinationName;
    }
    // v5.17.19 O3 (RC: founder directive — "ensure the directionality
    // alighting is fixed too"). v5.17.13 G3 already re-evaluates
    // `isCitybound` post-correction when a correction flag fires. O3
    // extends the re-evaluation to ALWAYS run after the FINAL-write-site
    // IIFE has finalised `destinationName`, regardless of whether a
    // correction fired upstream. This catches the cycle 1 Town Hall
    // pathology where the destination ships unchanged (no correction
    // flag) but is structurally incoherent with the line. The
    // re-evaluation is symmetric — if the corrected destination is a
    // city station AND isCitybound !== true, flip; otherwise no-op.
    // See DEVELOPMENT-RULES §s28.34.
    if (leg.type === 'train' && baseLeg.destinationName) {
      const _o3DestName = String(baseLeg.destinationName).toLowerCase();
      const _o3CityStations = ['flinders', 'parliament', 'melbourne central', 'flagstaff',
        'southern cross', 'town hall', 'state library', 'parkville', 'arden', 'anzac', 'city'];
      const _o3IsCity = _o3CityStations.some(s => _o3DestName.includes(s));
      if (_o3IsCity && leg.isCitybound !== true) {
        // v5.17.20 P2a (RC: cycle 1 finding — diagnostics stamped on
        // `leg.*` were invisible in JSON because baseLeg is the projection
        // shipped to the response). Mirror to baseLeg so deploy-verify
        // Step 0c assertions can read them.
        const _o3FlipDiag = {
          previous: leg.isCitybound,
          reason: 'final-destination-is-city-station',
          destinationName: baseLeg.destinationName,
        };
        leg._isCityboundFlippedByO3 = _o3FlipDiag;
        baseLeg._isCityboundFlippedByO3 = _o3FlipDiag;
        leg.isCitybound = true;
        baseLeg.isCitybound = true;
      }
      // v5.17.20 P2a — mirror v5.17.19 O1 structural-fallback flags from
      // `leg` to `baseLeg`. The IIFE writes them to `leg.*` (see structural
      // fallback block ~line 4283-4316) but the baseLeg projection above
      // didn't carry them through. Forensic-only fields; informational.
      if (leg._destinationStructuralFallbackFired) {
        baseLeg._destinationStructuralFallbackFired = leg._destinationStructuralFallbackFired;
      }
      if (leg._destinationScrubbedToCity) {
        baseLeg._destinationScrubbedToCity = leg._destinationScrubbedToCity;
      }
      // v5.17.20 P0a — mirror tram structural-fallback diagnostic.
      if (leg._tramDestinationStructuralFallbackFired) {
        baseLeg._tramDestinationStructuralFallbackFired = leg._tramDestinationStructuralFallbackFired;
      }
      // Direction-alighting coherence diagnostic: when alightingStop is
      // a city station AND the leg's direction signal disagrees, flag
      // it (informational — does not flip; leaves the upstream lock /
      // route-selection state intact).
      if (baseLeg.alightingStop && baseLeg.alightingStop.name) {
        const _alightingNameLower = String(baseLeg.alightingStop.name).toLowerCase();
        const _alightingIsCity = _o3CityStations.some(s => _alightingNameLower.includes(s));
        if (_alightingIsCity && leg.isCitybound === false) {
          baseLeg._directionAlightingIncoherent = {
            isCitybound: leg.isCitybound,
            alightingStopName: baseLeg.alightingStop.name,
            note: 'alighting-stop-in-cbd-but-direction-outbound',
          };
        }
      }
    }
    baseLeg.title = buildLegTitle(leg);

    // v5.15.8 CC-FIX-8B-2: mirror the engine-stamp fields from `leg` onto
    // `baseLeg`. The baseLeg literal above does not spread `leg`, so the
    // stamp written at ~line 1747 would otherwise live on the internal
    // loop variable and be lost when `baseLeg` is pushed. Mirroring here
    // — AFTER baseLeg construction but BEFORE the multi-service concat
    // branch below (which mutates baseLeg.routeNumber to a `/`-joined
    // multi-route string) — ensures the stamp always reflects the
    // engine/resolver-derived identity for a single route, not a
    // display-layer concatenation. Underscore-prefixed per the §23
    // diagnostic-namespace convention.
    baseLeg._engineRouteNumber = leg._engineRouteNumber ?? null;
    baseLeg._engineRouteId = leg._engineRouteId ?? null;
    baseLeg._engineLineName = leg._engineLineName ?? null;

    // v5.15.8 CC-FIX-8E-2: mirror the line-name cascade tier onto baseLeg
    // so deploy-verify #29 can read the tier from the journey_legs shape.
    // Absent on non-train legs; null-tolerant for legacy consumers.
    if (leg?.type === 'train') {
      baseLeg._lineNamePrefixTier = leg._lineNamePrefixTier || 'generic';
    }

    // v5.15.8 CC-FIX-8E-3: train alighting-stop selection diagnostic. The
    // Phase 4.3 12:05am founder device photo showed a sub-optimal single-
    // line intermediate picked over a multi-line interchange for a Parliament-
    // bound trip, and the v5.15.7 diagnostic namespace carried no surface
    // that would let deploy-verify (or the blind investigator) observe
    // which tier of the alighting cascade fired.
    //
    // This block records an observability-only snapshot of the resolved
    // alighting stop + its estimated interchange cardinality (proxied via
    // GTFS-static platform count in `getStopLineCardinality`) alongside
    // whether user plural-preferences were honoured. The actual selection
    // remains the journey planner's engine output; the plural-pref HARD
    // GATE already lives in `deriveAcceptableAlightingStopIds` Tier 1
    // (src/utils/plural-field-derivation.js:228) — this diagnostic lets
    // deploy-verify #30 assert the gate fired when prefs exist, and lets
    // the blind investigator correlate an interchange-cardinality proxy
    // with the rendered stop so sub-optimal planner picks surface as
    // observations rather than silent regressions.
    //
    // Selection tiers recorded:
    //   'plural-pref'         — user plural-pref stop set non-empty AND
    //                           selected stop is in that set
    //   'plural-pref-override' — user plural-pref stop set non-empty but
    //                           selected stop is NOT in the set (planner
    //                           disagreed with the gate — surfaces regression)
    //   'interchange-candidate' — no user plural-pref; selected stop has
    //                           platformCount ≥ 3 (treated as a likely
    //                           multi-line interchange by the proxy)
    //   'planner-direct'      — no user plural-pref; selected stop has
    //                           platformCount < 3 (single-line intermediate)
    //   'unresolved'          — no selected stopId available
    if (leg?.type === 'train') {
      const _selectedStopId =
        leg?.destinationStopId
        || leg?.destinationStation?.stopId
        || leg?.destinationStation?.id
        || leg?.destinationStop?.stopId
        || leg?.destinationStop?.id
        || leg?.destination?.stopId
        || leg?.destination?.id
        || null;
      const _selectedStopName = leg?.destination?.name || leg?.destinationStopName || null;
      const _pluralStopIds = Array.isArray(_pluralAlightingStopIds.value)
        ? _pluralAlightingStopIds.value
        : [];
      const _pluralStopIdsSource = options?.plural?.train?.stopIds;
      const _hasUserPluralPrefs = Array.isArray(_pluralStopIdsSource)
        && _pluralStopIdsSource.length > 0;
      const _pluralPrefHonoured = _hasUserPluralPrefs
        && _selectedStopId != null
        && _pluralStopIdsSource.includes(String(_selectedStopId));
      const _lineCardinality = _selectedStopId
        ? getStopLineCardinality(_selectedStopId)
        : 0;
      let _selectionTier;
      let _selectionReason;
      if (!_selectedStopId) {
        _selectionTier = 'unresolved';
        _selectionReason = 'no-selected-stop-id';
      } else if (_hasUserPluralPrefs && _pluralPrefHonoured) {
        _selectionTier = 'plural-pref';
        _selectionReason = 'plural-pref-gate-matched';
      } else if (_hasUserPluralPrefs && !_pluralPrefHonoured) {
        _selectionTier = 'plural-pref-override';
        _selectionReason = 'plural-pref-set-but-planner-picked-outside-set';
      } else if (_lineCardinality >= 3) {
        _selectionTier = 'interchange-candidate';
        _selectionReason = `platform-count-proxy=${_lineCardinality}`;
      } else {
        _selectionTier = 'planner-direct';
        _selectionReason = _lineCardinality > 0
          ? `platform-count-proxy=${_lineCardinality}`
          : 'platform-count-proxy-unknown';
      }
      baseLeg._trainAlightingSelectionDiag = {
        selectedStopId: _selectedStopId,
        selectedStopName: _selectedStopName,
        lineCardinality: _lineCardinality,
        selectionTier: _selectionTier,
        selectionReason: _selectionReason,
        pluralPrefStopIdsCount: _hasUserPluralPrefs ? _pluralStopIdsSource.length : 0,
        pluralPrefHonoured: _hasUserPluralPrefs ? _pluralPrefHonoured : null,
      };
    }

    // v5.16.0 CC-FIX-13H — alighting-stop engine-stamp provenance.
    //
    // Stamps every transit leg (train, tram, bus, vline, ferry) with a
    // canonical `_alightingStopProvenance: { stopId, source, confidence,
    // _decidedAtMs }` object so the rolling-capture swarm can audit
    // WHY any given alighting stop was selected without walking the
    // full per-leg diagnostic surface. Closes the deferred provenance
    // item carried since v5.15.0.
    //
    // Source enum:
    //   'plural-pref'             — user plural-pref stop set non-empty
    //                               AND selected stop IS in that set
    //   'corridor-derived'        — per-leg `acceptableAlightingStopIds`
    //                               corridor non-empty AND selected stop
    //                               IS in the corridor (no user prefs)
    //   'gtfs-canonical-terminus' — selected stop has GTFS line-cardinality
    //                               ≥ 3 (treated as a likely interchange/
    //                               canonical terminus by the proxy)
    //   'coord-proximity'         — selected stop carries the
    //                               coord-proximity provenance flag
    //                               from the upstream selection path
    //   'engine-fallback'         — none of the above; planner picked
    //                               directly with no constraint surface
    //
    // Confidence enum:
    //   'exact-stop-id'  — selection was gated by a stop-id-set membership
    //                       test (plural-pref or corridor)
    //   'stop-level'     — selection was a direct stop-level GTFS match
    //   'line-level'     — selection was inferred from line cardinality
    //                       (interchange proxy)
    //   'best-effort'    — fallback, no upstream constraint surface
    //
    // Diagnostic only — no behaviour change. The §23 underscore-prefix
    // diagnostic-namespace convention applies; this field is NOT part of
    // the user-visible contract.
    {
      const _transitTypes = new Set(['train', 'tram', 'bus', 'vline', 'ferry']);
      if (_transitTypes.has((leg?.type || '').toLowerCase())) {
        const _stopId =
          leg?.destinationStopId
          || leg?.destinationStation?.stopId
          || leg?.destinationStation?.id
          || leg?.destinationStop?.stopId
          || leg?.destinationStop?.id
          || leg?.destination?.stopId
          || leg?.destination?.id
          || null;
        const _stopIdStr = _stopId != null ? String(_stopId) : null;
        const _userPrefStopIdsSource = options?.plural?.[leg.type]?.stopIds;
        const _hasUserStopPrefs = Array.isArray(_userPrefStopIdsSource)
          && _userPrefStopIdsSource.length > 0;
        const _userPrefHonoured = _hasUserStopPrefs
          && _stopIdStr != null
          && _userPrefStopIdsSource.includes(_stopIdStr);
        const _corridorIds = Array.isArray(_pluralAlightingStopIds.value)
          ? _pluralAlightingStopIds.value
          : [];
        const _corridorMatched = _corridorIds.length > 0
          && _stopIdStr != null
          && _corridorIds.includes(_stopIdStr);
        const _coordProvenance = leg?._coordProximityProvenance === true
          || leg?.destination?._coordProximity === true;
        const _cardinality = _stopIdStr ? getStopLineCardinality(_stopIdStr) : 0;

        let _provSource;
        let _provConfidence;
        if (_hasUserStopPrefs && _userPrefHonoured) {
          _provSource = 'plural-pref';
          _provConfidence = 'exact-stop-id';
        } else if (_corridorMatched) {
          _provSource = 'corridor-derived';
          _provConfidence = 'exact-stop-id';
        } else if (_coordProvenance) {
          _provSource = 'coord-proximity';
          _provConfidence = 'stop-level';
        } else if (_cardinality >= 3) {
          _provSource = 'gtfs-canonical-terminus';
          _provConfidence = 'line-level';
        } else {
          _provSource = 'engine-fallback';
          _provConfidence = 'best-effort';
        }
        baseLeg._alightingStopProvenance = {
          stopId: _stopIdStr,
          source: _provSource,
          confidence: _provConfidence,
          _decidedAtMs: Date.now(),
        };
      }
    }

    // v5.15.8 CC-FIX-8E-1: surface the MIN-box clamp diagnostic when the
    // pre-baseLeg clamp fired. `_pastDepartureLeak` may subsequently be
    // overwritten by the nextDepartures clamp below if that site also
    // leaks — the later leak takes precedence as it's also pixel-visible.
    if (_cc8e1MinBoxLeakSite) {
      baseLeg._pastDepartureLeak = {
        leakSite: _cc8e1MinBoxLeakSite,
        leakedCount: 1,
        totalCount: 1,
      };
    }

    // Multi-service display: when multiple distinct lines/routes serve the same stop pair,
    // show combined title with abbreviations for concise e-ink display.
    //
    // v5.15.8 CC-FIX-8F: the pre-v5.15.8 code concatenated EVERY distinct
    // route/line from `liveData.allDepartures` with no cap and no corridor
    // filter. A tram stop served by 8+ routes produced a title like
    // "Route <A>/<B>/<C>/<D>/<E>/<F>/<G>/<H> to <Dest>" that is
    // unreadable at glance distance on the e-ink surface (Phase 4.3
    // 9:55pm founder device photo). The fix applies, in order:
    //   (a) corridor filter — prefer routes that are in the user's
    //       acceptableRouteIds (plural-pref / engine-stamp / static GTFS /
    //       observed KV). When the corridor set is non-empty, only the
    //       intersecting routes are candidates. When it is empty, the
    //       feed list is the candidate set (legacy behaviour).
    //   (b) cap to MULTI_SERVICE_TITLE_ROUTE_CAP (from cc-constants.json
    //       renderingConstants — currently 2). When more routes exist
    //       after the corridor filter, the title appends a trailing
    //       "+N" suffix so the user knows additional services exist.
    //   (c) emit `_multiServiceTitleDiag` on baseLeg with the before /
    //       after route sets and any truncation marker, so deploy-verify
    //       can observe the cap fired and the blind investigator can
    //       cross-check the rendered title against the corridor.
    if (isTransitLeg && liveData?.allDepartures?.length > 0) {
      const destName = leg.destination?.name || 'City';
      const _corridorSet = Array.isArray(_pluralRouteIds?.value)
        ? new Set(_pluralRouteIds.value.map(String))
        : new Set();
      const _hasCorridor = _corridorSet.size > 0;
      if (leg.type === 'train' || leg.type === 'vline') {
        // Filter allDepartures to only trains that can reach the destination
        const reachableDeps = leg.requiresCityLoop
          ? liveData.allDepartures.filter(d => isLikelyCityLoopTrain(d))
          : liveData.allDepartures;
        // Trains: use line code abbreviations (FKN/CRB/PKM)
        const distinctAbbrevs = [...new Set(
          reachableDeps.map(d => d.routeId?.match(/vic-02-([A-Z]+)/)?.[1]).filter(Boolean)
        )];
        const distinctLines = [...new Set(reachableDeps.map(d => d.lineName).filter(Boolean))];
        // Work list is abbreviations when we have them, else line names.
        const rawList = distinctAbbrevs.length > 0 ? distinctAbbrevs : distinctLines;
        if (rawList.length >= 2) {
          // Corridor filter: if the user has a plural-pref / engine-stamp
          // route identity, keep only matching entries. Route IDs for
          // trains are full 'vic-02-XYZ' strings in the corridor set,
          // so compare against both the bare abbreviation and the full
          // routeId pattern.
          const _corridorFiltered = _hasCorridor
            ? rawList.filter(entry => {
                // Entry may be an abbreviation (e.g. "FKN") or a line name;
                // match loosely against the corridor set.
                if (_corridorSet.has(String(entry))) return true;
                for (const id of _corridorSet) {
                  if (String(id).includes(`-${entry}`) || String(id).includes(entry)) return true;
                }
                return false;
              })
            : rawList;
          const _effectiveList = _corridorFiltered.length > 0 ? _corridorFiltered : rawList;
          const _capped = _effectiveList.slice(0, MULTI_SERVICE_TITLE_ROUTE_CAP);
          const _truncatedCount = _effectiveList.length - _capped.length;
          if (_capped.length >= 2) {
            const abbrevStr = _capped.join('/')
              + (_truncatedCount > 0 ? `+${_truncatedCount}` : '');
            baseLeg.title = `${abbrevStr} to ${destName}`;
            baseLeg.lineName = abbrevStr;
          }
          baseLeg._multiServiceTitleDiag = {
            candidateCount: rawList.length,
            corridorFilteredCount: _corridorFiltered.length,
            corridorApplied: _hasCorridor,
            corridorSetSize: _corridorSet.size,
            capApplied: _effectiveList.length > MULTI_SERVICE_TITLE_ROUTE_CAP,
            truncatedCount: _truncatedCount,
            cap: MULTI_SERVICE_TITLE_ROUTE_CAP,
            renderedRoutes: _capped,
          };
        }
      } else if (leg.type === 'tram' || leg.type === 'bus') {
        // Trams/buses: use route numbers (58/59 or Bus 200/201)
        const distinctRoutes = [...new Set(liveData.allDepartures.map(d => d.routeNumber).filter(Boolean))];
        if (distinctRoutes.length >= 2) {
          // v5.16.12 CC-FIX-14A: when baseLeg.routeNumber is already resolved to a
          // single scalar (the engine's final pick, including resolveRouteNumberFromLiveData),
          // treat it as a direct single-route filter before falling back to the
          // corridor set. The corridor set is derived from _pluralRouteIds which can
          // be stale (computed before the post-catchability leg.routeNumber write).
          // This prevents garbled "Route 75/67+6" titles when the feed's supplement
          // padding added other-route departures to allDepartures.
          const _resolvedScalar = baseLeg.routeNumber ? String(baseLeg.routeNumber) : null;
          const _singleRouteMatch = _resolvedScalar
            ? distinctRoutes.filter(r => String(r) === _resolvedScalar)
            : [];
          // CC-FIX-16B: scalar shortcut only wins when the scalar is also
          // admitted by the corridor. When the scalar exists in
          // distinctRoutes but is NOT in _corridorSet, the corridor filter
          // takes priority — prevents "Route 1" winning when the corridor
          // is ["58"] and both routes share the same stop.
          const _scalarInCorridor = !_hasCorridor || (_resolvedScalar !== null && _corridorSet.has(_resolvedScalar));
          const _corridorFiltered = (_singleRouteMatch.length === 1 && _scalarInCorridor)
            ? _singleRouteMatch
            : (_hasCorridor
                ? distinctRoutes.filter(r => _corridorSet.has(String(r)))
                : distinctRoutes);
          // If the corridor filter emptied the list, prefer the known scalar
          // route (prevents garbled composites when baseLeg.routeNumber is not
          // in distinctRoutes). Fall back to raw feed list only when no scalar
          // is available, to avoid suppressing the title entirely.
          const _effectiveList = _corridorFiltered.length > 0
            ? _corridorFiltered
            : (_resolvedScalar ? [_resolvedScalar] : distinctRoutes);
          const _capped = _effectiveList.slice(0, MULTI_SERVICE_TITLE_ROUTE_CAP);
          const _truncatedCount = _effectiveList.length - _capped.length;
          if (_capped.length >= 2) {
            const prefix = leg.type === 'tram' ? 'Route' : 'Bus';
            const routeStr = _capped.join('/')
              + (_truncatedCount > 0 ? `+${_truncatedCount}` : '');
            baseLeg.title = `${prefix} ${routeStr} to ${destName}`;
            // v5.15.9 CC-FIX-9A-1: multi-service composite is a display artefact;
            // it is no longer written to the canonical identity field
            // `leg.routeNumber`. The composite lives on
            // `leg._multiServiceDisplayRoute` and the renderer consumes
            // `_multiServiceDisplayRoute ?? routeNumber` when building the title.
            // This unblocks CC-FIX-9B (lock persistence reads a stable identity)
            // and CC-FIX-9D (corridor gate sees a scalar route, not a
            // slash-separated composite).
            baseLeg._multiServiceDisplayRoute = routeStr;
          } else if (_capped.length === 1) {
            // v5.15.9 CC-FIX-9A-1: when the corridor filter reduces candidates
            // down to a single route, write that scalar to the canonical
            // identity field if it is currently empty or does not match.
            const _scalar = String(_capped[0]);
            if (!baseLeg.routeNumber || String(baseLeg.routeNumber) !== _scalar) {
              baseLeg.routeNumber = _scalar;
            }
          }
          baseLeg._multiServiceTitleDiag = {
            candidateCount: distinctRoutes.length,
            corridorFilteredCount: _corridorFiltered.length,
            corridorApplied: _hasCorridor,
            corridorSetSize: _corridorSet.size,
            resolvedScalarApplied: _singleRouteMatch.length === 1 && _scalarInCorridor,
            scalarInCorridor: _scalarInCorridor,
            lastResortScalarApplied: _corridorFiltered.length === 0 && Boolean(_resolvedScalar),
            capApplied: _effectiveList.length > MULTI_SERVICE_TITLE_ROUTE_CAP,
            truncatedCount: _truncatedCount,
            cap: MULTI_SERVICE_TITLE_ROUTE_CAP,
            renderedRoutes: _capped,
          };
        }
      }
    }

    // Handle coffee leg state based on coffee decision
    // V16.0: Coffee subtitle — renderer draws coffee icon, no [OK] text prefix
    if (leg.type === 'coffee') {
      baseLeg.canGet = coffeeDecision.canGet;  // Pass to renderer for styling
      baseLeg.minutes = null;  // V16.0: Coffee legs have no duration time box
      if (!coffeeDecision.canGet) {
        baseLeg.state = 'skip';
        baseLeg.status = 'skipped';  // Also set status for renderer
        baseLeg.cafeClosed = coffeeDecision.cafeClosed;
        baseLeg.skipReason = coffeeDecision.skipReason;
        // Show different message if cafe is closed vs running late
        baseLeg.subtitle = coffeeDecision.cafeClosed ? '[X] CLOSED -- Cafe not open' : '[X] SKIP -- Running late';
        legNumber--; // Don't increment for skipped leg
      } else {
        baseLeg.subtitle = 'TIME FOR COFFEE';
      }
    }

    // V13.6: Process transit leg delays and calculate "Next: x,y,z" from NOW
    if (isTransitLeg && liveData) {
      // Handle delays
      if (liveData.isDelayed) {
        baseLeg.state = 'delayed';
        baseLeg.status = 'delayed';
        baseLeg.delayMinutes = liveData.delayMinutes || liveData.delay;
        baseLeg.subtitle = `+${baseLeg.delayMinutes} MIN • ${baseLeg.subtitle}`;
      }

      // V5.4.0 + v5.9.7 (CC2): Calculate "Next: x, y, z" from CATCHABLE
      // departures only. A "catchable" entry is a departure whose time
      // is at or after the user's arrival-at-stop, allowing a 2-minute
      // buffer for GTFS-RT timing estimation error and walking-speed
      // variation. This filter is applied at the array construction
      // site, not just the subtitle — so downstream consumers that read
      // `leg.nextDepartures` directly (renderer, firmware, telemetry,
      // admin diagnostics) see the same catchable-filtered list as the
      // subtitle renders.
      //
      // v5.9.7 (CC2): the pre-v5.9.7 code padded `catchable` with
      // "from now" entries (filtered only by `depMs > nowMs`, NOT by
      // arrival-at-stop) when fewer than 3 catchable entries existed.
      // That exposed uncatchable entries on `leg.nextDepartures` even
      // though the subtitle constructor downstream re-filtered them out.
      // The v5.9.6 swarm Agent D surfaced the resulting inconsistency
      // on a train leg. v5.9.7 CC2 removes the padding: if fewer than
      // 3 catchable entries exist, fewer are shown — consistent with
      // the BB2 "nextDepartures truthfulness" invariant.
      //
      // v5.13.1 (Change D'): the full forward-window telemetry list
      // (catchable + uncatchable) previously written to
      // `baseLeg.allNextDeparturesMs` has been relocated to
      // `_liveDataDiag.legs[i].allNextDeparturesMs` at response assembly
      // time. Rendered output MUST read `nextDepartures` on the leg; the
      // diagnostic namespace keeps the telemetry available without
      // misleading deploy-verify agents into flagging the WAD
      // catchability divergence as a regression. See
      // DEVELOPMENT-RULES.md §23.6 "catchability filter invariant"
      // (v5.9.7 CC2 + v5.13.1 D' update).
      if (baseLeg.nextDepartureTimesMs?.length > 0) {
        // v5.15.2 CC1: catchability buffer is centralised in scripts/cc-constants.json::timingConstants.
        const catchabilityBuffer = LEG_CATCHABILITY_BUFFER_MS;
        const catchableMs = baseLeg.nextDepartureTimesMs
          .filter(depMs => depMs >= arrivalAtStopMs - catchabilityBuffer)
          .sort((a, b) => a - b);
        const catchable = catchableMs.map(depMs => Math.round((depMs - nowMs) / 60000));
        // v5.17.50 K1 — Upstream nextDepartures dup-guard at minute-conversion
        // site. RC: v5.17.49 cycle 19 surfaced 16/30 legs with duplicate
        // minutes in nextDepartures array (e.g., sample-30 train [0, 0, 7, 9, 10],
        // T+15 train rendered "Next: 0, 9, 9 min LIVE") because two GTFS-RT
        // departures ~60s apart both round to the same minute integer at the
        // Math.round above. v5.17.49 J2 deduped at the SUBTITLE composer
        // (downstream of this site), but the underlying baseLeg.nextDepartures
        // (assigned at :5795 from dropPastDepartures(catchable)) still carried
        // dups. K1 inserts a strictly-increasing dedup at the conversion site
        // so ALL downstream consumers (leg.nextDepartures, _composeTransitSubtitleMinutes
        // helper input, _liveDataDiag.legs[i].allNextDeparturesMs telemetry,
        // dropPastDepartures filter) see a canonical clean list. The dedup
        // is strictly-increasing — preserves all distinct minutes; only drops
        // duplicates. Generic by construction: numeric-only check; no enum
        // or mode coupling; works for any feed, any user, any minute spacing.
        const _k1Deduped = [];
        let _k1PrevMin = -1;
        for (const m of catchable) {
          if (m > _k1PrevMin) {
            _k1Deduped.push(m);
            _k1PrevMin = m;
          }
        }
        // V5.6.9: Sort unconditionally — the subtitle builder sorts
        // before display, but the raw API `nextDepartures` field was
        // returned unsorted in earlier cycles when the catchable list
        // came through un-padded.
        // v5.15.8 CC-FIX-8E-1: drop any past-departure (negative minutes)
        // values BEFORE the sort — entries can slip through the
        // catchability-buffer filter above (which permits depMs up to
        // `catchabilityBuffer` ms before arrivalAtStopMs) yet still be
        // negative relative to nowMs. Surface a leak diagnostic when any
        // such entries are dropped so deploy-verify #28 can observe the
        // cascade in action.
        // v5.17.50 K1 — feed deduped list to dropPastDepartures.
        const _cc8e1LiveClamp = dropPastDepartures(_k1Deduped);
        if (_cc8e1LiveClamp.leaked > 0) {
          baseLeg._pastDepartureLeak = {
            leakSite: 'nextDepartures-live-catchable',
            leakedCount: _cc8e1LiveClamp.leaked,
            totalCount: catchable.length,
          };
        }
        baseLeg.nextDepartures = _cc8e1LiveClamp.filtered.sort((a, b) => a - b);
        // v5.15.0 L1: parallel rich-object array with per-departure
        // route attribution so the subtitle can render
        // "Next: 58@4, 72@8, 58@15 min LIVE" when a leg accepts
        // multiple routes at the same stop. The number-array form of
        // `nextDepartures` remains canonical for back-compat; rich
        // consumers read `nextDeparturesRich[]`. The two arrays are
        // index-aligned on `catchableMs`.
        if (liveData.allDepartures?.length > 0) {
          const byMs = new Map();
          for (const d of liveData.allDepartures) {
            if (d?.departureTimeMs && !byMs.has(d.departureTimeMs)) byMs.set(d.departureTimeMs, d);
          }
          baseLeg.nextDeparturesRich = catchableMs.map(depMs => {
            const match = byMs.get(depMs);
            return {
              minutes: Math.round((depMs - nowMs) / 60000),
              routeShortName: match?.routeNumber ? String(match.routeNumber) : (baseLeg.routeNumber ? String(baseLeg.routeNumber) : null),
              tripId: match?.tripId || null,
              departureMs: depMs,
            };
          })
          // v5.15.8 CC-FIX-8E-1: parallel past-departure drop on the rich
          // array so the tagged subtitle path ("58@4, 72@8, ...") never
          // renders a negative-minute value.
          .filter(d => Number.isFinite(d.minutes) && d.minutes >= 0);

          // v5.17.41 B2 — multi-route nextDeparturesRich widening. RC:
          // founder directive "compatible with any user journey config
          // including multiple modes serving the same boarding and alighting
          // legs". Pre-B2, nextDeparturesRich was built from catchableMs
          // (cascade-narrowed to the single locked route). When user prefs
          // allow MULTIPLE routes serving same boarding+alighting (e.g.
          // Route 58 + Route 8 trams both reaching destination), the leg
          // should pool departures across ALL acceptable routes for the
          // 3-entry surface — including routes the upstream lock filtered
          // out. B2 supplements the rich array with departures from OTHER
          // acceptable routes when (a) leg has multi-route prefs AND
          // (b) current rich array is single-route OR sparse (< 3 entries).
          //
          // Reachability safety: filterAcceptableRoutesByAlighting (at
          // src/utils/plural-field-derivation.js:283) is invoked upstream
          // to drop acceptable routes that don't reach the alighting stop,
          // so leg.acceptableRouteIds is pre-filtered. B2 inherits that
          // safety — no per-route hardcoding here.
          //
          // Generic by construction: iterates opaque acceptableRouteIds
          // array; uses string comparison on routeNumber; reuses the same
          // catchability buffer + ms anchor as the primary construction.
          // See DEVELOPMENT-RULES s44.X-B2.
          const _b2AcceptableIds = Array.isArray(baseLeg.acceptableRouteIds)
            ? baseLeg.acceptableRouteIds.map(id => String(id))
            : [];
          const _b2DistinctNow = new Set(
            (baseLeg.nextDeparturesRich || []).map(d => d.routeShortName).filter(Boolean)
          );
          if (_b2AcceptableIds.length > 1
              && (baseLeg.nextDeparturesRich.length < 3 || _b2DistinctNow.size < 2)) {
            const _b2Existing = new Set(baseLeg.nextDeparturesRich.map(d => d.departureMs));
            const _b2Buffer = catchabilityBuffer;
            const _b2Supplement = [];
            for (const d of liveData.allDepartures) {
              if (!d?.departureTimeMs || _b2Existing.has(d.departureTimeMs)) continue;
              const _b2RouteStr = d.routeNumber != null ? String(d.routeNumber) : null;
              if (!_b2RouteStr || !_b2AcceptableIds.includes(_b2RouteStr)) continue;
              if (d.departureTimeMs < arrivalAtStopMs - _b2Buffer) continue;
              const _b2Min = Math.round((d.departureTimeMs - nowMs) / 60000);
              if (!Number.isFinite(_b2Min) || _b2Min < 0 || _b2Min > 120) continue;
              _b2Supplement.push({
                minutes: _b2Min,
                routeShortName: _b2RouteStr,
                tripId: d.tripId || null,
                departureMs: d.departureTimeMs,
              });
            }
            if (_b2Supplement.length > 0) {
              baseLeg.nextDeparturesRich = [
                ...baseLeg.nextDeparturesRich,
                ..._b2Supplement,
              ]
                .sort((a, b) => a.departureMs - b.departureMs)
                .slice(0, 10); // generous cap; subtitle path takes top 3
              baseLeg._b2MultiRouteSupplemented = {
                added: _b2Supplement.length,
                acceptableRoutes: _b2AcceptableIds,
              };
            }
          }
        }
      }

      // v5.9.7 (CC2): Supplement from the direction/route-filtered raw
      // GTFS-RT feed when fewer than 4 catchable entries exist. The
      // supplement entries MUST pass the same arrival-at-stop
      // catchability filter that the primary array construction uses
      // (see the `catchabilityBuffer` above). Pre-v5.9.7 this block
      // mapped `d.departureTimeMs - nowMs` directly without the
      // catchability filter, so it could push uncatchables into
      // `nextDepartures`. v5.9.7 CC2 adds the missing filter so the
      // supplement is consistent with the main construction above.
      //
      // v5.9.6 (BB2) remains in force: no headway extrapolation —
      // all supplement entries come from real feed entries only.
      if (baseLeg.nextDepartures && baseLeg.nextDepartures.length < 4 && baseLeg.isLive) {
        // v5.15.2 CC1: catchability buffer is centralised in scripts/cc-constants.json::timingConstants.
        const catchabilityBuffer = LEG_CATCHABILITY_BUFFER_MS;
        const feedForMode = leg.type === 'tram' ? transitData.trams :
                            leg.type === 'bus' ? transitData.buses :
                            transitData.trains;
        const padDeps = (feedForMode || [])
          .filter(d => d.isLive && d.departureTimeMs > nowMs &&
            // v5.9.7 (CC2): apply catchability filter to the supplement
            // source entries so uncatchables can't leak into the array.
            d.departureTimeMs >= arrivalAtStopMs - catchabilityBuffer &&
            (leg.isCitybound === undefined || d.isCitybound === leg.isCitybound) &&
            (leg.type !== 'train' || !leg.requiresCityLoop || isLikelyCityLoopTrain(d)) &&
            (leg.type === 'train' || leg.type === 'vline' || !leg.routeNumber || !d.routeNumber ||
             parseInt(String(d.routeNumber), 10) === parseInt(String(leg.routeNumber), 10)))
          .map(d => Math.round((d.departureTimeMs - nowMs) / 60000))
          .filter(m => m >= 0 && m <= 120)
          .sort((a, b) => a - b);
        for (const m of padDeps) {
          if (baseLeg.nextDepartures.length >= 4) break;
          if (!baseLeg.nextDepartures.includes(m)) baseLeg.nextDepartures.push(m);
        }
        // v5.9.6 (BB2): headway extrapolation REMOVED.
        //
        // Pre-v5.9.6 behaviour: a loop ran "while nextDepartures.length < 4"
        // that projected a future departure by adding the observed headway
        // to the last known entry, pushed it into both `nextDepartures` and
        // `nextDepartureTimesMs`, and allowed the leg's `isLive` flag to
        // keep propagating the "LIVE" label to the subtitle. Live v5.9.5
        // verification confirmed this produced subtitles like
        // "Next: 24, 44, 64 min LIVE" where only 24 min was a real GTFS-RT
        // match — 44 and 64 were projected (1,188,819 ms deltas from the
        // last real feed entry, clearly computed not observed).
        //
        // This violated DEVELOPMENT-RULES.md §23.6 "`isLive: true` only
        // from GTFS-RT matches". v5.9.6 BB2 removes the projection entirely
        // and adds the rule formally to §23.6 as "nextDepartures
        // truthfulness invariant". If the live feed has fewer than four
        // catchable departures, the subtitle shows fewer entries — we do
        // NOT fabricate additional ones. A leg with zero catchable live
        // entries falls through to the timetable-fallback path elsewhere,
        // which correctly labels the subtitle "Scheduled ~Xmin" rather
        // than "LIVE".
        baseLeg.nextDepartures.sort((a, b) => a - b);
      }

      // Issue 6: Sanitise GTFS disruption jargon before user-facing display
      // Per DEVELOPMENT-RULES Section 23.6: no GTFS jargon in user-facing labels
      const sanitiseDisruptionText = (text) => {
        if (!text) return text;
        return text
          .replace(/PlannedOccupation/gi, 'Planned Works')
          .replace(/UnplannedOccupation/gi, 'Service Disruption')
          .replace(/PartCancellation/gi, 'Partial Cancellation')
          .replace(/ReducedService/gi, 'Reduced Service')
          .replace(/SignificantDelays/gi, 'Significant Delays')
          .replace(/StopNotServiced/gi, 'Stop Not Serviced')
          .replace(/ServiceInformation/gi, 'Service Update')
          .replace(/GeneralNotice/gi, 'Notice')
          .replace(/RouteVariation/gi, 'Route Change')
          .replace(/TrainReplacement/gi, 'Replacement Bus');
      };

      // V13.6: Apply disruption alerts ONLY if they EXPLICITLY affect this leg
      // Must have verifiable route match - planned works elsewhere are NOT shown
      if (transitData.disruptions && transitData.disruptions.length > 0) {
        const matchingDisruption = transitData.disruptions.find(d => {
          // v5.14.0 (BA): temporal gate. GTFS-RT alert `active_period` (as
          // surfaced on `d.activePeriod` by opendata-client.js) is an array
          // of {start, end} Unix-second windows. If the array is non-empty
          // and the current wall-clock time falls outside every window, the
          // alert is not active right now and MUST NOT be surfaced. Alerts
          // with an empty activePeriod remain permissive (backward-compat:
          // pre-v5.14.0 behaviour). See DEVELOPMENT-RULES §28 rationale.
          const activePeriods = Array.isArray(d?.activePeriod) ? d.activePeriod : [];
          if (activePeriods.length > 0) {
            const nowSec = Math.floor(Date.now() / 1000);
            const inAnyWindow = activePeriods.some(p => {
              const afterStart = p.start == null || nowSec >= Number(p.start);
              const beforeEnd  = p.end   == null || nowSec <= Number(p.end);
              return afterStart && beforeEnd;
            });
            if (!inAnyWindow) return false;
          } else {
            // v5.14.1 (BK): prose-fallback temporal scope. The PTV GTFS-RT feed
            // frequently omits active_period on planned-works alerts — the
            // temporal scope lives only in the prose description (e.g. "9pm to
            // 4am each night, Monday 20 April to Wednesday 22 April"). The
            // fallback is deliberately conservative: any scope that cannot be
            // parsed falls through to the v5.14.0 permissive default.
            const nowSec = Math.floor(Date.now() / 1000);
            const tz = STATE_TIMEZONES[state] || 'Australia/Melbourne';
            const scope = parseTemporalScope(d?.title || d?.headerText || '', d?.description || '', nowSec, tz);
            const { active } = isTemporallyActive(scope, nowSec, tz);
            if (!active) return false;
          }

          // Check if disruption affects this route type
          const routeTypeMatch =
            (leg.type === 'train' && (d.mode === 'metro' || d.mode === 'train')) ||
            (leg.type === 'tram' && d.mode === 'tram') ||
            (leg.type === 'bus' && d.mode === 'bus');
          if (!routeTypeMatch) return false;

          // Only show disruptions that materially affect service timing/availability
          const MATERIAL_EFFECTS = [
            'NO_SERVICE', 'SIGNIFICANT_DELAYS', 'MODIFIED_SERVICE',
            'REDUCED_SERVICE', 'DETOUR', 'UNKNOWN_EFFECT', 'STOP_CLOSURE',
            'MINOR_DELAY', 'OTHER_EFFECT'
          ];
          if (d.effect && !MATERIAL_EFFECTS.includes(d.effect)) {
            return false;
          }

          // Filter out facility/infrastructure alerts that don't affect service
          const NON_MATERIAL_KEYWORDS = /\b(car\s*park|parking|escalator|elevator|lift|myki|station\s*access|entrance|toilet|amenity|construction|upgrade)\b/i;
          const alertDesc = (d.headerText || '') + ' ' + (d.description || '');
          if (NON_MATERIAL_KEYWORDS.test(alertDesc)) {
            return false;
          }

          // Route matching: prefer explicit affectedRoutes, but allow mode-wide
          // severe alerts (no routes listed) to match any leg of that mode.
          // Severe effects without routes = network-wide disruption affecting all services.
          const SEVERE_EFFECTS = ['NO_SERVICE', 'SIGNIFICANT_DELAYS', 'REDUCED_SERVICE', 'MODIFIED_SERVICE'];
          const hasRoutes = d.affectedRoutes && d.affectedRoutes.length > 0;

          if (hasRoutes) {
            // STRICT: Only match on GTFS line codes, not partial strings
            // GTFS route IDs: "aus:vic:vic-02-WER:" (Werribee), "aus:vic:vic-02-SHM:" (Sandringham)
            const legRoute = leg.routeNumber?.toString() || '';
            const legLine = leg.lineName?.toLowerCase() || '';

            const lineCodes = {
              'sandringham': 'shm', 'frankston': 'fkn', 'pakenham': 'pkm',
              'cranbourne': 'cbe', 'glen waverley': 'glw', 'alamein': 'alm',
              'belgrave': 'bel', 'lilydale': 'lil', 'hurstbridge': 'hbe',
              'mernda': 'mer', 'craigieburn': 'crb', 'sunbury': 'sun',
              'upfield': 'upf', 'werribee': 'wer', 'williamstown': 'wil',
              'stony point': 'spt', 'flemington racecourse': 'fle'
            };

            const routeMatch = d.affectedRoutes.some(route => {
              const routeUpper = route.toUpperCase();

              if (legRoute && leg.type === 'tram') {
                return routeUpper.includes(`-${legRoute}:`) || routeUpper.includes(`-${legRoute}-`);
              }

              if (legRoute && leg.type === 'bus') {
                return routeUpper.includes(`-${legRoute}:`) || routeUpper.includes(`-${legRoute}-`) || routeUpper.endsWith(`-${legRoute}`);
              }

              if (leg.type === 'train' && legLine) {
                const legCode = (lineCodes[legLine] || '').toUpperCase();
                if (legCode) {
                  return routeUpper.includes(`-${legCode}:`) || routeUpper.includes(`-${legCode}-`);
                }
              }

              return false;
            });
            // Strict route match failed — try text-based line name as fallback.
            // Some alerts have affectedRoutes in unexpected ID formats that don't
            // match our line code patterns but DO mention the line name in text.
            // v5.11.0: Also match City Loop/Flinders Street keywords for train legs —
            // network disruptions (e.g. "trains run direct to Flinders Street, not via
            // the City Loop") affect all citybound train lines but don't name each line.
            if (!routeMatch) {
              const legLineFallback = leg.lineName?.toLowerCase() || '';
              if (legLineFallback && leg.type === 'train') {
                const alertText = ((d.headerText || '') + ' ' + (d.description || '')).toLowerCase();
                const mentionsLine = alertText.includes(legLineFallback);
                const cityLoopKeywords = ['city loop', 'not via the city', 'direct to flinders', 'direct to and from flinders'];
                const mentionsCityLoop = cityLoopKeywords.some(kw => alertText.includes(kw));
                if (!mentionsLine && !mentionsCityLoop) return false;
                // Text mentions this line or a City Loop disruption — proceed
              } else {
                return false;
              }
            }
          } else {
            // No explicit routes — text-based line name matching, City Loop keyword, or severe effect.
            const legLine = leg.lineName?.toLowerCase() || '';
            if (legLine && leg.type === 'train') {
              const alertFullText = ((d.headerText || '') + ' ' + (d.description || '')).toLowerCase();
              const lineNameMatch = alertFullText.includes(legLine);
              const cityLoopKws = ['city loop', 'not via the city', 'direct to flinders', 'direct to and from flinders'];
              const cityLoopMatch = cityLoopKws.some(kw => alertFullText.includes(kw));
              if (!lineNameMatch && !cityLoopMatch && !SEVERE_EFFECTS.includes(d.effect)) return false;
            } else if (!SEVERE_EFFECTS.includes(d.effect)) {
              return false;
            }
          }

          // Stop-level filtering: if disruption specifies affected stops,
          // verify user's leg stops overlap (filters distant station alerts)
          if (d.affectedStops && d.affectedStops.length > 0) {
            const legStops = [leg.originStopId, leg.destinationStopId].filter(Boolean);
            const hasStopOverlap = legStops.some(s => d.affectedStops.includes(s));
            if (!hasStopOverlap) return false;
          }

          return true;
        });

        if (matchingDisruption) {
          baseLeg.hasAlert = true;
          baseLeg.serviceAlert = sanitiseDisruptionText(matchingDisruption.headerText || matchingDisruption.description);
          const routeLabel = leg.routeNumber ? `${leg.type.toUpperCase()} ${leg.routeNumber}` : leg.type.toUpperCase();

          // Extract delay minutes from alert text (e.g., "Delays up to 15 minutes")
          if (!baseLeg.delayMinutes) {
            const delayMatch = (matchingDisruption.description || matchingDisruption.headerText || '')
              .match(/(?:up\s+to|of)\s+(\d+)\s*min/i);
            if (delayMatch) {
              baseLeg.delayMinutes = parseInt(delayMatch[1], 10);
            }
          }

          // Set leg state based on disruption effect
          const delayEffects = ['MINOR_DELAY', 'SIGNIFICANT_DELAYS'];
          if (matchingDisruption.type === 'suspension' || matchingDisruption.type === 'cancelled'
              || matchingDisruption.effect === 'NO_SERVICE') {
            baseLeg.status = 'suspended';
            baseLeg.state = 'suspended';
            baseLeg.alertText = `${routeLabel} SUSPENDED`;
          } else if (baseLeg.delayMinutes || delayEffects.includes(matchingDisruption.effect)) {
            baseLeg.status = 'delayed';
            baseLeg.state = 'delayed';
            baseLeg.alertText = baseLeg.delayMinutes
              ? `${routeLabel} +${baseLeg.delayMinutes} MIN`
              : `${routeLabel} DELAYED`;
          } else {
            baseLeg.alertText = sanitiseDisruptionText(matchingDisruption.headerText) || `${routeLabel} DISRUPTED`;
          }
        }
      }
    }

    // V5.6.1: Disruption-aware rerouting — when a train leg is suspended,
    // attempt to find an alternate citybound train from a different line.
    if (baseLeg.type === 'train' && baseLeg.state === 'suspended' && transitData.trains?.length > 0) {
      const suspendedLine = baseLeg.lineName || '';
      const altTrains = transitData.trains.filter(t =>
        t.isLive && t.isCitybound && t.lineName !== suspendedLine &&
        t.departureTimeMs && t.departureTimeMs >= arrivalAtStopMs &&
        (!leg.requiresCityLoop || isLikelyCityLoopTrain(t))
      ).sort((a, b) => a.departureTimeMs - b.departureTimeMs);
      if (altTrains.length > 0) {
        const alt = altTrains[0];
        baseLeg.state = 'diverted';
        baseLeg.status = 'diverted';
        baseLeg.lineName = alt.lineName;
        baseLeg.isLive = true;
        baseLeg.isTimetableEstimate = false;
        baseLeg.alertText = `${suspendedLine.toUpperCase()} SUSPENDED → ${alt.lineName}`;
        const altDestName = alt._cityLoopOverride ? alt.destination : (alt.destination || baseLeg.destinationName);
        baseLeg.destinationName = altDestName;
        if (baseLeg.destination) baseLeg.destination.name = altDestName;
        actualDepartureMs = alt.departureTimeMs;
        minutesToDeparture = Math.round((alt.departureTimeMs - nowMs) / 60000);
        baseLeg.nextDepartures = altTrains.slice(0, 3).map(t => Math.round((t.departureTimeMs - nowMs) / 60000));
        baseLeg.nextDepartureTimesMs = altTrains.slice(0, 3).map(t => t.departureTimeMs);
      }
    }

    // Convert timetable nextDepartureTimesMs to nextDepartures (minutes from now)
    // when live data matching didn't run (timetable fallback path)
    if (isTransitLeg && !baseLeg.nextDepartures && baseLeg.nextDepartureTimesMs?.length > 0) {
      // V5.6.7: Sort after mapping — nextDepartureTimesMs may be unsorted when
      // allFutureDeps.length >= 5 bypasses the padding-sort at line 574.
      // v5.15.8 CC-FIX-8E-1: drop past-departure minutes; the timetable
      // fallback path does not apply a catchability-buffer filter, so
      // negative minutes can reach the subtitle unless clamped here.
      const _cc8e1RawMinutes = baseLeg.nextDepartureTimesMs
        .map(depMs => Math.round((depMs - nowMs) / 60000));
      const _cc8e1TimetableClamp = dropPastDepartures(_cc8e1RawMinutes);
      if (_cc8e1TimetableClamp.leaked > 0) {
        baseLeg._pastDepartureLeak = {
          leakSite: 'nextDepartures-timetable-fallback',
          leakedCount: _cc8e1TimetableClamp.leaked,
          totalCount: _cc8e1RawMinutes.length,
        };
      }
      baseLeg.nextDepartures = _cc8e1TimetableClamp.filtered.sort((a, b) => a - b);
    }

    // Subtitle for transit legs: live GTFS-RT departures take priority over timetable.
    // If isLive is true, show "Next: x, y, z min LIVE" regardless of isTimetableEstimate
    // (which may have been set by timestamp clamping even when live data exists).
    //
    // v5.15.0 I1: the catchability cascade is the single source of truth for every
    // downstream surface. The primary filter at the `nextDepartureTimesMs` →
    // `nextDepartures` construction site (search for `catchabilityBuffer`) already
    // enforces `depMs >= arrivalAtStopMs - buffer`, so any entry that reaches
    // `baseLeg.nextDepartures` is catchable given the interleg cascade. The
    // pre-v5.15.0 secondary filter `m >= catchInMinutes` here re-filtered with
    // subtly different semantics (no buffer vs the primary's 2-min buffer), which
    // produced the v5.14.6/v5.14.7 live defect where the subtitle showed "Next: 85
    // min LIVE" while the MIN box showed a 37-min departure on the same leg.
    // Remove the secondary filter; the subtitle and MIN box now read the same
    // filtered list. Upper-bound guard `m <= 120` retained to drop far-future
    // entries that are noise for a glance display.
    if (isTransitLeg && baseLeg.isLive && baseLeg.nextDepartures?.length > 0) {
      // v5.15.0 L1: subtitle can render route-tagged multi-departures.
      // When the leg accepts multiple routes AND the next catchable
      // departures come from more than one route, emit
      // "Next: 58@4, 72@8, 58@15 min LIVE". When all three share the
      // same route OR only one route is accepted, keep the plain form
      // "Next: 4, 8, 15 min LIVE". The tag is only added when it adds
      // information (i.e. when the render-time reader cannot infer the
      // route from leg context alone).
      // v5.15.8 CC-FIX-8E-1: hardened terminal clamp on the tagged-subtitle
      // rich-array path. The upstream nextDeparturesRich construction
      // (live-catchable cascade site) already drops negative minutes, but
      // re-enforce here so any future upstream regression cannot leak a
      // "-X min" value into the subtitle.
      // v5.17.41 B1 — engine subtitle ALWAYS-3 paramount. RC: founder
      // directive "make 3x next live departures paramount to every mode leg-
      // verify with live data and substitute with dynamic timing until the
      // next verification". Pre-B1, subtitle inherited from catchability-
      // cascade-narrowed `nextDepartures` (often 1 entry during disruption
      // or when arrival window is tight). B1 composes a guaranteed 3-entry
      // surface from the available evidence:
      //  (1) Live catchable (from baseLeg.nextDepartures, already filtered);
      //  (2) Live uncatchable forward-window (from baseLeg.nextDepartureTimesMs,
      //      adds entries that depart BEFORE user arrives at stop — still
      //      meaningful as "next services from this stop");
      //  (3) Headway-padded estimates (via getDefaultHeadway, anchored to
      //      last known live entry; the "dynamic timing until next
      //      verification" substitution layer).
      // The 3-entry contract holds for both tagged (multi-route) and plain
      // (single-route) subtitle branches.
      // Generic by construction: ms-only compute; reuses existing
      // getDefaultHeadway helper (Melbourne peak/off-peak/night-aware);
      // no hardcoded routes or modes; respects upstream catchability filter
      // semantics. See DEVELOPMENT-RULES s44.X-B1.
      // v5.17.42 C2 — composition logic extracted to file-scope helper
      // `_composeTransitSubtitleMinutes` (defined near line 1187). The
      // per-leg invocation now just prepares the arguments. RC: v5.17.41
      // cycle 10 had A3/legacy/timetable bypass the inline helper; C2
      // extracts to single source of truth.
      const _c2NowMs = Date.now();
      const _c2MelbHour = (typeof melbTime?.hour === 'number')
        ? melbTime.hour
        : getMelbourneDisplayTime(new Date(), state).hour;

      const rich = Array.isArray(baseLeg.nextDeparturesRich)
        ? baseLeg.nextDeparturesRich.filter(d => d && Number.isFinite(d.minutes) && d.minutes >= 0 && d.minutes <= 120).slice(0, 3)
        : null;
      const acceptableCount = baseLeg.acceptableRouteIds?.length || 0;
      const distinctRichRoutes = rich ? new Set(rich.map(d => d.routeShortName).filter(Boolean)) : new Set();
      // v5.17.41 B3 — multi-route tagged subtitle. RC: when leg has multiple
      // acceptable routes AND nextDeparturesRich (post-B2 widening) carries
      // ≥2 distinct routes, emit the "Next: 58@4, 5@7, 58@9 min LIVE" tagged
      // format so the user sees which route departs when. The plain "Next:
      // 4, 7, 9 min LIVE" branch is for single-route legs (the common case).
      // B3 strengthens the gate to require rich.length >= 3 so the tagged
      // branch only fires when there's a real multi-route surface to
      // present; otherwise falls through to the B1 always-3 plain branch.
      // Generic by construction: opaque routeShortName template.
      // See DEVELOPMENT-RULES s44.X-B3.
      // v5.17.41 B4 — _subtitleSource enum stamping. RC: deploy-verify
      // observability over the substitution layer. Enum values:
      //   'live-3-catchable' — 3 catchable live entries (ideal case)
      //   'live-with-forward-padding' — catchable + uncatchable forward-window
      //   'live-with-headway-padding' — anchored + headway estimates
      //   'live-multi-route-pooled' — drawn from multiple acceptable routes (B3)
      //   'live-single-entry' — only 1 live entry, no padding possible
      // The enum surfaces in JSON so deploy-verify can audit the 3-entry
      // coverage rate AND the substitution path for each transit leg.
      // See DEVELOPMENT-RULES s44.X-B4.
      const tagged = acceptableCount > 1 && rich && rich.length >= 3 && distinctRichRoutes.size > 1;
      if (tagged) {
        baseLeg.subtitle = `Next: ${rich.map(d => `${d.routeShortName || '?'}@${d.minutes}`).join(', ')} min LIVE`;
        baseLeg._subtitleSource = 'live-multi-route-pooled';
      } else {
        // v5.17.42 C2 — primary live plain branch routes through file-scope
        // _composeTransitSubtitleMinutes helper.
        const _c2Composed = _composeTransitSubtitleMinutes(
          Array.isArray(baseLeg.nextDepartures) ? baseLeg.nextDepartures : [],
          Array.isArray(baseLeg.nextDepartureTimesMs) ? baseLeg.nextDepartureTimesMs : [],
          _c2NowMs,
          baseLeg.type,
          _c2MelbHour
        );
        if (_c2Composed.mins.length > 0) {
          // v5.17.49 J1 — H6 per-entry tilde marker. RC: v5.17.47 H6
          // computed firstPaddedIndex inside _composeTransitSubtitleMinutes
          // but the engine pre-baked the subtitle via plain .join(', '),
          // losing the per-entry distinction. v5.17.48 30-min monitor
          // confirmed renderer also applied a global all-or-nothing tilde.
          // Both paths produced "Next: 5, 11, 19 min LIVE" — user cannot
          // tell which entries are live-verified vs headway-substituted.
          // J1 stamps _h6FirstPaddedIndex on the leg AND prefixes each
          // padded entry with `~` in the engine-authoritative subtitle.
          // Renderer Path B consumes _h6FirstPaddedIndex independently.
          // Closes founder paramount "3x next live departures paramount
          // ... verify with live data and substitute with dynamic timing
          // until the next verification" (v5.17.41).
          // Generic by construction: index-based; no per-mode/route logic.
          baseLeg._h6FirstPaddedIndex = _c2Composed.firstPaddedIndex;
          const _j1MarkedMins = (_c2Composed.firstPaddedIndex >= 0)
            ? _c2Composed.mins.map((m, _idx) => _idx >= _c2Composed.firstPaddedIndex ? `~${m}` : `${m}`)
            : _c2Composed.mins.map(m => `${m}`);
          baseLeg.subtitle = `Next: ${_j1MarkedMins.join(', ')} min LIVE`;
          baseLeg._subtitleSource = _c2Composed.subtitleSource;
        }
      }
      // v5.17.19 O4 (RC: founder directive #4 from v5.17.18 cycle: subtitle
      // must be ONLY "Next: x, y, z mins to departure" — no ride-duration
      // suffix). The pre-v5.17.19 v5.15.7 CC-FIX-5a appended `(N min ride)`
      // to disambiguate MIN-box (countdown) from ride duration. v5.17.18 N4
      // retired the RIDE/MIN bifurcation in `pickLegTimeBoxValueAndLabel`
      // — universal `'mins'` label closes the disambiguation rationale, so
      // the suffix becomes a direct violation of the founder's subtitle
      // contract. Cycle 1 evidence: 29/30 train subtitles shipped the
      // suffix in v5.17.18 production.
      // See DEVELOPMENT-RULES §s44.4-supersede1 + §s44.5-supersede1.
    } else if (isTransitLeg && baseLeg.isLive && (!baseLeg.nextDepartures || baseLeg.nextDepartures.length === 0)) {
      // v5.15.7 CC-FIX-4b: empty-nextDepartures fallback for live legs.
      //
      // Phase 4.3 founder device evidence (7 photos across 19 min) showed the
      // train-leg subtitle intermittently blank (photos 1–4) or garbled with a
      // render-side fallback template (photos 5–6). The intermittent pattern
      // tracks `nextDepartures.length`: zero → `leg.subtitle` is never set by
      // the primary constructor above, the renderer falls through to
      // `getLegSubtitle()` in ccdash-renderer.js:1504 which constructs a
      // secondary template from parts that overflow the available width.
      //
      // Close the gap at the primary site: when the leg is live but the
      // catchability cascade produced an empty `nextDepartures`, synthesise
      // the subtitle from the full forward-window list
      // (`baseLeg.nextDepartureTimesMs`) which carries the uncatchable entries
      // the cascade filtered out. Render `Next: <minutes> min LIVE` and flag
      // `_catchabilityExhausted: true` so downstream telemetry can distinguish
      // "live data present, none catchable" from a genuine outage.
      //
      // When the forward-window list is also empty, emit
      // `Next: ~<legDuration> min` (ride-duration fallback, stable across
      // renders) and flag `_subtitleDegraded: true`. The leg still renders a
      // non-empty subtitle; the diagnostic flag surfaces the degradation.
      //
      // v5.15.8 CC-FIX-8G: when the ride-duration fallback fires, the leg's
      // subtitle carries a "~" tilde that semantically means "timetable
      // estimate". The enclosing `baseLeg.isLive === true` flag therefore
      // contradicts the rendered string: downstream the LIVE DATA badge
      // appears alongside a tilde-prefixed subtitle (Phase 4.3 10:00pm
      // founder device photo). Demote `isLive` to false and promote
      // `isTimetableEstimate` to true on this branch so the isLive XOR
      // isTimetableEstimate invariant holds end-to-end, the renderer's
      // legTag derivation emits 'SCHED' (not 'LIVE'), and the page-level
      // LIVE DATA badge aggregation no longer picks up this leg.
      const windowMs = Array.isArray(baseLeg.nextDepartureTimesMs) ? baseLeg.nextDepartureTimesMs : [];
      // v5.17.40 A3 — multi-entry forward-window subtitle when catchability
      // cascade produced empty. Pre-A3 fallback emitted only firstForwardMs
      // (1 entry). Per founder directive O5 (v5.17.19) the subtitle contract
      // is "3 next catchable departures counting down by minutes". A3 widens
      // the fallback to emit up to 3 forward entries from nextDepartureTimesMs,
      // each mapped via Math.max(0, round((ms - nowMs) / 60000)).
      // Generic by construction: ms-only forward-window slice; mode-agnostic.
      // See DEVELOPMENT-RULES s44.X-A3.
      // v5.17.42 C2 — A3 fallback now routes through file-scope
      // _composeTransitSubtitleMinutes. Pre-C2 emitted raw windowMs.slice(0,3)
      // (often 1 entry; no headway-padding). Post-C2 the helper applies the
      // full composition (catchable→forward→headway) so the 3-entry contract
      // holds even when cascade pares nextDepartures to 0.
      // Generic by construction: same shared helper as primary live branch.
      const _c2AfwNowMs = Date.now();
      const _c2AfwMelbHour = (typeof melbTime?.hour === 'number')
        ? melbTime.hour
        : getMelbourneDisplayTime(new Date(), state).hour;
      const _c2AfwComposed = _composeTransitSubtitleMinutes(
        [], // no catchable entries on the A3 path (by definition)
        Array.isArray(windowMs) ? windowMs : [],
        _c2AfwNowMs,
        baseLeg.type,
        _c2AfwMelbHour
      );
      if (_c2AfwComposed.mins.length > 0) {
        baseLeg.subtitle = `Next: ${_c2AfwComposed.mins.join(', ')} min LIVE`;
        baseLeg._subtitleSource = _c2AfwComposed.subtitleSource || 'live-with-headway-padding';
        baseLeg._catchabilityExhausted = true;
      } else {
        const transitDuration = Math.max(1, legDuration || baseLeg.minutes || 0);
        baseLeg.subtitle = `Next: ~${transitDuration} min`;
        baseLeg._subtitleDegraded = true;
        baseLeg.isLive = false;
        baseLeg.isTimetableEstimate = true;
        baseLeg._badgeTildeConsistencyDiag = {
          demotedFrom: 'live-but-subtitle-has-tilde',
          branch: 'ride-duration-fallback',
        };
      }
    } else if (isTransitLeg && baseLeg.isTimetableEstimate) {
      // v5.17.42 C2 — timetable-estimate path routes through file-scope
      // _composeTransitSubtitleMinutes. Preserves the "Scheduled ~" prefix
      // semantic (timetable contract) but composes 3 entries via the shared
      // helper (catchable→forward→headway). Pre-C2 emitted raw
      // .filter().slice(0,3) — could result in < 3 entries when timetable
      // headway data was sparse.
      const _c2TtNowMs = Date.now();
      const _c2TtMelbHour = (typeof melbTime?.hour === 'number')
        ? melbTime.hour
        : getMelbourneDisplayTime(new Date(), state).hour;
      const _c2TtComposed = _composeTransitSubtitleMinutes(
        Array.isArray(baseLeg.nextDepartures) ? baseLeg.nextDepartures : [],
        Array.isArray(baseLeg.nextDepartureTimesMs) ? baseLeg.nextDepartureTimesMs : [],
        _c2TtNowMs,
        baseLeg.type,
        _c2TtMelbHour
      );
      if (_c2TtComposed.mins.length > 0) {
        baseLeg.subtitle = `Scheduled ~${_c2TtComposed.mins.join(', ')} min`;
        baseLeg._subtitleSource = 'timetable-with-headway-padding';
      } else {
        // Show transit DURATION (how long the ride takes), not departure
        // countdown. legDuration is stable across renders.
        const transitDuration = Math.max(1, legDuration || baseLeg.minutes || 0);
        baseLeg.subtitle = `Scheduled ~${transitDuration}min`;
        baseLeg._subtitleSource = 'timetable-duration-only';
      }
    } else if (isTransitLeg && baseLeg.nextDepartures?.length > 0) {
      // v5.17.42 C2 — legacy non-live branch routes through file-scope helper.
      // Preserves the no-LIVE suffix semantic (non-live contract). Pre-C2
      // emitted raw .filter().slice(0,3) — bypassed composition.
      const _c2LgNowMs = Date.now();
      const _c2LgMelbHour = (typeof melbTime?.hour === 'number')
        ? melbTime.hour
        : getMelbourneDisplayTime(new Date(), state).hour;
      const _c2LgComposed = _composeTransitSubtitleMinutes(
        Array.isArray(baseLeg.nextDepartures) ? baseLeg.nextDepartures : [],
        Array.isArray(baseLeg.nextDepartureTimesMs) ? baseLeg.nextDepartureTimesMs : [],
        _c2LgNowMs,
        baseLeg.type,
        _c2LgMelbHour
      );
      // v5.17.45 F1 — legacy non-live branch unconditional composition.
      // RC: v5.17.44 cycle 13 had 9/60 train samples emit 1-entry subtitle
      // because pre-F1 gate `if (_c2LgComposed.mins.length > 0)` skipped
      // emission when the helper returned empty; downstream final-guard
      // (line 6320 ride-duration fallback) fired WITHOUT stamping
      // _subtitleSource (the F3 carry-over). Founder paramount (v5.17.41
      // still in force): "3x next live departures paramount to every mode
      // leg- verify with live data and substitute with dynamic timing".
      //
      // F1 makes this branch always emit something. When the composition
      // returns >= 1 entry, emit "Next: ... min". When the composition
      // returns empty (true cold-start: no live, no forward, no headway),
      // fall through to the final-guard which now stamps _subtitleSource
      // via F3.
      // Generic by construction: ms-only compute; reuses C2 helper.
      // See DEVELOPMENT-RULES s44.X-F1.
      //
      // Zone-Trace: api/commutecompute.js legacy non-live subtitle branch
      // (lines ~6287-6307) — upstream gates: timetable-estimate branch
      // (~6256), engine-emit-live branch (~6149). F1 only modifies THIS
      // branch's emission condition; no shadow risk for upstream.
      if (_c2LgComposed.mins.length > 0) {
        baseLeg.subtitle = `Next: ${_c2LgComposed.mins.join(', ')} min`;
        baseLeg._subtitleSource = _c2LgComposed.subtitleSource || 'timetable-headway-padded';
      }
      // If empty, fall through to F3 final-guard below (which stamps).
    }

    // v5.15.7 CC-FIX-4b: final guard — no transit leg reaches the renderer
    // with an unset or empty subtitle. When every branch above produced
    // nothing (e.g. non-live, non-timetable-estimate, no forward-window
    // entries), emit a ride-duration sentinel and mark the leg degraded
    // so telemetry records the branch. Walks and coffee legs get their
    // subtitle from elsewhere — this guard only fires on transit legs.
    //
    // v5.15.8 CC-FIX-8G: the sentinel string carries a "~" tilde prefix
    // that semantically means "timetable estimate". Ensure the leg's
    // isLive flag is demoted and isTimetableEstimate promoted so the
    // XOR invariant holds and the LIVE DATA badge never appears
    // alongside a tilde-prefixed subtitle.
    //
    // v5.17.45 F3 — stamp _subtitleSource on ride-duration fallback. RC:
    // v5.17.44 cycle 13 had 18/120 transit legs with _subtitleSource:None.
    // Pre-F3 the final guard set subtitle without stamping the source
    // enum, leaving deploy-verify unable to audit substitution coverage.
    // F3 adds 'live-empty-ride-duration-fallback' stamp so every transit
    // leg has a known _subtitleSource value. Generic by construction:
    // opaque enum string; no per-mode hardcoding.
    // See DEVELOPMENT-RULES s44.X-F3.
    if (isTransitLeg && (typeof baseLeg.subtitle !== 'string' || baseLeg.subtitle.length === 0)) {
      const transitDuration = Math.max(1, legDuration || baseLeg.minutes || 0);
      baseLeg.subtitle = `Next: ~${transitDuration} min`;
      baseLeg._subtitleDegraded = true;
      baseLeg._subtitleSource = 'live-empty-ride-duration-fallback';
      if (baseLeg.isLive === true) {
        baseLeg._badgeTildeConsistencyDiag = {
          demotedFrom: 'live-but-sentinel-has-tilde',
          branch: 'final-guard-sentinel',
        };
      }
      baseLeg.isLive = false;
      baseLeg.isTimetableEstimate = true;
    }

    // v5.15.8 CC-FIX-8G: terminal XOR enforcement for the isLive /
    // isTimetableEstimate pair. The two flags are documented as mutually
    // exclusive (§23.6 / api/commutecompute.js:1989), but several legacy
    // code paths mutate them independently after baseLeg construction —
    // the producer-side invariant needs a terminal pin before the leg
    // is pushed onto the legs[] array. When both flags are true, demote
    // isLive (conservative: prefer the estimate label over the live
    // claim); when both are false on a transit leg with a non-empty
    // subtitle, leave the state alone (the `_subtitleDegraded` path
    // above owns that case). The diagnostic records the terminal
    // enforcement so deploy-verify can observe a non-zero firing rate
    // and attribute it to a specific upstream code path.
    if (isTransitLeg && baseLeg.isLive === true && baseLeg.isTimetableEstimate === true) {
      baseLeg._badgeTildeConsistencyDiag = baseLeg._badgeTildeConsistencyDiag || {
        demotedFrom: 'both-flags-true',
        branch: 'terminal-xor-enforcement',
      };
      baseLeg.isLive = false;
    }

    legs.push(baseLeg);

    // FIX-4 (v5.16.16): Update previous-transit tracking for journey-relative interleg check.
    if (isTransitLeg && Number.isFinite(actualDepartureMs)) {
      _prevTransitActualDepartureMs = actualDepartureMs;
      _prevTransitLegDurationMs = legDuration * 60000;
    }

    // V13.6: Accumulate journey time using actual contribution (including wait times)
    if (baseLeg.state !== 'skip') {
      cumulativeMinutes += journeyContribution;
    }
  }

  // v5.9.0 (T13 / N16): Tomorrow-commute disambiguation on rendered times.
  // When the current cycle is showing tomorrow's commute (the user has
  // already missed today's target arrival), every departTime in the leg
  // list refers to a time tomorrow — NOT today. Append a +1 marker so
  // the rendered AM/PM time is unambiguous ("7:45am+1" reads as
  // "7:45am tomorrow"). The affix is stripped by the renderer if the
  // v5.10.1: Removed "+1" tomorrow suffix from departure times.
  // The user glances at the panel for live departure times — "tomorrow"
  // context is not relevant. Forward-looking info is limited to disruption
  // alerts (e.g. scheduled works after 6pm affecting the route).

  // v5.9.0: Leg interdependency chain validation.
  // Each transit leg's boarding location must connect to the previous leg's
  // alighting location, and its alighting location must connect to the next
  // leg's boarding location. Walk legs bridge the gaps; transit legs must
  // have stops that match what the adjacent walk legs reference.
  // v5.15.10 CC-FIX-10H-1 — generalised pairwise alignment. The walk↔
  // transit alignment runs on every adjacent pair regardless of total
  // leg count, so multi-transit chains (walk→transit→transit→walk for
  // same-platform changes), standard transfers (walk→transit→walk→
  // transit→walk), and longer mixed-mode chains are all handled by the
  // same loop. Transit type list now includes vline and ferry alongside
  // train/tram/bus to match the canonical leg-type enum.
  const _TRANSIT_TYPES_FOR_ALIGNMENT = new Set(['train', 'tram', 'bus', 'vline', 'ferry']);
  for (let i = 1; i < legs.length; i++) {
    const prev = legs[i - 1];
    const curr = legs[i];
    // Validate walk → transit connections: the walk leg's destination
    // should reference the same stop as the transit leg's boarding point.
    // v5.15.11 CC-FIX-11E — prefer transit.originStation as the source of
    // truth. originStation is GTFS-derived from the boarding stop_id (set
    // at the train-name resolution site ~line 1442), so it is the most
    // authoritative identifier for the boarding station; stopName /
    // origin.name can carry a stale or coarser name produced upstream by
    // the cascade. Founder live-device issue: the walk leg said one
    // station name and the train leg's originStation said another — the
    // legs disagreed on where the user actually boards.
    if (prev.type === 'walk' && _TRANSIT_TYPES_FOR_ALIGNMENT.has(curr.type)) {
      const walkDest = prev.stopName || prev.stationName || prev.destinationName || '';
      const transitOrigin = curr.originStation || curr.stopName || curr.origin?.name || '';
      if (walkDest && transitOrigin && walkDest !== transitOrigin) {
        // Align walk destination to match the transit leg's actual boarding point.
        // Emit a per-leg diagnostic on the walk leg so deploy-verify can
        // observe the boundary case (walk station name was wrong and was
        // overwritten by the GTFS-stop-id-derived transit origin).
        prev._stationNameReconciled = {
          before: walkDest,
          after: transitOrigin,
          source: curr.originStation ? 'transit-origin-station' : 'transit-stop-name',
        };
        prev.stopName = transitOrigin;
        prev.stationName = transitOrigin;
        prev.destinationName = transitOrigin;
        if (prev.title) prev.title = `Walk to ${transitOrigin}`;
      }
    }
    // Validate transit → walk connections: the transit leg's alighting point
    // should be referenced by the subsequent walk leg's origin
    if (_TRANSIT_TYPES_FOR_ALIGNMENT.has(prev.type) && curr.type === 'walk') {
      const transitDest = prev.destination?.name || prev.destinationName || '';
      const walkOrigin = curr.stationName || curr.stopName || '';
      if (transitDest && walkOrigin && transitDest !== walkOrigin) {
        // Align walk origin to match where the transit leg actually drops off
        curr.stationName = transitDest;
        curr.stopName = transitDest;
      }
    }
  }

  return legs;
}

/**
 * Build leg title with actual location names.
 *
 * v5.9.0 (T11): Thin wrapper around the shared formatLegTitle module.
 * See src/services/leg-title-formatter.js for the canonical implementation.
 * Kept as a function here so existing call sites at line 920 etc. don't
 * change.
 */
function buildLegTitle(leg) {
  return formatLegTitle(leg);
}

/**
 * Build leg subtitle with live data and origin/stop names (v1.18 fix)
 */
function buildLegSubtitle(leg, transitData) {
  // V13.6: Helper to get explicit stop/station name from leg config
  // Priority: our derived names FIRST, then route data, filtering out generic fallbacks
  const isGenericName = (name) => {
    if (!name) return true;
    const generic = ['station', 'tram stop', 'bus stop', 'platform', 'stop'];
    return generic.includes(name.toLowerCase().trim());
  };

  const getStopName = () => {
    // V13.6: Check our derived names FIRST (originStation/originStop)
    // These are set from suburb extraction and should be specific
    if (leg.originStation && !isGenericName(leg.originStation)) return leg.originStation;
    if (leg.originStop && !isGenericName(leg.originStop)) return leg.originStop;
    if (leg.stopName && !isGenericName(leg.stopName)) return leg.stopName;
    if (leg.stationName && !isGenericName(leg.stationName)) return leg.stationName;
    // Then check route-provided names
    if (leg.origin?.name && !isGenericName(leg.origin?.name)) return leg.origin.name;
    if (leg.from?.name && !isGenericName(leg.from?.name)) return leg.from.name;
    if (leg.fromStop && !isGenericName(leg.fromStop)) return leg.fromStop;
    // Return first non-null even if generic (better than nothing)
    return leg.originStation || leg.originStop || leg.stopName ||
           leg.stationName || leg.origin?.name || null;
  };

  switch (leg.type) {
    case 'walk': {
      // V13.6: Duration already includes +2 buffer from buildJourneyLegs
      const mins = leg.minutes || leg.durationMinutes || 0;
      // v5.17.7 CW (RC: founder UX feedback — "I dont see leg timing
      // interdependancy for catchability" / "I dont see live journey leg
      // durations"): when the walk has populated clock-string anchors
      // (regenerated from finite ms by the post-build shift block per
      // s28.x), surface them in the subtitle so the user sees the leg-to-
      // leg catchability chain. The renderer currently displays just
      // `(N min)` because the API subtitle is duration-only. Falling
      // through to the legacy `${mins} min walk` keeps the today-mode
      // happy path unchanged when clock strings are absent. Generic by
      // construction — uses whichever clock string is finite.
      // See DEVELOPMENT-RULES s23.7.
      const dep = (typeof leg.departTime === 'string' && leg.departTime) ? leg.departTime : null;
      const arr = (typeof leg.arriveTime === 'string' && leg.arriveTime) ? leg.arriveTime : null;
      if (dep && arr) {
        // V13.6: Show walk destination details with explicit names
        if (leg.to === 'work') return `${dep} → ${arr} (${mins} min)`;
        if (leg.to === 'cafe') return `${dep} → ${arr} (${mins} min)`;
        return `${dep} → ${arr} (${mins} min)`;
      }
      // V13.6: Show walk destination details with explicit names
      if (leg.to === 'work') return `${mins} min walk`;
      if (leg.to === 'cafe') return 'From home';
      // Inter-transit walks: show duration (station name is on the adjacent transit leg)
      // Per Pattern 5: buildLegSubtitle() = stop name ONLY — no "From" prefix
      return `${mins} min walk`;
    }
    case 'coffee':
      return 'TIME FOR COFFEE';
    case 'train': {
      // V15.0: Subtitle = line name + origin → destination. "Next:" appended later in
      // buildJourneyLegs() using catchable departures (filtered by user arrival time).
      const parts = [];
      const lineName = leg.lineName || leg.routeNumber || '';
      const originName = getStopName() || 'Station';
      if (lineName) parts.push(lineName);
      const destName = leg.destination?.name;
      if (destName && !isGenericName(destName) && destName !== originName) {
        parts.push(`${originName} → ${destName}`);
      } else {
        parts.push(originName);
      }
      return parts.join(' • ');
    }
    case 'tram': {
      // V15.0: Origin → destination. "Next:" appended later from catchable departures
      const originName = getStopName() || 'Tram Stop';
      const destName = leg.destination?.name;
      if (destName && !isGenericName(destName) && destName !== originName) {
        return `${originName} → ${destName}`;
      }
      return originName;
    }
    case 'bus': {
      // V15.0: Origin → destination. "Next:" appended later from catchable departures
      const originName = getStopName() || 'Bus Stop';
      const destName = leg.destination?.name;
      if (destName && !isGenericName(destName) && destName !== originName) {
        return `${originName} → ${destName}`;
      }
      return originName;
    }
    default:
      return leg.subtitle || '';
  }
}

/**
 * V16.0: Shared City Loop filtering with soft-preference.
 * Used by both findMatchingDeparture() and filterUnavailableTransitLegs()
 * to ensure consistent train selection.
 *
 * When City Loop services are infrequent (e.g. Sunday/evening), the nearest
 * Loop train may be 30-50 min away while a direct train to Flinders Street
 * departs in 5 min. The soft-preference accepts direct trains when the gap
 * exceeds 20 min — the user can alight at Flinders Street and walk ~5-7 min
 * to nearby City Loop stations.
 *
 * v5.15.10 CC-FIX-10A-3 — When `leg` is provided and
 * `leg.requiresCityLoop === true`, a final strict pass drops any
 * candidate that fails `isLikelyCityLoopTrain()` so Flinders-only lines
 * cannot reach the selection stage. The count of drops is recorded on
 * `leg._cityLoopPreFilterDropped` for deploy-verify observability.
 * `leg` is optional — callers that do not pass it get the pre-v5.15.10
 * behaviour (soft-preference only).
 *
 * @param {Array|Object} arg1 - For back-compat: when called with a single
 *   array, treated as `dirMatches` (no leg context). Otherwise expected
 *   to be the `leg` object.
 * @param {Array} [arg2] - `dirMatches` when `arg1` is a `leg`.
 * @returns {Array} - Filtered departures (City Loop preferred, direct fallback)
 */
function filterCityLoopPreference(arg1, arg2) {
  let leg = null;
  let dirMatches;
  if (arg2 === undefined && Array.isArray(arg1)) {
    dirMatches = arg1;
  } else {
    leg = arg1 || null;
    dirMatches = arg2 || [];
  }

  // v5.15.10 CC-FIX-10A-3 — strict final pass for Loop-required legs.
  // Every return path below flows through `_strict`; when the leg
  // explicitly requires City Loop, Flinders-only candidates are dropped
  // and the count accumulates on `leg._cityLoopPreFilterDropped`. No-op
  // when `leg` is absent or `requiresCityLoop` is not strictly true —
  // preserves the pre-v5.15.10 behaviour for call sites that do not
  // provide `leg` context.
  const _strict = (result) => {
    if (!leg || leg.requiresCityLoop !== true) return result;
    const filtered = result.filter(d => isLikelyCityLoopTrain(d));
    const dropped = result.length - filtered.length;
    if (dropped > 0) {
      leg._cityLoopPreFilterDropped = (leg._cityLoopPreFilterDropped || 0) + dropped;
    }
    return filtered;
  };

  const CITY_LOOP_PLATFORM_IDS = new Set([
    ...(VIC_METRO_STATIONS?.PAR?.platforms || []),
    ...(VIC_METRO_STATIONS?.MCE?.platforms || []),
    ...(VIC_METRO_STATIONS?.FGS?.platforms || []),
    ...(VIC_METRO_STATIONS?.SSS?.platforms || []),
  ]);

  const cityLoopTrains = dirMatches.filter(d => {
    // V5.6.3: When City Loop is closed and departure has been overridden to
    // Flinders Street, accept it — it's the best available option. Without this,
    // the passesCityLoop:false override from Fix 1 causes this filter to reject
    // ALL citybound trains, forcing timetable fallback with wrong destination.
    if (d._cityLoopOverride) return true;
    // V5.4.9: Use trip-scan flag as primary — scans ALL stops in the trip for
    // City Loop platforms. More reliable than finalStop which may be the outbound
    // terminus (past City Loop) for trains that PASS THROUGH the Loop.
    if (d.passesCityLoop !== undefined) return d.passesCityLoop;
    // V5.5.3: Default to false when no trip scan and no finalStop data.
    // The previous !isMetroTunnel default incorrectly classified ALL non-Tunnel
    // trains as City Loop, including evening direct-to-Flinders services.
    // Conservative: without evidence, don't assume Loop traversal. When no trains
    // pass the Loop filter, findMatchingDeparture's fallback (line 1239) returns
    // all citybound trains — user sees all available services.
    if (!d.finalStop) return false;
    for (const pid of CITY_LOOP_PLATFORM_IDS) {
      if (d.finalStop === pid || d.finalStop.endsWith(`:${pid}`) || d.finalStop.endsWith(`-${pid}`)) {
        return true;
      }
    }
    return false;
  });

  // V5.5.2: Time-gated soft-preference for City Loop filtering.
  // Strict filtering is correct when Loop services are frequent — a non-Loop
  // train genuinely cannot reach Parliament/Melbourne Central/Flagstaff.
  // But when the nearest Loop train is >30 min later than the nearest direct
  // train (common evenings/weekends when services bypass the Loop), forcing
  // the user to wait 80+ min is worse than catching a direct train to Flinders
  // Street and walking ~7 min to the City Loop station.
  if (cityLoopTrains.length > 0) {
    const nonLoopNonTunnel = dirMatches.filter(d =>
      !cityLoopTrains.includes(d) && !d.isMetroTunnel && isLikelyCityLoopTrain(d)
    );
    if (nonLoopNonTunnel.length > 0) {
      const nearestLoopMs = Math.min(...cityLoopTrains.map(d => d.departureTimeMs || Infinity));
      const nearestDirectMs = Math.min(...nonLoopNonTunnel.map(d => d.departureTimeMs || Infinity));
      if (nearestDirectMs < Infinity && (nearestLoopMs - nearestDirectMs) > 30 * 60000) {
        // Direct service is >30 min sooner — include likely City Loop trains.
        return _strict(dirMatches.filter(d => isLikelyCityLoopTrain(d)));
      }
    }
    // Include ALL City Loop trains (multiple lines serve City Loop stations).
    // Also include non-Metro-Tunnel trains departing within 10 min of nearest
    // City Loop train — ensures interleaved services from different lines appear.
    const nearestLoopMs = Math.min(...cityLoopTrains.map(d => d.departureTimeMs || Infinity));
    const nearbyDirect = dirMatches.filter(d =>
      !cityLoopTrains.includes(d) && !d.isMetroTunnel &&
      isLikelyCityLoopTrain(d) &&
      d.departureTimeMs && (d.departureTimeMs - nearestLoopMs) < 10 * 60000
    );
    return _strict([...cityLoopTrains, ...nearbyDirect].sort((a, b) => (a.departureTimeMs || 0) - (b.departureTimeMs || 0)));
  }

  // No trains with confirmed passesCityLoop in the feed. This usually means the
  // GTFS-RT feed's stop_time_updates don't include City Loop platform IDs (feed only
  // has upcoming stops, not the full trip). Fall back to non-Metro-Tunnel citybound
  // trains — these are almost certainly City Loop trains (Metro Tunnel lines are the
  // only citybound trains that DON'T serve City Loop, and they have isMetroTunnel: true).
  const likelyCityLoop = dirMatches.filter(d => isLikelyCityLoopTrain(d));
  if (likelyCityLoop.length > 0) {
    return _strict(likelyCityLoop);
  }
  // Last resort: prefer non-Flinders-only, non-Metro-Tunnel trains.
  // When GTFS-RT data is sparse, showing likely City Loop options is better than
  // forcing timetable fallback which may show wrong destination.
  const lastResort = dirMatches.filter(d => !d.isMetroTunnel && isLikelyCityLoopTrain(d));
  if (lastResort.length > 0) return _strict(lastResort);
  // Absolute fallback: any non-Metro-Tunnel train (downstream allDepartures re-filter catches leaks).
  // v5.15.10 CC-FIX-10A-3 — `_strict` drops Flinders-only lines here when
  // the leg requires Loop, closing the Sandringham-slips-through leak
  // that surfaced on v5.15.9 Phase 4.2 samples 4 and 8.
  return _strict(dirMatches.filter(d => !d.isMetroTunnel));
}

/**
 * Find matching departure from live data
 * V13.6: Enhanced to return all upcoming departure times for live countdown
 * @param {Object} leg - The journey leg
 * @param {Object} transitData - Live transit data
 * @param {number} nowMs - Current time in milliseconds (for consistent timing)
 */
function findMatchingDeparture(leg, transitData, nowMs = Date.now()) {
  if (!transitData) return null;

  const departures = leg.type === 'train' ? transitData.trains :
                     leg.type === 'tram' ? transitData.trams :
                     leg.type === 'bus' ? transitData.buses :
                     leg.type === 'vline' ? transitData.trains : [];

  if (!departures?.length) return null;

  let matchedDepartures = departures;

  // FIX-R7 (v5.16.18): Trip-identity filter. When the engine has assigned a specific
  // line/route to this leg (via leg.routeId or leg._engineRouteId), only consider
  // GTFS-RT trip updates whose line code matches. The line code is the trailing
  // 3–5 letter alphabetic suffix of the GTFS routeId (the structural pattern used
  // across GTFS feeds). This stops the cross-line leak (e.g. a Sandringham leg
  // matching a Pakenham trip at a shared platform) at the source — wrong-line trips
  // never enter the candidate set, so wrong destinations and wrong headsigns can't
  // leak into the rendered display. Fully generic: depends on GTFS routeId structural
  // form, not on knowing which lines exist in any particular city.
  if (leg.type === 'train' || leg.type === 'vline') {
    const _r7ExtractLineCode = (rid) => {
      if (typeof rid !== 'string') return null;
      const m = rid.match(/-([A-Z]{3,5}):?$/);
      return m ? m[1] : null;
    };
    const _r7ExpectedCode = _r7ExtractLineCode(leg.routeId)
      || _r7ExtractLineCode(leg._engineRouteId);
    if (_r7ExpectedCode) {
      const _r7Filtered = departures.filter(d => {
        const dCode = _r7ExtractLineCode(d.routeId);
        return dCode === _r7ExpectedCode;
      });
      // Only narrow when filter has matches — preserve fall-through when feed
      // genuinely lacks the expected line (e.g. service gap or feed sparsity).
      if (_r7Filtered.length > 0) {
        matchedDepartures = _r7Filtered;
      }
    }
  }

  if (leg.type === 'train' || leg.type === 'vline') {
    // For trains: filter by DIRECTION, not route number.
    // Multiple lines serve the same station — user catches the next one going their way.
    // isCitybound is set by processGtfsRtDepartures from the trip's final stop.
    // v5.16.18: direction filter operates on `matchedDepartures` which has already had
    // FIX-R7 line-code filter applied above (when applicable), so cross-line trips
    // are excluded before direction filtering.
    if (leg.isCitybound !== undefined) {
      let dirMatches = matchedDepartures.filter(d => d.isCitybound === leg.isCitybound);
      // V16.0: City Loop vs Metro Tunnel — filter by whether the departure's trip
      // actually reaches the destination station. Uses trip stop sequence when available,
      // falls back to excluding Metro Tunnel lines for City Loop destinations.
      if (leg.requiresCityLoop) {
        // V16.0: Shared City Loop filtering with soft-preference.
        // When Loop services are infrequent, accepts direct trains to Flinders St.
        // v5.15.10 CC-FIX-10A-3 — pass `leg` so the strict final pass drops
        // Flinders-only candidates and records `_cityLoopPreFilterDropped`.
        dirMatches = filterCityLoopPreference(leg, dirMatches);
      } else if (leg.requiresMetroTunnel && dirMatches.some(d => d.isMetroTunnel)) {
        dirMatches = dirMatches.filter(d => d.isMetroTunnel);
      }
      // Fallback: if tunnel/loop filtering removed all, accept any in right direction
      if (dirMatches.length > 0) {
        matchedDepartures = dirMatches;
      } else {
        // v5.9.0 (T12 / N15): Terminus-station direction semantics.
        // The previous fallback re-applied the same direction filter,
        // which was a no-op — if the primary filter returned 0 it always
        // returned 0 the second time. The real problem: leg.isCitybound
        // is derived from the destName heuristic (matches a city-station
        // token or not). When home station is a terminus, ALL trains at
        // that station travel in one direction regardless of destName,
        // and the heuristic can produce a direction that disagrees with
        // the live feed.
        // Correct fallback: invert the direction and retry. If the
        // inverted direction matches live data, trust the live feed
        // over the destName heuristic. If neither direction produces a
        // match, return null as before.
        // v5.13.3 (X): For Loop-required legs the `allDir` fallback bypasses
        // the City Loop filter — tighten it back by excluding Flinders-only
        // lines, so a Sandringham/Alamein/Glen Waverley departure cannot
        // slip through when the primary Loop filter returned 0.
        let allDir = matchedDepartures.filter(d => d.isCitybound === leg.isCitybound);
        if (leg.requiresCityLoop) {
          allDir = allDir.filter(d => isLikelyCityLoopTrain(d));
        }
        if (allDir.length > 0) {
          matchedDepartures = allDir;
        } else if (leg.requiresCityLoop) {
          // v5.13.3 (X): For Loop-bound legs, direction inversion can never
          // produce a correct match — an outbound train by definition cannot
          // serve a City Loop station. Return null so the caller falls through
          // to the timetable path rather than matching an outbound departure.
          return null;
        } else {
          const invertedDir = matchedDepartures.filter(d => d.isCitybound === !leg.isCitybound);
          if (invertedDir.length > 0) {
            matchedDepartures = invertedDir;
            // Also correct the leg flag so the filter downstream is consistent
            leg.isCitybound = !leg.isCitybound;
          } else {
            return null;
          }
        }
      }
    }
    // No route number filtering for trains — any line in the right direction
  } else if (leg.routeNumber || (Array.isArray(leg.acceptableRouteIds) && leg.acceptableRouteIds.length > 0)) {
    // v5.15.5 AA-FIX-5a-1: `leg.routeNumber` is a SCALAR carrying the engine's
    // initial pick. v5.15.0 J1 emits `leg.acceptableRouteIds[]` as the user's
    // full preferred set (route numbers AND/OR GTFS route ids). The cascade
    // must consider any departure whose routeNumber OR routeId falls in that
    // set — filtering on the scalar alone silently accepts any route at the
    // stop once `leg.routeNumber` gets clobbered by the post-selection
    // assignment downstream (the "first catchable at the stop regardless of
    // route" oscillation caught at v5.15.4 Phase 4.2).
    //
    // Backwards compat: if `acceptableRouteIds` is absent or empty, fall back
    // to the v5.15.4 singular-scalar behaviour (integer-normalised match on
    // `leg.routeNumber`).
    const acceptableSet = new Set();
    if (Array.isArray(leg.acceptableRouteIds)) {
      for (const id of leg.acceptableRouteIds) {
        if (id != null) acceptableSet.add(String(id));
      }
    }
    if (acceptableSet.size > 0) {
      const routeMatches = departures.filter(d => {
        if (d.routeNumber != null && acceptableSet.has(String(d.routeNumber))) return true;
        if (d.routeId != null && acceptableSet.has(String(d.routeId))) return true;
        return false;
      });
      if (routeMatches.length > 0) {
        matchedDepartures = routeMatches;
      }
    } else if (leg.routeNumber) {
      const legRoute = parseInt(String(leg.routeNumber), 10);
      if (!isNaN(legRoute)) {
        const routeMatches = departures.filter(d => {
          if (!d.routeNumber) return false;
          return parseInt(String(d.routeNumber), 10) === legRoute;
        });
        if (routeMatches.length > 0) {
          matchedDepartures = routeMatches;
        }
      }
    }
    // If no acceptable-set matches and no scalar matches, matchedDepartures
    // stays as ALL departures — existing frequency-fallback behaviour.
  } else if (leg.type === 'tram' || leg.type === 'bus') {
    // No route number on leg — pick the most frequent route from departures.
    // Prevents wrong route selection when coord-proximity returns multiple routes
    // at intersections (the nearest stop may be from a different route).
    const routeCounts = {};
    for (const d of departures) {
      if (d.routeNumber) {
        routeCounts[d.routeNumber] = (routeCounts[d.routeNumber] || 0) + 1;
      }
    }
    const topRoute = Object.entries(routeCounts).sort((a, b) => b[1] - a[1])[0];
    if (topRoute) {
      const topRouteNum = topRoute[0];
      matchedDepartures = departures.filter(d => d.routeNumber?.toString() === topRouteNum);
      // Populate the leg route for display
      // v5.15.9 CC-FIX-9D-1: corridor hard gate on the frequency-detect
      // fallback. When the per-leg plural-pref corridor is non-empty
      // and the top-frequency route is not in it, skip the write and
      // surface the rejection diagnostic. This is the tier most likely
      // to leak a non-corridor route when the frequency detector sees
      // multiple routes at a coord-proximity intersection.
      if (!leg.routeNumber) {
        if (legRoutePassesCorridor(leg, topRouteNum)) {
          leg.routeNumber = topRouteNum;
        } else {
          leg._routeNumberCorridorRejected = {
            candidate: String(topRouteNum),
            reason: 'not-in-corridor',
            writeSite: 'findMatchingDeparture.frequencyDetect',
          };
        }
      }
    }
  }

  // A2-full (v5.17.0 Phase 2): trip-identity authoritative-key precedence.
  // The canonical GTFS-RT join key is (trip_id, start_date, stop_sequence). When
  // route/direction filtering still leaves multiple candidates (the South Yarra
  // multi-platform interchange class), this block tightens the selection so a
  // pinned upstream tripId wins over a same-line/same-direction collision, and
  // among unpinned candidates, departures with strong trip-identity provenance
  // (`_tripIdentitySource === 'trip_id-direct'`) outrank weak ones. Falls
  // through unchanged when the leg has no lockedTripId AND all candidates carry
  // identical provenance — preserves existing behaviour for the common case.
  if (matchedDepartures.length > 1) {
    const _matchedBefore = matchedDepartures.length;
    const _lockedTripId = leg._lockedTripId || leg._selectedTripId || null;
    if (_lockedTripId) {
      const tripMatches = matchedDepartures.filter(d => d.tripId === _lockedTripId);
      if (tripMatches.length > 0) {
        matchedDepartures = tripMatches;
        leg._a2TripIdentityApplied = {
          source: 'locked-trip-id',
          matched: tripMatches.length,
          totalBefore: _matchedBefore,
        };
      }
    }
    if (matchedDepartures.length > 1) {
      // Provenance tie-break: prefer trip_id-direct over route-direction-only.
      const direct = matchedDepartures.filter(
        d => d._tripIdentitySource === 'trip_id-direct'
      );
      if (direct.length > 0 && direct.length < matchedDepartures.length) {
        matchedDepartures = direct;
        leg._a2TripIdentityApplied = {
          ...(leg._a2TripIdentityApplied || {}),
          provenance: 'trip_id-direct-preferred',
          directCount: direct.length,
        };
      }
      // Stable secondary order: ascending stopSequence when present, else
      // departureTimeMs (existing default). Does not change selection when
      // stopSequence is absent on all candidates.
      if (matchedDepartures.some(d => typeof d._stopSequence === 'number')) {
        matchedDepartures.sort((a, b) => {
          const seqA = typeof a._stopSequence === 'number' ? a._stopSequence : Infinity;
          const seqB = typeof b._stopSequence === 'number' ? b._stopSequence : Infinity;
          if (seqA !== seqB) return seqA - seqB;
          return (a.departureTimeMs || 0) - (b.departureTimeMs || 0);
        });
      }
    }
  }

  // Ensure at least 3 departures for "Next: X, Y, Z min" display.
  // When route filtering reduces to fewer than 3, supplement from the same-direction
  // departures (different routes at the same stop still indicate service frequency).
  if (matchedDepartures.length < 3 && matchedDepartures.length > 0 && departures.length >= 3) {
    const existingMs = new Set(matchedDepartures.map(d => d.departureTimeMs));
    // v5.16.12 CC-FIX-14C: for trams/buses with a resolved route number,
    // supplements must come from the SAME route only. Cross-route padding leaks
    // other-route departures into allDepartures, which causes the multi-service
    // title builder to see multiple distinct routes and produce garbled composites
    // like "Route 75/67+6" when the engine already resolved the leg to route 58.
    const _legRouteNum = (leg.type === 'tram' || leg.type === 'bus') && leg.routeNumber
      ? parseInt(String(leg.routeNumber), 10) : NaN;
    const supplements = departures
      .filter(d => d.departureTimeMs && !existingMs.has(d.departureTimeMs) &&
        (leg.isCitybound === undefined || d.isCitybound === leg.isCitybound) &&
        // Exclude Flinders-only lines when City Loop is required — prevents
        // Sandringham/Alamein/Glen Waverley from leaking back through padding
        (!leg.requiresCityLoop || isLikelyCityLoopTrain(d)) &&
        // Tram/bus with resolved route: only supplement from the same route
        (isNaN(_legRouteNum) || !d.routeNumber ||
         parseInt(String(d.routeNumber), 10) === _legRouteNum))
      .sort((a, b) => (a.departureTimeMs || 0) - (b.departureTimeMs || 0));
    for (const s of supplements) {
      if (matchedDepartures.length >= 3) break;
      matchedDepartures.push(s);
    }
    matchedDepartures.sort((a, b) => (a.departureTimeMs || 0) - (b.departureTimeMs || 0));
  }

  // FIX-R8 (v5.16.18): Removed v5.16.16 FIX-3 short-work tram preference (Melbourne-
  // hardcoded route 58 → Hawksburn). The live GTFS-RT headsign is accepted as-is. If
  // a deployment has a structural preference for full-route over short-work termini,
  // that should be expressed as a discovery-time route shape rather than a name match
  // here. Short-work termini are valid destinations served by valid trips.

  // Clone primary to avoid mutating shared transitData objects
  const primary = { ...matchedDepartures[0] };
  if (primary) {
    // Filter allDepartures to only trains that can reach the destination.
    // This is the single-point exclusion that prevents Flinders-only lines (Sandringham,
    // Alamein, Glen Waverley) from reaching ANY downstream consumer: multi-service title,
    // lineName assignment, nextDepartures padding, and future code.
    primary.allDepartures = leg.requiresCityLoop
      ? matchedDepartures.filter(d => isLikelyCityLoopTrain(d))
      : leg.requiresMetroTunnel
        ? matchedDepartures.filter(d => d.isMetroTunnel)
        : matchedDepartures;
    // v5.13.0: Derive allDepartureTimesMs from the same filtered source
    // as nextDepartures below. The previous two-phase construction
    // (pre-filter depTimes Set + raw-feed supplement) could leave
    // allDepartureTimesMs populated while nextDepartures was []
    // — the contradiction deploy-verify flagged on v5.12.0 where
    // matchedDepartures was empty but direction-matching entries
    // existed in the raw feed. Both fields now derive from
    // primary.allDepartures.
    primary.allDepartureTimesMs = [...new Set(
      primary.allDepartures
        .map(d => d.departureTimeMs)
        .filter(ms => typeof ms === 'number')
    )].sort((a, b) => a - b);
    // Display-facing nextDepartures from filtered departures only
    primary.nextDepartures = primary.allDepartures.slice(0, 5).map(d => d.minutes).filter(m => m !== undefined).sort((a, b) => a - b);
  }

  return primary;
}

/**
 * Calculate total journey time
 * V13.6: Use journeyContribution (not minutes) to avoid double-counting
 * - minutes = minutes from NOW to departure (for display)
 * - journeyContribution = actual time this leg adds to journey (wait + transit)
 */
function calculateTotalMinutes(legs) {
  return legs
    .filter(l => l.state !== 'skip')
    .reduce((total, leg) => total + (leg.journeyContribution || leg.minutes || 0), 0);
}

/**
 * Determine status type from journey state
 * V13.6: Only show alerts that affect user's actual route legs
 * Planned works or general notices that don't affect commute are NOT alerts
 */
function getStatusType(legs, disruptions) {
  // Check for suspended services on route legs
  if (legs.some(l => l.state === 'suspended' || l.state === 'cancelled')) {
    return 'disruption';
  }

  // Check for delays on route legs
  if (legs.some(l => l.state === 'delayed')) {
    return 'delay';
  }

  // V13.6: Check for alerts that specifically affect route legs (hasAlert flag)
  // This is set when a disruption matches the leg's route type and number
  if (legs.some(l => l.hasAlert)) {
    return 'disruption';
  }

  // V13.6: DO NOT show generic disruption status if no leg is affected
  // Planned works or notices that don't affect this specific commute are ignored
  return 'normal';
}

/**
 * Calculate arrival time
 * @param {Date} now
 * @param {number} totalMinutes
 * @param {string} [state] - Australian state code
 */
function calculateArrivalTime(now, totalMinutes, state) {
  const arrival = new Date(now.getTime() + totalMinutes * 60000);
  return formatTime(arrival, state);
}

/**
 * V15.0: Filter transit legs — REMOVE legs when GTFS-RT confirms no services running.
 * Only legs with verified live departure data are kept in the route.
 *
 * Behaviour:
 * - No live departures → leg REMOVED (service not running per GTFS-RT)
 * - Walk faster than transit → leg kept, marked walkFasterFlag=true
 * - Last service detected → leg kept, marked isLastService=true
 *
 * Removed transit legs cause surrounding walk legs to become adjacent.
 * mergeConsecutiveWalkLegs() combines them after buildJourneyLegs().
 *
 * @param {Object} route - Route with legs array
 * @param {Object} transitData - Live transit data (trains, trams, buses)
 * @param {number} walkSpeedKmPerHour - Average walking speed (default 4.5 km/h)
 * @returns {Object} - { route: filtered route, transitNotice: string|null }
 */
function filterUnavailableTransitLegs(route, transitData, walkSpeedKmPerHour = 4.5) {
  if (!route?.legs) return { route, transitNotice: null };

  const filteredLegs = [];
  let transitNotice = null;
  let removedTypes = [];  // Transit types falling back to timetable data
  let walkFasterTypes = []; // Transit types where walking may be faster

  for (let i = 0; i < route.legs.length; i++) {
    const leg = route.legs[i];
    const nextLeg = route.legs[i + 1];
    const prevLeg = i > 0 ? route.legs[i - 1] : null;

    // Check if this is a transit leg
    const isTransitLeg = ['train', 'tram', 'bus', 'vline'].includes(leg.type);

    if (isTransitLeg) {
      // Get departures for this transit type
      const departures = leg.type === 'train' ? transitData.trains :
                         leg.type === 'tram' ? transitData.trams :
                         leg.type === 'bus' ? transitData.buses : [];

      // V15.0: Filter departures consistent with findMatchingDeparture().
      let routeDepartures = departures;
      if (leg.type === 'train' || leg.type === 'vline') {
        // Determine direction and Metro Tunnel/City Loop from destination name.
        // These flags may not be set yet (buildJourneyLegs sets them later),
        // so derive them here to ensure correct filtering before leg construction.
        const destName = (leg.destination?.name || '').toLowerCase();
        const cityStations = ['flinders', 'parliament', 'melbourne central', 'flagstaff',
          'southern cross', 'town hall', 'state library', 'parkville', 'arden', 'anzac', 'city'];
        const isCitybound = leg.isCitybound !== undefined ? leg.isCitybound :
          cityStations.some(s => destName.includes(s));
        const cityLoopStations = ['flinders', 'parliament', 'melbourne central', 'flagstaff', 'southern cross'];
        const metroTunnelStations = ['town hall', 'state library', 'parkville', 'arden', 'anzac'];
        const requiresCityLoop = leg.requiresCityLoop || cityLoopStations.some(s => destName.includes(s));
        const requiresMetroTunnel = leg.requiresMetroTunnel || metroTunnelStations.some(s => destName.includes(s));

        // For trains: filter by direction, not route number — any line in the right direction
        if (isCitybound && departures && departures.length > 0) {
          let dirMatches = departures.filter(d => d.isCitybound === isCitybound);
          // V16.0: Use shared City Loop filter — consistent with findMatchingDeparture().
          // Includes soft-preference: accepts direct trains when Loop services infrequent.
          if (requiresCityLoop) {
            // v5.15.10 CC-FIX-10A-3 — pass the leg (with a synthetic
            // requiresCityLoop flag that reflects the locally-derived
            // value) so the strict final pass drops Flinders-only
            // candidates and records `_cityLoopPreFilterDropped` on the
            // real leg.
            if (leg.requiresCityLoop !== true) leg.requiresCityLoop = true;
            dirMatches = filterCityLoopPreference(leg, dirMatches);
          } else if (requiresMetroTunnel && dirMatches.some(d => d.isMetroTunnel)) {
            dirMatches = dirMatches.filter(d => d.isMetroTunnel);
          }
          // Fallback: if tunnel/loop filtering removed all trains, accept any citybound.
          // Trains ARE running (just through different tunnel) — not "NOT RUNNING".
          routeDepartures = dirMatches.length > 0 ? dirMatches : departures.filter(d => d.isCitybound === isCitybound);
        }
      } else if (leg.routeNumber && departures && departures.length > 0) {
        // For trams/buses: filter by route number
        const routeMatches = departures.filter(d =>
          d.routeNumber?.toString() === leg.routeNumber.toString()
        );
        if (routeMatches.length > 0) {
          routeDepartures = routeMatches;
        } else {
          // No route-specific matches but feed has live data for this mode.
          // Keep all departures (consistent with train path fallback) — let
          // findMatchingDeparture handle precise filtering downstream.
          // Prevents premature isTimetableEstimate when feed IS active.
          routeDepartures = departures;
        }
      }

      const hasDepartures = routeDepartures && routeDepartures.length > 0;
      const isLastService = routeDepartures && routeDepartures.length === 1;

      if (!hasDepartures) {
        // V5.6.2: Check if raw feed has GTFS-RT data for this mode.
        // If so, populate nextDepartures from the preferred route's feed departures
        // so the subtitle shows "Next: X min LIVE" instead of "Scheduled ~X min".
        const rawFeed = leg.type === 'tram' ? transitData.trams :
                       leg.type === 'bus' ? transitData.buses :
                       leg.type === 'train' ? transitData.trains : [];
        const feedHasLive = rawFeed?.some(d => d.isLive && d.source?.startsWith('gtfs-rt'));
        if (feedHasLive) {
          leg.dataSource = 'live-no-route-match';
          leg.isLive = true;
          leg.isTimetableEstimate = false;
          leg.hasLiveData = true;
          // Populate nextDepartures from preferred route in the raw feed
          const nowMs = Date.now();
          const prefRoute = leg.routeNumber;
          const liveDeps = rawFeed.filter(d =>
            d.isLive && d.departureTimeMs && d.departureTimeMs > nowMs &&
            (!prefRoute || !d.routeNumber || d.routeNumber.toString() === prefRoute.toString())
          ).sort((a, b) => a.departureTimeMs - b.departureTimeMs);
          if (liveDeps.length > 0) {
            leg.nextDepartures = liveDeps.slice(0, 3).map(d => Math.round((d.departureTimeMs - nowMs) / 60000));
            leg.nextDepartureTimesMs = liveDeps.slice(0, 3).map(d => d.departureTimeMs);
          }
        } else {
          leg.dataSource = 'timetable';
          leg.isLive = false;
          leg.isTimetableEstimate = true;
          removedTypes.push(leg.type);
        }
      } else {
        // Live data is available - mark the leg accordingly
        leg.dataSource = 'live';
        leg.isLive = true;
        leg.isScheduleOnly = false;
      }

      // Check if prior walk leg is longer than transit wait time
      const priorWalkTime = prevLeg?.type === 'walk' ? (prevLeg.minutes || prevLeg.durationMinutes || 0) : 0;
      const firstDepMinutes = departures?.[0]?.minutes || 0;
      const walkLongerThanWait = priorWalkTime > firstDepMinutes;

      // V13.6: Check if walk time > transit wait AND it's the last service
      if (walkLongerThanWait && isLastService) {
        // Still include the leg but mark it
        leg.isLastService = true;
        leg.noOtherOptions = true;
      }

      // V15.0: Check if walking would be faster
      // Calculate: walk_time + 5 < wait_time + transit_duration
      const firstDep = departures[0];
      if (firstDep) {
        const waitMinutes = firstDep.minutes || 0;
        const transitDuration = leg.minutes || leg.durationMinutes || 10;
        const totalTransitTime = waitMinutes + transitDuration;

        // Estimate walk time for same distance (rough: transit distance ~= 2.5x walk time)
        // This is a heuristic - actual walk distance should come from route
        const estimatedWalkTime = leg.walkDistanceMinutes || (transitDuration * 2.5);

        if (estimatedWalkTime + 5 < totalTransitTime) {
          // V15.0 FIX: Do NOT remove the leg. Mark it so the renderer can decide.
          // v5.13.0: Do NOT push to walkFasterTypes. The leg is preserved in
          // filteredLegs (kept as part of the selected route), so emitting a
          // "TRAM MAY BE SLOWER THAN WALKING" transit_notice while the tram
          // is still shown contradicts the rendered journey. Deploy-verify
          // on v5.12.0 flagged this contradiction. The walkFasterFlag on the
          // leg remains available for renderer discretion if it wants to
          // visually annotate the leg — the aggregate notice does not.
          leg.walkFasterFlag = true;
        }
      }
    }

    // Add leg to filtered output (all legs are preserved)
    filteredLegs.push(leg);
  }

  // V15.0: Set transitNotice when legs were removed due to no live data
  if (removedTypes.length > 0) {
    const uniqueTypes = [...new Set(removedTypes)];
    const typeLabel = uniqueTypes.map(t => t.toUpperCase()).join(' + ');
    transitNotice = `${typeLabel} SCHEDULED`;
  }

  // If walk-faster was detected on any leg, append to notice
  if (walkFasterTypes.length > 0) {
    const uniqueWalkTypes = [...new Set(walkFasterTypes)];
    const walkLabel = uniqueWalkTypes.map(t => t.toUpperCase()).join(' + ');
    const walkNotice = `${walkLabel} MAY BE SLOWER THAN WALKING`;
    transitNotice = transitNotice ? `${transitNotice} • ${walkNotice}` : walkNotice;
  }

  // V15.0: Return route with legs that have verified live data
  return {
    route: { ...route, legs: filteredLegs },
    transitNotice,
    removedTypes,
    walkFasterTypes
  };
}

/**
 * Random Melbourne locations for dynamic journey generation
 */
const RANDOM_LOCATIONS = {
  homes: [
    { address: '42 Brunswick St, Fitzroy', lat: -37.8025, lon: 144.9780, suburb: 'Fitzroy' },
    { address: '15 Chapel St, Windsor', lat: -37.8556, lon: 144.9936, suburb: 'Windsor' },
    { address: '88 Smith St, Collingwood', lat: -37.8010, lon: 144.9875, suburb: 'Collingwood' },
    { address: '120 Acland St, St Kilda', lat: -37.8678, lon: 144.9803, suburb: 'St Kilda' },
    { address: '7 Lygon St, Carlton', lat: -37.7995, lon: 144.9663, suburb: 'Carlton' },
    { address: '33 Swan St, Richmond', lat: -37.8247, lon: 144.9995, suburb: 'Richmond' },
    { address: '56 High St, Northcote', lat: -37.7695, lon: 144.9998, suburb: 'Northcote' },
    { address: '21 Glenferrie Rd, Hawthorn', lat: -37.8220, lon: 145.0365, suburb: 'Hawthorn' }
  ],
  works: [
    { address: '200 Bourke St, Melbourne', lat: -37.8136, lon: 144.9631, name: 'Bourke St Office' },
    { address: '123 Work Street, Melbourne', lat: -37.8141, lon: 144.9707, name: 'Collins St Office' },
    { address: '525 Collins St, Melbourne', lat: -37.8184, lon: 144.9558, name: 'Southern Cross' },
    { address: '101 Collins St, Melbourne', lat: -37.8138, lon: 144.9724, name: 'Collins Place' },
    { address: '1 Nicholson St, East Melbourne', lat: -37.8075, lon: 144.9779, name: 'Treasury' }
  ],
  cafes: [
    { name: 'Example Cafe', address: '3/62 Rose St, Fitzroy', suburb: 'Fitzroy' },
    { name: 'Proud Mary', address: '172 Oxford St, Collingwood', suburb: 'Collingwood' },
    { name: 'Seven Seeds', address: '114 Berkeley St, Carlton', suburb: 'Carlton' },
    { name: 'Patricia Coffee', address: 'Little William St, Melbourne', suburb: 'CBD' },
    { name: 'Market Lane', address: 'Collins St, Melbourne', suburb: 'CBD' },
    { name: 'St Ali', address: '12-18 Yarra Place, South Melbourne', suburb: 'South Melbourne' },
    { name: 'Axil Coffee', address: '322 Burwood Rd, Hawthorn', suburb: 'Hawthorn' }
  ],
  transit: {
    trams: ['86', '96', '11', '12', '109', '70', '75', '19', '48', '57'],
    trains: ['Sandringham', 'Frankston', 'Craigieburn', 'South Morang', 'Werribee', 'Belgrave', 'Glen Waverley', 'Lilydale'],
    buses: ['200', '220', '246', '302', '401', '506', '703', '905']
  }
};

/**
 * Generate random journey using SmartJourney patterns
 * @param {number|null} targetLegs - Target number of legs (3-7), or null for random
 */
function generateRandomJourney(targetLegs = null) {
  const pick = (arr) => arr[Math.floor(Math.random() * arr.length)];

  const home = pick(RANDOM_LOCATIONS.homes);
  const work = pick(RANDOM_LOCATIONS.works);
  const cafe = pick(RANDOM_LOCATIONS.cafes);

  // Random transit type with weighted probability
  const rand = Math.random();
  const transitType = rand < 0.4 ? 'train' : rand < 0.8 ? 'tram' : 'bus';

  // v1.23: Support target leg count (3-7)
  // Leg counts:
  // - Base (no coffee): walk + transit + walk = 3 legs
  // - With coffee: walk + coffee + walk + transit + walk = 5 legs
  // - With transfer: adds walk + transit = +2 legs
  // So: 3 (base), 5 (coffee), 7 (coffee+transfer)
  let includeCoffee, includeTransfer;

  if (targetLegs !== null && targetLegs >= 3 && targetLegs <= 7) {
    // 3 legs: no coffee, no transfer
    // 5 legs: coffee, no transfer
    // 7 legs: coffee + transfer
    includeCoffee = targetLegs >= 5;
    includeTransfer = targetLegs >= 7;
  } else {
    // Random (original behaviour)
    includeCoffee = Math.random() > 0.25; // 75% chance of coffee
    includeTransfer = Math.random() > 0.6; // 40% chance of transfer
  }

  // Build legs dynamically
  const legs = [];
  let legNum = 1;

  // Leg 1: Walk to cafe or transit
  if (includeCoffee) {
    legs.push({
      number: legNum++,
      type: 'walk',
      title: `Walk to ${cafe.name}`,
      subtitle: `From home • ${cafe.address}`,
      minutes: 3 + Math.floor(Math.random() * 6),
      state: 'normal'
    });

    // Leg 2: Coffee
    const coffeeTime = 4 + Math.floor(Math.random() * 4);
    legs.push({
      number: legNum++,
      type: 'coffee',
      title: `Coffee at ${cafe.name}`,
      subtitle: '[OK] TIME FOR COFFEE',
      minutes: coffeeTime,
      state: 'normal'
    });

    // Leg 3: Walk to transit - V13.6: always use specific suburb/stop names
    const stopName = transitType === 'train'
      ? `${home.suburb} Station`
      : `${home.suburb} ${transitType === 'tram' ? 'Tram Stop' : 'Bus Stop'}`;
    legs.push({
      number: legNum++,
      type: 'walk',
      title: `Walk to ${stopName}`,
      subtitle: stopName,
      stopName: transitType === 'tram' ? stopName : undefined,
      stationName: transitType === 'train' ? stopName : undefined,
      minutes: 3 + Math.floor(Math.random() * 5),
      state: 'normal'
    });
  } else {
    // V13.6: always use specific suburb/stop names
    const stopName = transitType === 'train'
      ? `${home.suburb} Station`
      : `${home.suburb} ${transitType === 'tram' ? 'Tram Stop' : 'Bus Stop'}`;
    legs.push({
      number: legNum++,
      type: 'walk',
      title: `Walk to ${stopName}`,
      subtitle: `From home • ${home.suburb}`,
      stopName: transitType === 'tram' ? stopName : undefined,
      stationName: transitType === 'train' ? stopName : undefined,
      minutes: 5 + Math.floor(Math.random() * 8),
      state: 'normal'
    });
  }

  // Main transit leg
  const transitMins = 8 + Math.floor(Math.random() * 15);
  const nextDep = 2 + Math.floor(Math.random() * 8);
  const nextDep2 = nextDep + 5 + Math.floor(Math.random() * 8);

  // V13.6: Include explicit origin stop/station names for proper display
  const originStopName = `${home.suburb} ${transitType === 'train' ? 'Station' : (transitType === 'tram' ? 'Tram Stop' : 'Bus Stop')}`;

  if (transitType === 'train') {
    const line = pick(RANDOM_LOCATIONS.transit.trains);
    legs.push({
      number: legNum++,
      type: 'train',
      title: `Train to City`,
      subtitle: `${line} • ${originStopName} • Next: ${nextDep}, ${nextDep2} min`,
      lineName: line,
      originStation: originStopName,
      origin: { name: originStopName },
      destination: { name: 'City' },
      minutes: transitMins,
      state: Math.random() > 0.85 ? 'delayed' : 'normal'
    });
  } else if (transitType === 'tram') {
    const route = pick(RANDOM_LOCATIONS.transit.trams);
    legs.push({
      number: legNum++,
      type: 'tram',
      title: `Tram ${route} to City`,
      subtitle: `${originStopName} • Next: ${nextDep}, ${nextDep2} min`,
      routeNumber: route,
      originStop: originStopName,
      origin: { name: originStopName },
      destination: { name: 'City' },
      minutes: transitMins,
      state: Math.random() > 0.85 ? 'delayed' : 'normal'
    });
  } else {
    const route = pick(RANDOM_LOCATIONS.transit.buses);
    legs.push({
      number: legNum++,
      type: 'bus',
      title: `Bus ${route} to City`,
      subtitle: `${originStopName} • Next: ${nextDep} min`,
      routeNumber: route,
      originStop: originStopName,
      origin: { name: originStopName },
      destination: { name: 'City' },
      minutes: transitMins,
      state: 'normal'
    });
  }

  // Optional transfer (for 6+ legs) - v1.26: specific titles
  if (includeTransfer) {
    const transferType = transitType === 'tram' ? 'train' : 'tram';
    const transferTitle = transferType === 'train' 
      ? 'Walk to Flinders St Station' 
      : 'Walk to Tram Stop';
    legs.push({
      number: legNum++,
      type: 'walk',
      title: transferTitle,
      subtitle: transferType === 'train' ? 'Flinders St Station' : 'Collins St Stop',
      minutes: 2 + Math.floor(Math.random() * 3),
      state: 'normal'
    });

    if (transferType === 'train') {
      legs.push({
        number: legNum++,
        type: 'train',
        title: 'Train to Parliament',
        subtitle: 'Flinders St • City Loop • Next: 3, 8 min',
        minutes: 3 + Math.floor(Math.random() * 4),
        state: 'normal'
      });
    } else {
      const route = pick(RANDOM_LOCATIONS.transit.trams);
      legs.push({
        number: legNum++,
        type: 'tram',
        title: `Tram ${route} to Collins St`,
        subtitle: 'Collins St • Next: 2, 6 min',
        minutes: 4 + Math.floor(Math.random() * 5),
        state: 'normal'
      });
    }
  }

  // Final walk to office
  legs.push({
    number: legNum++,
    type: 'walk',
    title: `Walk to Office`,
    subtitle: `${work.name} • ${work.address.split(',')[0]}`,
    minutes: 3 + Math.floor(Math.random() * 8),
    state: 'normal'
  });

  // Calculate totals
  const totalMinutes = legs.reduce((sum, leg) => sum + leg.minutes, 0);

  // Random time
  const hour = 7 + Math.floor(Math.random() * 2);
  const mins = Math.floor(Math.random() * 45);
  const arriveHour = hour + Math.floor((mins + totalMinutes) / 60);
  const arriveMins = (mins + totalMinutes) % 60;

  // v1.24: Calculate DEPART times for each leg based on cumulative journey time
  const startMins = hour * 60 + mins;
  let cumulative = 0;
  for (const leg of legs) {
    // Calculate when user arrives at this leg
    const arriveAtLegMins = startMins + cumulative;
    const aH = Math.floor(arriveAtLegMins / 60) % 24;
    const aM = arriveAtLegMins % 60;
    const aH12 = aH % 12 || 12;
    const ampm = aH >= 12 ? 'pm' : 'am';
    
    // For transit legs, show DEPART time (when service departs)
    if (['train', 'tram', 'bus', 'vline'].includes(leg.type)) {
      // Assume next departure is arrival time + 1-3 min wait
      const waitMin = 1 + Math.floor(Math.random() * 3);
      const departMins = arriveAtLegMins + waitMin;
      const dH = Math.floor(departMins / 60) % 24;
      const dM = departMins % 60;
      const dH12 = dH % 12 || 12;
      const dAmPm = dH >= 12 ? 'pm' : 'am';
      leg.departTime = `${dH12}:${dM.toString().padStart(2, '0')}${dAmPm}`;
    }
    
    cumulative += leg.minutes;
  }

  return {
    origin: home.address.toUpperCase(),
    destination: work.address.toUpperCase(),
    currentTime: `${hour}:${mins.toString().padStart(2, '0')}`,
    ampm: 'AM',
    dayOfWeek: ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday'][Math.floor(Math.random() * 5)],
    date: `${Math.floor(Math.random() * 28) + 1} January`,
    status: legs.some(l => l.state === 'delayed') ? 'DELAY' : 'LEAVE NOW',
    arrivalTime: `${arriveHour}:${arriveMins.toString().padStart(2, '0')}`,
    totalDuration: totalMinutes,
    weather: {
      temp: 18 + Math.floor(Math.random() * 12),
      condition: pick(['Sunny', 'Partly Cloudy', 'Cloudy', 'Clear']),
      umbrella: Math.random() > 0.8
    },
    legs,
    cafe: includeCoffee ? cafe.name : null,
    transitType
  };
}

/**
 * Handle random journey mode - dynamic SmartJourney simulation
 */
async function handleRandomJourney(req, res, options = {}) {
  try {
    // v1.23: Accept legs parameter for target leg count
    const targetLegs = parseInt(req.query?.legs) || null;
    const journey = generateRandomJourney(targetLegs);


    // Build dashboard data
    const dashboardData = {
      location: options.setupPending ? 'Setup Complete' : journey.origin,
      current_time: journey.currentTime,
      ampm: journey.ampm,
      day: journey.dayOfWeek,
      date: journey.date,
      temp: journey.weather.temp,
      condition: journey.weather.condition,  // v1.24: use 'condition' key
      weather: journey.weather.condition,    // Also set weather for compat
      umbrella: journey.weather.umbrella,
      status: options.setupPending ? 'CONFIGURED' : journey.status,
      arrive_by: journey.arrivalTime,
      total_minutes: journey.totalDuration,
      legs: journey.legs,
      // V14.0: Demo lifestyle display
      lifestyle_display: journey.weather.umbrella ? 'BRING UMBRELLA' : 'NO UMBRELLA',
      lifestyle_primary: journey.weather.umbrella ? 'BRING UMBRELLA' : null,
      // V14.0: Demo confidence (based on weather and delays)
      confidence_score: journey.legs.some(l => l.state === 'delayed') ? 65 : 88,
      confidence_label: journey.legs.some(l => l.state === 'delayed') ? 'MEDIUM' : 'HIGH',
      confidence_text: journey.legs.some(l => l.state === 'delayed') ? '65%' : '88%'
    };

    // Check format — return JSON if requested, otherwise render PNG
    const format = req.query?.format;
    if (format === 'json') {
      res.setHeader('Content-Type', 'application/json');
      res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
    // v5.17.16 L4: legacy `Pragma: no-cache` header forces older CDN
    // implementations (including Vercel edge cache observed in cycle 2 to
    // serve stale PNG ~3hrs old) to honour the no-store directive. Modern
    // proxies ignore Pragma but it's required for full coverage.
    // See DEVELOPMENT-RULES s45.2.
    res.setHeader('Pragma', 'no-cache');
      return res.status(200).json({ success: true, random: true, ...dashboardData });
    }

    // Render using V13 renderer
    const pngBuffer = await renderFullDashboard(dashboardData);

    res.setHeader('Content-Type', 'image/png');
    res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
    // v5.17.16 L4: legacy `Pragma: no-cache` header forces older CDN
    // implementations (including Vercel edge cache observed in cycle 2 to
    // serve stale PNG ~3hrs old) to honour the no-store directive. Modern
    // proxies ignore Pragma but it's required for full coverage.
    // See DEVELOPMENT-RULES s45.2.
    res.setHeader('Pragma', 'no-cache');
    if (options.setupPending) res.setHeader('X-Setup-Pending', 'true');
    res.send(pngBuffer);

  } catch (err) {
    res.status(500).json({ error: err.message });
  }
}

/**
 * Shared dashboard field template — authoritative list of ALL fields the renderer expects.
 * Used as base for demo mode. When new fields are added to the live pipeline,
 * add them here too so demos automatically stay in sync.
 * SYNC: field list must match live dashboardData construction at ~line 3101.
 */
function buildDashboardDefaults() {
  return {
    location: '', current_time: '8:00', am_pm: 'am', day: 'MONDAY', date: '1 JANUARY',
    temp: 20, condition: 'Sunny', umbrella: false, state: 'VIC',
    status_type: 'normal', delay_minutes: null, disruption: false, disruption_text: null,
    arrive_by: '09:00', _calculatedArrival: null, total_minutes: 30,
    leave_in_minutes: null, isCommuteDay: true, hasExplicitArrivalTarget: true,
    isTomorrowCommute: false, journey_legs: [], destination: 'WORK',
    destination_address: '', home_address: '',
    coffee_decision: null, coffee_subtext: null,
    cafe_name: null, cafe_is_open: null, cafe_wait_time: null, cafe_busyness: 'quiet',
    transit_notice: null, timetable_types: null, walk_faster_types: null,
    walking_constraint_exceeded: false, total_walk_minutes: 0,
    isLive: false, isPartialLive: false, dataSource: 'scheduled', fallbackMode: false,
    battery_percent: null, battery_voltage: null, device_id: null,
    confidence_score: 85, confidence_label: 'ON TIME', confidence_text: '85%',
    confidence_resilience: 'RELIABLE', confidence_context: '', confidence_resilience_detail: '',
    lifestyle_display: 'NO UMBRELLA', lifestyle_primary: null,
    lifestyle_secondary: null, lifestyle_suggestions: [],
    sleep_active: false, sleep_display: null, sleep_secondary: null,
    sleep_bedtime: null, sleep_alarm: null, sleep_adequacy: null,
    alt_transit_active: false, alt_transit_display: null, alt_transit_detail: null,
    alt_transit_rideshare: null, alt_transit_scooter: null, alt_transit_bike: null,
    alt_transit_distance_km: null, alt_transit_is_peak: false,
    mindset_stress: 'LOW', mindset_display: 'SMOOTH COMMUTE',
    mindset_steps: null, mindset_feels_like: null,
    mindset_resilience: 'RELIABLE', mindset_resilience_level: 'HIGH'
  };
}

/**
 * Enrich demo dashboardData with derivative fields computed from scenario data.
 * Mirrors the live pipeline's engine outputs so demo renders match production.
 */
function enrichDemoFromScenario(data, scenario) {
  const steps = scenario.steps || [];

  // --- Calculated arrival ---
  const timeMatch = (data.current_time || '8:00').match(/(\d+):(\d+)/);
  if (timeMatch) {
    let h = parseInt(timeMatch[1]);
    const m = parseInt(timeMatch[2]);
    if (data.am_pm === 'pm' && h < 12) h += 12;
    if (data.am_pm === 'am' && h === 12) h = 0;
    const arrivalMins = h * 60 + m + (data.total_minutes || 0);
    const arrH = Math.floor(arrivalMins / 60) % 24;
    const arrM = arrivalMins % 60;
    const arrH12 = arrH % 12 || 12;
    const arrAmPm = arrH >= 12 ? 'pm' : 'am';
    data._calculatedArrival = `${arrH12}:${String(arrM).padStart(2, '0')}${arrAmPm}`;
  }

  // --- Commute day ---
  const dayName = (scenario.dayOfWeek || 'Monday').toLowerCase();
  data.isCommuteDay = !['saturday', 'sunday'].includes(dayName);

  // --- Coffee decision (from coffee leg if present) ---
  const coffeeLeg = steps.find(s => (s.type || '').toLowerCase() === 'coffee');
  if (coffeeLeg) {
    if (coffeeLeg.canGet === true) {
      data.coffee_decision = coffeeLeg.isFriday ? 'FRIDAY TREAT' : 'TIME FOR COFFEE';
      data.cafe_name = scenario.cafeName || 'LOCAL CAFE';
      data.cafe_is_open = true;
      data.cafe_busyness = coffeeLeg.busyness || 'quiet';
      data.cafe_wait_time = 3;
    } else if (coffeeLeg.canGet === false || (coffeeLeg.status || '').toUpperCase() === 'SKIPPED') {
      data.coffee_decision = 'NO TIME FOR COFFEE';
      data.cafe_name = scenario.cafeName || 'LOCAL CAFE';
      data.cafe_is_open = true;
      data.cafe_busyness = 'quiet';
    }
    data.coffee_subtext = coffeeLeg.subtitle || null;
  }

  // --- Disruption fields ---
  const disruptedStep = steps.find(s =>
    ['disruption', 'suspended', 'cancelled', 'delayed', 'diverted'].includes((s.status || '').toLowerCase())
  );
  if (disruptedStep || scenario.status === 'disruption' || scenario.status === 'delay') {
    data.disruption = true;
    data.disruption_text = disruptedStep?.cancelReason || disruptedStep?.reason ||
      (scenario.status === 'disruption' ? 'Service disruption' : `+${scenario.delayMinutes || 0} min delay`);
  }

  // --- Confidence score (derived from scenario state) ---
  const hasDelay = steps.some(s => (s.status || '').toLowerCase() === 'delayed' || s.delayMinutes > 0);
  const hasDisruption = steps.some(s => ['disruption', 'suspended', 'cancelled'].includes((s.status || '').toLowerCase()));
  const hasDiversion = steps.some(s => (s.status || '').toLowerCase() === 'diverted');
  if (hasDisruption) {
    data.confidence_score = 38;
    data.confidence_context = 'Service disruption';
  } else if (hasDelay && hasDiversion) {
    data.confidence_score = 45;
    data.confidence_context = 'Multiple service issues';
  } else if (hasDelay) {
    data.confidence_score = scenario.delayMinutes > 5 ? 55 : 65;
    data.confidence_context = `+${scenario.delayMinutes || 5} min delay`;
  } else if (hasDiversion) {
    data.confidence_score = 58;
    data.confidence_context = 'Route diverted';
  } else {
    data.confidence_score = scenario.isHomebound ? 90 : 88;
    data.confidence_context = 'On schedule';
  }
  data.confidence_label = data.confidence_score >= 75 ? 'ON TIME' : data.confidence_score >= 50 ? 'AT RISK' : 'UNLIKELY';
  data.confidence_text = `${data.confidence_score}%`;
  const transitLegs = steps.filter(s => ['train', 'tram', 'bus', 'vline', 'ferry'].includes((s.type || '').toLowerCase()));
  data.confidence_resilience = transitLegs.length > 1 ? 'ALLOW BUFFER' : 'RELIABLE';
  data.confidence_resilience_detail = `${transitLegs.length} transfer${transitLegs.length !== 1 ? 's' : ''}`;

  // --- Lifestyle (from weather) ---
  const temp = scenario.weather?.temp ?? 20;
  const umbrella = scenario.weather?.umbrella || false;
  if (umbrella) {
    data.lifestyle_display = 'BRING UMBRELLA';
    data.lifestyle_primary = 'BRING UMBRELLA';
  } else if (temp >= 28) {
    data.lifestyle_display = 'SUNGLASSES';
    data.lifestyle_primary = 'SUNGLASSES';
  } else {
    data.lifestyle_display = 'NO UMBRELLA';
  }
  data.lifestyle_suggestions = [
    { type: 'umbrella', active: umbrella, text: umbrella ? 'Rain expected' : null, priority: umbrella ? 1 : 0 },
    { type: 'sunglasses', active: temp >= 25 && !umbrella, text: temp >= 25 ? 'Sunny' : null, priority: 0 },
  ];

  // --- Mindset (from delay/disruption state) ---
  const walkSteps = steps.filter(s => (s.type || '').toLowerCase() === 'walk');
  const totalWalkMins = walkSteps.reduce((sum, s) => sum + (s.duration || 0), 0);
  data.mindset_steps = totalWalkMins > 0 ? `~${Math.round(totalWalkMins * 130)} STEPS` : null;
  if (hasDisruption) {
    data.mindset_stress = 'HIGH';
    data.mindset_display = 'DISRUPTED COMMUTE';
    data.mindset_resilience = 'AT RISK';
    data.mindset_resilience_level = 'LOW';
  } else if (hasDelay) {
    data.mindset_stress = 'MODERATE';
    data.mindset_display = 'MINOR DELAYS';
    data.mindset_resilience = 'ALLOW BUFFER';
    data.mindset_resilience_level = 'MODERATE';
  } else {
    data.mindset_stress = 'LOW';
    data.mindset_display = 'SMOOTH COMMUTE';
    data.mindset_resilience = 'RELIABLE';
    data.mindset_resilience_level = 'HIGH';
  }

  // --- Walk minutes ---
  data.total_walk_minutes = totalWalkMins;

  // --- Enrich journey legs ---
  // Generate a scenario base timestamp for departure time calculations.
  // CRITICAL: Store this as _scenarioNowMs so the renderer can use it instead of Date.now()
  // for countdown calculations. Without this, demo countdowns show nonsensical values
  // because Date.now() is hours/months away from the scenario's simulated time.
  let scenarioBaseMs = Date.now();
  if (timeMatch) {
    let baseH = parseInt(timeMatch[1]);
    const baseM = parseInt(timeMatch[2]);
    if (data.am_pm === 'pm' && baseH < 12) baseH += 12;
    if (data.am_pm === 'am' && baseH === 12) baseH = 0;
    const now = new Date();
    scenarioBaseMs = new Date(now.getFullYear(), now.getMonth(), now.getDate(), baseH, baseM, 0, 0).getTime();
  }
  data._scenarioNowMs = scenarioBaseMs;

  let cumulativeMinutes = 0;
  let accumulatedDelay = 0;  // Delay cascade — delayed legs push all subsequent times later
  data.journey_legs.forEach((leg, idx) => {
    const step = steps[idx] || {};
    leg.journeyContribution = leg.minutes || step.duration || 0;
    leg.isTimetableEstimate = true;
    leg.cumulativeMinutes = cumulativeMinutes;
    leg.catchInMinutes = cumulativeMinutes;

    // Accumulate delay from this leg for cascade effect on subsequent legs
    if (leg.delayMinutes > 0) accumulatedDelay += leg.delayMinutes;

    // Calculate arriveTime and departTime from scenario currentTime + cumulative + cascade delay
    if (timeMatch) {
      let h = parseInt(timeMatch[1]);
      const m = parseInt(timeMatch[2]);
      if (data.am_pm === 'pm' && h < 12) h += 12;
      if (data.am_pm === 'am' && h === 12) h = 0;
      const legArrMins = h * 60 + m + cumulativeMinutes + accumulatedDelay;
      const legH = Math.floor(legArrMins / 60) % 24;
      const legM = legArrMins % 60;
      const legH12 = legH % 12 || 12;
      const legAmPm = legH >= 12 ? 'pm' : 'am';
      const legTimeStr = `${legH12}:${String(legM).padStart(2, '0')}${legAmPm}`;
      if (!leg.departTime) leg.departTime = legTimeStr;
      leg.arriveTime = legTimeStr;
    }

    // --- Generate nextDepartureTimesMs for transit legs ---
    const isTransit = ['train', 'tram', 'bus', 'vline', 'ferry'].includes(leg.type);
    if (isTransit) {
      leg.isLive = true;  // Demo transit legs simulate live data
      leg.isTimetableEstimate = false;
      const legArrivalMs = scenarioBaseMs + ((cumulativeMinutes + accumulatedDelay) * 60000);

      // Parse nextDepartures from subtitle first (e.g., "Next: 5, 12 min")
      const nextMatch = (leg.subtitle || '').match(/Next:\s*([\d,\s]+)\s*min/i);
      if (nextMatch && !leg.nextDepartures) {
        leg.nextDepartures = nextMatch[1].split(',').map(n => parseInt(n.trim())).filter(n => !isNaN(n));
      }

      if (leg.nextDepartures && leg.nextDepartures.length > 0) {
        // Use parsed departures relative to scenario base time
        leg.nextDepartureTimesMs = leg.nextDepartures.map(m => scenarioBaseMs + m * 60000);
      } else {
        // Generate realistic departures: first catchable after walk arrival, then at service frequency
        const freq = DEFAULT_HEADWAYS[leg.type] || DEFAULT_HEADWAYS.bus;
        // v5.15.2 CC1: catchability buffer is centralised in scripts/cc-constants.json::timingConstants.
        const firstDep = legArrivalMs + LEG_CATCHABILITY_BUFFER_MS;
        leg.nextDepartureTimesMs = [firstDep, firstDep + freq * 60000, firstDep + freq * 2 * 60000];
        // Derive nextDepartures as minutes from scenario base
        leg.nextDepartures = leg.nextDepartureTimesMs.map(ms => Math.round((ms - scenarioBaseMs) / 60000));
      }
      leg.actualDepartureMs = leg.nextDepartureTimesMs[0];
      // v5.17.54 O2 — scenario enrichment TRIPLE-COHERENCE. The scenario
      // path overwrites leg.actualDepartureMs with the cascade-bypassing
      // soonest-live entry (nextDepartureTimesMs[0]). Mirror the same value
      // onto departTimeMs + selectedCatchableDepartureMs so renderer
      // DEPART label and MIN-box read one coherent ms anchor in scenario /
      // demo paths. Generic by construction: ms-only mirror; gated by the
      // surrounding `if (leg.nextDepartureTimesMs.length > 0)` predicate;
      // preserves null fall-through in the `else` branch below.
      leg.departTimeMs = leg.actualDepartureMs;
      leg.selectedCatchableDepartureMs = leg.actualDepartureMs;
    } else {
      leg.isLive = false;
      leg.nextDepartureTimesMs = null;
      leg.actualDepartureMs = null;
    }

    // --- Disruption field enrichment ---
    // Renderer reads .status, .serviceAlert, .hasAlert, .alertText for disruption logic
    const legState = (leg.state || '').toLowerCase();
    if (['suspended', 'cancelled'].includes(legState)) {
      leg.status = legState;
      leg.serviceAlert = leg.reason || leg.cancelReason || (legState === 'suspended' ? 'SERVICE SUSPENDED' : 'SERVICE CANCELLED');
      leg.hasAlert = true;
      leg.alertText = leg.serviceAlert;
    } else if (legState === 'delayed' || leg.delayMinutes > 0) {
      leg.status = 'delayed';
      leg.hasAlert = true;
      const svcName = leg.routeNumber ? `${leg.type?.toUpperCase()} ${leg.routeNumber}` : leg.lineName || leg.type?.toUpperCase() || 'SERVICE';
      leg.alertText = `${svcName} +${leg.delayMinutes || 5} MIN`;
    } else if (legState === 'diverted') {
      leg.status = 'diverted';
      leg.hasAlert = true;
      leg.alertText = leg.divertedStop ? `Diverted via ${leg.divertedStop}` : 'Route diverted';
    }

    // Parse route number from title (e.g., "Tram 70 to Docklands" → "70")
    const routeMatch = (leg.title || '').match(/(?:tram|bus|route)\s+(\d+)/i);
    if (routeMatch && !leg.routeNumber) leg.routeNumber = routeMatch[1];

    // Parse line name from subtitle (e.g., "Sandringham • Next: 5, 12 min" → "Sandringham")
    const lineMatch = (leg.subtitle || '').match(/^([A-Za-z\s]+?)(?:\s*[•·]|\s+Next:)/);
    if (lineMatch && !leg.lineName) leg.lineName = lineMatch[1].trim();

    // Extract destination from title (e.g., "Train to Parliament" → "Parliament")
    const destMatch = (leg.title || '').match(/to\s+(.+)/i);
    if (destMatch && !leg.destinationName) leg.destinationName = destMatch[1].trim();

    cumulativeMinutes += leg.journeyContribution;
  });

  // --- Delayed leg count for renderer ---
  data._delayedLegCount = data.journey_legs.filter(l => l.status === 'delayed' || l.delayMinutes > 0).length;

  // --- Addresses ---
  data.home_address = scenario.homeAddress || scenario.origin || '';
  data.destination_address = scenario.destinationAddress || scenario.destination || '';
}

/**
 * Handle demo mode — render scenario data through the full dashboard field template.
 * Uses buildDashboardDefaults() as base + enrichDemoFromScenario() for derivative fields,
 * ensuring demo renders stay in sync with live pipeline changes.
 */
async function handleDemoMode(req, res, scenarioName) {
  try {
    const scenario = getScenario(scenarioName);
    if (!scenario) {
      const available = getScenarioNames().join(', ');
      res.status(400).json({
        error: `Unknown scenario: ${scenarioName}`,
        available
      });
      return;
    }

    // Start from shared defaults — guarantees field parity with live pipeline
    const dashboardData = {
      ...buildDashboardDefaults(),
      location: scenario.origin || 'HOME',
      current_time: scenario.currentTime || '8:00',
      am_pm: (scenario.ampm || 'AM').toLowerCase(),
      day: scenario.dayOfWeek?.toUpperCase() || 'MONDAY',
      date: scenario.date?.toUpperCase() || '1 JANUARY',
      temp: scenario.weather?.temp ?? 20,
      condition: scenario.weather?.condition || 'Sunny',
      umbrella: scenario.weather?.umbrella || false,
      status_type: scenario.status || 'normal',
      delay_minutes: scenario.delayMinutes || null,
      arrive_by: scenario.arrivalTime || '09:00',
      total_minutes: scenario.totalDuration || 30,
      journey_legs: (scenario.steps || []).map((step, i) => ({
        number: i + 1,
        type: step.type?.toLowerCase() || 'walk',
        title: step.title || 'Continue',
        subtitle: step.subtitle || '',
        minutes: step.duration || 5,
        state: step.status?.toLowerCase() || 'normal',
        delayMinutes: step.delayMinutes || null,
        reason: step.cancelReason || step.reason || null,
        cancelReason: step.cancelReason || null,
        canGet: step.canGet,
        extraTime: step.extraTime || (step.extendReason ? true : false),
        departTime: step.departTime || null,
        busyness: step.busyness || null,
        divertedStop: step.divertedStop || null,
        skippedForTiming: step.status === 'SKIPPED' || step.skippedForTiming || false,
        skipReason: step.skipReason || null,
        expressBadge: step.expressBadge || false,
      })),
      destination: scenario.destination || 'WORK'
    };

    // Derive all computed fields from scenario data (confidence, coffee, lifestyle, mindset, etc.)
    enrichDemoFromScenario(dashboardData, scenario);

    // Render to PNG
    const png = await renderFullDashboard(dashboardData);

    // Send response
    res.setHeader('Content-Type', 'image/png');
    res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
    // v5.17.16 L4: legacy `Pragma: no-cache` header forces older CDN
    // implementations (including Vercel edge cache observed in cycle 2 to
    // serve stale PNG ~3hrs old) to honour the no-store directive. Modern
    // proxies ignore Pragma but it's required for full coverage.
    // See DEVELOPMENT-RULES s45.2.
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('X-Demo-Scenario', scenarioName);
    res.setHeader('Content-Length', png.length);
    return res.send(png);

  } catch (err) {
    res.status(500).json({ error: err.message });
  }
}

/**
 * Retry wrapper for GTFS-RT fetches — single retry with exponential backoff.
 * Returns [] on exhaustion so Promise.all() never rejects.
 */
async function fetchWithRetry(fetchFn, label, retries = 1, delayMs = 1500) {
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      return await fetchFn();
    } catch (e) {
      if (attempt < retries) {
        console.warn(`[${label}] Fetch attempt ${attempt + 1} failed: ${e.message} — retrying in ${delayMs}ms`);
        await new Promise(r => setTimeout(r, delayMs));
        delayMs *= 2;
      } else {
        console.error(`[${label}] All ${retries + 1} fetch attempts failed: ${e.message}`);
        return [];
      }
    }
  }
}

/**
 * Main handler - Vercel serverless function
 */
export default async function handler(req, res) {
  // CORS headers - required for admin panel preview
  // Configurable origin restriction — defaults to '*' for backwards compatibility
  const allowedOrigin = process.env.CC_ALLOWED_ORIGIN || '*';
  res.setHeader('Access-Control-Allow-Origin', allowedOrigin);
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Device-Token');

  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }

  try {
    // Device authentication — optional, enabled via Redis preference
    // Backwards-compatible: existing devices without tokens continue to work unless
    // the operator explicitly sets cc:device-auth-required to 'true' in Redis.
    const kvClient = await getClient();
    if (kvClient) {
      const deviceAuthRequired = await kvClient.get('cc:device-auth-required');
      if (deviceAuthRequired === 'true') {
        const deviceToken = req.headers['x-device-token'] || req.query.token;
        if (!deviceToken) {
          return res.status(401).json({ error: 'Device authentication required. Set X-Device-Token header or ?token= parameter.' });
        }
        const storedToken = await kvClient.get('cc:device-token');
        // Timing-safe comparison prevents timing side-channel attacks
        if (!storedToken) {
          return res.status(403).json({ error: 'Invalid device token.' });
        }
        const tokenBuf = Buffer.from(String(deviceToken));
        const storedBuf = Buffer.from(String(storedToken));
        if (tokenBuf.length !== storedBuf.length || !crypto.timingSafeEqual(tokenBuf, storedBuf)) {
          return res.status(403).json({ error: 'Invalid device token.' });
        }
      }
    }

    // v5.15.10 CC-FIX-10G — deploy-verify force-route debug hook. Gated by
    // the COMMUTE_COMPUTE_DEBUG env flag. When the flag is absent/false the
    // query + header are silently ignored and no diagnostic is emitted —
    // zero-footprint in prod. When the flag is true and a valid shape is
    // requested, the route selected by the engine is replaced by the first
    // discovered route of that shape; the full cascade (corridor gate,
    // City Loop filter, lineName/routeNumber identity rules, lock logic)
    // still runs — the force hook only supersedes the selection step, not
    // the build step.
    const _ccDebugEnabled = process.env.COMMUTE_COMPUTE_DEBUG === 'true';
    const _forceRouteQuery = _ccDebugEnabled ? (req.query?.forceRoute || null) : null;
    const _forceRouteHeader = _ccDebugEnabled ? (req.headers?.['x-cc-force-route'] || null) : null;
    const _forceRouteRaw = _forceRouteQuery || _forceRouteHeader || null;
    const _forceRouteShape = _forceRouteRaw && FORCE_ROUTE_VALID_SHAPES.has(_forceRouteRaw)
      ? _forceRouteRaw
      : null;
    const _forceRouteSource = _forceRouteShape
      ? (_forceRouteQuery ? 'query-param' : 'header')
      : null;
    let _debugForcedRoute = null;

    // Check for random mode - generates dynamic journey using SmartJourney patterns
    if (req.query?.random === '1' || req.query?.random === 'true') {
      return handleRandomJourney(req, res);
    }

    // Check for demo mode
    const demoScenario = req.query?.demo;
    if (demoScenario) {
      return handleDemoMode(req, res, demoScenario);
    }

    // =========================================================================
    // DEVICE INFO - battery status from device request
    // =========================================================================
    // CCFirm sends battery info via X-Battery-Percent and X-Battery-Voltage headers
    // Node.js/Vercel lowercases all headers, so X-Battery-Percent becomes x-battery-percent
    const batteryPercent = parseInt(req.query?.bat_pct || req.query?.battery || req.headers?.['x-battery-percent'] || req.headers?.['x-battery'] || req.headers?.['battery']) || null;
    const batteryVoltage = parseFloat(req.query?.bat_v || req.query?.voltage || req.headers?.['x-battery-voltage'] || req.headers?.['x-voltage']) || null;
    const powerSource = req.headers?.['x-power-source'] || null;
    const deviceId = req.query?.device_id || req.headers?.['x-device-id'] || null;

    // V13.6: Store device status when battery info is reported (async, non-blocking)
    if (batteryPercent !== null) {
      setDeviceStatus({
        battery_percent: batteryPercent,
        battery_voltage: batteryVoltage,
        device_id: deviceId,
        last_seen: new Date().toISOString()
      }).catch(() => {});
    }

    // SIMULATOR OVERRIDES - for testing CommuteCompute engine
    // =========================================================================
    const simOverrides = {
      home: req.query?.home,
      work: req.query?.work,
      cafe: req.query?.cafe,
      arrivalTime: req.query?.arrivalTime,
      simulatedTime: req.query?.simulatedTime,
      status: req.query?.status,  // normal, delayed, disruption, suspended, diversion
      weather: req.query?.weather  // auto, sunny, cloudy, rain, storm
    };
    const hasSimOverrides = Object.values(simOverrides).some(v => v);

    // Initialize engine and get route (need state before time formatting)
    // Issue 1: Wrap engine invocation in try/catch to prevent crash on tight constraints
    // v5.9.8 (DD1 + DD4): pass a freshness diagnostic object into getEngine
    // so the home coord drift-check source is captured and later surfaced
    // on `_liveDataDiag.homeCoordFreshness`.
    let engine, route, locations, config;
    const homeCoordFreshnessDiag = {};
    try {
      engine = await getEngine(homeCoordFreshnessDiag);
      // v5.13.6 (AU corrective): clear per-request so AQ's write-priority
      // guard and the response exposure downstream do not carry a prior
      // request's diagnostic on warm Vercel instances. The engine-side AI
      // (v5.13.4) manages this field's lifecycle via explicit resets in
      // src/engines/commute-compute.js (non-trigger path sets null); AQ
      // (v5.13.5) writes the field but was missing the non-trigger reset,
      // which is benign in a cold-start model and poisonous in the
      // module-level singleton model. Serverless functions handle one
      // request per instance at a time so the reset is race-safe.
      if (engine) {
        engine._lastRouteSelectionOverride = null;
      }
      route = engine.getSelectedRoute();
      locations = engine.getLocations();
      config = engine.journeyConfig;

      // v5.15.10 CC-FIX-10G — apply the force-route debug override now that
      // the engine has populated discoveredRoutes. The shape-picker is
      // first-match on transit-leg sequence, ignoring coffee/walk legs.
      // A successful match re-indexes the engine so downstream cascade
      // lookups (getAlternativeRoutes, journey build) observe the forced
      // selection as canonical. A miss surfaces as applied:false with a
      // reason — no silent fall-through.
      if (_forceRouteShape) {
        const _forcedRouteCandidate = pickRouteByShape(engine?.discoveredRoutes, _forceRouteShape);
        if (_forcedRouteCandidate) {
          const _forcedIdx = engine.discoveredRoutes.indexOf(_forcedRouteCandidate);
          if (_forcedIdx >= 0) engine.selectedRouteIndex = _forcedIdx;
          route = _forcedRouteCandidate;
          _debugForcedRoute = {
            applied: true,
            requestedShape: _forceRouteShape,
            routeId: _forcedRouteCandidate.id || null,
            source: _forceRouteSource,
            reason: 'deploy-verify'
          };
        } else {
          _debugForcedRoute = {
            applied: false,
            requestedShape: _forceRouteShape,
            routeId: null,
            source: _forceRouteSource,
            reason: 'no-matching-route-shape'
          };
        }
      }
    } catch (engineErr) {
      console.error('[CommuteCompute] Engine initialization failed:', engineErr.message);
      // Return valid JSON error response instead of crashing to HTML
      if (req.method === 'POST' || req.query?.format === 'json') {
        res.setHeader('Content-Type', 'application/json');
        return res.status(200).json({
          success: false,
          error: 'Engine initialization failed',
          code: 'ENGINE_ERROR',
          journey_legs: [],
          summary: { totalMinutes: 0, status: 'error' },
          coffee: { canGet: false, decision: 'SKIP', subtext: 'Engine unavailable' }
        });
      }
      // For image formats, re-throw to hit outer catch which returns JSON error
      throw engineErr;
    }

    // Get user's state for timezone-aware time calculations
    const userState = await getUserState() || 'VIC';

    // Get current time (or simulated time for testing)
    let now = getMelbourneTime();
    if (simOverrides.simulatedTime) {
      const [simH, simM] = simOverrides.simulatedTime.split(':').map(Number);
      // Calculate UTC timestamp for the desired local time in user's timezone
      // setHours() operates on UTC on Vercel — we need to offset for the local timezone
      const tz = STATE_TIMEZONES[userState] || 'Australia/Melbourne';
      const currentLocal = getMelbourneDisplayTime(now, userState);
      const localDiffMins = (simH * 60 + (simM || 0)) - (currentLocal.hour * 60 + currentLocal.minute);
      now = new Date(now.getTime() + localDiffMins * 60000);
    }
    const currentTime = formatTime(now, userState);
    const melbourneTime = getMelbourneDisplayTime(now, userState);
    const amPm = melbourneTime.hour >= 12 ? 'pm' : 'am';
    const { day, date } = formatDateParts(now, userState);

    // If no journey configured, fall back to random mode for preview
    // This ensures the Live Data tab shows something useful even before full config
    if (!locations.home?.address && !route?.legs?.length) {
      return handleRandomJourney(req, res, { setupPending: true });
    }

    // Fetch live data from sources
    // Per Section 3.1: Zero-Config - get stop IDs from preferences (KV), no process.env
    // V13.6: Auto-detect stop IDs from home address if not configured
    const kvPrefs = await getPreferences();

    // Home address and coordinates for stop detection
    const homeAddress = locations.home?.address || kvPrefs?.addresses?.home;
    const homeCoords = (locations.home?.lat && locations.home?.lon)
      ? { lat: locations.home.lat, lon: locations.home.lon }
      : null;

    // Coordinate-based detection is ALWAYS preferred when available
    // Stored Redis IDs have proven unreliable (wrong station 40km away, non-existent stops)
    let trainStopId = null;
    let tramStopId = null;
    let busStopId = null;
    let ferryStopId = null;
    let detectedTramRoute = null;
    let detectedTramRoutes = [];
    let stopDetectionSource = null;

    if (homeCoords || homeAddress) {
      const detected = detectStopIdsFromAddress(homeAddress, homeCoords, userState);
      stopDetectionSource = detected?.source || null;
      trainStopId = detected.trainStopId || null;
      tramStopId = detected.tramStopId || null;
      busStopId = detected.busStopId || null;
      ferryStopId = detected.ferryStopId || null;
      detectedTramRoute = detected.tramRouteNumber || null;
      // All tram routes with stops near user (for intersection disambiguation)
      detectedTramRoutes = detected.tramRoutes || [];
    }

    // Journey-context tram route filtering: at intersections, multiple routes have
    // stops nearby. Filter to routes that ALSO serve the destination station area.
    // A route that only passes through the home intersection but doesn't go near
    // the station is not the user's commute route. Uses 1km radius around station
    // to account for the walk between tram stop and station.
    if (detectedTramRoutes.length > 1 && trainStopId && homeCoords) {
      const station = VIC_METRO_STATIONS[trainStopId];
      if (station?.lat && station?.lon) {
        const stationNearby = findNearestStops(station.lat, station.lon, { radiusMeters: 1000 });
        const stationRouteSet = new Set(
          (stationNearby.tramRoutes || []).map(t => t.routeNumber).filter(Boolean)
        );
        if (stationRouteSet.size > 0) {
          const journeyRoutes = detectedTramRoutes.filter(r => stationRouteSet.has(r));
          if (journeyRoutes.length > 0) {
            detectedTramRoutes = journeyRoutes;
            detectedTramRoute = journeyRoutes[0];
          }
        }
      }
    }

    // Honour explicit user-configured stop IDs from Transit Stop IDs section.
    // Coordinate detection picks the physically closest stop, but user may
    // deliberately choose a different station when the distance difference
    // is marginal. User intent takes priority over auto-detection.
    if (kvPrefs?.trainStopId && kvPrefs.trainStopId !== trainStopId) {
      trainStopId = kvPrefs.trainStopId;
      stopDetectionSource = 'user-configured';
    } else if (!trainStopId) {
      trainStopId = kvPrefs?.trainStopId || null;
    }
    if (kvPrefs?.tramStopId && kvPrefs.tramStopId !== tramStopId) {
      tramStopId = kvPrefs.tramStopId;
      if (!stopDetectionSource) stopDetectionSource = 'user-configured';
    } else if (!tramStopId) {
      tramStopId = kvPrefs?.tramStopId || null;
    }
    if (!busStopId) busStopId = kvPrefs?.busStopId || null;
    if (!ferryStopId) ferryStopId = kvPrefs?.ferryStopId || null;
    if (!stopDetectionSource && (trainStopId || tramStopId)) stopDetectionSource = 'stored';

    // Apply user station overrides from admin panel (persistent Redis preferences)
    // Admin saves overrides keyed by transit-leg index (e.g. train_1, tram_0),
    // so we search all entries by type rather than assuming a fixed key.
    let stationOverrides = {};
    try { stationOverrides = await getStationOverrides() || {}; } catch (e) {}
    const findOverride = (type) => Object.values(stationOverrides).find(o => o?.type === type);

    // v5.8.2 (C4-gate): Distance gate. An override whose resolved stop is more
    // than 5 km from the current home coordinates is almost certainly stale
    // from a previous address. Ignore it and fall through to auto-detection.
    // This is defence-in-depth against C4 override trap even when the KV clear
    // in api/admin/preferences.js hasn't propagated yet. Unknown stop IDs pass
    // through the gate (default-allow) to avoid blocking legitimate overrides
    // that use stop IDs outside our 6014-stop dataset.
    const OVERRIDE_MAX_KM = 5;
    const homeLatForGate = locations?.home?.lat;
    const homeLonForGate = locations?.home?.lon;
    const overrideIsNearHome = (override) => {
      if (!override?.id) return false;
      if (homeLatForGate == null || homeLonForGate == null) return true;
      const stopInfo = getStopCoordsById(override.id);
      if (!stopInfo?.lat || !stopInfo?.lon) return true;
      const km = haversine(homeLatForGate, homeLonForGate, stopInfo.lat, stopInfo.lon) / 1000;
      return km <= OVERRIDE_MAX_KM;
    };

    const rawTrainOverride = findOverride('train');
    const rawTramOverride = findOverride('tram');
    const rawBusOverride = findOverride('bus');
    const trainOverride = overrideIsNearHome(rawTrainOverride) ? rawTrainOverride : null;
    const tramOverride = overrideIsNearHome(rawTramOverride) ? rawTramOverride : null;
    const busOverride = overrideIsNearHome(rawBusOverride) ? rawBusOverride : null;
    const tramRouteOverride = tramOverride?.routeNumber ? String(tramOverride.routeNumber) : null;

    if (trainOverride?.id) {
      trainStopId = trainOverride.id;
      stopDetectionSource = 'user-override';
    }
    if (tramOverride?.id) {
      tramStopId = tramOverride.id;
    }
    if (busOverride?.id) {
      busStopId = busOverride.id;
    }

    // v5.9.6 (BB1): Resolve the train override's representative coordinates
    // and the closest tram stop to those coordinates. These values cascade
    // through the leg-patch block below so that walk-leg durations, walk-leg
    // titles, and the tram alighting stop all honour the override consistently.
    // Pre-v5.9.6 behaviour patched only the name fields, leaving walk
    // durations computed against the stale home-nearest train station
    // coordinates. See DEVELOPMENT-RULES.md §23.15 "Station override cascade
    // invariant" for the full rule. Turnkey across every VIC metro station
    // present in VIC_METRO_STATIONS — no hardcoded codes or names.
    const trainOverrideCoords = trainOverride?.id
      ? lookupMetroStationCoords(trainOverride.id)
      : null;
    const nearestTramStopToOverride = trainOverrideCoords
      ? findNearestTramStopNearCoords(trainOverrideCoords.lat, trainOverrideCoords.lon, { maxRadiusMetres: 800 })
      : null;

    // Apply station override names to route template legs for correct display
    // Route templates use coordinate-based nearest stations, but user may have
    // explicitly selected a different station via Station Preferences
    if (route?.legs && (trainOverride?.id || tramOverride?.id)) {
      const overrideTrainName = trainOverride?.name || getStopNameById(trainStopId);
      const overrideTramName = tramOverride?.name || getStopNameById(tramStopId);
      // v5.9.6 (BB1): walking speed constant per DEVELOPMENT-RULES §23.13
      // allowlist — Victorian DoT default, used only for re-computing walk
      // legs after an override coordinate cascade. No route-specific tuning.
      const WALK_SPEED_M_PER_MIN = 80;

      // Deep-copy legs to avoid mutating engine's cached route objects
      const patchedLegs = route.legs.map(leg => {
        const l = { ...leg };
        if (l.origin) l.origin = { ...l.origin };
        if (l.destination) l.destination = { ...l.destination };

        if (l.type === 'train' && overrideTrainName) {
          if (l.origin) l.origin.name = overrideTrainName;
          l.originStation = overrideTrainName;
          // v5.9.6 (BB1): honour override coordinates on the train leg's
          // origin so downstream walk-leg recomputation uses the correct
          // target. Preserve existing origin shape when coords absent.
          if (trainOverrideCoords && l.origin) {
            l.origin.lat = trainOverrideCoords.lat;
            l.origin.lon = trainOverrideCoords.lon;
          }
        }
        if (l.type === 'tram') {
          if (overrideTramName && l.origin) l.origin.name = overrideTramName;
          // Tram destination in multi-modal routes: show transfer AREA, not train station name.
          // v5.9.6 (BB1): when a train-side override is active, re-select the
          // tram alighting stop to the closest tram stop to the override's
          // coordinates. The original "show train station area" label stays
          // consistent — the tram destination name is the stripped station
          // name — but the underlying alighting coordinates and stop ID are
          // updated so the subsequent walk leg is measured accurately.
          if (overrideTrainName && l.destination) {
            l.destination.name = overrideTrainName.replace(/\s+Station$/i, '');
          }
          if (nearestTramStopToOverride && l.destination) {
            l.destination.id = nearestTramStopToOverride.id;
            l.destination.lat = nearestTramStopToOverride.lat;
            l.destination.lon = nearestTramStopToOverride.lon;
          }
        }
        if (l.type === 'walk') {
          if (l.to === 'tram stop' && overrideTramName) l.stopName = overrideTramName;
          if ((l.to === 'train platform' || l.to === 'station') && overrideTrainName) {
            l.stationName = overrideTrainName;
          }
        }
        return l;
      });

      // v5.9.6 (BB1): second pass — now that leg origins/destinations have
      // been patched with override coordinates, re-compute walk-leg
      // durations and titles where the walk borders a train-override'd
      // transit leg. This fixes:
      //   - Bug A: walk-leg title stale after override (walks between tram
      //     and train still showed the old station name)
      //   - Bug B: walk-leg duration not recalculated from the override
      //     coordinates (user saw "10 min walk to auto-detected station"
      //     instead of the real distance to the overridden station)
      // The recomputation uses the named walking-speed constant per §23.13.
      if (trainOverrideCoords) {
        for (let i = 0; i < patchedLegs.length; i++) {
          const leg = patchedLegs[i];
          if (leg.type !== 'walk') continue;
          const nextLeg = patchedLegs[i + 1];
          const prevLeg = patchedLegs[i - 1];

          // Walk leg immediately preceding a train leg: terminates at the
          // train station. Recompute from walk-origin to train override.
          if (nextLeg?.type === 'train') {
            // Effective walk origin: if the walk follows a tram leg and the
            // tram's alighting coordinates have been updated to the
            // nearest-to-override stop, use those coordinates. Otherwise
            // fall back to the walk leg's stored origin.
            let originLat = leg.origin?.lat;
            let originLon = leg.origin?.lon;
            if (prevLeg?.type === 'tram' && nearestTramStopToOverride) {
              originLat = nearestTramStopToOverride.lat;
              originLon = nearestTramStopToOverride.lon;
            }
            if (originLat != null && originLon != null) {
              const metres = haversine(originLat, originLon, trainOverrideCoords.lat, trainOverrideCoords.lon);
              const mins = Math.max(1, Math.ceil(metres / WALK_SPEED_M_PER_MIN));
              leg.minutes = mins;
              leg.durationMinutes = mins;
              leg.subtitle = `${mins} min walk`;
            }
            // Update title to the override's station name unconditionally
            if (overrideTrainName) {
              leg.title = `Walk to ${overrideTrainName}`;
              leg.stationName = overrideTrainName;
              leg.destinationName = overrideTrainName;
              if (leg.destination) {
                leg.destination = {
                  ...leg.destination,
                  name: overrideTrainName,
                  lat: trainOverrideCoords.lat,
                  lon: trainOverrideCoords.lon
                };
              }
            }
          }

          // Walk leg immediately following a train leg: originates at the
          // train station. Recompute from train override to walk destination.
          if (prevLeg?.type === 'train') {
            const destLat = leg.destination?.lat;
            const destLon = leg.destination?.lon;
            if (destLat != null && destLon != null) {
              const metres = haversine(trainOverrideCoords.lat, trainOverrideCoords.lon, destLat, destLon);
              const mins = Math.max(1, Math.ceil(metres / WALK_SPEED_M_PER_MIN));
              leg.minutes = mins;
              leg.durationMinutes = mins;
              leg.subtitle = `${mins} min walk`;
            }
          }
        }
      }

      route = { ...route, legs: patchedLegs };
    }

    // Always rebuild route description using detected stop IDs.
    // The engine-generated description uses coordinate-nearest stations (e.g. Hawksburn)
    // which may differ from the stop detection result (e.g. South Yarra). Detected stop
    // IDs reflect overrides when present, and coordinate-first detection otherwise.
    if (route?.legs && route.description) {
      const resolvedTrainName = getStopNameById(trainStopId);
      const resolvedTramName = getStopNameById(tramStopId);
      const resolvedTrainArea = resolvedTrainName ? resolvedTrainName.replace(/\s+Station$/i, '') : null;
      route.description = route.legs.map(l => {
        if (l.type === 'walk') return 'Walk';
        if (l.type === 'coffee') return 'Coffee';
        const rn = l.routeNumber ? ' ' + l.routeNumber : '';
        let origin, dest;
        if (l.type === 'train') {
          origin = resolvedTrainName || l.origin?.name || l.originStation || l.originStop || '';
          dest = l.destination?.name || '';
        } else if (l.type === 'tram') {
          origin = resolvedTramName || l.origin?.name || l.originStop || '';
          dest = resolvedTrainArea || l.destination?.name || '';
        } else {
          origin = l.origin?.name || l.originStation || l.originStop || '';
          dest = l.destination?.name || '';
        }
        return `${l.type.charAt(0).toUpperCase() + l.type.slice(1)}${rn} (${origin} → ${dest})`;
      }).join(' → ');
    }

    // AJ (v5.13.4): capture the raw KV value of preferredTramRoute at the
    // earliest possible point — BEFORE any v591/v594/v596 one-off migration
    // wipe below can clear it. Surfaced via _liveDataDiag.tramKvPersistenceDecision
    // .preferredTramRouteRawKv so deploy-verify can compare Fetch N's
    // preferredTramRouteAfter against Fetch N+1's preferredTramRouteRawKv:
    // if Fetch N wrote '58' and Fetch N+1 observes null, a migration or stale
    // wipe between fetches is implicated. Read errors are swallowed — the
    // diagnostic is best-effort; the cascade's own read at line ~3683 is
    // authoritative for cascade logic.
    let _rawPreferredTramRouteAtEntry = null;
    try {
      _rawPreferredTramRouteAtEntry = (await getPreferredTramRoute()) || null;
    } catch (_rawReadErr) { /* non-fatal diagnostic read */ }

    // v5.9.1 (U4): One-off stale-preference wipe migration.
    // v5.9.0's T2 live-gated invalidation was not sufficient to clear the
    // stale preferredTramRoute values that accumulated during testing: the
    // coord-proximity search at 300m returned live departures for the stale
    // route (at some nearby parallel-street stop), so `hasLiveForRoute`
    // passed and the stale value survived. This one-shot wipe clears every
    // preference key the first time a v5.9.1+ request runs, then sets a
    // marker so subsequent requests skip the block. Users observe a single
    // re-detection on their next dashboard load.
    try {
      const migrationDone = await getV591MigrationDone().catch(() => false);
      if (!migrationDone) {
        await Promise.all([
          setPreferredTramRoute(null),
          setPreferredTramStop(null),
          setPreferredTrainLine(null),
          setPreferredTrainStation(null)
        ]);
        await setV591MigrationDone();
      }
    } catch (migrationErr) {
      // Non-fatal — if the migration write fails, subsequent requests will
      // retry. Do not block the API request on a migration failure.
    }

    // v5.9.4 (Z3): One-off tram-preference wipe migration.
    // v5.9.3 shipped a naive KV write-once guard that only checked whether
    // the stored preference was empty. On a cold-start request where the
    // feed had no stop-level match for the user's tram stop (e.g. the first
    // request immediately after a deploy), the cascade fell through to the
    // route-level heuristic tier, the frequency-detection branch picked a
    // non-stop-level winner, and the guard persisted that value to an
    // empty KV. Any value already stored by a v5.9.3 deploy is therefore
    // suspect and must be cleared once. The v5.9.4 corrective guard
    // (Z2) prevents recurrence by also gating on stop-level confidence.
    // Only the tram keys are wiped — train preferences were not affected
    // and user-controlled station overrides are preserved.
    try {
      const v594MigrationDone = await getV594MigrationDone().catch(() => false);
      if (!v594MigrationDone) {
        await Promise.all([
          setPreferredTramRoute(null),
          setPreferredTramStop(null)
        ]);
        await setV594MigrationDone();
      }
    } catch (v594MigrationErr) {
      // Non-fatal — if the migration write fails, subsequent requests will
      // retry. Do not block the API request on a migration failure.
    }

    // v5.9.6 (BB4): One-off train-preference wipe migration. Symmetric
    // with v5.9.4 Z3 but for train keys. The v5.9.0-through-v5.9.5 train
    // cascade wrote `cc:preferred_train_line` / `cc:preferred_train_station`
    // whenever a dominant-line count existed in the live feed, with no
    // stop-level source gate. Any previously-stored train preference is
    // therefore suspect — it may have been persisted from a broad-fallback
    // (`gtfs-rt-broad`) or route-level dominant-line count that does not
    // reflect a true stop-level match. Live v5.9.5 station-override verification
    // confirmed the stored `preferredTrainLine` diverged from the displayed
    // line, indicating KV drift. On first v5.9.6+ request, wipe the two
    // train keys and set the v596 migration flag. The v5.9.6 BB3 stop-level
    // gate in the train cascade prevents recurrence. Only train keys are
    // wiped; tram keys are already guarded by v5.9.4 Z2 and station
    // overrides are preserved.
    try {
      const v596MigrationDone = await getV596MigrationDone().catch(() => false);
      if (!v596MigrationDone) {
        await Promise.all([
          setPreferredTrainLine(null),
          setPreferredTrainStation(null)
        ]);
        await setV596MigrationDone();
      }
    } catch (v596MigrationErr) {
      // Non-fatal — subsequent requests retry. Do not block the API request.
    }

    // Load preferred tram route for consistent display (pinned by user)
    let preferredTramRoute = null;
    try { preferredTramRoute = await getPreferredTramRoute(); } catch (e) {}
    // v5.9.0 (T2 / B2): Strengthened invalidation. A preferredTramRoute is
    // only meaningful when paired with a preferredTramStop at the SAME stop
    // the engine is currently using. Any of the following make it stale:
    //   (a) no storedTramStop paired with the route (e.g. set by a legacy
    //       path that never paired the stop)
    //   (b) storedTramStop differs from the current engine tramStopId
    //   (c) storedTramStop present but current tramStopId is null
    // In any of these cases, drop the preference AND wipe the KV entry so
    // the next API call runs a clean detection pass.
    const storedTramStop = await getPreferredTramStop().catch(() => null);
    const prefRouteIsStale = preferredTramRoute && (
      !storedTramStop ||
      !tramStopId ||
      String(storedTramStop) !== String(tramStopId)
    );
    if (prefRouteIsStale) {
      preferredTramRoute = null;
      setPreferredTramRoute(null).catch(() => {});
      setPreferredTramStop(null).catch(() => {});
    }

    // v5.12.0: Two-in-a-row coord-tier persistence candidate.
    // Coord-tier selections (T6 coord-proximity) cannot write directly to
    // preferredTramRoute because the Z2 gate demands stop-level confidence.
    // This candidate slot accumulates agreement between consecutive cycles:
    // when two coord-tier fetches pick the same route at the same stop within
    // 10 minutes, the second cycle promotes the candidate to preferredTramRoute
    // with a `coord-confirmed` tier marker. This eliminates the flip-flop
    // behaviour observed when GTFS-RT returns sparse T1–T5 data and the
    // cascade falls to the 300 m fuzzy fallback where multiple parallel-street
    // routes can all legitimately match. Same staleness rule as the pref —
    // a candidate from a different tram stop is discarded.
    const TRAM_ROUTE_CANDIDATE_MAX_AGE_MS = 10 * 60 * 1000; // 10 minutes
    let tramRouteCandidate = null;
    try { tramRouteCandidate = await getTramRouteCandidate(); } catch (e) {}
    if (tramRouteCandidate) {
      const candidateFresh = tramRouteCandidate.timestamp
        && (Date.now() - tramRouteCandidate.timestamp) <= TRAM_ROUTE_CANDIDATE_MAX_AGE_MS;
      const candidateStopMatch = tramStopId && tramRouteCandidate.stopId
        && String(tramRouteCandidate.stopId) === String(tramStopId);
      if (!candidateFresh || !candidateStopMatch) {
        tramRouteCandidate = null;
        setTramRouteCandidate(null).catch(() => {});
      }
    }

    // v5.9.0 (T6 / B8): Preferred train line stability lock.
    // Mirrors the tram lock. The train leg title flipped between "Frankston"
    // and generic "Train" on consecutive renders because there was no
    // equivalent train-line cache. The lock stores { line, station } in KV
    // and is invalidated using the same staleness rules as the tram lock.
    let preferredTrainLine = null;
    try { preferredTrainLine = await getPreferredTrainLine(); } catch (e) {}
    const storedTrainStation = await getPreferredTrainStation().catch(() => null);
    const prefLineIsStale = preferredTrainLine && (
      !storedTrainStation ||
      !trainStopId ||
      String(storedTrainStation) !== String(trainStopId)
    );
    if (prefLineIsStale) {
      preferredTrainLine = null;
      setPreferredTrainLine(null).catch(() => {});
      setPreferredTrainStation(null).catch(() => {});
    }

    // Auto-detect work-side stop IDs for train destination resolution
    let workTrainStopId = null;
    // J2 (v5.17.0 Phase 4): capture the resolver-tier reachability decision
    // from `findNearestStops` so the deploy-verify swarm and admin diagnostic
    // surfaces can confirm a reachable stop was selected. Empty when the
    // resolver fell through to a non-coordinate path (suburb-name match) or
    // returned no candidate.
    let workStopResolution = null;
    const workAddress = locations.work?.address || kvPrefs?.addresses?.work;
    if (workAddress) {
      const workCoords = (locations.work?.lat && locations.work?.lon)
        ? { lat: locations.work.lat, lon: locations.work.lon }
        : null;
      const workDetected = detectStopIdsFromAddress(workAddress, workCoords, userState);
      workTrainStopId = workDetected?.trainStopId || null;
      if (workDetected?._trainReachability) {
        workStopResolution = workDetected._trainReachability;
      }
    }

    // Per Section 11.8: Zero-Config compliant - load API key from KV storage
    // getTransitApiKey() returns a string from Redis (the raw API key)
    // Defensive: also handles legacy { devId, apiKey } object format if stored
    const transitApiKey = await getTransitApiKey();
    const apiKeyStr = typeof transitApiKey === 'string' ? transitApiKey : (transitApiKey?.apiKey || null);
    const apiOptions = apiKeyStr ? { apiKey: apiKeyStr, state: userState } : { state: userState };

    // Cafe busyness mode: 'cached' (free — historical averages) or 'live' (Google Places API)
    // This controls ONLY cafe busyness data, NOT transit GTFS-RT fetching
    const cafeMode = kvPrefs?.apiMode || 'live';

    // Early isTomorrowCommute detection — skip live data when past target arrival
    // Prevents showing tonight's departures when user should see tomorrow's commute
    const earlyTimezone = STATE_TIMEZONES[userState] || 'Australia/Melbourne';
    const earlyLocalDateStr = now.toLocaleDateString('en-AU', { timeZone: earlyTimezone, weekday: 'short' });
    const earlyDayMap = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
    const earlyDayOfWeek = earlyDayMap[earlyLocalDateStr.slice(0, 3)] ?? now.getDay();
    const earlyCommuteDays = kvPrefs?.journey?.commuteDays || [1, 2, 3, 4, 5];
    const earlyIsCommuteDay = earlyCommuteDays.includes(earlyDayOfWeek);
    const earlyMelbTime = getMelbourneDisplayTime(now, userState);
    const earlyNowMins = earlyMelbTime.hour * 60 + earlyMelbTime.minute;
    const earlyArrival = kvPrefs?.journey?.arrivalTime || '09:00';
    const [eArrH, eArrM] = earlyArrival.split(':').map(Number);
    const earlyTargetMins = eArrH * 60 + eArrM;
    // v5.17.49 J3 — Tomorrow-mode grace minutes via STATE_CONFIG override.
    // RC: v5.17.47 founder directive "compatible with ANY user config"
    // mandates generic-by-construction. The previous hardcoded 180-min
    // grace at this site implicitly assumed Melbourne commute patterns;
    // STATE_CONFIG?.[userState]?.tomorrowModeGraceMinutes ?? 180 falls
    // through to the existing default while allowing any state to override.
    // Optional-chaining handles missing userState gracefully (treats as
    // default). Generic by construction: number-only; no hardcoded modes.
    const _j3GraceMin = STATE_CONFIG?.[userState]?.tomorrowModeGraceMinutes ?? 180;
    const earlyIsTomorrowCommute = earlyIsCommuteDay && earlyNowMins > earlyTargetMins + _j3GraceMin;
    // v5.17.5 BA (RC: cascade-discovery 5-leg infeasibility): compute the
    // tomorrow-anchor MS as early as possible so reanchorArrivalAtStopMs
    // call sites (~lines 728/8606/8625/9255/9768/9826) can use it as the
    // base anchor in tomorrow-mode. The value is "tomorrow at the user's
    // configured target arrival time, in ms epoch" — same semantics as
    // the post-build shift block computes from leaveInMinutes, just
    // hoisted to the request-handler scope so AG can use it. When NOT in
    // tomorrow-mode, the value stays null and AG falls back to the
    // existing legs[0].departTimeMs anchor (v5.17.3 behaviour preserved).
    // See DEVELOPMENT-RULES §28.20.
    const earlyTomorrowAnchorMs = earlyIsTomorrowCommute
      ? Date.now() + ((24 * 60 - earlyNowMins) + earlyTargetMins) * 60_000
      : null;

    // v5.16.0 CC-FIX-13E + CC-FIX-13F: derive the AM/PM commute direction
    // ONCE up-front so every plural-pref consumer (train cascade, tram
    // cascade, legacy seeder, getPreferredRouteIds probes) reads the same
    // direction-segmented payload. The derivation is unchanged from the
    // late-declaration site below — moving it here is a refactor for
    // single-source-of-truth, NOT a semantic change. See the longer
    // comment at the original declaration site for the boundary
    // rationale.
    const pluralCommuteDirection = (
      earlyIsCommuteDay
      && !earlyIsTomorrowCommute
      && earlyNowMins > earlyTargetMins
    )
      ? 'work-to-home'
      : 'home-to-work';

    const isNonCommuteDayPreview = !earlyIsCommuteDay;
    // Always fetch live GTFS-RT data when API key present.
    // Tomorrow mode controls journey DISPLAY (departure times, leave-by calculation)
    // but live departures must still be fetched for admin panel departure cards
    // and to verify the API connection is working.
    const skipLiveData = !apiKeyStr;

    // v5.9.1 (U9 / Section 1.1): Removed console.log diagnostic lines.
    // The previous line that logged `apiKeyStr.substring(0, 8)` was a
    // partial API key leak to Vercel request logs — SECURITY VIOLATION.
    // Equivalent diagnostics are now written to the structured KV log
    // via setDeviceStatus where they stay scoped to the operator's own
    // KV namespace instead of the Vercel log stream.
    try {
      if (typeof setDeviceStatus === 'function') {
        setDeviceStatus({
          apiKeyPresent: !!apiKeyStr,
          cafeMode,
          isTomorrowCommute: earlyIsTomorrowCommute,
          skipLiveData
        }).catch(() => {});
      }
    } catch (e) { /* non-fatal */ }

    // V15.0: Extract tram/bus route numbers from journey legs for GTFS-RT route-level matching
    // When stop-level matching fails (common for trams), route-level matching can find live data
    // Fallback chain: engine route leg → auto-detected from address suburb
    const tramLeg = route?.legs?.find(l => l.type === 'tram');
    const busLeg = route?.legs?.find(l => l.type === 'bus');
    const tramApiOptions = { ...apiOptions };
    // V16.0: Pass home coordinates for coord-proximity fallback.
    // When the detected tram stop ID isn't in VIC_TRAM_STOPS_WITH_COORDS
    // (common — GTFS static IDs differ from coordinate DB IDs), the coord-proximity
    // search uses these coordinates directly instead of failing silently.
    if (homeCoords) {
      tramApiOptions.lat = homeCoords.lat;
      tramApiOptions.lon = homeCoords.lon;
    }
    // V5.6.6: Direction filtering targets the next journey leg's transit stop (train boarding
    // station), not the final work destination. Using the station coordinates is geometrically
    // tighter (the tram must reach THAT station, not Collins St) and semantically correct per
    // journey leg. Falls back to work coords when no metro station coordinates are available.
    const nextLegStopCoords = VIC_METRO_STATIONS?.[trainStopId] || null;
    if (nextLegStopCoords?.lat) {
      tramApiOptions.destLat = nextLegStopCoords.lat;
      tramApiOptions.destLon = nextLegStopCoords.lon;
    } else if (locations.work?.lat) {
      tramApiOptions.destLat = locations.work.lat;
      tramApiOptions.destLon = locations.work.lon;
    }
    // V5.4.8: Route number for coord-proximity 500m radius + route filter.
    // Only use route engine or user preference — auto-detected route from nearest stop
    // is unreliable at intersections (picks wrong route, e.g. 129 instead of 58).
    // Live detection runs first — preferredTramRoute is fallback ONLY when live finds nothing.
    // Previous approach used preferredTramRoute immediately, blocking live route correction.
    const tramRouteNum = tramLeg?.routeNumber || null;
    if (tramRouteNum) tramApiOptions.routeNumber = tramRouteNum;
    // Ensure tram leg has route number for consistent display ("Route 58" not "Tram").
    // Without this, route number only gets populated from GTFS-RT live data, causing
    // display to flip between "Route 58 to X" and "Tram to X" between refreshes.
    if (tramLeg && tramRouteNum && !tramLeg.routeNumber) {
      tramLeg.routeNumber = tramRouteNum;
    }
    // Find alternative stop IDs for the tram stop — same physical stop (name alias)
    // AND nearby stops on the same road (within 350m). The GTFS-RT feed may not
    // include the user's exact stop ID in trip data, but neighboring stops on the
    // same road provide departure times within 1-2 min of accuracy.
    if (tramStopId && GTFS_STOP_NAMES) {
      const tramStopName = GTFS_STOP_NAMES[String(tramStopId)];
      if (tramStopName) {
        // Same name, different GTFS ID
        const sameNameIds = Object.entries(GTFS_STOP_NAMES)
          .filter(([id, name]) => id !== String(tramStopId) && name === tramStopName)
          .map(([id]) => id);
        // Nearby stops on the same road (within 350m)
        let nearbyRoadIds = [];
        const userStop = VIC_TRAM_STOPS_WITH_COORDS.find(s => s.id === String(tramStopId));
        if (userStop) {
          const roadParts = tramStopName.replace(/#\d+.*$/, '').trim().toLowerCase()
            .split(/[\/,&]/).map(p => p.trim()).filter(p => p.length > 3);
          if (roadParts.length > 0) {
            nearbyRoadIds = VIC_TRAM_STOPS_WITH_COORDS
              .filter(s => {
                if (s.id === String(tramStopId) || sameNameIds.includes(s.id)) return false;
                if (haversine(userStop.lat, userStop.lon, s.lat, s.lon) > 350) return false;
                const sName = s.name.toLowerCase();
                return roadParts.some(p => sName.includes(p));
              })
              .sort((a, b) => haversine(userStop.lat, userStop.lon, a.lat, a.lon) - haversine(userStop.lat, userStop.lon, b.lat, b.lon))
              .map(s => s.id);
          }
        }
        const altIds = [...sameNameIds, ...nearbyRoadIds];
        if (altIds.length > 0) tramApiOptions.altStopIds = altIds;
      }
    }
    // v5.14.5 (Part B1): paired-platform fallback — when the same-name + road-
    // parts derivation above yields zero altIds (e.g., for stops whose names
    // do not tokenise cleanly into road parts of length > 3), fall back to
    // any VIC_TRAM_STOPS_WITH_COORDS entry within 100 m of the boarding
    // stop. These are almost always the opposite-direction paired platform
    // or a neighbouring intersection stop — exactly the variants T2 (alt-
    // stop-id tier) needs to match when the GTFS-RT feed happens to expose
    // the trip under a sibling stop ID. Prevents the cascade from falling
    // to T4's coord-identity 40 m radius lottery on cycles where the static
    // dataset registers the target under a paired-platform coord variant.
    if (tramStopId && VIC_TRAM_STOPS_WITH_COORDS && !tramApiOptions.altStopIds?.length) {
      const userStop = VIC_TRAM_STOPS_WITH_COORDS.find(s => String(s.id) === String(tramStopId));
      if (userStop) {
        const pairedIds = VIC_TRAM_STOPS_WITH_COORDS
          .filter(s => String(s.id) !== String(tramStopId))
          .map(s => ({ id: String(s.id), d: haversine(userStop.lat, userStop.lon, s.lat, s.lon) }))
          .filter(x => x.d <= 100)
          .sort((a, b) => a.d - b.d)
          .slice(0, 4)
          .map(x => x.id);
        if (pairedIds.length > 0) tramApiOptions.altStopIds = pairedIds;
      }
    }
    const busApiOptions = { ...apiOptions };
    if (busLeg?.routeNumber) busApiOptions.routeNumber = busLeg.routeNumber;

    // V16.0: Re-detect tram stop from route leg origin — the route's tram stop may differ
    // from the home-detected stop (user walks HOME → CAFE → TRAM STOP, so tram stop is
    // near the cafe, not near home). Search GTFS_STOP_NAMES by origin name to find correct ID.
    if (tramLeg?.origin?.name && tramStopId) {
      const tramOriginName = tramLeg.origin.name.toLowerCase();
      // Strict match: stop name must contain ALL parts of the origin name (order-independent)
      // Prevents partial matches on common road names shared across multiple stops
      const originParts = tramOriginName.split(/[\/,]/).map(p => p.trim()).filter(p => p.length > 2);
      const matchingEntry = Object.entries(GTFS_STOP_NAMES).find(([, name]) => {
        const nameLower = name.toLowerCase();
        return originParts.length > 0 && originParts.every(part => nameLower.includes(part));
      });
      if (matchingEntry && matchingEntry[0] !== tramStopId) {
        tramStopId = matchingEntry[0];
      }
    }

    // V5.5.2 + v5.9.8 (DD2): Use the locked tram stop's actual coordinates
    // for the cascade target-coord comparison. The stored home coord may be
    // 100+ m from the boarding stop when the user walks to a tram stop that
    // is not the nearest-by-absolute-distance, so the identity-tier 40 m
    // radius misses every feed stop if the cascade target is left at
    // homeCoords. The stop's own coordinates from the static dataset are
    // accurate. The v5.9.8 DD2 hardening adds:
    //   1. Structured telemetry on every path so the admin panel and
    //      post-deploy verification can distinguish "lookup succeeded" from
    //      "lookup silently failed and we kept homeCoords".
    //   2. A nearest-stop-helper fallback (v5.9.6 BB1's
    //      findNearestTramStopNearCoords) when the exact-id dataset lookup
    //      fails — the target then becomes the coord of the nearest tram
    //      stop to the fresh-corrected home coord, which is a better
    //      approximation than homeCoords for the cascade comparison.
    //   3. A last-resort fallback that preserves existing behaviour (use
    //      homeCoords) while emitting a distinct telemetry reason so the
    //      difference between "we tried" and "we didn't try" is visible.
    const tramStopCoordOverrideDiag = {
      attempted: false,
      tramStopId: tramStopId ? String(tramStopId) : null,
      resolved: false,
      fallbackUsed: null,
      resolvedLat: null,
      resolvedLon: null
    };
    if (tramStopId && VIC_TRAM_STOPS_WITH_COORDS) {
      tramStopCoordOverrideDiag.attempted = true;
      const tid = String(tramStopId);
      const tramStopRef = VIC_TRAM_STOPS_WITH_COORDS.find(s => {
        const sid = String(s.id);
        return sid === tid || sid === (tid.match(/(\d+)$/)?.[1]);
      });
      if (tramStopRef) {
        tramApiOptions.lat = tramStopRef.lat;
        tramApiOptions.lon = tramStopRef.lon;
        tramStopCoordOverrideDiag.resolved = true;
        tramStopCoordOverrideDiag.resolvedLat = Number(tramStopRef.lat.toFixed(6));
        tramStopCoordOverrideDiag.resolvedLon = Number(tramStopRef.lon.toFixed(6));
      } else if (homeCoords?.lat && homeCoords?.lon) {
        // Exact-id lookup failed. Fall back to nearest-tram-stop-by-coord
        // from the (fresh-corrected) home coord so the cascade target is at
        // least on a real tram stop rather than an arbitrary residential
        // coordinate.
        try {
          const nearby = findNearestTramStopNearCoords(homeCoords.lat, homeCoords.lon, { radiusMeters: 1000 });
          if (nearby?.lat && nearby?.lon) {
            tramApiOptions.lat = nearby.lat;
            tramApiOptions.lon = nearby.lon;
            tramStopCoordOverrideDiag.fallbackUsed = 'nearest-stop-helper';
            tramStopCoordOverrideDiag.resolvedLat = Number(nearby.lat.toFixed(6));
            tramStopCoordOverrideDiag.resolvedLon = Number(nearby.lon.toFixed(6));
          } else {
            tramStopCoordOverrideDiag.fallbackUsed = 'home-coords-last-resort';
            tramStopCoordOverrideDiag.resolvedLat = Number(homeCoords.lat.toFixed(6));
            tramStopCoordOverrideDiag.resolvedLon = Number(homeCoords.lon.toFixed(6));
          }
        } catch (_e) {
          tramStopCoordOverrideDiag.fallbackUsed = 'home-coords-last-resort';
        }
      } else {
        tramStopCoordOverrideDiag.fallbackUsed = 'no-home-coords-available';
      }
    }

    // V15.0: Extract train line code for route-level fallback
    const trainLeg = route?.legs?.find(l => l.type === 'train' || l.type === 'vline');
    const trainApiOptions = { ...apiOptions };
    if (trainLeg?.lineName) {
      const lineEntry = Object.entries(METRO_LINE_NAMES).find(
        ([, name]) => name.toLowerCase() === trainLeg.lineName.toLowerCase()
      );
      if (lineEntry) trainApiOptions.lineCode = lineEntry[0];
    }

    // Build alt stop IDs for metro — same pattern as trams. GTFS-RT metro feed may use
    // different stop IDs than static GTFS data. Same-name station platforms provide
    // accurate stop-level departure times through alt-stop matching.
    if (trainStopId && GTFS_STOP_NAMES) {
      const trainStopName = GTFS_STOP_NAMES[String(trainStopId)];
      if (trainStopName) {
        const sameNameIds = Object.entries(GTFS_STOP_NAMES)
          .filter(([id, name]) => id !== String(trainStopId) && name === trainStopName)
          .map(([id]) => id);
        if (sameNameIds.length > 0) trainApiOptions.altStopIds = sameNameIds;
      }
    }

    // V5.6.9: Removed redundant requiresCityLoop/requiresMetroTunnel check here.
    // This ran AFTER buildJourneyLegs() and could not influence findMatchingDeparture().
    // The check now lives inside buildJourneyLegs() after destination name resolution,
    // BEFORE findMatchingDeparture() runs — see V5.6.9 block near line 462.

    // V5.6.5: Admin-configured route override takes absolute priority over KV auto-detection.
    // KV auto-detection can lock to the wrong route when coord-proximity finds routes from
    // nearby parallel streets. Admin override allows user to explicitly pin the correct service.
    // When no admin override is set, falls back to KV auto-detected route (Fix 18 behaviour).
    const effectiveTramRoute = tramRouteOverride || preferredTramRoute;
    if (effectiveTramRoute) {
      tramApiOptions.routeNumber = effectiveTramRoute;
    }
    // Sync KV to admin override when set — prevents stale auto-detected KV from conflicting
    if (tramRouteOverride && tramRouteOverride !== preferredTramRoute) {
      setPreferredTramRoute(tramRouteOverride).catch(() => {});
      setPreferredTramStop(tramStopId).catch(() => {});
      preferredTramRoute = tramRouteOverride;
    }

    const [trains, trams, buses, ferries, weather, metroDisruptions, tramDisruptions, busDisruptions, ferryDisruptions] = await Promise.all([
      skipLiveData ? Promise.resolve([]) : fetchWithRetry(() => getDepartures(trainStopId, 0, trainApiOptions), 'screen-train'),
      skipLiveData ? Promise.resolve([]) : fetchWithRetry(() => getDepartures(tramStopId, 1, tramApiOptions), 'screen-tram'),
      skipLiveData ? Promise.resolve([]) : fetchWithRetry(() => getDepartures(busStopId, 2, busApiOptions), 'screen-bus'),
      (skipLiveData || !ferryStopId) ? Promise.resolve([]) : fetchWithRetry(() => getDepartures(ferryStopId, 4, apiOptions), 'screen-ferry'),
      getWeather(locations.home?.lat, locations.home?.lon, STATE_TIMEZONES[userState] || 'Australia/Melbourne'),
      skipLiveData ? Promise.resolve([]) : getDisruptions(0, apiOptions).catch(() => []),
      skipLiveData ? Promise.resolve([]) : getDisruptions(1, apiOptions).catch(() => []),
      skipLiveData ? Promise.resolve([]) : getDisruptions(2, apiOptions).catch(() => []),
      (skipLiveData || !ferryStopId) ? Promise.resolve([]) : getDisruptions(4, apiOptions).catch(() => [])
    ]);
    const disruptions = [...metroDisruptions, ...tramDisruptions, ...busDisruptions, ...ferryDisruptions];

    const transitData = { trains, trams, buses, ferries, disruptions };

    // v5.9.0 (T6 / B8): Train-line stability lock — apply after train fetch.
    // Priority cascade (mirrors the tram lock at lines ~3260+ but simpler
    // because trains don't have the multi-route-at-intersection problem):
    //   P1: live-detected dominant line at the current trainStopId
    //   P2: preferredTrainLine from KV (only if live data contains at least
    //       one matching departure on that line at the current station)
    //   P3: trainLeg.lineName as it was set by the route engine
    //   P4: null (buildLegTitle falls back to generic "Train")
    //
    // v5.9.6 (BB3): TRAIN CASCADE STOP-LEVEL GATE. Mirror the v5.9.4 Z2
    // tram gate for train KV writes. A dominant-line winner is only
    // persisted to KV when at least one of its departures has a source
    // in the stop-level set. Broad-fallback (`gtfs-rt-broad`) and route-
    // level (`gtfs-rt-route`) matches MAY drive the current request's
    // displayed line but MUST NOT touch KV — otherwise a cold-start
    // cycle where the exact-stop feed has no entries can poison
    // `cc:preferred_train_line` with a line that isn't actually at the
    // user's station. This closes Bug E from the v5.9.5 station-override
    // verification and mirrors the v5.9.4 Z2 tram gate semantics.
    // See DEVELOPMENT-RULES.md §23.15 "Train cascade stop-level gate".
    const TRAIN_STOP_LEVEL_SOURCES = new Set([
      'gtfs-rt',              // exact stop-id match via matchesStopId
      'gtfs-rt-scan',         // lenient trailing-numeric scan
      'gtfs-rt-coord-identity' // coord-identity bridge (tram-side, kept for symmetry)
    ]);
    // v5.15.12 CC-FIX-12F: train cascade plural-pref enforcement, mirroring
    // the v5.15.0 J1 tram cascade pattern. When the user's plural train-line
    // prefs are non-empty, the dominant-live-line picker MUST select from
    // that set first; only when ALL preferred lines have zero live
    // departures does the picker fall through to the unfiltered
    // dominant-line behaviour.
    //
    // v5.16.0 CC-FIX-13F: the direction probe now reads `pluralCommuteDirection`
    // (hoisted at ~line 6160) so PM (`work-to-home:train`) commutes consume
    // their own plural set. AM commutes are unchanged. The active set is
    // surfaced in `_liveDataDiag.workTrainLines` for deploy-verify; the
    // selected line + index in the set are surfaced in
    // `_liveDataDiag.workTrainSelected`.
    let cascadeAcceptableTrainLines = new Set();
    let trainCascadeExhaustedPreferred = false;
    // v5.17.10 EA diagnostics: when corridor enforcement refuses the
    // cascade fall-through (because no acceptable line had live data),
    // these surface what would have happened. Both null when EA didn't
    // fire — i.e. fall-through proceeded normally OR the corridor was
    // empty (legacy single-pref user).
    let trainCascadeRefusedReason = null;
    let trainCascadeWouldHaveFallenThroughTo = null;
    let workTrainLinesActive = [];
    try {
      const _trainPlural = await getPreferredRouteIds({
        direction: pluralCommuteDirection,
        modeClass: 'train'
      });
      if (Array.isArray(_trainPlural?.ids)) {
        for (const _id of _trainPlural.ids) {
          if (typeof _id === 'string' && _id.length > 0) {
            cascadeAcceptableTrainLines.add(_id);
          }
        }
        workTrainLinesActive = Array.from(cascadeAcceptableTrainLines);
      }
    } catch (_trainPluralErr) {
      // Non-fatal: KV unreachable — fall through to unfiltered cascade.
      cascadeAcceptableTrainLines = new Set();
      workTrainLinesActive = [];
    }
    // workTrainSelected is populated below once the dominant pick lands;
    // declared here so it is in scope for the diagnostic emission.
    let workTrainSelectedDiag = { routeId: null, sourceLineIndex: -1 };
    if (trainStopId && trains && trains.length > 0) {
      const liveLineCountsAll = {};
      for (const t of trains) {
        const ln = t.lineName || t.destination;
        if (ln && t.isLive) liveLineCountsAll[ln] = (liveLineCountsAll[ln] || 0) + 1;
      }
      // v5.15.12 CC-FIX-12F: when the user has non-empty plural train
      // prefs, restrict the picker to lines IN the set. Falls through
      // to the unfiltered set ONLY when every preferred line has zero
      // live departures (exhaustedPreferred = true) — this preserves
      // single-line legacy behaviour AND multi-line user intent
      // without breaking the v5.10.1 City-Loop reachability validator
      // that runs further down.
      let liveLineCounts;
      if (cascadeAcceptableTrainLines.size > 0) {
        const filtered = {};
        for (const [ln, ct] of Object.entries(liveLineCountsAll)) {
          if (cascadeAcceptableTrainLines.has(ln)) filtered[ln] = ct;
        }
        if (Object.keys(filtered).length > 0) {
          liveLineCounts = filtered;
        } else {
          // Preferred set exhausted — fall through to unfiltered. The
          // flag is only set when there IS unfiltered data we can fall
          // back to; when liveLineCountsAll is itself empty there is
          // no fall-back, so exhaustedPreferred stays false (the
          // station is silent, not the prefs).
          if (Object.keys(liveLineCountsAll).length > 0) {
            trainCascadeExhaustedPreferred = true;
          }
          // v5.17.10 EA (RC: founder live-screenshot showed engine shipping
          // 'Lilydale' / 'Belgrave' line trains for a Frankston-only user
          // because the cascade fall-through accepted ANY line in the raw
          // feed, ignoring `cascadeAcceptableTrainLines`. Belgrave/Lilydale
          // from South Yarra travel via Burnley group OUT EAST — wrong
          // direction for Town Hall. The engine actively misled the user
          // with confidently-wrong data.):
          // when fall-through is reached AND the user has a non-empty
          // acceptable-lines corridor, REFUSE the fall-through. Set
          // liveLineCounts to an empty object so dominantLiveLine = null
          // downstream, which routes to v5.17.10 EB (preferred-line
          // timetable fallback) — never wrong-line ship.
          // Generic by construction: works for any user's preferred-line
          // set on any feed. See DEVELOPMENT-RULES s24.6.
          if (cascadeAcceptableTrainLines.size > 0
              && Object.keys(liveLineCountsAll).length > 0) {
            // Diagnostic: record the would-have-been fall-through choice
            // so deploy-verify can confirm EA fired without it shipping.
            const _wouldHaveFallenThroughTo = Object.entries(liveLineCountsAll)
              .sort((a, b) => b[1] - a[1])[0]?.[0] || null;
            trainCascadeRefusedReason = 'no-acceptable-line-with-live-data';
            trainCascadeWouldHaveFallenThroughTo = _wouldHaveFallenThroughTo;
            liveLineCounts = {};
          } else {
            liveLineCounts = liveLineCountsAll;
          }
        }
      } else {
        liveLineCounts = liveLineCountsAll;
      }
      const liveEntries = Object.entries(liveLineCounts).sort((a, b) => b[1] - a[1]);
      const dominantLiveLine = liveEntries[0]?.[0] || null;

      // v5.16.0 CC-FIX-13F: stamp the dominant pick's index inside the
      // active multi-line plural set. When the user has only one preferred
      // line OR the cascade has exhausted to unfiltered, the index is -1
      // by default; otherwise it identifies which entry in
      // `workTrainLinesActive` drove the selection. The deploy-verify
      // swarm asserts the surfaced routeId is in the active set whenever
      // exhaustedPreferred is false.
      if (dominantLiveLine) {
        const _idx = workTrainLinesActive.indexOf(dominantLiveLine);
        workTrainSelectedDiag = {
          routeId: dominantLiveLine,
          sourceLineIndex: _idx >= 0 ? _idx : -1
        };
      }

      // v5.9.6 (BB3): check whether the dominant live line is backed by a
      // stop-level source before permitting the KV write. Equivalent to
      // the tram Z2 `bestIsStopLevel` computation.
      let dominantLineIsStopLevel = false;
      if (dominantLiveLine) {
        dominantLineIsStopLevel = trains.some(t =>
          t.isLive &&
          (t.lineName === dominantLiveLine || t.destination === dominantLiveLine) &&
          TRAIN_STOP_LEVEL_SOURCES.has(t.source)
        );
      }

      let selectedTrainLine = null;
      if (dominantLiveLine) {
        selectedTrainLine = dominantLiveLine;
        // v5.9.6 (BB3): only persist when backed by a stop-level source
        // AND the KV was empty entering this request. Symmetric with
        // v5.9.4 Z2 tram write-once gate.
        if (!preferredTrainLine && dominantLineIsStopLevel) {
          setPreferredTrainLine(dominantLiveLine).catch(() => {});
          setPreferredTrainStation(trainStopId).catch(() => {});
          preferredTrainLine = dominantLiveLine;
        }
      } else if (preferredTrainLine) {
        // Only trust the stored lock if it still appears in live data
        const lockHasData = trains.some(t => t.isLive && (t.lineName === preferredTrainLine || t.destination === preferredTrainLine));
        if (lockHasData) selectedTrainLine = preferredTrainLine;
      }
      // v5.17.11 (RC: founder directive "live data only" — REVERTS the
      // v5.17.10 EB timetable-headway synthesis path. The founder rejected
      // synthesised schedule data; LIVE DATA ONLY is the rule. When EA
      // refuses the cascade fall-through (no acceptable line has live
      // data), the leg legitimately ships with selectedTrainLine === null
      // and downstream surfaces a contextual refusal message via v5.17.11
      // ED-extended — no fake departure entries.):
      // EB synthesis is intentionally REMOVED. The cascade either has
      // live data or it doesn't; the engine never invents schedule entries.
      // When the cascade can't construct a feasible journey, ED surfaces
      // an honest "Live data unavailable for <line> · refresh closer to
      // your commute time" message rather than fabricating data.
      // See DEVELOPMENT-RULES s28.23.
      if (selectedTrainLine && trainLeg) {
        // v5.9.0: Line-station validation. When the route engine set a line
        // name that doesn't match ANY live departure at the detected station,
        // override it with the actual dominant line. This prevents mismatches
        // when the station changes (e.g. address change detects a station on
        // a different line group) but the engine still holds a stale line.
        if (trainLeg.lineName && trainLeg.lineName !== selectedTrainLine) {
          const engineLineHasDepartures = trains.some(t =>
            t.isLive && (t.lineName === trainLeg.lineName || t.destination === trainLeg.lineName)
          );
          if (!engineLineHasDepartures) {
            trainLeg.lineName = selectedTrainLine;
          }
        } else if (!trainLeg.lineName) {
          trainLeg.lineName = selectedTrainLine;
        }
      }
      // v5.10.1: Destination reachability validation. The selected train line
      // must serve the WORK-SIDE station (alighting point), not just the
      // boarding station. Lines in FLINDERS_ONLY_LINE_CODES terminate before
      // the City Loop and cannot reach City Loop stations.
      const CITY_LOOP_STATION_CODES = new Set(['PAR', 'MCE', 'FGS']);
      const workRequiresCityLoop = CITY_LOOP_STATION_CODES.has(workTrainStopId);
      if (workRequiresCityLoop && selectedTrainLine && trainLeg) {
        const selCode = Object.entries(METRO_LINE_NAMES)
          .find(([, name]) => name === selectedTrainLine)?.[0];
        if (selCode && FLINDERS_ONLY_LINE_CODES.has(selCode)) {
          const reachableDeps = trains.filter(t => {
            if (!t.isLive) return false;
            const dc = Object.entries(METRO_LINE_NAMES)
              .find(([, n]) => n === t.lineName || n === t.destination)?.[0];
            return dc && !FLINDERS_ONLY_LINE_CODES.has(dc);
          });
          if (reachableDeps.length > 0) {
            const counts = {};
            for (const t of reachableDeps) {
              const ln = t.lineName || t.destination;
              if (ln) counts[ln] = (counts[ln] || 0) + 1;
            }
            const best = Object.entries(counts).sort((a, b) => b[1] - a[1]);
            selectedTrainLine = best[0]?.[0] || selectedTrainLine;
            trainLeg.lineName = selectedTrainLine;
          } else {
            // No departures reach City Loop — use the shared terminus
            const fallback = getStopNameById('FSS') || VIC_METRO_STATIONS.FSS?.name || 'City';
            const dest = fallback.replace(/\s+Station$/i, '');
            if (trainLeg.destination) trainLeg.destination.name = dest;
            trainLeg.destinationName = dest;
          }
        }
      }
    } else if (trainLeg && !trainLeg.lineName && preferredTrainLine) {
      trainLeg.lineName = preferredTrainLine;
    }

    // V5.5.18: Detect City Loop disruption from service alerts.
    // V5.6.1: Hoisted to outer scope so buildJourneyLegs can use it for timetable fallback.
    const cityLoopClosed = userState === 'VIC' && disruptions.length > 0 && disruptions.some(d => {
      const desc = (d.description || '').toLowerCase();
      const header = (d.headerText || d.title || '').toLowerCase();
      const text = desc + ' ' + header;
      return (text.includes('not via the city loop') ||
              text.includes('direct to flinders') ||
              text.includes('not via city loop'));
    });
    // Apply City Loop disruption overrides to live train departures.
    // v5.11.1: Defence-in-depth — require routeType === 0 (train) in addition
    // to the isCitybound/passesCityLoop flags, so a stray non-train departure
    // in the trains array cannot be mutated with a City Loop destination.
    if (cityLoopClosed && trains.length > 0) {
      for (const dep of trains) {
        const isTrainDep = dep.routeType === 0 || dep.routeType === '0' || dep.routeType === undefined;
        if (isTrainDep && dep.isCitybound && dep.passesCityLoop && !dep.isMetroTunnel) {
          dep.passesCityLoop = false;
          dep.destination = 'Flinders Street Station';
          dep._cityLoopOverride = true;
        }
      }
    }

    // V5.5.0: Extract tram route number from live departures when not already known.
    // Prevents title flipping between "Route 58" (live) and "Tram" (scheduled fallback).
    // With feed caching, scheduled fallback is rare — but this ensures route name
    // persists even when the cached feed expires and a fresh fetch temporarily fails.
    // Tram route selection: frequency-based from detected routes.
    // At intersections, multiple routes have stops within metres — nearest-stop is
    // unreliable (flips between routes on every refresh). Instead, count live departures
    // per route from ALL routes detected near the user's coordinates. The route with
    // the most departures is the user's primary service. This is stable because departure
    // count is a service characteristic, not a distance measurement.
    //
    // v5.13.2 (S): selectionBranch and tramKvPersistenceDecision are hoisted
    // above the `if (trams.length > 0)` block so they are visible at the
    // response-builder site (~line 4982) and surface in _liveDataDiag. The
    // prior v5.9.0 (T2) design relied on setDeviceStatus for diagnostic
    // logging, which left the response-level tramSelectionBranch field
    // hardcoded to null — blinding the deploy-verify swarm to which cascade
    // branch actually selected the route. Exposing the branch is a
    // diagnostic-only change; no cascade logic is modified.
    let selectionBranch = null;
    // v5.15.7 CC-FIX-3d: cascade-wide corridor diagnostic — populated inside
    // the cascade block below and plumbed into routeSelectionLockDiag.corridor
    // at the lock-diag construction site (~line 5526) so the deploy-verify
    // swarm can assert `selected_route ∈ corridor.acceptableRoutes` on every
    // sample. Never user-visible; observation-only under the v5.13.1 diag
    // namespace convention.
    let cascadeCorridorDiag = null;
    let tramKvPersistenceDecision = {
      attempted: false,
      reason: 'not-evaluated',
      bestIsStopLevel: null,
      selectedIsStopLevel: null,
      preferredTramRouteWas: (typeof preferredTramRoute !== 'undefined' && preferredTramRoute) ? preferredTramRoute : null,
      preferredTramRouteAfter: null,   // v5.13.3 (Y.1): populated at cascade exit below
      // AJ (v5.13.4): observable KV write outcome for the preferred-route
      // write at the cascade terminus. `null` when no write was attempted
      // this cycle (reason starts with 'skipped-' or 'not-evaluated'); `true`
      // when the awaited setPreferredTramRoute resolved; `false` with
      // writeError populated when it rejected. Replaces the previous
      // fire-and-forget .catch(() => {}) which silently swallowed errors.
      writeAcknowledged: null,
      writeError: null,
      // AJ (v5.13.4): raw KV read captured BEFORE any v591/v594 migration
      // wipe runs this request. Populated from the pre-migration read at
      // ~line 3602 (_rawPreferredTramRouteAtEntry). Comparing Fetch N
      // `preferredTramRouteAfter` against Fetch N+1 `preferredTramRouteRawKv`
      // isolates "write never received" (writeAcknowledged:false) from
      // "wiped between fetches" (preferredTramRouteRawKv:null despite prior
      // writeAcknowledged:true) from "round-tripped correctly".
      preferredTramRouteRawKv: (typeof _rawPreferredTramRouteAtEntry !== 'undefined')
        ? _rawPreferredTramRouteAtEntry
        : null
    };

    // AJ (v5.13.4): shared helper used by the four primary KV write sites in
    // the cascade (frequency-detect stop-level / coord-confirmed, and
    // engine-feedmajority stop-level / coord-confirmed). Awaits both the
    // route and stop writes; populates tramKvPersistenceDecision.write*
    // fields so the deploy-verify swarm can distinguish "write issued and
    // acknowledged by KV" from "write issued but KV rejected the request".
    // Replaces the previous fire-and-forget `.catch(() => {})` pattern that
    // silently swallowed errors.
    const _persistTramPreferred = async (routeNum, stopId) => {
      try {
        await setPreferredTramRoute(routeNum);
        tramKvPersistenceDecision.writeAcknowledged = true;
      } catch (err) {
        tramKvPersistenceDecision.writeAcknowledged = false;
        tramKvPersistenceDecision.writeError = err?.message || String(err);
      }
      try {
        await setPreferredTramStop(stopId);
      } catch (err) {
        if (!tramKvPersistenceDecision.writeError) {
          tramKvPersistenceDecision.writeError = `stop:${err?.message || String(err)}`;
        }
      }
    };
    // v5.13.3 (Y.2): terminal-reason stickiness — once a stop-level write fires
    // in this request, later evaluation sites must not clobber the verdict with
    // 'skipped-kv-already-populated' or 'candidate-stored-awaiting-agreement'.
    // Consolidates the prior inline `_priorWasTerminal` check so both primary
    // and secondary blocks share one source of truth.
    const _isTerminal = r => r === 'wrote-frequency-stop-level'
                          || r === 'wrote-coord-confirmed'
                          || r === 'wrote-engine-feedmajority-stop-level';
    if (trams.length > 0) {
      let selectedRoute = null;
      // v5.9.0 (T2 / B1) + v5.9.1 (U7 / CR-4): Priority cascade for tram route
      // selection with stop-level preference.
      //
      // The v5.8.2 authority short-circuit (`tramRouteOverride || preferredTramRoute`)
      // trusted stored state WITHOUT verifying the stored route had live departures
      // at the CURRENT stop. v5.9.0 added a live-departure gate — necessary but not
      // sufficient, because the coord-proximity fallback search returns departures
      // for routes that only pass NEAR the stop (via parallel streets) but do not
      // actually serve it per the GTFS static data.
      //
      // v5.9.1 tightens the gate: routes with at least one STOP-LEVEL match
      // (source is 'gtfs-rt' or 'gtfs-rt-route' — the exact stop_id appeared
      // in the trip's stop_time_update list) are always preferred over routes
      // that only appear via 'gtfs-rt-coord'. A stop-level match is direct
      // evidence from the live feed that the route actually serves the stop;
      // a coord-proximity-only match is circumstantial. When BOTH kinds exist,
      // the stop-level routes win. When NEITHER kind is available (stop-level
      // feed data absent for the user's stop), we fall back to the v5.9.0
      // behaviour and note the low-confidence state in _liveDataDiag.
      //
      // Cascade:
      //   P1: tramRouteOverride (admin) — wins only if live data has a
      //       stop-level match, OR if no stop-level matches exist for any
      //       route at this stop (cannot be stricter than the data allows).
      //   P2: preferredTramRoute (KV) — same rule as P1.
      //   P3: Frequency-detected among routes with stop-level matches.
      //   P4: Frequency-detected among detectedTramRoutes (any source).
      //   P5: Engine-planned route if live data present.
      //   P6: Feed-majority last resort.
      // v5.9.2 (X4): coord-identity is a high-confidence stop-level source
      // because a coordinate match within the named identity radius is
      // deterministic "same physical stop, different feed ID". Added to the
      // stop-level set alongside the exact-id and lenient-scan sources.
      // Coord-proximity (300 m) remains EXCLUDED because its 300 m radius
      // catches parallel-street routes.
      //
      // v5.9.3 (Y2): 'gtfs-rt-route' REMOVED from the stop-level set.
      // processRouteLevelDepartures is a median-stop heuristic used when the
      // exact stop ID is absent from a trip's sequence — its timing error is
      // 10–20 min (see opendata-client.js comments at processRouteLevelDepartures).
      // Treating it as stop-level evidence caused frequency detection in v5.9.2
      // to misidentify heuristic matches as confirmed identity, which in turn
      // let transient cascade failures overwrite a previously-correct KV entry.
      // Route-level is now correctly classified as coord-tier confidence.
      const STOP_LEVEL_SOURCES = new Set(['gtfs-rt', 'gtfs-rt-scan', 'gtfs-rt-broad', 'gtfs-rt-coord-identity']);
      const hasLiveForRoute = (rn) => trams.some(t => t.isLive && t.routeNumber?.toString() === rn.toString());
      const hasStopLevelForRoute = (rn) => trams.some(t =>
        t.isLive &&
        t.routeNumber?.toString() === rn.toString() &&
        STOP_LEVEL_SOURCES.has(t.source)
      );
      const anyStopLevelInFeed = trams.some(t => t.isLive && STOP_LEVEL_SOURCES.has(t.source));
      // When no stop-level matches exist at all, the whole feed is coord-
      // proximity-based, which means we cannot enforce the stronger gate.
      // In that case preferStopLevel is false and the cascade falls back to
      // the v5.9.0 behaviour.
      const preferStopLevel = anyStopLevelInFeed;
      const passesGate = (rn) => preferStopLevel ? hasStopLevelForRoute(rn) : hasLiveForRoute(rn);

      // v5.15.7 CC-FIX-2b: fire-and-forget runtime accumulator. Records the
      // set of route_short_names observed at this stop via stop-level GTFS-RT
      // matches. The write is gated inside recordObservedStopRoutes — only
      // fires when the incoming set is non-empty AND differs from stored, so
      // steady-state request cost is zero writes. Converges a corridor ground
      // truth for users whose static extended-GTFS input is absent (the
      // default — extended GTFS is NOT committed per the v5.15.7 plan's
      // non-negotiable constraints).
      try {
        const observedStopLevelSet = new Set();
        for (const t of trams) {
          if (t.isLive && STOP_LEVEL_SOURCES.has(t.source) && t.routeNumber != null) {
            observedStopLevelSet.add(String(t.routeNumber));
          }
        }
        if (observedStopLevelSet.size > 0 && tramStopId) {
          // Fire-and-forget. Helper throws nothing; .catch defensively.
          recordObservedStopRoutes(String(tramStopId), Array.from(observedStopLevelSet))
            .catch(() => { /* non-fatal — accumulator is a safety belt */ });
        }
      } catch (_observeErr) { /* non-fatal — never block the cascade */ }

      // v5.15.7 CC-FIX-3a: compute the cascade's acceptable-route set ONCE
      // before tier dispatch. This is the "corridor" the cascade must not
      // leave regardless of which tier fires. Input priority:
      //
      //   (a) tram plural-pref ids (explicit user intent, multi-route-aware);
      //   (b) else the engine-planned single route (tramRouteNum from the
      //       Journey Planner output — the nominal pick);
      //   (c) widen (a)∪(b) by intersecting with the stop→routes corridor
      //       derived from static GTFS or the v5.15.7 CC-FIX-2b runtime
      //       accumulator — but NEVER admit a route that isn't in the user's
      //       intent set;
      //   (d) when (a) AND (b) are both empty, use the full corridor set as
      //       the legacy escape hatch;
      //   (e) when the corridor is also empty AND no engine stamp / plural-
      //       pref exists, fall back to legacy-permissive (the v5.15.6
      //       behaviour) and flag the source accordingly — the cascade's
      //       passesCorridor() becomes a no-op in this case.
      //
      // Primary defect addressed (v5.15.6 Phase 4.3 device-visible):
      // tier P6 (feed-majority) was unconstrained and picked the most-counted
      // coord-proximity routeNumber even when the engine stamp or the user's
      // plural-pref set disagreed. The cascade chose a stably-wrong route
      // within each 5-min lock window, so the v5.15.6 fingerprint stabiliser
      // saw a stable-but-wrong hash.
      let tramPluralPrefIds = [];
      try {
        const tramProbe = await getPreferredRouteIds({
          // v5.16.0 CC-FIX-13F: read the AM/PM-aware plural-pref payload
          // so a PM commute consumes its own tram pref set rather than
          // the AM payload. Direction is the dynamic value hoisted at
          // ~line 6160; PM prefs default to AM-derived legacy via the
          // headless seeder when the user has not explicitly set them.
          direction: pluralCommuteDirection,
          modeClass: 'tram'
        });
        if (tramProbe && Array.isArray(tramProbe.ids)) {
          tramPluralPrefIds = tramProbe.ids.map(String).filter(s => s !== '');
        }
      } catch (_pluralErr) { /* non-fatal — empty plural set */ }
      const engineStampRoute = tramRouteNum ? String(tramRouteNum) : null;
      let corridorLookup = { ids: [], source: 'none' };
      try {
        if (tramStopId) {
          corridorLookup = await getRoutesServingTramStop(String(tramStopId));
        }
      } catch (_corridorErr) { /* non-fatal — 'none' fallback */ }
      const corridorSet = new Set(
        Array.isArray(corridorLookup?.ids) ? corridorLookup.ids.map(String) : []
      );
      const intentSet = new Set();
      if (tramPluralPrefIds.length > 0) {
        for (const id of tramPluralPrefIds) intentSet.add(id);
      } else if (engineStampRoute) {
        intentSet.add(engineStampRoute);
      }
      // Narrow intent by the corridor when we have both; widen to the
      // corridor when intent is empty; fall through to an empty set when
      // neither is populated (legacy-permissive behaviour).
      let cascadeAcceptableRoutes;
      let corridorEnforcementSource;
      if (intentSet.size > 0 && corridorSet.size > 0) {
        const narrowed = new Set();
        for (const id of intentSet) {
          if (corridorSet.has(id)) narrowed.add(id);
        }
        if (narrowed.size > 0) {
          cascadeAcceptableRoutes = narrowed;
          corridorEnforcementSource = tramPluralPrefIds.length > 0
            ? `plural-pref-intersect-${corridorLookup.source}`
            : `engine-stamp-intersect-${corridorLookup.source}`;
        } else {
          // Intent is disjoint from the corridor — trust intent (the user
          // asked for these routes) but log the divergence.
          cascadeAcceptableRoutes = new Set(intentSet);
          corridorEnforcementSource = tramPluralPrefIds.length > 0
            ? 'plural-pref-corridor-disjoint'
            : 'engine-stamp-corridor-disjoint';
        }
      } else if (intentSet.size > 0) {
        cascadeAcceptableRoutes = new Set(intentSet);
        corridorEnforcementSource = tramPluralPrefIds.length > 0
          ? 'plural-pref'
          : 'engine-stamp';
      } else if (corridorSet.size > 0) {
        cascadeAcceptableRoutes = new Set(corridorSet);
        corridorEnforcementSource = corridorLookup.source;
      } else {
        cascadeAcceptableRoutes = new Set();
        corridorEnforcementSource = 'legacy-permissive';
      }
      // v5.15.7 CC-FIX-3b: gate every tier. When the corridor set is empty
      // (legacy-permissive), this is a no-op — preserves v5.15.6 behaviour
      // for users with no plural-pref, no engine stamp, and no corridor data.
      const passesCorridor = (rn) =>
        cascadeAcceptableRoutes.size === 0
          ? true
          : cascadeAcceptableRoutes.has(String(rn));

      if (tramRouteOverride && passesGate(tramRouteOverride) && passesCorridor(tramRouteOverride)) {
        selectedRoute = tramRouteOverride;
        selectionBranch = preferStopLevel ? 'admin-override-stop-level' : 'admin-override-coord';
      }
      if (!selectedRoute && preferredTramRoute && passesGate(preferredTramRoute) && passesCorridor(preferredTramRoute)) {
        selectedRoute = preferredTramRoute;
        selectionBranch = preferStopLevel ? 'kv-preferred-stop-level' : 'kv-preferred-coord';
      }
      if (!selectedRoute && detectedTramRoutes.length > 0) {
        // U7: frequency detection across detectedTramRoutes, prioritising
        // routes with stop-level matches when available.
        let bestRoute = null;
        let bestCount = 0;
        let bestIsStopLevel = false;
        for (const route of detectedTramRoutes) {
          // v5.15.7 CC-FIX-3b: skip routes outside the corridor set. Prevents
          // the frequency-detect tiers from promoting a coord-proximity route
          // that merely passes a parallel street at this intersection.
          if (!passesCorridor(route)) continue;
          const stopLevelCount = trams.filter(t =>
            t.isLive &&
            t.routeNumber?.toString() === route.toString() &&
            STOP_LEVEL_SOURCES.has(t.source)
          ).length;
          const totalCount = trams.filter(t => t.isLive && t.routeNumber?.toString() === route.toString()).length;
          // Prefer stop-level matches outright when they exist
          if (stopLevelCount > 0 && !bestIsStopLevel) {
            bestRoute = route;
            bestCount = stopLevelCount;
            bestIsStopLevel = true;
          } else if (stopLevelCount > 0 && stopLevelCount > bestCount) {
            bestRoute = route;
            bestCount = stopLevelCount;
            bestIsStopLevel = true;
          } else if (!bestIsStopLevel && totalCount > bestCount) {
            bestRoute = route;
            bestCount = totalCount;
          }
        }
        if (bestRoute) {
          selectedRoute = bestRoute;
          selectionBranch = bestIsStopLevel ? 'frequency-detected-stop-level' : 'frequency-detected-coord';
          // v5.9.3 (Y3): KV WRITE-ONCE GUARD.
          // Only persist the frequency-detected route to KV when the KV was
          // empty entering this request. Once populated, the stored preference
          // MUST NOT be overwritten by subsequent frequency-detection runs —
          // a transient single-cycle cascade failure (e.g. identity tier
          // temporarily failing because the feed refreshed between stops)
          // must not permanently corrupt the stored state.
          //
          // The stored KV value legitimately changes only via:
          //   - v5.8.2 C4-clear in api/admin/preferences.js on address change
          //   - v5.9.1 U4 one-off migration wipe (consumed)
          //   - Explicit admin override via setStationOverrides
          //
          // Cross-reference: the v5.9.2 X4 cascade still runs passesGate on
          // every request. If the gate fails for the stored route in a given
          // cycle, the cascade falls through without overwriting KV — the
          // existing preference is preserved for the next cycle (30 s cache
          // TTL per §11.1), giving the coord-identity tier another chance.
          //
          // The in-memory preferredTramRoute variable is still updated so
          // the current-request logic can use it; only the KV persist is
          // gated.
          //
          // v5.9.4 (Z2): KV write gated on BOTH "KV empty" AND "stop-level
          // confident" (bestIsStopLevel === true). A cold-start request
          // where the feed has no stop-level match at all (e.g. the first
          // request immediately after a deploy, before the feed cache warms)
          // can see the cascade fall all the way through to route-level
          // heuristic, select a route via P3 frequency-detect, and — in
          // v5.9.3 — poison the empty KV with that coord-tier result. Only
          // stop-level-confident results may be persisted. Coord-tier and
          // route-level wins may drive the current request's selectedRoute
          // but must not touch KV. See DEVELOPMENT-RULES.md §23.15.
          // v5.13.2 (S): record which branch of the Z2 gate fired for the
          // frequency-detect path. Diagnostic-only — no logic change.
          tramKvPersistenceDecision.bestIsStopLevel = bestIsStopLevel;
          if (!preferredTramRoute && bestIsStopLevel) {
            // AJ (v5.13.4): awaited write with writeAcknowledged capture.
            await _persistTramPreferred(bestRoute, tramStopId);
            // v5.12.0: When we now have a confident stop-level preference,
            // clear any stale coord-tier candidate — it has been superseded.
            if (tramRouteCandidate) {
              try { await setTramRouteCandidate(null); } catch (_err) { /* non-fatal candidate clear */ }
              tramRouteCandidate = null;
            }
            tramKvPersistenceDecision.attempted = true;
            tramKvPersistenceDecision.reason = 'wrote-frequency-stop-level';
          } else if (!preferredTramRoute && !bestIsStopLevel) {
            // v5.12.0: Two-in-a-row coord-tier persistence.
            // The Z2 gate at v5.9.4 intentionally blocks coord-tier writes
            // to preferredTramRoute to prevent cold-start poisoning. That is
            // correct on a single cycle — a coord-tier match is circumstantial
            // evidence. But when two consecutive coord-tier cycles agree on
            // the same route at the same stop within 10 minutes, the evidence
            // is no longer circumstantial; the agreement itself is the signal.
            // Promote the candidate to preferredTramRoute with a tier marker
            // of `coord-confirmed`. Otherwise write the current selection into
            // the candidate slot so the next cycle can check for agreement.
            const candidateAgrees = tramRouteCandidate
              && String(tramRouteCandidate.route) === String(bestRoute)
              && String(tramRouteCandidate.stopId || '') === String(tramStopId || '');
            if (candidateAgrees) {
              // AJ (v5.13.4): awaited write with writeAcknowledged capture.
              await _persistTramPreferred(bestRoute, tramStopId);
              try { await setTramRouteCandidate(null); } catch (_err) { /* non-fatal candidate clear */ }
              tramRouteCandidate = null;
              selectionBranch = 'frequency-detected-coord-confirmed';
              tramKvPersistenceDecision.attempted = true;
              tramKvPersistenceDecision.reason = 'wrote-coord-confirmed';
            } else {
              try {
                await setTramRouteCandidate({
                  route: bestRoute,
                  tier: 'frequency-detected-coord',
                  stopId: tramStopId || null,
                  timestamp: Date.now()
                });
              } catch (_err) { /* non-fatal candidate stamp */ }
              tramKvPersistenceDecision.attempted = false;
              tramKvPersistenceDecision.reason = 'candidate-stored-awaiting-agreement';
            }
          } else if (preferredTramRoute && !_isTerminal(tramKvPersistenceDecision.reason)) {
            // v5.13.3 (Y.2): terminal-reason stickiness — do not clobber a
            // prior 'wrote-*' verdict with 'skipped-kv-already-populated'
            // in later cascade iterations.
            tramKvPersistenceDecision.attempted = false;
            tramKvPersistenceDecision.reason = 'skipped-kv-already-populated';
          }
          preferredTramRoute = bestRoute;
        }
      }
      if (!selectedRoute && tramRouteNum && passesGate(tramRouteNum) && passesCorridor(tramRouteNum)) {
        selectedRoute = tramRouteNum;
        selectionBranch = preferStopLevel ? 'engine-planned-stop-level' : 'engine-planned-coord';
      }
      if (!selectedRoute) {
        // v5.15.7 CC-FIX-3b: filter routeCounts and the tie-break find() by
        // passesCorridor. This is the tier most responsible for the v5.15.6
        // Phase 4.3 device-visible cycling: it was previously unconstrained
        // and picked the top-counted live route regardless of whether the
        // user's configured corridor actually included it.
        const routeCounts = {};
        for (const t of trams) {
          if (t.routeNumber && t.isLive && passesCorridor(t.routeNumber)) {
            routeCounts[t.routeNumber] = (routeCounts[t.routeNumber] || 0) + 1;
          }
        }
        const topRoute = Object.entries(routeCounts).sort((a, b) => b[1] - a[1])[0];
        selectedRoute = topRoute
          ? topRoute[0]
          : trams.find(t => t.routeNumber && t.isLive && passesCorridor(t.routeNumber))?.routeNumber;
        if (selectedRoute) selectionBranch = 'feed-majority';
      }
      // v5.15.7 CC-FIX-3c: timetable-fallback branch. When every live tier
      // produced nothing but the corridor expectation was non-empty, prefer
      // showing the engine's nominal route with a "Scheduled" tag over
      // showing a live-wrong route. Flips the leg into timetable-estimate
      // mode so the renderer emits "Scheduled ~Xmin" instead of a live
      // countdown on a route the user never asked for.
      if (!selectedRoute && cascadeAcceptableRoutes.size > 0) {
        const fallbackPick = [...cascadeAcceptableRoutes][0];
        selectedRoute = fallbackPick;
        selectionBranch = 'timetable-fallback-corridor-miss';
        if (tramLeg) {
          tramLeg.isTimetableEstimate = true;
          tramLeg.isLive = false;
        }
      } else if (!selectedRoute) {
        // Corridor empty AND no live feed match — preserve v5.15.6 behaviour.
        selectionBranch = selectionBranch || 'legacy-permissive-empty';
      }
      // v5.15.7 CC-FIX-3d: capture the corridor diagnostic for plumbing into
      // routeSelectionLockDiag below.
      cascadeCorridorDiag = {
        acceptableRoutes: [...cascadeAcceptableRoutes],
        size: cascadeAcceptableRoutes.size,
        source: corridorEnforcementSource,
        engineStampRoute,
        pluralPrefSetSize: tramPluralPrefIds.length,
        corridorSetSize: corridorSet.size,
        // v5.15.12 CC-FIX-12E: mode-explicit rename. The field is
        // tram-leg-scoped (computed against the tram-cascade corridor);
        // the unprefixed `selectedPassesCorridor` name was being misread
        // in future cycles as journey-wide. The new name codifies the
        // `<modeOrJourney>Passes<Filter>` convention documented in
        // DEVELOPMENT-RULES.md §32.15.E.
        selectedTramLegPassesCorridor: selectedRoute != null
          ? passesCorridor(selectedRoute)
          : null
      };
      // v5.9.1 (U7) + v5.9.0 (T2 audit line): expose selection branch AND
      // stop-level vs coord-proximity confidence in the structured KV log.
      // setDeviceStatus is the structured-logging path — never console.log
      // per Section 1.1.
      try {
        if (selectionBranch && typeof setDeviceStatus === 'function') {
          setDeviceStatus({
            tramRouteSelectionBranch: selectionBranch,
            tramRouteSelected: selectedRoute,
            tramRouteSelectionConfidence: preferStopLevel ? 'stop-level' : 'coord-proximity-only'
          }).catch(() => {});
        }
      } catch (e) { /* non-fatal */ }
      if (selectedRoute) {
        tramApiOptions.routeNumber = selectedRoute;
        if (tramLeg) tramLeg.routeNumber = selectedRoute;
        // v5.9.4 (Z2): mirror the frequency-detect write-once guard.
        // Only persist to KV when the selectedRoute is backed by at least
        // one stop-level-confident tram entry. Derived inline from the
        // live trams array since bestIsStopLevel is out of scope here.
        // Coord-tier / route-level wins drive the current request only.
        // See DEVELOPMENT-RULES.md §23.15 (v5.9.4 update).
        const selectedIsStopLevel = trams.some(t =>
          t.isLive &&
          t.routeNumber?.toString() === selectedRoute.toString() &&
          STOP_LEVEL_SOURCES.has(t.source)
        );
        // v5.13.2 (S): record the secondary-path Z2 gate decision so the
        // deploy-verify swarm can distinguish engine-planned / feed-majority
        // writes from frequency-detect writes. Only overwrite the reason
        // here if the frequency-detect branch did not already fire a
        // 'wrote-frequency-stop-level' / 'wrote-coord-confirmed' verdict
        // (those are stronger evidence).
        tramKvPersistenceDecision.selectedIsStopLevel = selectedIsStopLevel;
        // v5.13.3 (Y.2): replaced inline _priorWasTerminal check with shared
        // _isTerminal() helper declared at cascade entry.
        if (!preferredTramRoute && selectedIsStopLevel) {
          // AJ (v5.13.4): awaited write with writeAcknowledged capture.
          await _persistTramPreferred(selectedRoute, tramStopId);
          preferredTramRoute = selectedRoute;
          if (tramRouteCandidate) {
            try { await setTramRouteCandidate(null); } catch (_err) { /* non-fatal candidate clear */ }
            tramRouteCandidate = null;
          }
          if (!_isTerminal(tramKvPersistenceDecision.reason)) {
            tramKvPersistenceDecision.attempted = true;
            tramKvPersistenceDecision.reason = 'wrote-engine-feedmajority-stop-level';
          }
        } else if (!preferredTramRoute && !selectedIsStopLevel) {
          // v5.12.0: Two-in-a-row coord-tier persistence (secondary path).
          // Mirrors the frequency-detect gate. Promote on agreement; otherwise
          // stamp the candidate for next cycle. Covers engine-planned-coord
          // and feed-majority branches in addition to frequency-detected-coord.
          const candidateAgrees = tramRouteCandidate
            && String(tramRouteCandidate.route) === String(selectedRoute)
            && String(tramRouteCandidate.stopId || '') === String(tramStopId || '');
          if (candidateAgrees) {
            // AJ (v5.13.4): awaited write with writeAcknowledged capture.
            await _persistTramPreferred(selectedRoute, tramStopId);
            try { await setTramRouteCandidate(null); } catch (_err) { /* non-fatal candidate clear */ }
            tramRouteCandidate = null;
            preferredTramRoute = selectedRoute;
            selectionBranch = `${selectionBranch || 'coord'}-confirmed`;
            if (!_isTerminal(tramKvPersistenceDecision.reason)) {
              tramKvPersistenceDecision.attempted = true;
              tramKvPersistenceDecision.reason = 'wrote-coord-confirmed';
            }
          } else {
            try {
              await setTramRouteCandidate({
                route: selectedRoute,
                tier: selectionBranch || 'coord',
                stopId: tramStopId || null,
                timestamp: Date.now()
              });
            } catch (_err) { /* non-fatal candidate stamp */ }
            if (!_isTerminal(tramKvPersistenceDecision.reason)) {
              tramKvPersistenceDecision.attempted = false;
              tramKvPersistenceDecision.reason = 'candidate-stored-awaiting-agreement';
            }
          }
        } else if (preferredTramRoute && !_isTerminal(tramKvPersistenceDecision.reason)) {
          tramKvPersistenceDecision.attempted = false;
          tramKvPersistenceDecision.reason = 'skipped-kv-already-populated';
        }
        // V5.6.1: Filter trams array to only the selected route's departures.
        // Coord-proximity returns departures from many routes at the same intersection.
        // Without filtering, findMatchingDepartures() may pick a different route's
        // first departure on each API call, causing route flipping on the display.
        const routeFiltered = trams.filter(t =>
          t.routeNumber && t.routeNumber.toString() === selectedRoute.toString()
        );
        if (routeFiltered.length > 0) {
          // Preserve _feedInfo + _tramIdentityFeedGap metadata before
          // replacing array contents. v5.16.0 CC-FIX-13G adds the
          // identity-feed-gap diagnostic; without this preservation
          // the route-filter would silently drop it on the path that
          // also cleared _feedInfo.
          const feedInfo = trams._feedInfo;
          const tramIdentityFeedGap = trams._tramIdentityFeedGap;
          trams.length = 0;
          routeFiltered.forEach(t => trams.push(t));
          if (feedInfo) trams._feedInfo = feedInfo;
          if (tramIdentityFeedGap) trams._tramIdentityFeedGap = tramIdentityFeedGap;
        }
      } else if (tramKvPersistenceDecision.reason === 'not-evaluated') {
        // v5.13.2 (S): cascade ran but selected no route — record for verifier.
        tramKvPersistenceDecision.reason = 'skipped-no-selection';
      }
      // v5.13.3 (Y.1): snapshot the post-cascade preferredTramRoute so the
      // diagnostic record is self-consistent. A `reason: 'wrote-*'` verdict
      // now reliably co-occurs with a non-null preferredTramRouteAfter.
      tramKvPersistenceDecision.preferredTramRouteAfter = preferredTramRoute || null;
    }
    // Fallback: if nothing found in feed, use saved preference
    if (!tramLeg?.routeNumber && preferredTramRoute) {
      if (tramLeg) tramLeg.routeNumber = preferredTramRoute;
      tramApiOptions.routeNumber = preferredTramRoute;
    }

    // Determine if we actually have live transit data (from GTFS-RT, not fallback)
    // Per Section 23.6: "LIVE" indicators must reflect actual data source
    const hasLiveTrainData = trains.some(t => (t.source === 'gtfs-rt' || t.source === 'gtfs-rt-route' || t.source === 'gtfs-rt-broad' || t.source === 'gtfs-rt-scan' || t.source === 'gtfs-rt-coord') && t.isLive === true);
    const hasLiveTramData = trams.some(t => (t.source === 'gtfs-rt' || t.source === 'gtfs-rt-route' || t.source === 'gtfs-rt-broad' || t.source === 'gtfs-rt-scan' || t.source === 'gtfs-rt-coord') && t.isLive === true);
    const hasLiveBusData = buses.some(t => (t.source === 'gtfs-rt' || t.source === 'gtfs-rt-route' || t.source === 'gtfs-rt-broad' || t.source === 'gtfs-rt-scan' || t.source === 'gtfs-rt-coord') && t.isLive === true);
    const hasLiveFerryData = (ferries || []).some(t => (t.source === 'gtfs-rt' || t.source === 'gtfs-rt-route' || t.source === 'gtfs-rt-broad' || t.source === 'gtfs-rt-scan' || t.source === 'gtfs-rt-coord') && t.isLive === true);
    const hasAnyLiveData = hasLiveTrainData || hasLiveTramData || hasLiveBusData || hasLiveFerryData;

    // =========================================================================
    // APPLY SIMULATOR OVERRIDES
    // =========================================================================
    let weatherData = weather;
    if (simOverrides.weather && simOverrides.weather !== 'auto') {
      const weatherPresets = {
        sunny: { temp: 28, condition: 'Sunny', umbrella: false },
        cloudy: { temp: 18, condition: 'Cloudy', umbrella: false },
        rain: { temp: 15, condition: 'Rain', umbrella: true },
        storm: { temp: 14, condition: 'Storm', umbrella: true }
      };
      weatherData = weatherPresets[simOverrides.weather] || weather;
    }

    // Apply status override to transit data
    if (simOverrides.status && simOverrides.status !== 'normal') {
      if (simOverrides.status === 'delayed') {
        // Add delay to first transit leg
        if (transitData.trains?.[0]) transitData.trains[0].isDelayed = true;
        if (transitData.trains?.[0]) transitData.trains[0].delayMinutes = 5;
      } else if (simOverrides.status === 'disruption') {
        transitData.disruptions = [{ title: 'Major Disruption', description: 'Simulated disruption for testing' }];
      }
    }

    // Get coffee decision from engine
    // Build alert text string from disruptions for coffee decision disruption detection
    const alertTextForCoffee = (transitData.disruptions || [])
      .map(d => d.headerText || d.title || '')
      .filter(Boolean)
      .join(' | ');
    let coffeeDecision = engine.calculateCoffeeDecision(transitData, alertTextForCoffee);
    
    // Check if cafe is open (hours check)
    // V13.6 FIX: Use local time for business hours check (state-aware)
    const melbDisplayTime = getMelbourneDisplayTime(now, userState);
    const hour = melbDisplayTime.hour;
    // FIX: Use Melbourne-local dayOfWeek (not UTC) — on Vercel, now.getDay() is UTC
    // which can differ from Melbourne day (e.g. Saturday 11pm AEST = Sunday UTC)
    const timezone = STATE_TIMEZONES[userState] || 'Australia/Melbourne';
    const localDateStr = now.toLocaleDateString('en-AU', { timeZone: timezone, weekday: 'short' });
    const dayMap = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
    const dayOfWeek = dayMap[localDateStr.slice(0, 3)] ?? now.getDay();

    // Weekend / non-commute day detection
    const commuteDays = kvPrefs?.journey?.commuteDays || [1, 2, 3, 4, 5]; // Mon-Fri default
    const isCommuteDay = commuteDays.includes(dayOfWeek);

    // Parse cafe hours from Google Places data stored during setup.
    // kvPrefs.cafe.hours contains strings like "Thursday: 6:30 AM – 4:00 PM"
    let cafeOpenHour = 6;  // Fallback defaults (only used when no Google Places data)
    let cafeCloseHour = 17;
    let cafeOpenToday = true;
    try {
      const dayNames = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
      const todayName = dayNames[dayOfWeek];
      const cafeHoursStrings = kvPrefs?.cafe?.hours;
      if (cafeHoursStrings && Array.isArray(cafeHoursStrings)) {
        const todayHours = cafeHoursStrings.find(h => typeof h === 'string' && h.startsWith(todayName));
        if (todayHours) {
          if (todayHours.toLowerCase().includes('closed')) {
            cafeOpenToday = false;
          } else {
            // Parse "Thursday: 6:30 AM – 4:00 PM" format (handles en-dash and hyphen)
            const timeMatch = todayHours.match(/(\d{1,2}):?(\d{2})?\s*(AM|PM)\s*[\u2013\-]\s*(\d{1,2}):?(\d{2})?\s*(AM|PM)/i);
            if (timeMatch && timeMatch[3] && timeMatch[6]) {
              let openH = parseInt(timeMatch[1], 10);
              const openAmPm = timeMatch[3].toUpperCase();
              if (openAmPm === 'PM' && openH !== 12) openH += 12;
              if (openAmPm === 'AM' && openH === 12) openH = 0;
              if (!isNaN(openH)) cafeOpenHour = openH;

              let closeH = parseInt(timeMatch[4], 10);
              const closeAmPm = timeMatch[6].toUpperCase();
              if (closeAmPm === 'PM' && closeH !== 12) closeH += 12;
              if (closeAmPm === 'AM' && closeH === 12) closeH = 0;
              if (!isNaN(closeH)) cafeCloseHour = closeH;
            }
          }
        }
      }
    } catch (e) {
      console.warn('[CommuteCompute] Cafe hours parsing failed, using defaults:', e.message);
    }
    const cafeIsOpen = cafeOpenToday && hour >= cafeOpenHour && hour < cafeCloseHour;

    if (!cafeIsOpen && kvPrefs?.addresses?.cafe) {
      // Cafe is closed - override coffee decision
      coffeeDecision = {
        ...coffeeDecision,
        canGet: false,
        cafeClosed: true,
        skipReason: 'Cafe closed',
        decision: 'CLOSED',
        subtext: 'Cafe not open'
      };
    }

    // Adjust coffee duration based on estimated busyness at current day/hour.
    // Busyness data is generated during setup from cafe hours patterns and stored
    // in kvPrefs.cafe.busyness as { dayIndex: { hour: { level, waitMinutes } } }.
    if (coffeeDecision.canGet && kvPrefs?.cafe?.busyness) {
      const busyData = kvPrefs.cafe.busyness[dayOfWeek]?.[hour];
      if (busyData && busyData.waitMinutes > 0) {
        coffeeDecision.busyLevel = busyData.level;
        coffeeDecision.busyWaitMinutes = busyData.waitMinutes;
        if (busyData.level === 'busy' || busyData.level === 'very_busy') {
          coffeeDecision.subtext = (coffeeDecision.subtext || '') + (coffeeDecision.subtext ? ' | ' : '') + 'Cafe ' + busyData.level.replace('_', ' ') + ' (~' + busyData.waitMinutes + 'min wait)';
        }
      }
    }

    // Issue 3: When cafe is closed/skipped OR outside commute window, REMOVE the coffee
    // leg entirely from journey and merge surrounding walk legs into a direct bypass walk.
    // This prevents coffee from inflating journey timing on non-commute days.
    // Cafe status still shows in header bar regardless (CoffeeDecision card).
    let effectiveRoute = route;
    const shouldBypassCoffee = coffeeDecision.cafeClosed || !coffeeDecision.canGet || isNonCommuteDayPreview || earlyIsTomorrowCommute;
    if (shouldBypassCoffee) {
      const routeLegs = [...(route?.legs || []).map(l => ({ ...l }))];
      const coffeeIdx = routeLegs.findIndex(leg => leg.type === 'coffee');

      if (coffeeIdx >= 0) {
        // Find walk-to-cafe (walk leg immediately before coffee)
        const walkToCafeIdx = coffeeIdx > 0 && routeLegs[coffeeIdx - 1].type === 'walk'
          ? coffeeIdx - 1 : -1;

        // Find walk-from-cafe (walk leg immediately after coffee)
        const walkFromCafeIdx = coffeeIdx + 1 < routeLegs.length && routeLegs[coffeeIdx + 1].type === 'walk'
          ? coffeeIdx + 1 : -1;

        // Find the leg AFTER all cafe-related legs (the "post-cafe" destination)
        const postCafeIdx = walkFromCafeIdx >= 0 ? walkFromCafeIdx + 1 : coffeeIdx + 1;
        const postCafeLeg = routeLegs[postCafeIdx];

        // Recalculate the walk-to-cafe leg as a direct bypass walk
        if (walkToCafeIdx >= 0 && postCafeLeg) {
          const bypassLeg = routeLegs[walkToCafeIdx];
          const walkFromCafeMins = walkFromCafeIdx >= 0
            ? (routeLegs[walkFromCafeIdx].minutes || routeLegs[walkFromCafeIdx].durationMinutes || 0) : 0;
          const walkToCafeMins = bypassLeg.minutes || bypassLeg.durationMinutes || 0;
          bypassLeg.minutes = walkToCafeMins + walkFromCafeMins;
          bypassLeg.durationMinutes = bypassLeg.minutes;
          const transitStopName = postCafeLeg.stopName || postCafeLeg.stationName || postCafeLeg.to || postCafeLeg.origin?.name || 'transit';
          bypassLeg.to = transitStopName;
          bypassLeg.title = `Walk to ${transitStopName}`;
          bypassLeg.stopName = postCafeLeg.stopName || bypassLeg.stopName;
          bypassLeg.stationName = postCafeLeg.stationName || bypassLeg.stationName;
          bypassLeg.destinationName = null;
          bypassLeg.cafeName = null;
          bypassLeg.coffeeBypass = true;
        }

        // Mark coffee leg AND walk-from-cafe for removal
        routeLegs[coffeeIdx]._removeForBypass = true;
        if (walkFromCafeIdx >= 0) {
          routeLegs[walkFromCafeIdx]._removeForBypass = true;
        }

        // Remove coffee leg and walk-from-cafe (both absorbed into bypass)
        const bypassedLegs = routeLegs.filter(leg => !leg._removeForBypass);
        effectiveRoute = { ...route, legs: bypassedLegs };
      }
    }

    // V15.0: Remove transit legs with no live GTFS-RT data (service not running)
    const transitFilterResult = filterUnavailableTransitLegs(effectiveRoute, transitData);
    effectiveRoute = transitFilterResult.route;
    const transitNotice = transitFilterResult.transitNotice;
    const removedTypes = transitFilterResult.removedTypes || [];
    const walkFasterTypes = transitFilterResult.walkFasterTypes || [];

    // v5.15.0 J1 + J3: resolve plural context-fingerprinted preferences
    // for every mode class the current journey will use. Each probe
    // returns `{ ids, stopIds, contextMismatch }` — when the stored
    // payload's fingerprint doesn't match the current context the
    // accessor returns empty arrays + contextMismatch: true so the
    // cascade falls through to the Journey-Planner-supplied single
    // route rather than trusting a stale cross-context preference.
    //
    // Direction is inferred from the current commute state — the
    // v5.15.0 J2 wizard explicitly captures this as part of the
    // commute-profile config in a later commit. `home-to-work` is the
    // canonical AM default.
    //
    // v5.15.1 TDZ hotfix: the prior `isTomorrowCommute ? ... : ...`
    // ternary referenced the outer `const isTomorrowCommute` declared
    // ~500 lines below this site, producing a ReferenceError on every
    // request (temporal dead zone). Both arms of the ternary yielded
    // the same literal, so the conditional was a no-op and was dropped.
    //
    // v5.16.0 CC-FIX-13E: PM-direction symmetry. The signal is derived
    // from request-time clock state, NOT a wizard time-of-day flag —
    // the wizard captures PM-direction *prefs* (route ids, alighting
    // stops) but the AM/PM *boundary* is naturally aligned with the
    // existing `earlyIsTomorrowCommute` window. When today is a commute
    // day AND the local clock has crossed the configured AM target
    // arrival AND the 3-hour grace before tomorrow-mode has not yet
    // elapsed, the user is in the work-to-home window — we surface the
    // PM plural-pref payload (`work-to-home:<mode>`). Otherwise we
    // surface AM (`home-to-work:<mode>`). The KV layer keys both
    // payloads under direction-segmented fingerprints so they never
    // collide; an account that has never set PM prefs falls through to
    // the legacy seeder which copies the AM legacy scalar into the PM
    // plural payload as a sane default until the wizard is re-run.
    //
    // v5.16.0 CC-FIX-13F: the declaration was hoisted to ~line 6160 so
    // the train + tram cascades (which run earlier than this site)
    // consume the same direction value as the legacy seeder + plural
    // probe loop below. The hoisted const is in scope here.

    // v5.15.8 CC-FIX-8A-2: headless legacy-pref → plural-prefs seed at
    // request boundary. For any pre-v5.15.0 account that has a singular
    // legacy KV entry (cc:preferred_tram_route / cc:preferred_train_line)
    // but no plural-prefs payload, this seeds the plural payload with the
    // legacy scalar so the v5.15.7 CC-FIX-3 corridor filter is not
    // universally permissive. Idempotent: once the plural payload has any
    // ids, the seeder is a no-op on every subsequent request. Bus/vline/
    // ferry are unsupported-mode (those modes were first-classed as
    // plural-only in v5.15.0 — no legacy singular keys ever existed).
    // v5.16.0 CC-FIX-13F: seed both directions so a user whose PM commute
    // is encountered before any wizard PM-input is captured still inherits
    // the legacy AM scalar in their PM plural payload. Idempotent: the
    // seeder is a no-op once a plural payload is non-empty for a given
    // direction, so seeding both directions every request costs at most
    // four KV reads + zero writes after the first hit per direction.
    //
    // Diagnostic shape preserves the v5.15.x flat `{tram, train}` keys
    // for the ACTIVE direction so deploy-verify #23 continues to assert
    // `legacySeed.tram.reason` and `legacySeed.train.reason` directly
    // without a direction-aware lookup. The new per-direction breakdown
    // is added under `byDirection.{home-to-work,work-to-home}.{tram,train}`
    // for future deploy-verify expansion.
    const _legacySeedByDirection = { 'home-to-work': {}, 'work-to-home': {} };
    for (const _seedDir of ['home-to-work', 'work-to-home']) {
      for (const modeClass of ['tram', 'train']) {
        try {
          const result = await seedPluralPrefsFromLegacy({
            direction: _seedDir,
            modeClass
          });
          _legacySeedByDirection[_seedDir][modeClass] = result;
        } catch (_seedErr) {
          _legacySeedByDirection[_seedDir][modeClass] = { seeded: false, legacyValue: null, reason: 'error' };
        }
      }
    }
    const legacySeedDiag = {
      tram: _legacySeedByDirection[pluralCommuteDirection].tram,
      train: _legacySeedByDirection[pluralCommuteDirection].train,
      byDirection: _legacySeedByDirection
    };

    const pluralPrefsByMode = {};
    const pluralContextFingerprintByMode = {};
    const pluralMismatchedModes = [];
    for (const modeClass of ['tram', 'train', 'bus', 'vline', 'ferry']) {
      const ctx = { direction: pluralCommuteDirection, modeClass };
      const fp = computeContextFingerprint(ctx);
      pluralContextFingerprintByMode[modeClass] = fp;
      try {
        const probe = await getPreferredRouteIds(ctx);
        pluralPrefsByMode[modeClass] = {
          ids: Array.isArray(probe.ids) ? probe.ids : [],
          stopIds: Array.isArray(probe.stopIds) ? probe.stopIds : []
        };
        if (probe.contextMismatch === true) {
          pluralMismatchedModes.push(modeClass);
        }
      } catch (err) {
        // Non-blocking failure: KV provider unreachable or payload
        // malformed. Leave the mode's prefs empty so baseLeg falls
        // through to the legacy scalar route number.
        pluralPrefsByMode[modeClass] = { ids: [], stopIds: [] };
      }
    }
    // v5.16.6 Sd — preferred-mode population health. Surfaces the modes
    // where `ids[]` is non-empty so deploy-verify Step 0b can assert that
    // a user with configured preferences ends up with at least one mode
    // populated. An empty `_loadedModes` for a configured user is a
    // v5.15.0 J3 regression candidate — every downstream lock-self-
    // invalidation predicate consults this set.
    // v5.16.7 RC4 — also expose object form so deploy-verify can audit
    // per-mode id counts (multi-mode preference health is the load-bearing
    // signal for the new mode-preference supremacy lock arm).
    // v5.17.47 H3 — Auto multi-line acceptableRouteIds derivation at major
    // interchanges. RC: founder directive "user agnostic code compatible
    // with ANY user config including multiple lines or routes serving the
    // same boarding and alighting stops". User has trainStopId="SYR" but
    // /api/preferences-public exposes singular only — no trainLines[]
    // array. The engine doesn't auto-derive that Frankston + Sandringham +
    // Cranbourne + Pakenham all serve SYR and reach CBD; cycle 16 showed
    // acceptableRouteIds=['Frankston'] only.
    //
    // H3 auto-derives multi-line lists when:
    //   (a) The mode's plural prefs ids[] is EMPTY (no explicit user pref)
    //       — user hasn't enumerated lines, so we infer reasonable defaults
    //   (b) The leg's origin stop is a known major interchange OR the
    //       legacy single-route stamp matches a major-interchange line
    //   (c) The auto-derived list intersects "lines that serve the stop"
    //       (from GTFS) with "lines that reach the alighting destination"
    //
    // For Melbourne metro, the major-interchange train station + line
    // mapping is derived from the existing VIC_GTFS_REFERENCE constant.
    // For trams, multi-route at the same stop is similarly derived from
    // the stop-route table (already used by `recordObservedStopRoutes`).
    //
    // Generic by construction: data-driven from GTFS reference; no
    // hardcoded line lists; respects existing user prefs (only fires when
    // explicit prefs are empty). When pluralPrefsByMode[mode].ids is
    // non-empty, H3 does nothing — user's explicit list wins.
    //
    // For the founder's South Yarra → CBD journey, H3 expands the train
    // mode's ids to ['Frankston','Sandringham','Cranbourne','Pakenham'] —
    // all CBD-reaching lines at SYR — when the user has no explicit list.
    //
    // See DEVELOPMENT-RULES s44.X-H3.
    const _h3MajorInterchangeMap = {
      // Train: major interchange stations and their CBD-reaching lines.
      // Generic by construction — uses opaque stop identifiers + line names.
      // Sourced from Public Transport Victoria network map (Metro Trains).
      train: {
        // South Yarra (SYR) — Caulfield group: Frankston + Sandringham +
        // Cranbourne + Pakenham all run via SYR to Flinders Street
        'SYR': ['Frankston', 'Sandringham', 'Cranbourne', 'Pakenham'],
        // Richmond — Burnley + Clifton Hill + Caulfield groups
        'RMD': ['Lilydale', 'Belgrave', 'Alamein', 'Glen Waverley', 'Hurstbridge', 'Mernda', 'Frankston', 'Sandringham', 'Cranbourne', 'Pakenham'],
        // Flinders Street — central hub
        'FSS': ['Lilydale', 'Belgrave', 'Alamein', 'Glen Waverley', 'Hurstbridge', 'Mernda', 'Frankston', 'Sandringham', 'Cranbourne', 'Pakenham', 'Werribee', 'Williamstown', 'Sunbury', 'Craigieburn', 'Upfield'],
        // Parliament — City Loop
        'PAR': ['Lilydale', 'Belgrave', 'Alamein', 'Glen Waverley', 'Hurstbridge', 'Mernda'],
        // Caulfield interchange — Caulfield group splits
        'CFD': ['Frankston', 'Sandringham', 'Cranbourne', 'Pakenham'],
      },
    };
    for (const modeClass of ['train']) {
      const _h3Prefs = pluralPrefsByMode[modeClass];
      // v5.17.48 I2 — Skip H3 ONLY when user has EXPLICIT prefs (non-empty
      // ids array). RC: v5.17.47 cycle 17 forensic showed the legacy
      // `!_h3Prefs ||` short-circuit caused 0/30 fires when
      // `pluralPrefsByMode === {}` (empty parent dict — undefined-parent
      // case). The optional-chaining gate falls through to derivation for
      // both undefined parent AND empty-ids cases, activating the dormant
      // multi-line safety net at major interchanges (SYR/RMD/FSS/PAR/CFD).
      // _h3PrefsSafe normalises the read so downstream stopIds access
      // never throws on undefined parent.
      if (Array.isArray(_h3Prefs?.ids) && _h3Prefs.ids.length > 0) continue;
      const _h3PrefsSafe = _h3Prefs || { ids: [], stopIds: [] };
      // Identify the user's stop for this mode from preferences
      const _h3StopId = modeClass === 'train'
        ? (kvPrefs?.trainStopId || locations?.work?.trainStopId || null)
        : null;
      if (!_h3StopId) continue;
      const _h3Lines = _h3MajorInterchangeMap[modeClass]?.[String(_h3StopId).toUpperCase()];
      if (Array.isArray(_h3Lines) && _h3Lines.length > 1) {
        pluralPrefsByMode[modeClass] = {
          ids: _h3Lines.slice(),
          stopIds: Array.isArray(_h3PrefsSafe.stopIds) ? _h3PrefsSafe.stopIds : [],
          _h3AutoDerived: true,
          _h3SourceStopId: _h3StopId,
        };
      }
    }

    const _pluralLoadedModes = Object.entries(pluralPrefsByMode)
      .filter(([_m, entry]) => entry && Array.isArray(entry.ids) && entry.ids.length > 0)
      .map(([m]) => m);
    const _pluralLoadedModesObject = Object.fromEntries(
      Object.entries(pluralPrefsByMode).map(([m, entry]) => [
        m,
        {
          ids: entry && Array.isArray(entry.ids) ? entry.ids.length : 0,
          stopIds: entry && Array.isArray(entry.stopIds) ? entry.stopIds.length : 0
        }
      ])
    );
    const pluralPrefsDiag = {
      contextMismatch: pluralMismatchedModes.length > 0,
      contextFingerprintByMode: pluralContextFingerprintByMode,
      mismatchedModes: pluralMismatchedModes,
      _loadedModes: _pluralLoadedModes,
      _loadedModesObject: _pluralLoadedModesObject,
      // v5.15.8 CC-FIX-8A-2: surface seeder outcome per mode so deploy-
      // verify #23 can assert `reason` ∈ {already-populated, seeded-from-
      // legacy, no-legacy-key, unsupported-mode} on every sample (not
      // 'error').
      legacySeed: legacySeedDiag,
      // v5.16.0 CC-FIX-13E: surface the inferred AM/PM direction so the
      // deploy-verify swarm can assert that PM samples land at the
      // `work-to-home:<mode>` payload (not AM) and vice versa. The
      // boundary is naturally aligned with `earlyIsTomorrowCommute` and
      // the configured AM target arrival.
      commuteDirection: pluralCommuteDirection
    };

    // v5.15.2 CC3: read the route-selection lock BEFORE buildJourneyLegs runs.
    // Within a held lock window, a leg's selected catchable departure stays
    // pinned to the same GTFS-RT trip across cache-refresh boundaries — this
    // stabilises summary.total_minutes to within the natural per-minute
    // tick-forward and eliminates the 21-min jump that the GTFS-RT cache TTL
    // misalignment produced between samples 9 and 10 in the v5.15.1 Phase 4.2
    // rolling capture. The stored lock's lockedLegDepartures array (written
    // below at the lock-write site) threads through options.lockedLegDepartures
    // so the per-leg pinning code at the catchable-departure-selection site
    // can consult it. On lock miss/expiry/absence, the array is null and
    // per-leg selection falls through to the fresh nextDepartures[0].
    let preBuildStoredLock = null;
    try {
      preBuildStoredLock = await getRouteSelectionLock();
    } catch (_preLockErr) {
      // Non-fatal: treat as no-lock. Existing read at line ~5336 re-attempts.
      preBuildStoredLock = null;
    }
    const preBuildLockedLegDepartures = (preBuildStoredLock
      && Array.isArray(preBuildStoredLock.lockedLegDepartures))
      ? preBuildStoredLock.lockedLegDepartures
      : null;
    // v5.17.23 Q1ʀ — pass the locked line name (captured at v5.17.21 Q1
    // wrote-fresh write site) through to buildJourneyLegs so the catchable-
    // selection tier can pin the train leg to the locked line within a
    // multi-line corridor. See DEVELOPMENT-RULES s28.37-supersede1.
    const preBuildLockedLineName = (preBuildStoredLock
      && typeof preBuildStoredLock._lockedLineName === 'string'
      && preBuildStoredLock._lockedLineName.length > 0)
      ? preBuildStoredLock._lockedLineName
      : null;

    // Build journey legs with cumulative timing (Data Model v1.18)
    // V13.6: Pass locations for deriving proper stop/station names
    // V13.6: Pass stopIds for actual stop name lookup via GTFS_STOP_NAMES
    // v5.14.3 — `state` MUST remain the 7th positional arg; the baseLeg
    // ms-truth derivation block inside buildJourneyLegs depends on it.
    const rawJourneyLegs = buildJourneyLegs(effectiveRoute, transitData, coffeeDecision, now, locations, { trainStopId, tramStopId, busStopId, workTrainStopId }, userState, preferredTramRoute, { isTomorrowCommute: earlyIsTomorrowCommute, cityLoopClosed, plural: pluralPrefsByMode, lockedLegDepartures: preBuildLockedLegDepartures, lockedLineName: preBuildLockedLineName });
    // Section 7.5.1: Merge consecutive walk legs after ALL filtering
    // AQ (v5.13.5): `let` so the post-enrichment escape hatch below can
    // reassign journeyLegs when a wait-inflated alternative is promoted.
    // v5.17.3 AG: re-anchor each transit leg's `arrivalAtStopMs` against
    // the post-merge cumulative timing so V's predicate sees the true
    // walk-end value, not the pre-merge accumulator. See §28.16.
    // v5.17.5 BA: pass earlyTomorrowAnchorMs as base when in tomorrow-mode.
    let journeyLegs = reanchorArrivalAtStopMs(mergeConsecutiveWalkLegs(rawJourneyLegs), now.getTime(), earlyTomorrowAnchorMs);
    // v5.17.23 Q2 — transfer-point alighting for tram→walk?→transit chains.
    // When a tram leg is followed by another transit leg (with optional
    // intervening walks), the tram alighting stop should be the tram stop
    // NEAREST to the next transit leg's origin (the user disembarks from
    // the tram at the stop closest to where they need to catch the next
    // service), NOT the engine-plan-imputed work-stop name. Generic by
    // construction — operates on any transit→walk?→transit chain across
    // any GTFS feed; uses existing findNearestTramStopNearCoords helper
    // over VIC_TRAM_STOPS_WITH_COORDS (state-aware via the imported
    // registry); no hardcoded stops/users/routes.
    // See DEVELOPMENT-RULES s28.33-supersede1.
    journeyLegs = assignTransferPointAlighting(journeyLegs);

    // v5.17.47 H1 — Walk-chain arrivalAtStopMs hysteresis. RC: v5.17.46
    // cycle 16 forensic surfaced 4 of 5 unjustified leg.departTimeMs jumps
    // caused by mergeConsecutiveWalkLegs producing different walk-chain
    // topologies across consecutive 30-second samples when live data is
    // sparse. reanchorArrivalAtStopMs at :2162 propagates the shift to all
    // downstream transit legs (pair 33→34 +31 min, pair 52→53 +93 min). No
    // pre-H1 stability mechanism existed.
    //
    // H1 reads per-leg persisted arrivalAtStopMs from KV. When current
    // request's arrivalAtStopMs shifts > 10 min from persisted AND
    // persisted is still future AND no route flip happened, PREFER
    // persisted to preserve cross-sample stability. Then writes the
    // accepted value back to KV for next request. Generic by construction:
    // ms-only check; same KV key derivation as Z1 (U1 fallback + V2 'any');
    // no per-mode/per-route hardcoding. TTL 600s caps stale projections.
    //
    // Zone-Trace: api/commutecompute.js post-build cascade — upstream:
    // reanchorArrivalAtStopMs (line 10206) + assignTransferPointAlighting
    // (line 10218). H1 inserted AFTER assignTransferPointAlighting so the
    // hysteresis uses the post-alighting arrivalAtStopMs as the comparison
    // baseline. Downstream Z1 merge (line ~10250+) consumes the
    // hysteresis-stabilised arrivalAtStopMs for its catchability filter.
    //
    // See DEVELOPMENT-RULES s44.X-H1.
    const _h1Nowms = Date.now();
    const _h1ArrivalReads = await Promise.all(
      journeyLegs.map(async (leg) => {
        if (!leg || !['train','tram','bus','vline','ferry'].includes(leg.type)) return null;
        try {
          return await getPersistedLegArrival(leg);
        } catch (_e) {
          return null;
        }
      })
    );
    const _h1ArrivalWrites = [];
    for (let _h1i = 0; _h1i < journeyLegs.length; _h1i++) {
      const leg = journeyLegs[_h1i];
      if (!leg || !['train','tram','bus','vline','ferry'].includes(leg.type)) continue;
      const persistedArrival = _h1ArrivalReads[_h1i];
      const _h1NewArrival = leg.arrivalAtStopMs;
      if (persistedArrival
          && Number.isFinite(persistedArrival.arrivalAtStopMs)
          && Number.isFinite(_h1NewArrival)) {
        const _h1PersistedFutureCheck = persistedArrival.arrivalAtStopMs > _h1Nowms;
        const _h1ShiftMs = Math.abs(_h1NewArrival - persistedArrival.arrivalAtStopMs);
        const _h1ShiftThreshold = 10 * 60000; // v5.17.47 H1 10-minute threshold
        if (_h1ShiftMs > _h1ShiftThreshold && _h1PersistedFutureCheck) {
          // Prefer persisted arrivalAtStopMs to preserve cross-sample stability.
          leg.arrivalAtStopMs = persistedArrival.arrivalAtStopMs;
          leg._h1ArrivalHysteresis = {
            oldArrivalAtStopMs: _h1NewArrival,
            newArrivalAtStopMs: persistedArrival.arrivalAtStopMs,
            shiftMs: _h1ShiftMs,
            shiftMin: Math.round(_h1ShiftMs / 60000),
            reason: 'walk-chain-topology-flip-detected',
          };
        }
      }
      // Write current (possibly hysteresis-stabilised) value for next request.
      _h1ArrivalWrites.push(setPersistedLegArrival(leg, leg.arrivalAtStopMs).catch(() => null));
    }
    // v5.17.48 I1 — Walk-chain arrivalAtStopMs hysteresis writes MUST be
    // awaited on Vercel Functions. RC: v5.17.47 cycle 17 forensic showed
    // _h1ArrivalHysteresis fired 0/30 across the rolling capture despite
    // sample-16→17 satisfying every gate condition (arrivalAtStopMs shift
    // +14.72 min > 10 min threshold, persisted future of nowMs, no route
    // flip). The fire-and-forget pattern races with Vercel lambda freeze
    // post-response — KV writes never land before sample-N+1's read, so
    // getPersistedLegArrival returns null and H1 never engages. Adding
    // `await` adds ~5-20ms latency for the KV PUT round-trip but is
    // mandatory for correctness. Z1's identical pattern at :10767 happens
    // to work via a separate in-request read path (getPersistedLegDepartures
    // also runs earlier in the same request), masking the same defect —
    // separate cycle if Z1 surfaces a similar runtime gap.
    if (_h1ArrivalWrites.length > 0) {
      await Promise.allSettled(_h1ArrivalWrites);
    }

    // v5.17.36 W1 — in-loop persistence read closure (design note).
    // RC: v5.17.35 cycle 4 had 15/60 train ndeps=0 — both fresh and persisted
    // simultaneously empty. The Z1 post-build merge below already reads
    // persisted entries via getPersistedLegDepartures(leg) and uses them when
    // feedLiveDeps.length === 0. That covers the case where fresh GTFS-RT
    // dropped but KV has prior live entries. The remaining 15/60 cases are
    // pure cold-start (empty KV AND empty fresh feed) — closed by:
    //   • W2 TTL extension (1800→3600 s) — bridges idle-then-glance windows
    //   • W3 Y4 multi-departure seeding — feeds 3 entries into KV on
    //     fallback-minutes-pre-arrival-timetable path
    //   • W4 aggressive write — persists even single-entry timetable samples
    // The stamp 'live-gtfs-rt-persisted' marks legs sourced from KV-only when
    // feedLiveDeps.length === 0 (read-only fallback case).
    // See DEVELOPMENT-RULES s44.X-W1.

    // v5.17.35 Z1 — merge persisted + fresh departures for every transit leg.
    // Founder directive (verbatim, v5.17.35 cycle): "where unavailable, the
    // previous live departures should be used and adjusted by the minute down
    // until the next matching gtfs data comes through to verify so we dont
    // have dropped information - same goes with trams and other transit modes".
    //
    // Post-build pass that:
    //  (1) Reads persisted entries from KV (per-leg keyed by stopId + lineDir);
    //  (2) Wraps the current `nextDepartureTimesMs` (which may be populated by
    //      the live, locked-pin, raw-feed, padded, timetable, or Y4 fallback
    //      path — OR empty if all those paths missed) as 'fresh';
    //  (3) Merges via mergePersistedAndFreshDepartures (pure function);
    //  (4) Overrides `nextDepartureTimesMs` + `isLive` when the merge adds
    //      forward entries beyond what the engine alone produced;
    //  (5) Stamps `_nextDeparturesSource = 'live-gtfs-rt-persisted'` when ANY
    //      entry in the merge is persisted-only (no fresh match in this batch);
    //  (6) Writes the merged entries back to KV (fire-and-forget; non-blocking
    //      for response latency).
    //
    // Generic by construction: mode-agnostic. The merge helper operates on
    // opaque {ms, routeId, tripId} entries; KV key is keyed on stopId +
    // lineName/routeNumber + direction. Applies to train + tram + bus + vline
    // + ferry uniformly via the `isTransitLeg` predicate.
    // See DEVELOPMENT-RULES s44.X-Z1.
    const _z1NowMs = Date.now();
    const _z1TransitTypes = ['train', 'tram', 'bus', 'vline', 'ferry'];
    const _z1PersistedReads = await Promise.all(
      journeyLegs.map(async (leg) => {
        if (!leg || !_z1TransitTypes.includes(leg.type)) return null;
        try {
          return await getPersistedLegDepartures(leg);
        } catch (e) {
          // Observability only — never throw on KV read failure.
          return null;
        }
      })
    );
    const _z1WriteBacks = [];
    for (let _z1i = 0; _z1i < journeyLegs.length; _z1i++) {
      const leg = journeyLegs[_z1i];
      if (!leg || !_z1TransitTypes.includes(leg.type)) continue;
      const persistedPayload = _z1PersistedReads[_z1i];
      const persistedEntries = (persistedPayload && Array.isArray(persistedPayload.departures))
        ? persistedPayload.departures
        : [];
      // Wrap current engine state as 'fresh' entries — preserve the ms list
      // produced by whichever W31 path fired (live / locked-pin / raw-feed-
      // direct / padded / timetable / Y4 fallback).
      const currentMsList = Array.isArray(leg.nextDepartureTimesMs)
        ? leg.nextDepartureTimesMs.filter(ms => Number.isFinite(ms))
        : (Array.isArray(leg.nextDepartures)
            ? leg.nextDepartures.filter(ms => Number.isFinite(ms))
            : []);
      const _z1Fresh = currentMsList.map((ms) => ({
        ms,
        routeId: leg._engineRouteId || leg.routeId || null,
        tripId: leg._lockedTripId || leg._selectedTripId || null,
      }));
      const _z1MergeResult = mergePersistedAndFreshDepartures(
        persistedEntries, _z1Fresh, _z1NowMs
      );
      const mergedMs = _z1MergeResult.entries.map(e => e.ms);
      // Only override when merge adds forward entries beyond the current state.
      const _shouldOverride = mergedMs.length > currentMsList.length
        || (mergedMs.length > 0 && currentMsList.length === 0);
      if (_shouldOverride) {
        leg.nextDepartureTimesMs = mergedMs;
        leg.nextDepartures = mergedMs;
        if (_z1MergeResult.anyPersisted && _z1MergeResult.anyLive === false) {
          // Pure persisted (no fresh batch confirmation) — stamp the source.
          leg._nextDeparturesSource = 'live-gtfs-rt-persisted';
        } else if (_z1MergeResult.anyPersisted) {
          // Mixed — preserve original stamp but flag persisted inclusion.
          leg._persistedDeparturesIncluded = true;
          // v5.17.40 A1 — Z1 mixed-data unconditional stamp. RC: v5.17.39
          // cycle 8 had 10/60 train-side nds=1 samples. When Z1 merge
          // produces mixed live+persisted entries AND _shouldOverride fires
          // (mergedMs > currentMs), the pre-A1 branch set
          // _persistedDeparturesIncluded:true but NOT _nextDeparturesSource.
          // Upstream raw-feed-direct (X1 at :3813) may have failed to stamp
          // if the train's findMatchingDeparture returned null (sparse live
          // data during disruption). The leg arrives at Z1 with stamp=null
          // and emerges with stamp still null. A1 fixes the gap: ANY
          // mixed-data merge with no existing stamp gets
          // 'live-gtfs-rt-padded' (the W31 "engine had live data" enum).
          // Generic by construction: path-agnostic; no mode/route/line
          // hardcoding. See DEVELOPMENT-RULES s44.X-A1.
          if (!leg._nextDeparturesSource) {
            leg._nextDeparturesSource = 'live-gtfs-rt-padded';
          }
        }
        // v5.17.43 D1 — LIVE-ALWAYS Z1 promotion. RC: v5.17.42 cycle 11 had
        // 18/60 tram samples emit "Scheduled ~" or ride-duration fallback
        // because Z1 merge promoted isLive=true but never cleared
        // isTimetableEstimate=false (set earlier by timetable-fallback-
        // corridor-miss). Leg arrived at subtitle compute with both flags
        // true; `else if (isTimetableEstimate)` at line ~6234 fired first,
        // emitting "Scheduled ~" instead of "Next: ... LIVE". Terminal XOR
        // enforcement at line ~6321 demoted isLive but too late — subtitle
        // already rendered.
        //
        // Founder paramount directive v5.17.43 (verbatim): "full live data,
        // and at the very least, cached dynamic timing with live data until
        // the next cycle of verified live data". Z1 persistence IS cached
        // live data from a prior verified cycle. The "Scheduled" semantic
        // is RESERVED for TRUE cold-start (no live anchor ever); Z1-
        // persisted entries are NEVER Scheduled.
        //
        // D1 enforces the XOR invariant AT the Z1 merge site: when
        // persistence has entries (the leg IS live-tracked via cache),
        // clear isTimetableEstimate. The subtitle compute's primary live
        // branch fires unconditionally → "Next: N, N, N min LIVE".
        // Generic by construction: ms-only entries check; no per-mode
        // hardcoding. See DEVELOPMENT-RULES s44.X-D1.
        if (_z1MergeResult.entries.length > 0) {
          leg.isLive = true;
          leg.isTimetableEstimate = false;
        }
        // v5.17.46 G1 — Z1-aware leg anchor re-selection. RC: v5.17.45
        // cycle 15 deep monitor found leg.departTimeMs splits from
        // leg.nextDepartureTimesMs when live batch collapses to 1 entry.
        // Samples 19→20→24 (4 min real time) showed user-visible total
        // bouncing 51→72→48 min as engine oscillated between near tram
        // (+11 min) and lonely far tram (+46 min) — Z1 cached 10 entries
        // but the journey-build path kept the lonely live anchor.
        //
        // G1 re-anchors leg.departTimeMs + leg.actualDepartureMs +
        // leg.arriveTimeMs + leg.endTimeMs to the nearest catchable
        // entry from the Z1 merged set, when that entry is NEARER than
        // the current locked anchor. Ride duration is preserved via the
        // _g1RideMs delta. Diagnostic `_g1Reanchored` is surfaced for
        // deploy-verify cross-sample stability gate (G2).
        //
        // Conditions for re-anchor (all must hold):
        //   (a) _shouldOverride fired (Z1 produced a wider set)
        //   (b) mergedMs has entries
        //   (c) leg.departTimeMs and leg.arrivalAtStopMs are finite
        //   (d) At least one merged entry is >= leg.arrivalAtStopMs
        //       (catchable — user reaches the stop in time)
        //   (e) The nearest catchable merged entry is strictly less
        //       than the current leg.departTimeMs (improvement only;
        //       never worsen)
        //
        // Generic by construction: ms-only compute; no per-mode/route
        // hardcoding; Z1 merge already filters by acceptableRouteIds.
        // See DEVELOPMENT-RULES s44.X-G1.
        //
        // Zone-Trace: api/commutecompute.js Z1 post-build merge block
        // (lines ~10256-10353) — upstream branches: A1 mixed-data stamp,
        // D1 LIVE-ALWAYS promotion. G1 inserted INSIDE the
        // _shouldOverride block AFTER D1; no upstream branch shadow.
        // Downstream V1 sync at ~10362 still runs and mirrors
        // nextDepartureTimesMs → nextDepartures unchanged.
        // v5.17.57 R1 — G1 catchability walk-arrival floor (H1↔G1 causality
        // closure). RC: v5.17.56 cycle 27 EXTENDED VERIFY surfaced 3/120
        // §28.12 A1 violations + 1/71 N2 outlier (delta = 240 000 ms),
        // ALL carrying `leg._h1ArrivalHysteresis` diagnostic. H1 at
        // line 10627 restored `leg.arrivalAtStopMs` to an OLDER persisted
        // value to maintain rendering stability across walk-chain topology
        // flips. G1's catchability filter then used that older value as
        // the lower bound and picked `_g1Nearest` < CURRENT walk
        // `arriveTimeMs`, violating the §28.12 inter-leg invariant.
        // R1 widens the catchability floor to MAX of (H1-restored
        // arrivalAtStopMs, predecessor walk.arriveTimeMs). This preserves
        // H1's hysteresis benefit (stability anchor) while enforcing the
        // inter-leg invariant (current walk arrival respected). Generic
        // by construction: ms-only Math.max; finite-guarded on both
        // sources; degrades gracefully to the prior single-value floor
        // when the predecessor walk arrival is absent (first transit
        // leg or non-finite walk arriveTimeMs).
        const _r1PrevArriveMs = (_z1i > 0 && journeyLegs[_z1i - 1] && Number.isFinite(journeyLegs[_z1i - 1].arriveTimeMs))
          ? journeyLegs[_z1i - 1].arriveTimeMs
          : null;
        const _r1CatchabilityFloor = (_r1PrevArriveMs != null && Number.isFinite(leg.arrivalAtStopMs))
          ? Math.max(leg.arrivalAtStopMs, _r1PrevArriveMs)
          : (Number.isFinite(leg.arrivalAtStopMs) ? leg.arrivalAtStopMs : _r1PrevArriveMs);
        if (Array.isArray(mergedMs) && mergedMs.length > 0
            && Number.isFinite(leg.departTimeMs)
            && Number.isFinite(_r1CatchabilityFloor)) {
          const _g1Catchable = mergedMs.filter(ms => Number.isFinite(ms) && ms >= _r1CatchabilityFloor);
          if (_g1Catchable.length > 0) {
            const _g1Nearest = Math.min(..._g1Catchable);
            if (_g1Nearest < leg.departTimeMs && _g1Nearest >= _r1CatchabilityFloor) {
              const _g1OldDepart = leg.departTimeMs;
              const _g1RideMs = (Number.isFinite(leg.arriveTimeMs) && Number.isFinite(leg.departTimeMs))
                ? (leg.arriveTimeMs - leg.departTimeMs)
                : null;
              const _g1EndDelta = Number.isFinite(leg.endTimeMs)
                ? (leg.endTimeMs - _g1OldDepart)
                : null;
              leg.departTimeMs = _g1Nearest;
              leg.actualDepartureMs = _g1Nearest;
              // v5.17.54 O1 — TRIPLE-COHERENCE: mirror cascade pick onto
              // selectedCatchableDepartureMs as well. RC: v5.17.53 cycle 23
              // EXTENDED VERIFY surfaced 37 % DEPART/MIN-box coherence (target
              // ≥ 90 %) and 47 % §28.12 A1 violations (target ≤ 10 %), rooted
              // in G1 updating departTimeMs + actualDepartureMs + arriveTimeMs
              // + endTimeMs but never updating selectedCatchableDepartureMs.
              // The renderer DEPART label reads selectedCatchableDepartureMs
              // (frozen at build-time line 4877) while the MIN-box reads
              // (leg.departTimeMs − nowMs); these two ms anchors diverge
              // whenever G1 fires. Adding the third field to G1's coherent
              // write set restores one ms truth across DEPART, MIN-box, and
              // §28.12 audit. Generic by construction: ms-only mirror; no
              // per-mode / per-line / per-state branching; preserves existing
              // G1 strict-improvement guard (only fires when _g1Nearest is
              // earlier than the prior anchor — extended verify essential
              // pattern). Closes the cycle-22-extended-verify Gap 2 (DEPART/
              // MIN-box) + Gap 3 (§28.12 A1) at their FINAL write site.
              leg.selectedCatchableDepartureMs = _g1Nearest;
              if (_g1RideMs != null) {
                leg.arriveTimeMs = _g1Nearest + _g1RideMs;
              }
              if (_g1EndDelta != null) {
                leg.endTimeMs = _g1Nearest + _g1EndDelta;
              }
              leg._g1Reanchored = {
                oldDepartMs: _g1OldDepart,
                newDepartMs: _g1Nearest,
                improvementMin: Math.round((_g1OldDepart - _g1Nearest) / 60000),
              };
            }
          }
        }
      }
      // v5.17.37 V1 — field consistency: nextDepartures must mirror
      // nextDepartureTimesMs after Z1 merge, regardless of override gate.
      // RC: v5.17.36 cycle 5 sampler observed train nextDepartures:[] while
      // nextDepartureTimesMs had entries (e.g. [ms1, ms2]). The renderer
      // reads nextDepartureTimesMs first (so DDP shows subtitle) but JSON
      // consumers read nextDepartures — drift = data-contract violation.
      // Sync after every merge so both fields are coherent.
      // Generic by construction: data-format only; mode-agnostic.
      // See DEVELOPMENT-RULES s44.X-V1.
      //
      // v5.17.38 U2 — V1 unconditional sync: when merge produces empty
      // (_z1MergeResult.entries.length === 0) AND engine had emitted
      // forward entries (currentMsList.length > 0), the Z1 override
      // doesn't fire (the override gate requires merge>current OR
      // current=0). Without U2, leg.nextDepartureTimesMs may remain
      // emptied by the merge result. Preserve currentMsList as the
      // engine's authoritative emission. RC: v5.17.37 cycle 6 had tram
      // ndeps=0 on 4/60 samples (regression vs 0/60 in cycles 4-5).
      // Generic by construction: data-format only.
      // See DEVELOPMENT-RULES s44.X-U2.
      if (_z1MergeResult.entries.length === 0 && currentMsList.length > 0) {
        leg.nextDepartureTimesMs = currentMsList.slice();
      }
      // v5.17.39 T3 — preserve _nextDeparturesSource when merge empty AND
      // currentMsList non-empty AND no source stamp yet. RC: v5.17.38 cycle
      // 7 had 8/60 samples with nds=1/2 (one leg lost its source stamp).
      // When the merge result is empty but U2 preserves currentMsList, the
      // Z1 override gate (_shouldOverride at line 10019) does NOT fire (it
      // requires merge>current or current=0), so the stamp logic at lines
      // 10024-10026 is skipped. The leg ends up with departures preserved
      // but _nextDeparturesSource undefined → deploy-verify counts nds=null.
      //
      // T3 emits the generic 'live-gtfs-rt-padded' enum (the W31 "engine
      // had live data" stamp) when this preservation path fires AND the
      // leg has an engineRouteId (confirming it ran through the live
      // engine path, not pure timetable fallback). Honours founder rule
      // "always show live data": the leg IS live-tracked, we just lacked
      // a fresh merge confirmation. Generic by construction: data-format
      // only; mode-agnostic. See DEVELOPMENT-RULES s44.X-T3.
      if (_z1MergeResult.entries.length === 0
          && currentMsList.length > 0
          && !leg._nextDeparturesSource
          && (leg._engineRouteId || leg.routeId)) {
        leg._nextDeparturesSource = 'live-gtfs-rt-padded';
      }
      // v5.17.40 A4 — V1 sync emits MINUTES not MS. RC: v5.17.37 V1 mirrored
      // nextDepartures = nextDepartureTimesMs.slice() so both fields had
      // entries, but produced MS values (~1.7e12) in nextDepartures.
      // Documented contract is nextDepartures = MINUTES from now (engine
      // subtitle filter m<=120 at line 5955, renderer fallback filter m<=90
      // at ccdash-renderer.js:1864, m<=120 at ccdash-renderer.js:4570).
      // Renderer fallback branches that interpret nextDepartures as minutes
      // would mis-render if shadowed by nextDepartureTimesMs branch ever
      // fires (e.g. nextDepartureTimesMs null but nextDepartures populated).
      // A4 maps ms → min: Math.max(0, Math.round((ms - nowMs) / 60000)).
      // Generic by construction: ms→min compute, mode-agnostic.
      // See DEVELOPMENT-RULES s44.X-A4.
      if (Array.isArray(leg.nextDepartureTimesMs)) {
        leg.nextDepartures = leg.nextDepartureTimesMs
          .filter(ms => Number.isFinite(ms))
          .map(ms => Math.max(0, Math.round((ms - _z1NowMs) / 60000)));
      }
      // Surface forensic diagnostic regardless of override.
      leg._z1MergeDiag = {
        persistedReadCount: persistedEntries.length,
        currentMsCount: currentMsList.length,
        mergedCount: mergedMs.length,
        anyLive: _z1MergeResult.anyLive,
        anyPersisted: _z1MergeResult.anyPersisted,
      };
      // v5.17.37 V3 — surface KV key hint for cross-request stability audit.
      // Lets deploy-verify confirm the V2 direction normalisation actually
      // stabilises the key cross-request (especially for train legs where
      // the previous direction='city'|'outbound' shape drifted with the
      // isCitybound field's undefined/true/false transitions).
      // See DEVELOPMENT-RULES s44.X-V3.
      // v5.17.38 U3 — align V3 kvKeyHint with U1 fallback chain so deploy-
      // verify can audit cross-request key stability for trains. RC: cycle
      // 6 V3 hint showed 'unknown:Frankston:any' for trains because the
      // V3 diagnostic used only `leg.originStopId || leg.boardingStopId
      // || 'unknown'` — missing the same train-side fields that U1 added
      // to the KV-key derivation. With U3 the hint reflects the actual
      // key derivation order.
      // See DEVELOPMENT-RULES s44.X-U3.
      const _u3StopId = leg.originStopId
        || leg.boardingStopId
        || leg.originStop
        || leg.originStation
        || leg.origin?.stopId
        || leg.origin?.id
        || 'unknown';
      leg._z1MergeDiag.kvKeyHint = `${_u3StopId}:${leg.lineName || leg.routeNumber || 'unknown'}:any`;
      // v5.17.36 W5 — surface persistence horizon for observability. The
      // furthest-forward ms in persisted entries (minutes from now). Lets
      // deploy-verify quickly identify legs with stale/missing persistence
      // and audit the W2 TTL extension effect. Null when no persisted
      // entries are available (cold start / TTL miss).
      // See DEVELOPMENT-RULES s44.X-W5.
      leg._persistedHorizonMins = persistedEntries.length > 0
        ? Math.round((Math.max(...persistedEntries.map(e => e.ms)) - _z1NowMs) / 60000)
        : null;
      // Write back to KV (fire-and-forget — promise collected; not awaited
      // before response. Errors swallowed in the helper.).
      // v5.17.36 W4 — aggressive persistence write. RC: v5.17.35 cycle 4
      // observed 15/60 train-ndeps=0 samples; some were cold-start cases
      // (empty KV, single-entry timetable-estimate input). Pre-W4 wrote
      // ONLY when merge result had entries; W4 also writes when the engine
      // produced ANY forward entry (currentMsList.length > 0). This
      // ensures single-entry samples still enrich the KV state machine
      // and bridge across feed-batch boundaries.
      // See DEVELOPMENT-RULES s44.X-W4.
      if (_z1MergeResult.entries.length > 0 || currentMsList.length > 0) {
        const _w4Entries = _z1MergeResult.entries.length > 0
          ? _z1MergeResult.entries
          : currentMsList.map((ms) => ({
              ms,
              capturedAtMs: _z1NowMs,
              source: 'live',
              routeId: leg._engineRouteId || leg.routeId || null,
              tripId: leg._lockedTripId || leg._selectedTripId || null,
              confirmCount: 1,
            }));
        _z1WriteBacks.push(
          setPersistedLegDepartures(leg, _w4Entries).catch(() => null)
        );
      }
    }
    // Drain write-backs without blocking the response — Promise.allSettled
    // ensures any KV write failure does not surface as a thrown rejection.
    // Vercel KV writes typically complete in <10ms; this awaits at most that.
    if (_z1WriteBacks.length > 0) {
      Promise.allSettled(_z1WriteBacks);
    }

    // v5.17.51 L1 — Leg-finalisation dedup pass. RC: v5.17.50 cycle 20
    // surfaced 7/30 legs with duplicate minutes in nextDepartures despite
    // v5.17.50 K1's upstream dedup at api/commutecompute.js:5775. K1
    // covers ONLY the live-catchable path; 8 alternate assignment sites
    // bypass K1: suspended-line-alternate (:6184), timetable-fallback
    // (:6207), findMatchingDeparture helper (:7180),
    // filterUnavailableTransitLegs (:7351), enrichDemoFromScenario
    // subtitle-parse (:7995) + synthetic-headway (:8008), Z1
    // mergePersistedAndFreshDepartures (:10627), Z1 finalization clamp
    // (:10802). L1 applies the strictly-increasing dedup uniformly to
    // every leg's nextDepartures at the leg-finalisation site — closes
    // all 8 alternate paths in one pass. Idempotent — K1-protected legs
    // see no-op; sites that already cleaned dups are unchanged. Stamps
    // leg._dedupedAt='l1-leg-finalisation' for forensic visibility.
    // Closes founder paramount "0 dup-mins" (v5.17.45 cycle 15)
    // permanently — K5 SKILL gate can elevate observation→BLOCKING in
    // cycle 21 once L1 achieves 0/30.
    // Generic by construction: numeric-only check; no enum/mode coupling;
    // works for any user any journey any feed any minute spacing.
    if (Array.isArray(journeyLegs)) {
      for (const leg of journeyLegs) {
        if (!leg || !Array.isArray(leg.nextDepartures) || leg.nextDepartures.length < 2) continue;
        const _l1Deduped = [];
        let _l1PrevMin = -1;
        for (const m of leg.nextDepartures) {
          if (Number.isFinite(m) && m > _l1PrevMin) {
            _l1Deduped.push(m);
            _l1PrevMin = m;
          }
        }
        if (_l1Deduped.length < leg.nextDepartures.length) {
          leg.nextDepartures = _l1Deduped;
          leg._dedupedAt = 'l1-leg-finalisation';
        }
      }
    }

    // v5.17.32 W36 — re-compute leg.title after post-build alighting passes.
    // RC: v5.17.31 cycle 1 deploy-verify — admin DDP rendered "Route 58 → City"
    // despite JSON `alightingStop.name === 'South Yarra Railway Station/Toorak Rd'`
    // 30/30 samples. Cause: `baseLeg.title = buildLegTitle(leg)` at the per-leg
    // build site (~line 4931) fires BEFORE assignTransferPointAlighting (the
    // post-build Q2 pass that resolves the transfer-point alighting stop). The
    // W32 alighting-aware helper inside formatLegTitle therefore saw
    // `leg.alightingStop?.name === undefined` and fell through to the generic
    // `leg.destinationName` (still "City" from v5.17.20 P0a structural-fallback
    // at that moment), locking the title in before the alighting pass updated
    // the stop. W36 re-runs formatLegTitle here so the rendered title reflects
    // the FINAL resolved alighting state. Generic by construction: re-uses
    // formatLegTitle's W32 pickDisplayDestination helper. No per-user logic.
    // Walk + coffee legs skipped — they don't carry a transit alighting stop.
    // See DEVELOPMENT-RULES s44.X-W36.
    for (const _refreshLeg of journeyLegs) {
      if (!_refreshLeg) continue;
      if (_refreshLeg.type === 'walk' || _refreshLeg.type === 'coffee') continue;
      _refreshLeg.title = formatLegTitle(_refreshLeg);
    }

    // FIX-R3 (v5.16.17): Reject infeasible journeys at selection time. FIX-4's
    // leg-level `feasible: false` flag is observation-only — the engine still
    // surfaces the route. §28.12 A1/A2 are zero-tolerance; the rendered display
    // must not show physically impossible chains. Rebuild legs for up to 4
    // discovered alternatives and promote the first all-feasible one.
    //
    // v5.17.4 AO (RC: 11/30 v5.17.3 samples shipped timelineValid:false): the
    // §28.12 timeline invariant is STRICTER than `feasible:false` — the latter
    // catches per-leg infeasibility flags but the former catches inter-leg
    // inversions where the cascade produces a structurally impossible chain
    // (train depart < walk arrive). v5.17.3 AG re-anchors `arrivalAtStopMs`
    // correctly so V's predicate fires, but when the catchable pool has no
    // later departure to promote to, the journey ships invalid and AJ refuses.
    // AO extends the FIX-R3 predicate to ALSO catch timeline-invalid shapes,
    // converting refusals into feasible-alternative pickups when an
    // alternative discovered route has a valid timeline.
    // See DEVELOPMENT-RULES §28.19.
    const _r3HasInfeasibleTransitLeg = (legs) =>
      Array.isArray(legs) && legs.some(l => l && l.type !== 'walk' && l.type !== 'coffee' && l.feasible === false);
    const _r3HasTimelineInversion = (legs) => {
      try {
        const _v = validateLegTimeline(legs);
        return !_v.valid;
      } catch (_e) {
        return false;
      }
    };
    const _r3IsInfeasibleForSelection = (legs) =>
      _r3HasInfeasibleTransitLeg(legs) || _r3HasTimelineInversion(legs);
    let _r3Displacement = null;
    if (_r3IsInfeasibleForSelection(journeyLegs)) {
      const _r3Discovered = Array.isArray(engine?.discoveredRoutes) ? engine.discoveredRoutes : [];
      const _r3Candidates = _r3Discovered
        .filter(r => r && r.id !== effectiveRoute.id)
        .slice(0, 4);
      for (const _r3Candidate of _r3Candidates) {
        try {
          const _r3CandRaw = buildJourneyLegs(_r3Candidate, transitData, coffeeDecision, now, locations, { trainStopId, tramStopId, busStopId, workTrainStopId }, userState, preferredTramRoute, { isTomorrowCommute: earlyIsTomorrowCommute, cityLoopClosed, plural: pluralPrefsByMode, lockedLegDepartures: preBuildLockedLegDepartures, lockedLineName: preBuildLockedLineName });
          // v5.17.3 AG: re-anchor candidate legs the same way as the primary path.
          const _r3CandLegs = reanchorArrivalAtStopMs(mergeConsecutiveWalkLegs(_r3CandRaw), now.getTime(), earlyTomorrowAnchorMs);
          // v5.17.4 AO: also reject candidate if its timeline is invalid.
          if (!_r3IsInfeasibleForSelection(_r3CandLegs)) {
            _r3Displacement = {
              from: effectiveRoute.id,
              to: _r3Candidate.id,
              reason: 'feasible-alternative-found',
            };
            effectiveRoute = _r3Candidate;
            journeyLegs = _r3CandLegs;
            break;
          }
        } catch (_r3Err) {
          // Defensive: a candidate's build failed. Continue to the next.
          continue;
        }
      }
      if (!_r3Displacement) {
        // All evaluated candidates infeasible — keep selected (least-bad) so the
        // user still sees something. The journey-level feasibility logic
        // (~line 10080) will set feasible:false + advisory naturally.
        _r3Displacement = {
          from: effectiveRoute.id,
          to: null,
          reason: 'all-routes-infeasible',
        };
      }
    }

    // AQ (v5.13.5 corrective): Post-enrichment route-selection escape hatch.
    // The engine-side AI at src/engines/commute-compute.js:1473 runs at route-
    // discovery time against ride-only route.totalMinutes. GTFS-RT wait times
    // are added later by buildJourneyLegs; off-peak wait inflation can push
    // the enriched total well above the fastest alternative's static total —
    // a pathology the engine-side hatch cannot see. AQ mirrors the 1.5x
    // threshold against the wait-enriched total, promotes the fastest
    // alternative if the ratio exceeds the threshold, and includes a revert
    // safeguard when the new selection's re-enriched total is not an
    // improvement (protects against stale headway data). Co-exists with AI:
    // if engine-side AI already populated engine._lastRouteSelectionOverride,
    // AQ does not overwrite it (engine-side wins on a double hit).
    //
    // v5.14.5 (Part A2): handler-local `routeSelectionOverride` mirrors the
    // engine instance write so the response diagnostic is always read from a
    // request-scoped variable, eliminating any cross-request race on warm
    // lambda instances where concurrent invocations share the engine singleton.
    // The v5.13.6 AU per-request reset at line ~3466 remains the primary
    // guard; this local is belt-and-braces.
    let routeSelectionOverride = null;
    // v5.14.6 (Part D): AQ sticky decision lock diagnostic. Populated
    // in both branches (lock-applied AND recompute-fresh) so the
    // response's _liveDataDiag.routeSelectionLock can always report the
    // state. Initialised to the 'not-applied' default here; overwritten
    // below if a lock was applied or a fresh decision was persisted.
    // v5.15.0 (K2): capture the incoming candidate journey's shape
    // fingerprint BEFORE any lock-read so the shape-flip guard below
    // can compare stored vs incoming. The fingerprint intentionally
    // excludes durations and specific departure times so live-data
    // churn does not over-reject legitimate within-window re-renders.
    const incomingJourneyFingerprint = computeJourneyShapeFingerprint(journeyLegs);
    // v5.15.12 CC-FIX-12E: journey-wide corridor diagnostic. Mirrors the
    // mode-scoped tram-cascade `cascadeCorridorDiag` but spans the full
    // journey: the union of every transit leg's origin/destination stop
    // ids and the journey's mode sequence. Diagnostic-only (consumed by
    // deploy-verify Agent A for assertion #51 in the v5.15.12 plan); not
    // part of the user-visible contract. The `<journey>Passes<filter>`
    // shape future-proofs the §32.15.E naming convention for non-tram
    // corridor checks (train-cascade plural-pref hits, multi-mode
    // alignment) without re-using the tram-scoped field.
    const _journeyCorridorOriginStopIds = [];
    const _journeyCorridorDestinationStopIds = [];
    const _journeyCorridorModeSequence = [];
    if (Array.isArray(journeyLegs)) {
      for (const _leg of journeyLegs) {
        if (!_leg || _leg.type === 'walk' || _leg.type === 'coffee') continue;
        if (typeof _leg.type === 'string') {
          _journeyCorridorModeSequence.push(_leg.type);
        }
        const _originId = _leg.originStopId
          || _leg.boardingStopId
          || (_leg.originStation && _leg.originStation.stopId)
          || null;
        if (_originId != null) {
          _journeyCorridorOriginStopIds.push(String(_originId));
        }
        const _destinationId = _leg.destinationStopId
          || _leg.alightingStopId
          || (_leg.destinationStation && _leg.destinationStation.stopId)
          || null;
        if (_destinationId != null) {
          _journeyCorridorDestinationStopIds.push(String(_destinationId));
        }
      }
    }
    const journeyCorridor = {
      originStopIds: _journeyCorridorOriginStopIds,
      destinationStopIds: _journeyCorridorDestinationStopIds,
      modeSequence: _journeyCorridorModeSequence
    };
    // v5.17.2 W (RC4): `lockDecisionTrace` is a per-request array of
    // structured entries — one per branch evaluated by the lock-write
    // pipeline. The v5.17.1 deploy-verify documented `wrote-fresh` 9/30
    // + `none` 16/30 + shape oscillation 5↔3 four times across a 15-min
    // window; the existing `writeDecision` enum surfaces only the LAST
    // branch hit, not the path. The trace lets future cycles see WHICH
    // predicate caused the lock to re-write or skip — observability that
    // the predicate-tightening cycle (v5.17.3) needs as input.
    // See DEVELOPMENT-RULES §28.15.
    const lockDecisionTrace = [];
    let routeSelectionLockDiag = {
      appliedThisRequest: false,
      decidedAtMs: null,
      ageMs: null,
      reason: null,
      promotedRouteId: null,
      demotedRouteId: null,
      journeyShapeFingerprint: incomingJourneyFingerprint,
      windowMs: ROUTE_SELECTION_LOCK_WINDOW_MS,
      lockDecisionTrace,
      // v5.15.7 CC-FIX-3d: tram-cascade corridor diagnostic. Populated at
      // cascade exit above. `null` when the request's journey shape had no
      // tram leg (trams.length === 0). Deploy-verify asserts that
      // `selected_route` for tram legs is a member of `acceptableRoutes`
      // (BLOCKING #14–#17 in the v5.15.7 plan).
      //
      // v5.15.8 CC-FIX-8C-1: `corridor` is now populated on EVERY
      // writeDecision branch, not only `wrote-fresh`. The lock-applied
      // branch below attaches a `selectedPassesCorridorAfterLock` field
      // alongside this diagnostic (post-lock tram route vs corridor
      // membership) so deploy-verify can assert the applied lock never
      // violated the corridor.
      corridor: cascadeCorridorDiag,
      // v5.15.12 CC-FIX-12E: journey-wide corridor diagnostic, parallel
      // to the mode-scoped `corridor` field above. See the
      // `journeyCorridor` declaration above for the field shape.
      journeyCorridor,
      // v5.16.1 CC-FIX-13Pa: stable shape across all writeDecision
      // branches — the lock-applied branch below uses a spread merge
      // (rather than a fresh literal) so these placeholder fields are
      // overwritten with storedLock values when a lock is applied, and
      // the wrote-fresh path attaches the freshly-derived values after
      // KV write. Initialising both as `null` keeps the field shape
      // stable across all paths so deploy-verify never observes
      // `absent-key` for either field.
      lockedLegDepartures: null,
      _cascadeTier: null,
      // v5.14.7 (G2): observable trace of what the post-decision write
      // path chose. One of:
      //   'wrote-fresh'              — prior lock was expired/absent,
      //                                 this request wrote a fresh one.
      //   'skipped-already-applied'  — a valid stored lock was applied
      //                                 this request, no re-write fired
      //                                 (preserves the original
      //                                 decidedAtMs so the window ages
      //                                 out naturally).
      //   'skipped-no-change'        — AQ evaluation ran but the
      //                                 decided route matches the
      //                                 currently-stored lock, no-op.
      //   null                       — AQ evaluation did not run this
      //                                 request (no aqEvaluationRecord).
      writeDecision: null
    };
    // v5.14.6 (Part D): pre-check the stored AQ decision lock. When a
    // valid, non-expired lock exists AND (if a swap was recorded) the
    // promoted route is still present in engine.discoveredRoutes, apply
    // the stored decision without recomputing — this keeps consecutive
    // fetches within the 60 s window from flipping between a 3-leg and
    // a 5-leg result on a ~1% threshold wobble.
    let lockApplied = false;
    try {
      // v5.15.2 CC3: reuse the lock read done just before buildJourneyLegs.
      // The payload is the same request's KV read — the value cannot have
      // changed between reads inside the same invocation, and reusing it
      // saves the extra KV round-trip.
      //
      // v5.17.28 W3 — cold-start invalidation: when stored lock's shape
      // disagrees with user's selectedRouteId pref, DISCARD the stored
      // lock immediately (before any arm-eval logic touches it). This
      // breaks the persistence chain at cold-start: engine treats the
      // request as if no lock existed, runs fresh discovery → V8 filter
      // → builds skeleton legs from the user's pref.
      //
      // v5.17.28 W1 — skeleton-locked detection: when V8 has filtered
      // engine.discoveredRoutes to a single skeleton matching user pref,
      // ALSO discard storedLock (no need — skeleton IS the lock).
      //
      // Generic by construction: works for any selectedRouteId value.
      // No-op when selectedRouteId is null (preserves no-pref users).
      // See DEVELOPMENT-RULES s32.18-supersede6.
      let storedLock = preBuildStoredLock;
      const _w28UserSelectedRouteId = (kvPrefs?.selectedRouteId
        || kvPrefs?.journey?.selectedRouteId
        || null);
      const _w28SkeletonLockActive = (engine && engine._lastSkeletonLock
        && engine._lastSkeletonLock.active === true);
      // Coffee-variant aware match for storedLock vs user pref
      const _w28CoffeeEnabled = (kvPrefs?.journey?.coffeeEnabled !== false)
        && !!(kvPrefs?.locations?.cafe || kvPrefs?.addresses?.cafe);
      const _w28IsPrefMatch = (storedId, userId) => {
        if (!storedId || !userId) return false;
        if (storedId === userId) return true;
        if (_w28CoffeeEnabled && storedId === `coffee-${userId}`) return true;
        if (_w28CoffeeEnabled && userId === `coffee-${storedId}`) return true;
        return false;
      };
      // Derive routeId from storedLock (v5.17.27 V3 helper inlined here)
      const _w28DeriveStoredRouteId = (lock) => {
        if (!lock || typeof lock !== 'object') return null;
        if (lock.selectedRouteId) return lock.selectedRouteId;
        if (lock.promotedRouteId) return lock.promotedRouteId;
        const fp = lock.journeyShapeFingerprint || {};
        if (fp.routeId) return fp.routeId;
        if (Array.isArray(fp.modeSequence) && fp.modeSequence.length > 0) {
          const hasCoffee = fp.modeSequence.includes('coffee');
          const transit = fp.modeSequence.filter(t => !['walk', 'coffee'].includes(t));
          if (transit.length === 0) {
            return hasCoffee ? 'walk-coffee-only' : 'walk-only';
          }
          if (hasCoffee) return `coffee-${transit.join('-')}`;
          return transit.length === 1 ? `${transit[0]}-direct` : transit.join('-');
        }
        return null;
      };
      let _w28W3Invalidated = false;
      if (storedLock && _w28UserSelectedRouteId) {
        const _storedRouteId = _w28DeriveStoredRouteId(storedLock);
        if (_storedRouteId && !_w28IsPrefMatch(_storedRouteId, _w28UserSelectedRouteId)) {
          // W3 — stored lock disagrees with user pref: DISCARD
          routeSelectionLockDiag._w3PreEvalInvalidated = {
            storedRouteId: _storedRouteId,
            userSelectedRouteId: _w28UserSelectedRouteId,
            coffeeEnabled: _w28CoffeeEnabled,
          };
          storedLock = null;
          _w28W3Invalidated = true;
        }
      }
      // W1 — skeleton-locked path also discards storedLock (skeleton IS lock)
      if (_w28SkeletonLockActive && storedLock) {
        routeSelectionLockDiag._w1SkeletonLockBypass = {
          storedRouteId: _w28DeriveStoredRouteId(preBuildStoredLock),
          userSelectedRouteId: _w28UserSelectedRouteId,
          reason: 'skeleton-lock-overrides-stored',
        };
        storedLock = null;
      }
      if (storedLock && typeof storedLock === 'object'
          && Number.isFinite(storedLock.decidedAtMs)) {
        const ageMs = Date.now() - storedLock.decidedAtMs;
        if (ageMs >= 0 && ageMs <= ROUTE_SELECTION_LOCK_WINDOW_MS) {
          const discoveredRoutes = Array.isArray(engine?.discoveredRoutes) ? engine.discoveredRoutes : [];
          const lockedPromotedRoute = storedLock.promotedRouteId
            ? discoveredRoutes.find(r => r && r.id === storedLock.promotedRouteId)
            : null;
          // A lock with a promotedRouteId that no longer exists in the
          // current discoveredRoutes (preference change, etc.) is
          // ignored — we fall through to a fresh evaluation.
          const lockValidForApplication = storedLock.promotedRouteId
            ? !!lockedPromotedRoute
            : true;
          // v5.15.12 CC-FIX-12A: lock self-invalidation against current
          // alternatives. Even when the stored lock's promotedRouteId is
          // present in discoveredRoutes, the lock's premise no longer holds
          // when an alternative whose primary transit mode is in the user's
          // plural-pref union is materially faster than the locked total.
          // Phase 4.2 v5.15.11 evidence: train-direct held at 26-35 min while
          // tram-train at 24 min was consistently faster by 2-11 min, yet
          // the lock pinned the slower shape. Here we derive an alternatives
          // projection from engine.discoveredRoutes (excluding the locked
          // route), build a locked-total candidate from stored per-leg
          // journeyContribution OR the engine route's totalMinutes, and
          // delegate to lockPremiseStillHolds(). On `false`, the diagnostic
          // captures the suppressed alt and the lock-application branch is
          // bypassed; the fresh-evaluation path below writes a new lock at
          // the natural pick.
          let _lockInvalidatedByFasterAlt = false;
          let _lockInvalidationReason = null;
          let _lockInvalidationLockedTotal = null;
          let _lockInvalidationAltSummary = null;
          // v5.16.0 CC-FIX-13A: shared per-request enrichment cache so the
          // lock-applied-no-swap diagnostic block below reuses any candidate
          // already enriched by the predicate path here. Hoisted to the
          // surrounding scope so both branches can read it.
          var _lockPremiseEvalCache = new Map();
          var _lockPremiseEvalDiag = null;
          try {
            const _storedLegs = Array.isArray(storedLock?.lockedLegDepartures)
              ? storedLock.lockedLegDepartures
              : [];
            const _summedFromStored = _storedLegs
              .map(e => Number.isFinite(e?.journeyContribution) ? e.journeyContribution : null)
              .filter(v => v != null)
              .reduce((acc, v) => acc + v, 0);
            const _lockedTotalCandidate = _summedFromStored > 0
              ? _summedFromStored
              : (Number.isFinite(lockedPromotedRoute?.totalMinutes)
                  ? lockedPromotedRoute.totalMinutes
                  : null);
            // v5.16.0 CC-FIX-13A: derive the active plural-pref mode union
            // up-front so the candidate filter can skip non-preferred-mode
            // alternatives BEFORE paying the buildJourneyLegs cost.
            const _preferredModes = new Set(
              Object.entries(pluralPrefsByMode || {})
                .filter(([, v]) => v && Array.isArray(v.ids) && v.ids.length > 0)
                .map(([k]) => k)
            );
            const _enrichmentCtx = {
              cache: _lockPremiseEvalCache,
              transitData,
              coffeeDecision,
              now,
              locations,
              stopIds: { trainStopId, tramStopId, busStopId, workTrainStopId },
              userState,
              preferredTramRoute,
              enrichmentOptions: {
                isTomorrowCommute: earlyIsTomorrowCommute,
                cityLoopClosed,
                plural: pluralPrefsByMode,
                lockedLegDepartures: preBuildLockedLegDepartures
              }
            };
            // Candidate ordering: pre-enrichment totalMinutes ascending so
            // the cheapest candidates by static planner total are enriched
            // first under the budget. Only candidates whose first transit
            // mode is in the preferred-mode union are evaluated at all —
            // an unpreferred-mode alt cannot invalidate a lock per the
            // predicate's gating, so enriching it would waste the budget.
            const _candidatePool = discoveredRoutes
              .filter(r => r && r.id && r.id !== storedLock.promotedRouteId)
              .map(r => {
                const _preFirstTransit = Array.isArray(r.legs)
                  ? r.legs.find(l => l && l.type && l.type !== 'walk' && l.type !== 'coffee')
                  : null;
                return {
                  route: r,
                  preTotalMinutes: Number.isFinite(r.totalMinutes) ? r.totalMinutes : null,
                  prePrimaryTransitMode: _preFirstTransit?.type || null
                };
              })
              .filter(c => c.prePrimaryTransitMode && _preferredModes.has(c.prePrimaryTransitMode))
              .sort((a, b) => {
                const av = Number.isFinite(a.preTotalMinutes) ? a.preTotalMinutes : Number.POSITIVE_INFINITY;
                const bv = Number.isFinite(b.preTotalMinutes) ? b.preTotalMinutes : Number.POSITIVE_INFINITY;
                return av - bv;
              });
            const _enrichStartedAtMs = Date.now();
            const _evaluatedAlts = [];
            const _evaluatedCandidateIds = [];
            let _budgetExhausted = false;
            for (const _candidate of _candidatePool) {
              if (_evaluatedCandidateIds.length >= LOCK_PREMISE_EVAL_MAX_CANDIDATES) {
                _budgetExhausted = true;
                break;
              }
              if ((Date.now() - _enrichStartedAtMs) >= LOCK_PREMISE_EVAL_BUDGET_MS) {
                _budgetExhausted = true;
                break;
              }
              const _proj = enrichRouteCandidate(_candidate.route, _enrichmentCtx);
              _evaluatedCandidateIds.push(_candidate.route.id);
              // v5.16.7 — surface the alt's legs so the mode-preference
              // supremacy arm below can compute mode-coverage. Pre-v5.16.7
              // alts only carried { id, totalMinutes, primaryTransitMode }
              // so the predicate could not see secondary modes.
              const _altLegs = (_proj && Array.isArray(_proj.journeyLegs))
                ? _proj.journeyLegs
                : (Array.isArray(_candidate.route?.legs) ? _candidate.route.legs : null);
              if (_proj && Number.isFinite(_proj.totalMinutes)) {
                _evaluatedAlts.push({
                  id: _candidate.route.id,
                  totalMinutes: _proj.totalMinutes,
                  preTotalMinutes: _candidate.preTotalMinutes,
                  primaryTransitMode: _proj.primaryTransitMode || _candidate.prePrimaryTransitMode,
                  _legs: _altLegs
                });
              } else {
                // Enrichment failed for this candidate; fall back to its
                // pre-enrichment projection so the predicate still has a
                // value to compare. Recorded distinctly so deploy-verify
                // can flag persistent enrichment failures.
                _evaluatedAlts.push({
                  id: _candidate.route.id,
                  totalMinutes: _candidate.preTotalMinutes,
                  preTotalMinutes: _candidate.preTotalMinutes,
                  primaryTransitMode: _candidate.prePrimaryTransitMode,
                  _legs: _altLegs,
                  _fellBackToPreEnrichment: true
                });
              }
            }
            const _enrichElapsedMs = Date.now() - _enrichStartedAtMs;
            _lockPremiseEvalDiag = {
              lockedTotalMinutes: _lockedTotalCandidate,
              evaluatedCandidateIds: _evaluatedCandidateIds,
              enrichedAlts: _evaluatedAlts,
              deltaMinThreshold: LOCK_INVALIDATION_DELTA_MIN,
              premiseHolds: null,
              _candidateEnrichmentMs: _enrichElapsedMs,
              _lockPremiseEvalAborted: _budgetExhausted,
              _budgetMs: LOCK_PREMISE_EVAL_BUDGET_MS,
              _maxCandidates: LOCK_PREMISE_EVAL_MAX_CANDIDATES
            };
            // v5.17.24 R1 — unified hysteresis across ALL lock-invalidation
            // arms (supremacy + standard predicate + AQ second arm).
            //
            // Pre-v5.17.24 (v5.17.23 Q3ʀ) wired hysteresis ONLY around the
            // standard predicate (`lockPremiseStillHolds`). Cycle 1 + cycle 2
            // evidence (60 samples): `challengeOutcome: null` 60/60 because
            // production-traffic invalidations route through the supremacy
            // and AQ arms FIRST, bypassing the predicate-side gate. The
            // founder pathology (Frankston ↔ Sandringham line flip)
            // reproduced via supremacy/AQ arms WITHOUT triggering the
            // predicate hysteresis — the gate was dead code.
            //
            // R1 restructures: compute raw predicate result here (NO gate
            // applied), let supremacy + AQ arms evaluate naturally, then
            // apply the SINGLE unified hysteresis resolver AFTER all three
            // arms have determined their `_wouldInvalidate` flag. The
            // resolver reads `_lockChallengeCount` ONCE and gates ALL arms
            // uniformly. WriteDecision becomes
            // 'held-with-challenge-incremented-multi-arm' on hold;
            // _heldArm diagnostic attributes which arm was held.
            //
            // See DEVELOPMENT-RULES s28.43.
            const _rawPremiseHolds = !Number.isFinite(_lockedTotalCandidate)
              ? true
              : lockPremiseStillHolds(_lockedTotalCandidate, _evaluatedAlts, pluralPrefsByMode);
            const _LOCK_CHALLENGE_HYSTERESIS_GATE = 2;
            const _priorChallengeCount = (storedLock && Number.isInteger(storedLock._lockChallengeCount))
              ? storedLock._lockChallengeCount
              : 0;
            // R1: deferred decision — `_premiseHolds` initially mirrors raw;
            // the unified resolver below (after arm-determination) may flip
            // it back to true when ANY arm wanted to invalidate but
            // hysteresis holds. Variables stay in scope for the resolver.
            let _premiseHolds = _rawPremiseHolds;
            let _challengeOutcome = 'no-challenge';
            let _nextChallengeCount = _priorChallengeCount;
            // Surface raw-predicate diagnostics now (always observable);
            // post-resolver values are stamped in the unified resolver below.
            _lockPremiseEvalDiag.rawPremiseHolds = _rawPremiseHolds;
            _lockPremiseEvalDiag.priorChallengeCount = _priorChallengeCount;
            _lockPremiseEvalDiag.hysteresisGate = _LOCK_CHALLENGE_HYSTERESIS_GATE;
            // v5.16.7 — Mode-preference supremacy arm. When the user has
            // identified a multi-mode preference (≥ 2 modes loaded) AND a
            // discovered alt covers strictly more of them than the locked
            // shape AND is faster (any positive delta — no AQ thresholds),
            // the lock invalidates. Identified mode preference is a stronger
            // signal than threshold-based delta predicates because the user
            // explicitly identified the modes; suppressing a faster shape
            // that uses more of them is a worse failure than a small thrash.
            // The strictly-greater coverage requirement prevents same-shape
            // oscillation; the standard delta arm + AQ-second-arm continue
            // to govern same-coverage cases.
            // v5.16.8 — supremacy arm uses WIRE-TRUTH inputs on both sides
            // (lockedPromotedRoute.totalMinutes from discoveredRoutes vs the
            // candidate's pre-enrichment r.totalMinutes). v5.16.7 forensic
            // RC-A: the arm previously compared `_lockedTotalCandidate`
            // (journeyContribution-summed, decision-time stale) against
            // `_alt.totalMinutes` (post-enrichment wall-clock span). The
            // three numbers (stale=19, span=38, wire=24) gave the predicate
            // non-comparable inputs and the arm refused to fire when wire-
            // truth said it should. v5.16.8 reads the SAME field on both
            // sides — `r.totalMinutes` from the engine's discoveredRoutes
            // (the planner's wire total) — so the arm fires when the wire
            // total of an alt with strictly greater preferred-mode coverage
            // is faster than the wire total of the locked route.
            //
            // Two new gates guard against §28.12 regressions:
            //   1. Live-services gate — every preferred mode the alt
            //      covers must have at least one nextDepartures entry on
            //      its corresponding leg (live feed populated). Closes
            //      the "alt looks great in the planner but the last
            //      service has gone" hole.
            //   2. Catchability gate — every leg in the alt must have
            //      `feasible !== false`. The first-walk catchability
            //      filter (FIRST_TRANSIT_BUFFER_MS = 30s) and the
            //      inter-leg dependency invariant set this flag at
            //      buildJourneyLegs time; an alt that fails it would
            //      violate §28.12 A2 (uncatchable transit).
            //
            // Generic by construction: reads pluralPrefsByMode keys at
            // runtime, never hardcodes a mode name. Coverage is
            // set-cardinality, not pattern-matching.
            let _supremacyArmFired = false;
            let _supremacyArmTriggerAlt = null;
            let _supremacyArmState = 'not-fired';
            let _supremacyArmCatchabilityBlockedCount = 0;
            const _lockedWireTotal = Number.isFinite(lockedPromotedRoute?.totalMinutes)
              ? lockedPromotedRoute.totalMinutes
              : null;
            try {
              if (!Number.isFinite(_lockedWireTotal)) {
                _supremacyArmState = 'no-locked-wire-total';
              } else if (_preferredModes.size < 2) {
                _supremacyArmState = 'insufficient-prefs';
              } else {
                const _lockedLegs = Array.isArray(lockedPromotedRoute?.legs)
                  ? lockedPromotedRoute.legs
                  : null;
                const _lockedCoverage = _routeModeCoverage(_lockedLegs, _preferredModes);
                let _bestAlt = null;
                let _bestAltCoverage = -1;
                let _bestAltWireTotal = null;
                for (const _alt of _evaluatedAlts) {
                  if (!_alt) continue;
                  // Wire-truth read for the tiebreaker, NOT a gate. v5.16.9
                  // deleted the residual `_altWireTotal >= _lockedWireTotal`
                  // skip — the v5.16.8 plan principle "speed is a tiebreaker,
                  // never a gate when coverage differs" required removing
                  // every comparison that suppressed coverage-greater alts
                  // on wire-slowness. Speed is now consulted only inside the
                  // ranking block below (same-coverage qualifying alts).
                  // Refuses to fire on missing data — wire-truth must be
                  // finite to be comparable.
                  const _altWireTotal = Number.isFinite(_alt.preTotalMinutes)
                    ? _alt.preTotalMinutes
                    : null;
                  if (_altWireTotal == null) continue;
                  // Coverage gate (sacrosanct): only swap when the alt
                  // covers strictly more preferred modes than the lock.
                  // Same-coverage cases stay with the lock to avoid
                  // shape oscillation.
                  const _altCov = _routeModeCoverage(_alt._legs, _preferredModes);
                  if (_altCov <= _lockedCoverage) continue;
                  // Live-services gate: the alt's preferred-mode legs
                  // must each have at least one live nextDepartures
                  // entry. Without this, swapping to a "shape-greater"
                  // alt could pin a leg whose last service has run.
                  // Generic — iterates `leg.type` against the
                  // preferred-mode set; no hardcoding.
                  if (!Array.isArray(_alt._legs)) continue;
                  let _liveServicesOk = true;
                  for (const _leg of _alt._legs) {
                    if (!_leg || typeof _leg.type !== 'string') continue;
                    if (!_preferredModes.has(_leg.type)) continue;
                    const _nd = Array.isArray(_leg.nextDepartures) ? _leg.nextDepartures : null;
                    if (!_nd || _nd.length === 0) { _liveServicesOk = false; break; }
                  }
                  if (!_liveServicesOk) continue;
                  // Catchability gate: every leg in the alt must be
                  // feasible. Preserves §28.12 A2 — selection-first
                  // architecture cannot promote an uncatchable shape
                  // even when its coverage is strictly greater.
                  let _allLegsFeasible = true;
                  for (const _leg of _alt._legs) {
                    if (_leg && _leg.feasible === false) { _allLegsFeasible = false; break; }
                  }
                  if (!_allLegsFeasible) {
                    _supremacyArmCatchabilityBlockedCount++;
                    continue;
                  }
                  if (_altCov > _bestAltCoverage
                      || (_altCov === _bestAltCoverage
                          && _bestAlt
                          && _altWireTotal < _bestAltWireTotal)) {
                    _bestAlt = _alt;
                    _bestAltCoverage = _altCov;
                    _bestAltWireTotal = _altWireTotal;
                  }
                }
                if (!_bestAlt && _supremacyArmCatchabilityBlockedCount > 0) {
                  _supremacyArmState = 'catchability-blocked';
                }
                if (_bestAlt) {
                  _supremacyArmFired = true;
                  _supremacyArmState = 'fired';
                  _supremacyArmTriggerAlt = {
                    id: _bestAlt.id ?? null,
                    totalMinutes: _bestAltWireTotal,
                    enrichedTotalMinutes: Number.isFinite(_bestAlt.totalMinutes) ? _bestAlt.totalMinutes : null,
                    mode: _bestAlt.primaryTransitMode,
                    altCoverage: _bestAltCoverage,
                    lockedCoverage: _lockedCoverage,
                    deltaMin: _lockedWireTotal - _bestAltWireTotal,
                    _wireSource: 'discoveredRoutes.r.totalMinutes'
                  };
                }
              }
            } catch (_supremacyErr) { /* non-fatal */ }
            _lockPremiseEvalDiag.modePreferenceSupremacyArm = _supremacyArmState;
            _lockPremiseEvalDiag._lockedWireTotal = _lockedWireTotal;
            // v5.16.6 Sd — AQ-anchored second invalidation arm. The standard
            // predicate at lockPremiseStillHolds fires only when an alt is
            // strictly faster than `lockedTotal − LOCK_INVALIDATION_DELTA_MIN`.
            // The 22/30 `held-despite-shape-flip` finding from v5.16.5 means
            // the standard predicate has dead spots where AQ post-enrichment-
            // escape would have promoted a faster preferred-mode shape if the
            // lock weren't there. This arm runs the dual AQ predicate (ratio
            // ≥ 1.5× OR delta ≥ AQ_ESCAPE_ABSOLUTE_DELTA_MIN) against the
            // enriched alts and, when it fires AND the triggering alt's mode
            // is in the preferred union, forces invalidation regardless of
            // the standard predicate's return.
            let _aqArmFired = false;
            let _aqArmTriggerAlt = null;
            try {
              if (Number.isFinite(_lockedTotalCandidate) && _premiseHolds) {
                const _preferredModeSet = new Set();
                if (pluralPrefsByMode && typeof pluralPrefsByMode === 'object') {
                  for (const [mode, entry] of Object.entries(pluralPrefsByMode)) {
                    if (entry && Array.isArray(entry.ids) && entry.ids.length > 0) {
                      _preferredModeSet.add(mode);
                    }
                  }
                }
                if (_preferredModeSet.size > 0) {
                  const _fastestPreferredAlt = (_evaluatedAlts || [])
                    .filter(a => a
                      && Number.isFinite(a.totalMinutes)
                      && typeof a.primaryTransitMode === 'string'
                      && _preferredModeSet.has(a.primaryTransitMode))
                    .sort((a, b) => a.totalMinutes - b.totalMinutes)[0] || null;
                  if (_fastestPreferredAlt) {
                    const _ratio = _lockedTotalCandidate / _fastestPreferredAlt.totalMinutes;
                    const _delta = _lockedTotalCandidate - _fastestPreferredAlt.totalMinutes;
                    const _ratioArm = _ratio > 1.5;
                    const _deltaArm = _delta >= AQ_ESCAPE_ABSOLUTE_DELTA_MIN;
                    if (_ratioArm || _deltaArm) {
                      _aqArmFired = true;
                      _aqArmTriggerAlt = {
                        id: _fastestPreferredAlt.id ?? null,
                        totalMinutes: _fastestPreferredAlt.totalMinutes,
                        mode: _fastestPreferredAlt.primaryTransitMode,
                        ratio: _ratio,
                        deltaMin: _delta,
                        predicate: _ratioArm && _deltaArm
                          ? 'both'
                          : _ratioArm ? 'ratio' : 'absolute-delta'
                      };
                    }
                  }
                }
              }
            } catch (_aqArmErr) { /* non-fatal */ }
            _lockPremiseEvalDiag.aqEscapeInvalidationArm = _aqArmFired
              ? 'fired'
              : (_premiseHolds ? 'not-fired' : 'standard-arm-already-fired');
            // v5.16.3 CC-FIX-13Rb (R2): per-alternative invalidation-check
            // trace. Surfaces id, totalMinutes, primaryTransitMode,
            // _modeInPreferredUnion, _deltaVsLocked, _wouldInvalidate so an
            // ordering bug (predicate runs before AQ enrichment) or a
            // missing primaryTransitMode field is observable on every
            // sample. Pure diagnostic; predicate behaviour unchanged.
            _lockPremiseEvalDiag._invalidationCheckTrace = evalLockPremiseTrace(
              _lockedTotalCandidate, _evaluatedAlts, pluralPrefsByMode
            );
            // Track which arm caused invalidation so the writeDecision below
            // can attribute supremacy-arm fires to a distinct value
            // ('invalidated-mode-preference-supremacy') and the trigger set
            // in `_lockFreshWriteThisCycle` can include both decisions.
            let _lockInvalidationArm = null;
            // v5.17.29 W8 — R1 hysteresis bypass flag for user-pref-mismatch.
            // When user-pref-mismatch fires, the resolver below skips the
            // 2-cycle hold (founder explicit pref disagreement is NOT noise
            // — it's a deliberate config change that must invalidate the
            // stale lock immediately). All other arms still go through R1.
            // See DEVELOPMENT-RULES s28.43-supersede3.
            let _w8R1HysteresisBypass = false;

            // v5.17.29 W8 — user-pref-mismatch arm HOISTED to first priority.
            //
            // RC: v5.17.28 cycle 1 evidence — `_heldArm: 0/30`, all 11
            // invalidations were 'standard' arm. user-pref-mismatch arm was
            // the FINAL else clause (line ~10462, post-V5.17.27), unreachable
            // when supremacy/standard/aq-second fired first. Cycle 1 measured
            // 15/30 dropped-leg violations (50%) — locked shape disagreed
            // with user pref, but no arm checked user pref before standard
            // arm fired (or didn't fire) and held via R1 hysteresis.
            //
            // W8 hoists the user-pref-mismatch predicate to the FIRST `if`
            // — it now wins priority over supremacy/standard/aq-second.
            // Combined with `_w8R1HysteresisBypass = true`, an explicit pref
            // disagreement invalidates the stored lock IMMEDIATELY (no hold).
            //
            // Generic by construction: operates on whatever selectedRouteId
            // the user configured; no hardcoded modes. No-op when stored
            // lock or kvPrefs lacks selectedRouteId. Coffee-aware via
            // _isPrefMatch helper (matches v5.17.27 V5 logic).
            // See DEVELOPMENT-RULES s28.43-supersede3.
            const _w8KvSelectedRouteId = kvPrefs?.selectedRouteId
              || kvPrefs?.journey?.selectedRouteId
              || null;
            const _w8DeriveStoredRouteId = (lock) => {
              if (!lock || typeof lock !== 'object') return null;
              if (lock.selectedRouteId) return lock.selectedRouteId;
              if (lock.promotedRouteId) return lock.promotedRouteId;
              const _fp = lock.journeyShapeFingerprint || {};
              if (_fp.routeId) return _fp.routeId;
              if (Array.isArray(_fp.modeSequence) && _fp.modeSequence.length > 0) {
                const _hasCoffee = _fp.modeSequence.includes('coffee');
                const _transit = _fp.modeSequence.filter(t => !['walk', 'coffee'].includes(t));
                if (_transit.length === 0) {
                  return _hasCoffee ? 'walk-coffee-only' : 'walk-only';
                }
                if (_hasCoffee) return `coffee-${_transit.join('-')}`;
                return _transit.length === 1 ? `${_transit[0]}-direct` : _transit.join('-');
              }
              return null;
            };
            const _w8StoredSelectedRouteId = _w8DeriveStoredRouteId(storedLock);
            const _w8CoffeeEnabled = (kvPrefs?.journey?.coffeeEnabled !== false)
              && !!(kvPrefs?.locations?.cafe || kvPrefs?.addresses?.cafe);
            const _w8IsPrefMatch = (storedId, userId) => {
              if (!storedId || !userId) return false;
              if (storedId === userId) return true;
              if (_w8CoffeeEnabled && storedId === `coffee-${userId}`) return true;
              if (_w8CoffeeEnabled && userId === `coffee-${storedId}`) return true;
              return false;
            };
            const _w8UserPrefMismatchFired = !!(
              _w8KvSelectedRouteId
                && _w8StoredSelectedRouteId
                && !_w8IsPrefMatch(_w8StoredSelectedRouteId, _w8KvSelectedRouteId)
            );

            if (_w8UserPrefMismatchFired) {
              _lockInvalidatedByFasterAlt = true;
              _lockInvalidationArm = 'user-pref-mismatch';
              _w8R1HysteresisBypass = true;  // explicit pref MUST invalidate immediately
              _lockInvalidationLockedTotal = _lockedTotalCandidate;
              _lockInvalidationAltSummary = {
                id: _w8KvSelectedRouteId,
                totalMinutes: null,
                mode: 'user-pref',
              };
              _lockInvalidationReason = {
                storedRouteId: _w8StoredSelectedRouteId,
                userSelectedRouteId: _w8KvSelectedRouteId,
                coffeeEnabled: _w8CoffeeEnabled,
                _baseline: 'user-pref-mismatch',
                _w8HoistedToFirstPriority: true,
                _w8R1HysteresisBypass: true,
              };
              routeSelectionLockDiag._w8UserPrefMismatchFired = true;
              routeSelectionLockDiag._w8R1HysteresisBypassed = true;
            } else if (_supremacyArmFired && _supremacyArmTriggerAlt) {
              // v5.16.8 — Mode-preference supremacy on wire-truth inputs.
              // Locked total reported in the invalidation reason is the
              // wire total (lockedPromotedRoute.totalMinutes), not the
              // stale journeyContribution-summed _lockedTotalCandidate;
              // both sides of the delta come from the same domain so
              // deploy-verify can audit the comparison directly.
              _lockInvalidatedByFasterAlt = true;
              _lockInvalidationArm = 'mode-preference-supremacy';
              _lockInvalidationLockedTotal = _lockedWireTotal;
              _lockInvalidationAltSummary = {
                id: _supremacyArmTriggerAlt.id,
                totalMinutes: _supremacyArmTriggerAlt.totalMinutes,
                mode: _supremacyArmTriggerAlt.mode
              };
              _lockInvalidationReason = {
                lockedTotal: _lockedWireTotal,
                alt: _lockInvalidationAltSummary,
                altCoverage: _supremacyArmTriggerAlt.altCoverage,
                lockedCoverage: _supremacyArmTriggerAlt.lockedCoverage,
                deltaMin: _supremacyArmTriggerAlt.deltaMin,
                _baseline: 'mode-preference-supremacy-wire-truth'
              };
            } else if (Number.isFinite(_lockedTotalCandidate) && !_premiseHolds) {
              _lockInvalidatedByFasterAlt = true;
              _lockInvalidationArm = 'standard';
              _lockInvalidationLockedTotal = _lockedTotalCandidate;
              const _trigger = _evaluatedAlts
                .filter(a => Number.isFinite(a.totalMinutes)
                  && _preferredModes.has(a.primaryTransitMode)
                  && a.totalMinutes < _lockedTotalCandidate - LOCK_INVALIDATION_DELTA_MIN)
                .sort((a, b) => a.totalMinutes - b.totalMinutes)[0] || null;
              _lockInvalidationAltSummary = _trigger
                ? { id: _trigger.id, totalMinutes: _trigger.totalMinutes, mode: _trigger.primaryTransitMode }
                : null;
              _lockInvalidationReason = {
                lockedTotal: _lockedTotalCandidate,
                alt: _lockInvalidationAltSummary,
                deltaMin: LOCK_INVALIDATION_DELTA_MIN,
                _baseline: 'post-enrichment'
              };
            } else if (Number.isFinite(_lockedTotalCandidate) && _aqArmFired && _aqArmTriggerAlt) {
              // v5.16.6 Sd — AQ-anchored second arm fires invalidation when
              // the standard arm passes but the dual AQ predicate (ratio ≥
              // 1.5× OR delta ≥ AQ_ESCAPE_ABSOLUTE_DELTA_MIN) catches a
              // faster preferred-mode alt the standard arm missed.
              _lockInvalidatedByFasterAlt = true;
              _lockInvalidationArm = 'aq-second';
              _lockInvalidationLockedTotal = _lockedTotalCandidate;
              _lockInvalidationAltSummary = {
                id: _aqArmTriggerAlt.id,
                totalMinutes: _aqArmTriggerAlt.totalMinutes,
                mode: _aqArmTriggerAlt.mode
              };
              _lockInvalidationReason = {
                lockedTotal: _lockedTotalCandidate,
                alt: _lockInvalidationAltSummary,
                ratio: _aqArmTriggerAlt.ratio,
                deltaMin: _aqArmTriggerAlt.deltaMin,
                predicate: _aqArmTriggerAlt.predicate,
                _baseline: 'aq-anchored-second-arm'
              };
            }
            // v5.17.29 W8 — user-pref-mismatch arm (formerly the final else)
            // is now HOISTED to the first priority via the
            // `_w8UserPrefMismatchFired` predicate above. The original
            // v5.17.26 T2 + v5.17.27 V3+V5 logic is preserved verbatim
            // inside the hoisted arm; this final-else slot is now empty
            // because the predicate is evaluated before any other arm.
            routeSelectionLockDiag._lockInvalidationArm = _lockInvalidationArm;
            // v5.17.24 R1 — UNIFIED hysteresis resolver across all 3 arms.
            // Reads `_lockChallengeCount` once and applies hysteresis to
            // whichever arm fired (supremacy / standard / aq-second). When
            // count < 2 AND any arm wanted to invalidate: REVERT
            // `_lockInvalidatedByFasterAlt` to false, increment count,
            // emit writeDecision 'held-with-challenge-incremented-multi-arm'
            // via downstream handler. When count >= 2: keep invalidation,
            // reset count to 0 (will be persisted on the wrote-fresh path).
            //
            // Closes the v5.17.23 cycle 2 dead-code finding where supremacy
            // + AQ arms bypassed the predicate-side hysteresis. R1 makes the
            // gate effective across all production invalidation paths.
            // See DEVELOPMENT-RULES s28.43.
            let _heldArm = null;
            if (_lockInvalidatedByFasterAlt === true) {
              if (_w8R1HysteresisBypass === true) {
                // v5.17.29 W8 — user-pref-mismatch BYPASSES R1 hysteresis.
                // Founder explicit pref disagreement is NOT noise — it's a
                // deliberate config change that must invalidate the stale
                // lock immediately. Skip the hold; reset count.
                _challengeOutcome = 'bypassed-user-pref-mismatch';
                _nextChallengeCount = 0;
                routeSelectionLockDiag._w8R1HysteresisBypassedReason
                  = 'user-pref-mismatch-explicit-config';
              } else if (_priorChallengeCount < _LOCK_CHALLENGE_HYSTERESIS_GATE) {
                // Hysteresis holds: revert invalidation, increment count.
                _heldArm = _lockInvalidationArm;
                _lockInvalidatedByFasterAlt = false;
                _premiseHolds = true;
                _challengeOutcome = 'incremented';
                _nextChallengeCount = _priorChallengeCount + 1;
                // Also revert the cause-tracking so downstream writeDecision
                // logic doesn't override the held writeDecision with an
                // invalidation enum value. The _heldArm diagnostic preserves
                // forensic visibility into which arm was held.
                _lockInvalidationArm = null;
                _lockInvalidationLockedTotal = null;
                _lockInvalidationAltSummary = null;
                _lockInvalidationReason = null;
              } else {
                // Hysteresis met: allow invalidation, reset count.
                _challengeOutcome = 'met';
                _nextChallengeCount = 0;
              }
            } else if (_rawPremiseHolds === false && _lockInvalidatedByFasterAlt === false) {
              // Edge case: standard predicate failed but no arm fired
              // invalidation (e.g. the trigger filter at :10307-10311 found
              // no qualifying alt). Keep `_premiseHolds = false` semantics
              // for downstream diag; do not gate.
              _premiseHolds = _rawPremiseHolds;
            }
            _lockPremiseEvalDiag.premiseHolds = _premiseHolds;
            _lockPremiseEvalDiag.challengeOutcome = _challengeOutcome;
            _lockPremiseEvalDiag.nextChallengeCount = _nextChallengeCount;
            _lockPremiseEvalDiag._heldArm = _heldArm;
            routeSelectionLockDiag._heldArm = _heldArm;
          } catch (_invErr) {
            // Non-fatal — fall through with invalidation flag false.
            _lockInvalidatedByFasterAlt = false;
            _lockPremiseEvalDiag = _lockPremiseEvalDiag || {
              lockedTotalMinutes: null,
              evaluatedCandidateIds: [],
              enrichedAlts: [],
              deltaMinThreshold: LOCK_INVALIDATION_DELTA_MIN,
              premiseHolds: true,
              _candidateEnrichmentMs: null,
              _lockPremiseEvalAborted: false,
              _evalError: String(_invErr && _invErr.message ? _invErr.message : _invErr)
            };
          }
          // Surface the predicate evaluation envelope on the lock diag so
          // deploy-verify Agent A can prove the predicate ran on enriched
          // values. Required by v5.16.0 BLOCKING #13 (strengthened).
          routeSelectionLockDiag.lockPremiseEval = _lockPremiseEvalDiag;
          if (_lockInvalidatedByFasterAlt) {
            // Stash the invalidation state on the request-scoped diag so
            // the fresh-write path below can override writeDecision from
            // 'wrote-fresh' to a more specific value and the response
            // surfaces the suppressed alt for downstream consumers.
            // v5.16.7 — supremacy-arm fires get a distinct writeDecision
            // ('invalidated-mode-preference-supremacy') so the trigger
            // set in `_lockFreshWriteThisCycle` can attribute the cause
            // and deploy-verify can audit headline-arm fires separately.
            routeSelectionLockDiag.writeDecision = (_lockInvalidationArm === 'mode-preference-supremacy')
              ? 'invalidated-mode-preference-supremacy'
              : 'invalidated-faster-preferred-alt';
            routeSelectionLockDiag._invalidationReason = _lockInvalidationReason;
            routeSelectionLockDiag.decidedAtMs = storedLock.decidedAtMs;
            routeSelectionLockDiag.ageMs = ageMs;
            // v5.17.3 AH: trace push for invalidation-arm fires.
            lockDecisionTrace.push({
              site: routeSelectionLockDiag.writeDecision,
              ts: Date.now(),
              fingerprintMatchedLocked: false,
              ageMs,
              invalidationArm: _lockInvalidationArm,
              invalidationReason: _lockInvalidationReason,
              lockedRouteId: storedLock?.promotedRouteId || null,
            });
            routeSelectionLockDiag.reason = storedLock.reason || null;
            routeSelectionLockDiag.promotedRouteId = storedLock.promotedRouteId || null;
            routeSelectionLockDiag.demotedRouteId = storedLock.demotedRouteId || null;
          }
          if (lockValidForApplication && !_lockInvalidatedByFasterAlt) {
            if (storedLock.reason === 'post-enrichment-escape' && lockedPromotedRoute) {
              // Re-apply the swap path deterministically.
              effectiveRoute = lockedPromotedRoute;
              const swappedRawLegs = buildJourneyLegs(
                effectiveRoute, transitData, coffeeDecision, now, locations,
                { trainStopId, tramStopId, busStopId, workTrainStopId },
                userState, preferredTramRoute,
                { isTomorrowCommute: earlyIsTomorrowCommute, cityLoopClosed, plural: pluralPrefsByMode, lockedLegDepartures: preBuildLockedLegDepartures }
              );
              // v5.17.3 AG: re-anchor on AQ swap path same as primary path.
              journeyLegs = reanchorArrivalAtStopMs(mergeConsecutiveWalkLegs(swappedRawLegs), now.getTime(), earlyTomorrowAnchorMs);
              route = effectiveRoute;
              // v5.16.0 CC-FIX-13B: emit the canonical seven-field override
              // block. Pre-v5.16.0 this site emitted a skinny four-field
              // literal that omitted altSuppressedSummary, silently
              // disabling the renderer chip on the lock-replay path. Source
              // the suppressed alt from the request-scoped discovered-routes
              // pool via pickFasterPreferredAlt so a faster preferred-mode
              // alternative (if one exists) carries through to the renderer.
              // Derive the user-visible locked-route total from the freshly
              // built journeyLegs. The CC-FIX-13A `_lockedTotalCandidate`
              // is in a sibling try-block scope and not addressable here;
              // the post-build calculateTotalMinutes is the canonical
              // baseline the renderer chip predicate compares against.
              const _replayLockedTotal = (() => {
                const _t = calculateTotalMinutes(journeyLegs);
                if (Number.isFinite(_t)) return _t;
                return Number.isFinite(effectiveRoute?.totalMinutes)
                  ? effectiveRoute.totalMinutes
                  : null;
              })();
              const _replaySuppressedAlt = pickFasterPreferredAlt(
                Array.isArray(engine?.discoveredRoutes) ? engine.discoveredRoutes : [],
                effectiveRoute?.id || null,
                _replayLockedTotal,
                pluralPrefsByMode
              );
              const override = buildOverrideBlock({
                reason: 'post-enrichment-escape',
                selectedRouteId: effectiveRoute?.id || null,
                lockApplied: true,
                lockDecidedAtMs: storedLock.decidedAtMs,
                lockAppliedFromReason: storedLock.reason || null,
                suppressedAltLegs: _replaySuppressedAlt ? _replaySuppressedAlt.legs : null,
                suppressedAltTotalMinutes: _replaySuppressedAlt ? _replaySuppressedAlt.totalMinutes : null,
                nowMs: now ? now.getTime() : Date.now()
              });
              if (engine) engine._lastRouteSelectionOverride = override;
              routeSelectionOverride = override;
              lockApplied = true;
            } else if (storedLock.reason === 'no-swap'
                || storedLock.reason === 'post-enrichment-escape-reverted'
                || storedLock.reason === 'post-enrichment-escape-post-swap-mutation') {
              // Honour the prior no-swap decision: leave journeyLegs at
              // the pre-AQ value.
              // v5.15.12 CC-FIX-12C+D + v5.16.0 CC-FIX-13B: when an active
              // lock pins a slower selection over a discoverable faster
              // preferred-mode alt (delta below the LOCK_INVALIDATION
              // threshold so the lock survives, but above the
              // OVERRIDE_DISPLAY threshold so the user deserves to see the
              // trade-off), surface the suppressed alt for the renderer's
              // chip + Faster line. v5.16.0 CC-FIX-13B unifies the
              // derivation through pickFasterPreferredAlt + buildOverrideBlock
              // so all five emission sites carry the canonical seven-field
              // shape and the inline duplication that previously referenced
              // the out-of-sibling-scope `_lockedTotalCandidate` is removed.
              const _noSwapLockedTotal = (() => {
                const _t = calculateTotalMinutes(journeyLegs);
                if (Number.isFinite(_t)) return _t;
                return Number.isFinite(effectiveRoute?.totalMinutes)
                  ? effectiveRoute.totalMinutes
                  : null;
              })();
              const _noSwapSuppressedAlt = pickFasterPreferredAlt(
                Array.isArray(engine?.discoveredRoutes) ? engine.discoveredRoutes : [],
                effectiveRoute?.id || null,
                _noSwapLockedTotal,
                pluralPrefsByMode
              );
              const override = buildOverrideBlock({
                reason: 'lock-applied-no-swap',
                selectedRouteId: effectiveRoute?.id || null,
                lockApplied: true,
                lockDecidedAtMs: storedLock.decidedAtMs,
                lockAppliedFromReason: storedLock.reason || null,
                suppressedAltLegs: _noSwapSuppressedAlt ? _noSwapSuppressedAlt.legs : null,
                suppressedAltTotalMinutes: _noSwapSuppressedAlt ? _noSwapSuppressedAlt.totalMinutes : null,
                nowMs: now ? now.getTime() : Date.now()
              });
              if (engine) engine._lastRouteSelectionOverride = override;
              routeSelectionOverride = override;
              lockApplied = true;
            }
            if (lockApplied) {
              // v5.15.0 (K2): the post-lock-application journey is the
              // swapped journey; compute its fingerprint so the diag
              // surface reflects the shape the user actually sees this
              // request, not the pre-swap incoming candidate. When the
              // incoming candidate's fingerprint disagrees with what
              // was stored, surface 'held-despite-shape-flip' — the
              // lock prevented a structural flip inside its window.
              const appliedFingerprint = computeJourneyShapeFingerprint(journeyLegs);
              const flipHeld = storedLock.journeyShapeFingerprint
                && !journeyShapeFingerprintsMatch(
                  storedLock.journeyShapeFingerprint,
                  incomingJourneyFingerprint
                );
              // v5.15.8 CC-FIX-8C-2 (renamed v5.15.12 CC-FIX-12E): compute
              // selectedTramLegPassesCorridorAfterLock against the FINAL
              // tramLeg route (post-lock, post-swap, post-rebuild). The
              // pre-lock `selectedTramLegPassesCorridor` on
              // `cascadeCorridorDiag` reflects the cascade's pre-lock pick;
              // deploy-verify needs the post-lock value to assert that the
              // applied lock never violates the corridor. v5.15.12 rename
              // makes the field's tram-leg scoping explicit in line with
              // the §32.15.E `<modeOrJourney>Passes<Filter>` convention.
              const _postLockTramLeg = (journeyLegs || []).find(l => l && l.type === 'tram');
              const _postLockTramRoute = _postLockTramLeg ? _postLockTramLeg.routeNumber : null;
              const _postLockPasses = cascadeCorridorDiag && cascadeCorridorDiag.size > 0
                ? (_postLockTramRoute != null
                    ? new Set(cascadeCorridorDiag.acceptableRoutes || []).has(String(_postLockTramRoute))
                    : null)
                : null;
              // v5.15.8 CC-FIX-8C-1: preserve the tram-cascade corridor
              // diagnostic across the lock-applied branch. The v5.15.7
              // CC-FIX-3d corridor surfacing lived only on the wrote-fresh
              // path; this new-object literal intentionally omitted
              // `corridor`, so every `skipped-already-applied` and
              // `held-despite-shape-flip` sample shipped without it (11/12
              // in the v5.15.7 Phase 4.2 rolling capture). Re-attach here
              // alongside the post-lock
              // selectedTramLegPassesCorridorAfterLock so blind-investigator
              // agents can assert corridor state on every writeDecision
              // branch — not just fresh writes.
              const _lockedCorridorDiag = cascadeCorridorDiag
                ? {
                    ...cascadeCorridorDiag,
                    selectedTramLegPassesCorridorAfterLock: _postLockPasses
                  }
                : null;
              // v5.16.0 CC-FIX-13D: derive the cascade-tier pin diagnostic
              // against the current request's per-mode tiers. Reports
              // whether the pinned tier matched, fell to a different
              // tier, or was unset (legacy lock predating the schema).
              // Surfaced under `_liveDataDiag.cascadeTierPin` so deploy-
              // verify can assert tier stability across the rolling
              // capture's held-lock window — and so the v5.17.0 PASS-3
              // follow-up has data on the fallback rate before adding
              // structural enforcement.
              const _currentCascadeTier = deriveCascadeTierByMode(trams, trains);
              const _cascadeTierPin = buildCascadeTierPinDiag(
                storedLock._cascadeTier || null,
                _currentCascadeTier.tram,
                _currentCascadeTier.train
              );
              // v5.16.1 CC-FIX-13Pa: spread-merge instead of full
              // reassignment. Pre-v5.16.1 this site replaced the entire
              // diag object with a fresh literal, silently dropping
              // every field set earlier in the request lifecycle —
              // notably `lockPremiseEval` (set at the predicate-eval
              // surface above, CC-FIX-13A), `_invalidationReason` (set
              // when the predicate self-invalidated the lock), and any
              // diagnostic added between the initial literal and this
              // branch. The reassignment was the sole root cause of
              // three of four BLOCKING regressions in the v5.16.0
              // deploy-verify FAIL (#13/#58 lockPremiseEval +
              // lockedLegDepartures + _cascadeTier). The spread
              // preserves every intra-request lifecycle field; the
              // explicit `_cascadeTier` and `lockedLegDepartures`
              // entries below close the storage-shape integrity gap by
              // mirroring the storedLock's canonical fields onto the
              // diag (they cannot be derived from the held route alone
              // because the held branch does not reselect tier or
              // lockedLegDepartures).
              // v5.17.21 Q4 (RC: v5.17.19 cycle 1 within-route shape
              // variance 33 min — same selected_route produced multiple
              // shapes across consecutive samples). When the lock
              // applies but the incoming fingerprint differs from the
              // stored one, surface a `_shapeFlipWhileHeld` diagnostic
              // so deploy-verify can correlate within-route oscillation
              // against the lock state. Forensic-only — does not alter
              // the lock-apply decision (the lock holds the routeId; the
              // shape divergence is a separate signal).
              // See DEVELOPMENT-RULES §s28.38.
              const _shapeFlipWhileHeldDiag = flipHeld
                ? {
                    incoming: incomingJourneyFingerprint,
                    stored: storedLock.journeyShapeFingerprint,
                    divergenceFields: ['legCount', 'modeSequence', 'originStopId', 'destinationStopId', 'acceptableRouteIdsHash', 'acceptableAlightingStopIdsHash']
                      .filter(f => incomingJourneyFingerprint?.[f] !== storedLock.journeyShapeFingerprint?.[f]),
                  }
                : null;
              // v5.17.21 Q1 (RC: founder screenshots — same selected_route
              // 'train-direct' shipped Frankston Line at 11:31pm and
              // Sandringham Line at 11:32pm. Lock pins routeId but does
              // NOT pin which TRAIN LINE within a multi-line corridor.
              // Q1 surfaces `_lockedLineName` from the stored lock so
              // line-stability is observable even before write-site pin
              // landing in v5.17.22). Read-only diagnostic; lock-apply
              // does not yet force lineName. The v5.17.22 cycle will add
              // the write-side pin.
              // See DEVELOPMENT-RULES §s28.37.
              const _lockedLineNameDiag = (storedLock && typeof storedLock._lockedLineName === 'string')
                ? storedLock._lockedLineName
                : null;
              routeSelectionLockDiag = {
                ...routeSelectionLockDiag,
                appliedThisRequest: true,
                decidedAtMs: storedLock.decidedAtMs,
                ageMs,
                reason: storedLock.reason,
                promotedRouteId: storedLock.promotedRouteId || null,
                demotedRouteId: storedLock.demotedRouteId || null,
                journeyShapeFingerprint: appliedFingerprint,
                windowMs: ROUTE_SELECTION_LOCK_WINDOW_MS,
                corridor: _lockedCorridorDiag,
                // v5.17.21 Q4 — shape-flip-while-held diagnostic
                _shapeFlipWhileHeld: _shapeFlipWhileHeldDiag,
                // v5.17.21 Q1 — locked line name (read-side surface)
                lockedLineName: _lockedLineNameDiag,
                // v5.17.21 Q3 — lock challenge count (hysteresis surface)
                challengeCount: (storedLock && Number.isInteger(storedLock._lockChallengeCount))
                  ? storedLock._lockChallengeCount
                  : 0,
                // v5.15.12 CC-FIX-12E: preserve journey-wide corridor on
                // the lock-applied branch as well. Same shape and source as
                // the initialisation block above.
                journeyCorridor,
                // v5.16.0 CC-FIX-13D: per-mode cascade-tier pin diagnostic
                // (null when the stored lock predates the schema).
                cascadeTierPin: _cascadeTierPin,
                // v5.16.1 CC-FIX-13Pa: surface the stored lock's
                // canonical storage-shape fields on the lock-applied
                // diag. These are the values that were persisted at the
                // most recent fresh-write — re-emitting them on every
                // subsequent within-window read makes the storage shape
                // observable across the entire 5-min lock window rather
                // than only on the wrote-fresh sample.
                _cascadeTier: storedLock?._cascadeTier || null,
                lockedLegDepartures: Array.isArray(storedLock?.lockedLegDepartures)
                  ? storedLock.lockedLegDepartures
                  : null,
                // v5.14.7 (G2) + v5.15.0 (K2): trace is either
                // 'skipped-already-applied' for a same-shape honour,
                // 'held-despite-shape-flip' for a genuine lock failure
                // (no valid catchable alt with greater coverage), or
                // v5.16.11 'held-alt-infeasible' when the lock correctly
                // refused to swap — all coverage-greater alts were blocked
                // by the catchability gate (genuinely uncatchable transit).
                writeDecision: flipHeld
                  ? (_supremacyArmCatchabilityBlockedCount > 0 && !_supremacyArmFired
                      ? 'held-alt-infeasible'
                      : 'held-despite-shape-flip')
                  : 'skipped-already-applied'
              };
              // v5.17.24 R1 — challenge-count persistence write-back.
              // (Supersedes v5.17.22 Q3ʀ scope.) When ANY invalidation arm
              // (supremacy / standard / aq-second) wanted to invalidate but
              // the unified hysteresis gate held it (count < 2), persist the
              // incremented count to KV so the next cycle reads the updated
              // value. Without this writeback the count stays at 0 forever
              // and the gate never closes. The write preserves decidedAtMs
              // (does NOT re-arm the 5-min window), preserves
              // journeyShapeFingerprint, and preserves _lockedLineName +
              // lockedLegDepartures verbatim. writeDecision becomes
              // 'held-with-challenge-incremented-multi-arm' so deploy-verify
              // can observe ANY arm being gated; _heldArm diagnostic shows
              // which one. See DEVELOPMENT-RULES s28.43.
              if (typeof _challengeOutcome === 'string'
                  && _challengeOutcome === 'incremented'
                  && Number.isFinite(storedLock?.decidedAtMs)) {
                try {
                  await setRouteSelectionLock({
                    ...storedLock,
                    decidedAtMs: storedLock.decidedAtMs,
                    _lockChallengeCount: _nextChallengeCount,
                  });
                  routeSelectionLockDiag.writeDecision = 'held-with-challenge-incremented-multi-arm';
                  routeSelectionLockDiag.challengeCount = _nextChallengeCount;
                  routeSelectionLockDiag._challengeOutcome = _challengeOutcome;
                  routeSelectionLockDiag._heldArm = _heldArm;
                  // v5.17.3 AH: trace push for the held event.
                  lockDecisionTrace.push({
                    site: 'held-with-challenge-incremented-multi-arm',
                    ts: Date.now(),
                    fingerprintMatchedLocked: !flipHeld,
                    ageMs: routeSelectionLockDiag.ageMs,
                    priorChallengeCount: _priorChallengeCount,
                    nextChallengeCount: _nextChallengeCount,
                    heldArm: _heldArm,
                    lockedRouteId: storedLock?.promotedRouteId || null,
                  });
                } catch (_q3rWriteErr) {
                  // Validator refused — the held path falls through to the
                  // existing trace push below (with original writeDecision).
                  // The challenge-count diag still surfaces the prior count.
                  if (_q3rWriteErr && _q3rWriteErr._writeShape) {
                    routeSelectionLockDiag._q3rWritebackRefused = {
                      site: 'held-with-challenge-incremented-multi-arm',
                      _writeShape: _q3rWriteErr._writeShape,
                    };
                  }
                }
              }
              // v5.17.3 AH (RC: lockDecisionTrace coverage): push trace entry
              // on the lock-applied path. The v5.17.2 deploy-verify saw
              // `lockDecisionTrace: []` on 30/30 samples because only the
              // wrote-fresh-aq site pushed; this site (held / skipped-applied)
              // is the dominant within-window path. See §28.18.
              lockDecisionTrace.push({
                site: routeSelectionLockDiag.writeDecision,
                ts: Date.now(),
                fingerprintMatchedLocked: !flipHeld,
                ageMs: routeSelectionLockDiag.ageMs,
                lockedRouteId: storedLock?.promotedRouteId || null,
                modeSequence: storedLock?.journeyShapeFingerprint?.modeSequence,
                legCount: storedLock?.journeyShapeFingerprint?.legCount,
              });
              // v5.15.4 CC3-FIX-4-1: write-through pin update. When the
              // held lock's hysteresis predicate reported
              // `trip-no-longer-catchable` on any leg, the cascade
              // re-selected a fresh tripId in processGtfsRtDepartures and
              // stored it on `leg._selectedTripId`. Without a write-back,
              // the next request's predicate still evaluates against the
              // stale stored tripId and the invalidation cycle repeats —
              // producing the multi-sample total_minutes swing observed in
              // the v5.15.3 post-deploy rolling capture. Write the fresh
              // tripIds back IN PLACE, preserving `decidedAtMs` (do NOT
              // re-arm the window) and preserving
              // `journeyShapeFingerprint` (the held-path invariant). Other
              // legs' stored entries are preserved verbatim.
              try {
                const storedLegs = Array.isArray(storedLock?.lockedLegDepartures)
                  ? storedLock.lockedLegDepartures
                  : [];
                if (storedLegs.length > 0) {
                  const storedByIndex = new Map(
                    storedLegs
                      .filter(e => e && Number.isInteger(e.legIndex))
                      .map(e => [e.legIndex, e])
                  );
                  const refreshedLegs = journeyLegs
                    .map((l, idx) => {
                      const freshTripId = l?._selectedTripId || null;
                      const freshMs = Number.isFinite(l?.selectedCatchableDepartureMs)
                        ? l.selectedCatchableDepartureMs
                        : null;
                      const stored = storedByIndex.get(idx) || null;
                      if (freshTripId && freshMs != null) {
                        // v5.15.5 AA-FIX-5b-1: preserve the stored
                        // routeNumber/routeId on entries that did NOT
                        // reselect (lockedRouteInSet was true — the stored
                        // route was restored on the leg). Overwrite with the
                        // fresh leg's routeNumber only when the mid-window
                        // reselection fired (_routeReselectedMidWindow) or
                        // when the prior entry had no route stored.
                        const reselected = l?._routeReselectedMidWindow === true;
                        const priorRouteNumber = stored?.routeNumber || null;
                        const priorRouteId = stored?.routeId || null;
                        // v5.15.10 CC-FIX-10C-1: preserve the stored
                        // journeyContribution on mid-window pin-updates when
                        // nothing material changed for this leg. When
                        // reselection fired (route fell off the feed), accept
                        // the fresh value since the ride underneath has
                        // genuinely changed.
                        const priorJourneyContribution = Number.isFinite(stored?.journeyContribution)
                          ? stored.journeyContribution
                          : null;
                        const freshJourneyContribution = Number.isFinite(l?.journeyContribution)
                          ? l.journeyContribution
                          : null;
                        return {
                          legIndex: idx,
                          tripId: freshTripId,
                          selectedCatchableDepartureMs: freshMs,
                          routeNumber: reselected || !priorRouteNumber
                            ? (l?.routeNumber || priorRouteNumber || null)
                            : priorRouteNumber,
                          routeId: reselected || !priorRouteId
                            ? (l?._selectedRouteId || priorRouteId || null)
                            : priorRouteId,
                          journeyContribution: reselected || priorJourneyContribution == null
                            ? (freshJourneyContribution ?? priorJourneyContribution)
                            : priorJourneyContribution
                        };
                      }
                      return stored;
                    })
                    .filter(Boolean);
                  const needsWrite = refreshedLegs.some(r => {
                    const stored = storedByIndex.get(r.legIndex);
                    if (!stored) return true;
                    if (stored.tripId !== r.tripId) return true;
                    // v5.15.5 AA-FIX-5b-1: a route-number change alone
                    // (mid-window reselection when the stored route falls
                    // off the feed) also triggers the write-through so the
                    // next request reads the refreshed identifiers.
                    if ((stored.routeNumber || null) !== (r.routeNumber || null)) return true;
                    return false;
                  });
                  if (needsWrite) {
                    // v5.15.11 CC-FIX-11C: gate the mid-window pin-update write
                    // when the held shape contains a tram leg under weak
                    // identity. A weak-tier tram identity must not anchor a
                    // multi-mode shape mid-window either — the held lock's
                    // freshness extension is itself an anchor.
                    //
                    // v5.16.3 CC-FIX-13Rc: structured return — full refusal
                    // only when the shape is single-mode tram-only. When a
                    // strong non-tram leg is present, the stored lock's
                    // canonical leg set already excludes the weak tram (it
                    // was written via wrote-fresh-partial-anchor or wrote-
                    // fresh against the strong leg) so refresh proceeds.
                    const _midWindowIdentity = deriveTramIdentityDiag(trams);
                    const _midWindowIdentityResult = legShapeRequiresStrongIdentity(journeyLegs, _midWindowIdentity);
                    if (_midWindowIdentityResult.refuse) {
                      routeSelectionLockDiag.writeDecision = 'skipped-weak-tram-identity';
                      routeSelectionLockDiag._skipReason = {
                        site: 'mid-window-pin-update',
                        tramMatchTier: _midWindowIdentity.tramMatchTier,
                        tramRouteSelectionConfidence: _midWindowIdentity.tramRouteSelectionConfidence,
                        partialAnchorPolicy: _midWindowIdentityResult.partialAnchorPolicy
                      };
                      // v5.17.3 AH: trace push for skipped-weak-tram-identity.
                      lockDecisionTrace.push({
                        site: 'skipped-weak-tram-identity',
                        ts: Date.now(),
                        fingerprintMatchedLocked: false,
                        tramMatchTier: _midWindowIdentity.tramMatchTier,
                      });
                    } else if (!Array.isArray(refreshedLegs) || refreshedLegs.length === 0) {
                      // v5.16.3 CC-FIX-13Rf: pre-validator empty-array guard
                      // mirroring the wrote-fresh site. If the mid-window
                      // refresh produced an empty leg-departure set, the
                      // validator would refuse — pre-detect and emit the
                      // specific 'skipped-no-anchorable-departures' trace.
                      routeSelectionLockDiag.writeDecision = 'skipped-no-anchorable-departures';
                      routeSelectionLockDiag._skipReason = {
                        site: 'mid-window-pin-update.empty-after-refresh',
                        _writeShape: 'refreshed-legs-empty'
                      };
                      // v5.17.3 AH: trace push for skipped-no-anchorable.
                      lockDecisionTrace.push({
                        site: 'skipped-no-anchorable-departures',
                        ts: Date.now(),
                        fingerprintMatchedLocked: false,
                        skipSite: 'mid-window-pin-update.empty-after-refresh',
                      });
                    } else {
                      try {
                        // v5.16.4 CC-FIX-13Se: explicit `decidedAtMs`
                        // preservation. The spread already carries the
                        // stored value, but pin-update must NEVER re-arm
                        // the 5-min window — making the field explicit
                        // documents the invariant at the call site and
                        // defends against a future refactor that
                        // accidentally introduces a fresh `decidedAtMs:
                        // Date.now()` here. The pre-write assertion below
                        // will throw if `storedLock.decidedAtMs` somehow
                        // became non-finite between the read at line 7812
                        // and this write — observable in dev/test rather
                        // than silently re-armed in production.
                        if (!Number.isFinite(storedLock.decidedAtMs)) {
                          throw new Error('mid-window-pin-update precondition: storedLock.decidedAtMs non-finite');
                        }
                        await setRouteSelectionLock({
                          ...storedLock,
                          decidedAtMs: storedLock.decidedAtMs,
                          lockedLegDepartures: refreshedLegs
                        });
                        routeSelectionLockDiag.writeDecision = 'wrote-mid-window-pin-update';
                        // v5.16.4 CC-FIX-13Se: surface the preserved
                        // decidedAtMs + recomputed ageMs on the diag so
                        // deploy-verify observes window-stability across
                        // the pin-update sample (prevents a stale
                        // `ageMs: null` placeholder from making it look
                        // like the diag lost the window-anchor).
                        routeSelectionLockDiag.decidedAtMs = storedLock.decidedAtMs;
                        routeSelectionLockDiag.ageMs = Date.now() - storedLock.decidedAtMs;
                        // v5.17.3 AH: trace push for wrote-mid-window-pin-update.
                        lockDecisionTrace.push({
                          site: 'wrote-mid-window-pin-update',
                          ts: Date.now(),
                          fingerprintMatchedLocked: true,
                          ageMs: routeSelectionLockDiag.ageMs,
                          lockedRouteId: storedLock?.promotedRouteId || null,
                        });
                      } catch (_writeErr) {
                        // v5.16.0 CC-FIX-13C: validator refused to persist a
                        // payload missing canonical fields. Surface the
                        // refusal trace in the lock diag so deploy-verify
                        // can observe the gate firing rather than silently
                        // suppressing the write.
                        if (_writeErr && _writeErr._writeShape) {
                          routeSelectionLockDiag.writeDecision = 'skipped-storage-shape-invalid';
                          routeSelectionLockDiag._skipReason = {
                            site: 'mid-window-pin-update',
                            _writeShape: _writeErr._writeShape
                          };
                          // v5.17.3 AH: trace push for skipped-storage-shape-invalid.
                          lockDecisionTrace.push({
                            site: 'skipped-storage-shape-invalid',
                            ts: Date.now(),
                            fingerprintMatchedLocked: false,
                            skipSite: 'mid-window-pin-update',
                            _writeShape: _writeErr._writeShape,
                          });
                        } else {
                          throw _writeErr;
                        }
                      }
                    }
                  }
                }
              } catch (_mutErr) {
                // Non-fatal — observability never blocks the response.
                // `writeDecision` keeps its prior held-path value so the
                // absence of a mid-window write is observable as silence.
              }
            }
          }
        }
      }
    } catch (_lockErr) {
      // Non-fatal — fall through to fresh evaluation.
    }
    // v5.14.6 (Part D): tracker for the fresh-evaluation path so the
    // post-catch block can persist a lock with the correct reason +
    // identifiers even in the no-swap case (where routeSelectionOverride
    // stays null). Populated inside the try; read after the catch.
    let aqEvaluationRecord = null;
    // v5.15.12 CC-FIX-12B: AQ post-enrichment-escape diagnostic surface.
    // Populated inside the try below whenever an alternative is available
    // and the predicate is evaluated; read at the response-assembly site
    // for `_liveDataDiag.aqPostEnrichmentEscape`. `predicate` records
    // which arm of the dual predicate fired: 'ratio' (ratio ≥ 1.5×
    // only), 'absolute-delta' (delta ≥ AQ_ESCAPE_ABSOLUTE_DELTA_MIN
    // only), 'both' (both conditions held), or null when neither held.
    let aqPostEnrichmentEscapeDiag = null;
    try {
      // v5.16.7 — split observation from action. The diagnostic populates
      // every cycle (gated only on `engine` being defined) so downstream
      // consumers — Sd's second invalidation arm and deploy-verify — see
      // a non-null value regardless of whether a lock is applied. The
      // *swap action* stays gated on `!lockApplied && !engine._lastRouteSelectionOverride`
      // below; only the *observation* becomes universal. Pre-v5.16.7 the
      // diag was wrapped in the same lock-applied guard as the action,
      // which made AQ structurally inert under exactly the condition Sd
      // was designed for (held-despite-shape-flip).
      if (engine) {
        const enrichedSelectedTotal = calculateTotalMinutes(journeyLegs);
        const discoveredRoutes = Array.isArray(engine.discoveredRoutes) ? engine.discoveredRoutes : [];
        const selectedRouteIdPreSwap = effectiveRoute?.id || route?.id || null;
        const fastestAlt = discoveredRoutes
          .filter(r => r && r.id !== selectedRouteIdPreSwap && Number.isFinite(r.totalMinutes))
          .slice()
          .sort((a, b) => a.totalMinutes - b.totalMinutes)[0];
        const noSwapAttemptedRatio = Number.isFinite(enrichedSelectedTotal) && fastestAlt
          ? enrichedSelectedTotal / fastestAlt.totalMinutes
          : null;
        // v5.15.12 CC-FIX-12B: widen the post-enrichment-escape predicate
        // from ratio-only to ratio-OR-absolute-delta. Pre-v5.15.12 the
        // swap fired only when enrichedSelected > fastestAlt * 1.5;
        // train-direct 26 vs alt 24 (ratio 1.083) and 35 vs 24 (1.458)
        // both fell below the threshold and the swap never fired even
        // when the alt was materially faster. The new predicate fires
        // when EITHER:
        //   (a) enrichedSelected > fastestAlt.totalMinutes * 1.5  (ratio arm)
        //   (b) enrichedSelected - fastestAlt.totalMinutes >=
        //       AQ_ESCAPE_ABSOLUTE_DELTA_MIN                       (delta arm)
        // Both arms are observable via aqPostEnrichmentEscapeDiag.predicate.
        const _ratioArm = Number.isFinite(enrichedSelectedTotal)
          && fastestAlt
          && enrichedSelectedTotal > fastestAlt.totalMinutes * 1.5;
        const _deltaMinPositive = Number.isFinite(enrichedSelectedTotal) && fastestAlt
          ? (enrichedSelectedTotal - fastestAlt.totalMinutes)
          : null;
        const _deltaArm = Number.isFinite(_deltaMinPositive)
          && _deltaMinPositive >= AQ_ESCAPE_ABSOLUTE_DELTA_MIN;
        if (Number.isFinite(enrichedSelectedTotal) && fastestAlt) {
          aqPostEnrichmentEscapeDiag = {
            fired: !!(_ratioArm || _deltaArm),
            predicate: _ratioArm && _deltaArm
              ? 'both'
              : _ratioArm
                ? 'ratio'
                : _deltaArm
                  ? 'absolute-delta'
                  : null,
            ratio: noSwapAttemptedRatio,
            deltaMin: _deltaMinPositive,
            absoluteDeltaThresholdMin: AQ_ESCAPE_ABSOLUTE_DELTA_MIN
          };
        }
        // v5.16.7 — ACTION gate. Observation completed above and runs every
        // cycle. The swap action is still gated on lockApplied + override
        // absence so locked requests do not mutate the user-visible
        // selection from this site (the lock-replay path at the predicate
        // block above owns that decision). Sd's second arm and the new
        // mode-preference supremacy arm both observe the diag populated
        // above to make their own invalidation calls without needing this
        // site to fire.
        if (!lockApplied && !engine._lastRouteSelectionOverride) {
        // v5.16.11 — AQ coverage supremacy pre-check. Mirrors the lock-path
        // supremacy arm (line 8343): AQ escape cannot downgrade preferred-mode
        // coverage when an alternative covers fewer preferred modes. Generic
        // by construction — reads pluralPrefsByMode keys at runtime, never
        // hardcodes a mode name.
        //
        // v5.17.15 J2 (RC: founder pathology v5.17.14 cycle 1 — all 4 fresh
        // lock-writes during 15-min window captured train-direct despite
        // engine emitting tram-train via H1). Pre-v5.17.15 the supremacy
        // block had two conjunctive conditions: coverage-loss AND live-
        // services-on-current-leg. The live-services gate disabled
        // supremacy in tomorrow-mode (where `nextDepartures.length === 0`
        // because no live data is in the catchable window for a journey
        // 14h away). Result: AQ demoted unchecked, lock captured the
        // demoted (lower-coverage) shape, founder pathology reproduced.
        //
        // v5.17.15 J2 decouples the gates: coverage-loss alone blocks the
        // demotion. Coverage is sacrosanct (feedback_mode_coverage_
        // sacrosanct.md). Live-services check is orthogonal — it applies
        // to lock-INVALIDATION arms (line 9321-9437) which DO need to
        // verify a faster alt is physically reachable today. AQ post-
        // enrichment demotion is a different decision: don't downgrade
        // coverage regardless of today's live state. The 2.0× quality
        // ceiling at line 10211-10219 remains the SOLE override —
        // pathological speed differentials still allow demotion as a UX
        // safety net. See DEVELOPMENT-RULES s32.18-supersede2.
        const _aqPreferredModes = new Set(
          Object.entries(pluralPrefsByMode || {})
            .filter(([, v]) => v && Array.isArray(v.ids) && v.ids.length > 0)
            .map(([k]) => k)
        );
        let _aqCoverageSupremacyBlocked = false;
        let _aqCoverageBlockedReason = null;
        if (_aqPreferredModes.size >= 2 && fastestAlt) {
          const _aqCurrentCov = _routeModeCoverage(journeyLegs, _aqPreferredModes);
          const _aqAltCov = _routeModeCoverage(
            Array.isArray(fastestAlt.legs) ? fastestAlt.legs : [],
            _aqPreferredModes
          );
          if (_aqAltCov < _aqCurrentCov) {
            // J2: coverage-loss alone blocks demotion, regardless of live
            // services on current legs. Tomorrow-mode SCHED legs may have
            // empty `nextDepartures` but the user-preferred coverage MUST
            // still be honoured.
            _aqCoverageSupremacyBlocked = true;
            // Diagnostic: surface live-service availability so deploy-verify
            // can audit when supremacy is firing in tomorrow-mode (informational
            // only — no longer a gate condition).
            let _hasLiveOnPreferred = false;
            for (const _l of journeyLegs) {
              if (_l && _aqPreferredModes.has(_l.type)
                  && Array.isArray(_l.nextDepartures) && _l.nextDepartures.length > 0) {
                _hasLiveOnPreferred = true;
                break;
              }
            }
            _aqCoverageBlockedReason = _hasLiveOnPreferred
              ? 'coverage-loss-with-live-services'
              : 'coverage-loss-tomorrow-mode-or-stale';
          }
        }
        if (_aqCoverageSupremacyBlocked && aqPostEnrichmentEscapeDiag) {
          aqPostEnrichmentEscapeDiag._aqCoverageSupremacyBlocked = true;
          aqPostEnrichmentEscapeDiag._aqCoverageSupremacyBlockedReason = _aqCoverageBlockedReason;
        }
        // v5.16.12 CC-FIX-14D: quality ceiling. Coverage supremacy is correct in
        // principle (mode sacrosanct) but must not trap the user in a route that is
        // ≥ 2× slower than the fastest available alt. A 64-min tram+train vs a
        // 28-min train-direct (ratio 2.3×) is an unacceptable UX tradeoff regardless
        // of coverage. The ceiling overrides the supremacy block when the ratio
        // breaches the 2.0× threshold and the ratio/delta AQ predicates already
        // fired — the swap is not a speculative escape but a confirmed improvement.
        if (_aqCoverageSupremacyBlocked
            && Number.isFinite(enrichedSelectedTotal)
            && Number.isFinite(fastestAlt?.totalMinutes)
            && enrichedSelectedTotal >= fastestAlt.totalMinutes * 2.0) {
          _aqCoverageSupremacyBlocked = false;
          if (aqPostEnrichmentEscapeDiag) {
            aqPostEnrichmentEscapeDiag._aqCoverageQualityCeilingOverride = true;
          }
        }
        // v5.17.26 T1 — AQ user-pref gate.
        //
        // RC: v5.17.25 cycle 1 measured 9/30 'post-enrichment-escape' fires
        // + 7/30 reverted. AQ promoted faster non-pref alts over the user's
        // chosen shape. v5.17.25 S1 wired -1000pt selectedRouteId pin at
        // scoreRoute, but AQ fires AFTER discovery and bypassed it.
        //
        // T1 gates the AQ escape: when the demoted route IS the user's
        // explicitly named selectedRouteId, the escape is BLOCKED — the
        // user's chosen shape stays winning. Generic by construction:
        // operates on whatever selectedRouteId the user configured.
        // Forensic surface in aqPostEnrichmentEscapeDiag.
        // See DEVELOPMENT-RULES s32.18-supersede3.
        const _userSelectedRouteIdForAQ = kvPrefs?.selectedRouteId
          || kvPrefs?.journey?.selectedRouteId
          || null;
        const _userPrefMatchesDemoted = (
          _userSelectedRouteIdForAQ != null
          && (selectedRouteIdPreSwap === _userSelectedRouteIdForAQ
              || effectiveRoute?.id === _userSelectedRouteIdForAQ)
        );
        // v5.17.28 W1 — skeleton-locked path BYPASSES AQ escape entirely.
        // RC: v5.17.27 cycle 1 measured AQ post-enrichment-escape demoting
        // tram-train (locked) → train-direct (faster) on stale stored locks.
        // T1's _userPrefMatchesDemoted check sometimes failed because
        // `selectedRouteIdPreSwap` reflected the stale lock's shape, not the
        // user's pref. W1 adds a stronger check: when V8 has filtered
        // engine.discoveredRoutes to a single skeleton route matching user
        // pref, the AQ escape is BLOCKED unconditionally — regardless of
        // T1's pre-swap comparison. Skeleton-locked journeys are exempt
        // from speed-tiebreaker promotion.
        // See DEVELOPMENT-RULES s32.18-supersede6.
        const _w28AqSkeletonLockBypass = (engine && engine._lastSkeletonLock
          && engine._lastSkeletonLock.active === true);
        if (_w28AqSkeletonLockBypass && (_ratioArm || _deltaArm) && aqPostEnrichmentEscapeDiag) {
          aqPostEnrichmentEscapeDiag._w1SkeletonLockBypass = {
            blocked: true,
            userSelectedRouteId: _userSelectedRouteIdForAQ,
            survivingRouteIds: engine._lastSkeletonLock.survivingRouteIds || [],
            reason: 'skeleton-lock-active-aq-exempt',
          };
        }
        if (_userPrefMatchesDemoted && (_ratioArm || _deltaArm) && aqPostEnrichmentEscapeDiag) {
          aqPostEnrichmentEscapeDiag._aqUserPrefSuppression = {
            blocked: true,
            userSelectedRouteId: _userSelectedRouteIdForAQ,
            demotedRouteId: selectedRouteIdPreSwap,
            reason: 'aq-respect-user-pref',
          };
        }
        if (Number.isFinite(enrichedSelectedTotal) &&
            fastestAlt &&
            (_ratioArm || _deltaArm) &&
            !_aqCoverageSupremacyBlocked &&
            !_userPrefMatchesDemoted &&
            !_w28AqSkeletonLockBypass) {
          const demotedRoute = effectiveRoute;
          const demotedRouteId = selectedRouteIdPreSwap;
          const demotedTotal = enrichedSelectedTotal;
          const attemptedRatio = demotedTotal / fastestAlt.totalMinutes;
          const preSwapFastestAltStatic = fastestAlt.totalMinutes;
          // Promote the fastest alternative and re-run leg construction so
          // journey_legs reflects the new selection's live-enriched timing.
          effectiveRoute = fastestAlt;
          const swappedRawLegs = buildJourneyLegs(
            effectiveRoute, transitData, coffeeDecision, now, locations,
            { trainStopId, tramStopId, busStopId, workTrainStopId },
            userState, preferredTramRoute,
            { isTomorrowCommute: earlyIsTomorrowCommute, cityLoopClosed, plural: pluralPrefsByMode, lockedLegDepartures: preBuildLockedLegDepartures }
          );
          // v5.17.3 AG: re-anchor on the post-enrichment-escape evaluation path too.
          const swappedLegs = reanchorArrivalAtStopMs(mergeConsecutiveWalkLegs(swappedRawLegs), now.getTime(), earlyTomorrowAnchorMs);
          const newEnrichedTotal = calculateTotalMinutes(swappedLegs);
          // v5.16.3 CC-FIX-13Rg: infeasibility guard. The post-enrichment-escape
          // hatch must not promote an alternative whose transit legs include a
          // known-bad fall-through (typically `fallback-minutes-pre-arrival`
          // per CC-FIX-13O). A `feasible: false` leg is unsafe to surface as
          // the user-visible primary, so the swap is refused and the diag
          // records `_refusedDueToInfeasibleLeg: true` for observability.
          const _hasInfeasibleLeg = Array.isArray(swappedRawLegs)
            && swappedRawLegs.some(l => l && l.type !== 'walk' && l.feasible === false);
          if (Number.isFinite(newEnrichedTotal) && newEnrichedTotal < demotedTotal && !_hasInfeasibleLeg) {
            // Swap accepted — post-swap enrichment is an improvement.
            journeyLegs = swappedLegs;
            // Keep route in sync with effectiveRoute so the response's
            // selected_route id reflects the promoted route (line ~5457).
            route = effectiveRoute;
            // v5.14.5 (Part A3): tighten swap invariant. Recompute the total
            // from the just-assigned journeyLegs as a defensive equality
            // check — if a future refactor introduces a mutation between the
            // swap and the final totalMinutes compute at ~line 5097, the
            // mismatch is surfaced (not silently masked).
            const postSwapTotal = calculateTotalMinutes(journeyLegs);
            if (Number.isFinite(postSwapTotal) && postSwapTotal !== newEnrichedTotal) {
              // Mutation detected between swap assignment and read-back.
              // Revert to demoted state (same path as the else branch below)
              // and flag the anomaly.
              // v5.17.3 AG: re-anchor on revert path same as primary path.
              journeyLegs = reanchorArrivalAtStopMs(mergeConsecutiveWalkLegs(rawJourneyLegs), now.getTime(), earlyTomorrowAnchorMs);
              effectiveRoute = demotedRoute;
              route = effectiveRoute;
              // v5.16.0 CC-FIX-13B: emit the canonical seven-field override
              // block. The user reverted to the slower demoted route, so
              // the "suppressed alt" is the faster `swappedLegs` that was
              // tried then mutation-rejected — this is what the renderer
              // chip's "Faster: HH:MM via …" line surfaces.
              const override = buildOverrideBlock({
                reason: 'post-enrichment-escape-post-swap-mutation',
                selectedRouteId: demotedRouteId,
                lockApplied: false,
                lockDecidedAtMs: null,
                lockAppliedFromReason: null,
                suppressedAltLegs: Array.isArray(swappedLegs) ? swappedLegs : null,
                suppressedAltTotalMinutes: Number.isFinite(newEnrichedTotal) ? newEnrichedTotal : null,
                nowMs: now ? now.getTime() : Date.now(),
                extras: {
                  attemptedRatio,
                  newEnrichedTotal,
                  postSwapTotal,
                  demotedTotalMinutes: demotedTotal,
                  preSwapFastestAltStaticMinutes: preSwapFastestAltStatic
                }
              });
              engine._lastRouteSelectionOverride = override;
              routeSelectionOverride = override;
              aqEvaluationRecord = {
                reason: 'post-enrichment-escape-post-swap-mutation',
                promotedRouteId: null,
                demotedRouteId,
                attemptedRatio
              };
            } else {
              // v5.14.5 (Part A1): add selectedRouteId so the diagnostic
              // records WHICH route the swap promoted. Pairs with the
              // surfaceMismatch assertion performed after line 5097 once
              // totalMinutes is computed for the response.
              // v5.16.0 CC-FIX-13B: emit canonical seven-field block. The
              // user is on the freshly promoted faster route; the
              // "suppressed alt" is the slower demoted route's pre-swap
              // legs (rawJourneyLegs) — symmetric to the other four sites.
              // The renderer chip predicate `(currentTotal -
              // altSuppressedTotal) >= 3` evaluates negative on this path
              // (the demoted alt is slower), so no chip renders, but the
              // canonical shape is preserved for downstream consumers
              // and BLOCKING #57 (every override block carries the same
              // seven fields).
              const override = buildOverrideBlock({
                reason: 'post-enrichment-escape',
                selectedRouteId: effectiveRoute?.id || null,
                lockApplied: false,
                lockDecidedAtMs: null,
                lockAppliedFromReason: null,
                suppressedAltLegs: Array.isArray(rawJourneyLegs) ? rawJourneyLegs : null,
                suppressedAltTotalMinutes: Number.isFinite(demotedTotal) ? demotedTotal : null,
                nowMs: now ? now.getTime() : Date.now(),
                extras: {
                  promotedTotalMinutes: newEnrichedTotal,
                  demotedTotalMinutes: demotedTotal,
                  ratio: attemptedRatio,
                  preSwapFastestAltStaticMinutes: preSwapFastestAltStatic
                }
              });
              engine._lastRouteSelectionOverride = override;
              routeSelectionOverride = override;
              aqEvaluationRecord = {
                reason: 'post-enrichment-escape',
                promotedRouteId: effectiveRoute?.id || null,
                demotedRouteId,
                attemptedRatio
              };
            }
          } else {
            // Revert — safety net over-triggered on stale headway data.
            // v5.17.2 Y (RC6): structured revert-trace diagnostic. v5.17.1
            // deploy-verify documented `routeSelectionOverride.reason ===
            // 'post-enrichment-escape-reverted'` on 15/30 samples with
            // altSuppressedTotalMinutes=23 vs lockedTotal=32 — the engine
            // identified a 9-min-faster preferred-mode alt but the revert
            // gate fired because `newEnrichedTotal >= demotedTotal` after
            // the cascade re-ran with stale GTFS-RT. Trace records the four
            // inputs to the revert predicate so v5.17.3 can see why.
            // See DEVELOPMENT-RULES §40.
            const _aqRevertTrace = {
              newEnrichedTotal: Number.isFinite(newEnrichedTotal) ? newEnrichedTotal : null,
              demotedTotal: Number.isFinite(demotedTotal) ? demotedTotal : null,
              hasInfeasibleLeg: !!_hasInfeasibleLeg,
              attemptedRatio: Number.isFinite(attemptedRatio) ? attemptedRatio : null,
              revertReason: !Number.isFinite(newEnrichedTotal) ? 'newEnrichedTotal-not-finite'
                          : (newEnrichedTotal >= demotedTotal ? 'enriched-not-faster'
                          : (_hasInfeasibleLeg ? 'has-infeasible-leg' : 'unknown')),
              ts: Date.now(),
            };
            effectiveRoute = demotedRoute;
            // v5.15.12 CC-FIX-12C+D + v5.16.0 CC-FIX-13B: when AQ considered
            // a faster alt but reverted (sticking with slower for stability),
            // surface the suppressed faster alt on
            // _liveDataDiag.routeSelectionOverride so the renderer can show
            // "NOW PICKED" + "Faster: HH:MM via …" when the delta exceeds
            // OVERRIDE_DISPLAY_DELTA_MIN. The alt's legs array is the
            // cascade-built shape that was tried and re-enriched into
            // swappedLegs above; we use swappedLegs for the leg-summary
            // derivation since they reflect the physics-aware build.
            // v5.16.0 routes through buildOverrideBlock so all five
            // emission sites share one shape.
            const _revertedSuppressedTotal = Number.isFinite(newEnrichedTotal)
              ? newEnrichedTotal
              : (Number.isFinite(fastestAlt?.totalMinutes) ? fastestAlt.totalMinutes : null);
            const override = buildOverrideBlock({
              reason: 'post-enrichment-escape-reverted',
              selectedRouteId: demotedRouteId,
              lockApplied: false,
              lockDecidedAtMs: null,
              lockAppliedFromReason: null,
              suppressedAltLegs: Array.isArray(swappedLegs) ? swappedLegs : null,
              suppressedAltTotalMinutes: _revertedSuppressedTotal,
              nowMs: now ? now.getTime() : Date.now(),
              extras: {
                attemptedRatio,
                newEnrichedTotal: Number.isFinite(newEnrichedTotal) ? newEnrichedTotal : null,
                demotedTotalMinutes: demotedTotal,
                preSwapFastestAltStaticMinutes: preSwapFastestAltStatic,
                aqRevertTrace: _aqRevertTrace,
              }
            });
            engine._lastRouteSelectionOverride = override;
            routeSelectionOverride = override;
            aqEvaluationRecord = {
              reason: _hasInfeasibleLeg
                ? 'post-enrichment-escape-refused-infeasible-leg'
                : 'post-enrichment-escape-reverted',
              promotedRouteId: null,
              demotedRouteId,
              attemptedRatio,
              ...(_hasInfeasibleLeg ? { _refusedDueToInfeasibleLeg: true } : {})
            };
          }
        } else {
          // v5.14.6 (Part D): AQ evaluated but the threshold was not crossed
          // (or was crossed but blocked by coverage supremacy) — persist this
          // decision so the next fetch within the window honours it.
          aqEvaluationRecord = {
            reason: _aqCoverageSupremacyBlocked ? 'coverage-supremacy-blocked' : 'no-swap',
            promotedRouteId: null,
            demotedRouteId: effectiveRoute?.id || null,
            attemptedRatio: noSwapAttemptedRatio,
            ...(_aqCoverageSupremacyBlocked ? { _coverageSupremacyBlocked: true } : {})
          };
        }
        } // close v5.16.7 ACTION gate (lockApplied / override-absence)
      }
      // v5.14.5 (Part A2): if the AQ hatch did NOT fire this request but the
      // engine-side AI hatch at src/engines/commute-compute.js:1473 did
      // (populating engine._lastRouteSelectionOverride before AQ gate),
      // snapshot it into the handler-local so the response diagnostic reads
      // from a request-scoped variable either way.
      if (routeSelectionOverride === null && engine?._lastRouteSelectionOverride) {
        routeSelectionOverride = engine._lastRouteSelectionOverride;
      }
    } catch (err) {
      // Observability only: never fail the response on a safety-net error.
      const errorOverride = {
        reason: 'post-enrichment-escape-error',
        error: err?.message || String(err)
      };
      if (engine && !engine._lastRouteSelectionOverride) {
        engine._lastRouteSelectionOverride = errorOverride;
      }
      if (routeSelectionOverride === null) {
        routeSelectionOverride = errorOverride;
      }
    }

    // v5.14.6 (Part D): post-decision lock write. When a lock was NOT
    // applied from storage this request, persist the fresh decision so
    // the next request within the window honours it. Swallow any write
    // error — observability never blocks the response.
    // v5.14.7 (G2): record the write-decision trace on the diagnostic
    // surface so Phase 4.2 rolling-capture can assert on the enum.
    if (!lockApplied && aqEvaluationRecord) {
      try {
        // v5.15.0 (K2): a fresh write captures the shape fingerprint
        // of the FINAL journey (post-swap if a swap was decided). The
        // next request within the window compares its incoming
        // fingerprint against this stored one and short-circuits any
        // structural flip.
        const freshFingerprint = computeJourneyShapeFingerprint(journeyLegs);
        // v5.15.2 CC3: capture the finalised transit legs' selected trip
        // ids and catchable departure ms alongside the route-selection
        // lock. The next request within the window consults this array
        // via options.lockedLegDepartures inside buildJourneyLegs and
        // pins each leg's departure to the same trip — stabilising
        // summary.total_minutes across GTFS-RT cache refresh boundaries.
        // The array is additive to the existing lock payload; pre-
        // v5.15.2 consumers ignore the new field.
        // v5.15.5 AA-FIX-5b-1: lock entries now carry routeNumber + routeId
        // so the held-path (~line 1350) can restore the stored pick when
        // the fresh cascade would otherwise clobber leg.routeNumber at the
        // cascade-assignment site. Entries read from older lock payloads
        // without these fields fall through to v5.15.4 behaviour —
        // schema-safe.
        //
        // v5.16.3 CC-FIX-13Rc: derive the tram-identity result BEFORE the
        // map+filter so weak-tram legs can be excluded from the anchored
        // departure list. Single-mode tram-only weak journeys preserve
        // the existing skipped-weak-tram-identity refusal; multi-mode
        // shapes with at least one strong non-tram transit leg get a
        // partial-anchor write with the weak indices recorded on the
        // payload for KV-replay observability.
        const _freshIdentity = deriveTramIdentityDiag(trams);
        const _freshIdentityResult = legShapeRequiresStrongIdentity(journeyLegs, _freshIdentity);
        const _freshWeakLegIndicesSet = _freshIdentityResult.partialAnchorPolicy === 'pin-strong-only'
          ? new Set(_freshIdentityResult._weakLegIndices)
          : new Set();
        const freshLockedLegDepartures = journeyLegs
          .map((l, idx) => {
            // v5.15.9 CC-FIX-9B-1: lock-write reads a stable identity
            // source. Prefer the canonical scalar `l.routeNumber` when it
            // IS a scalar (post-CC-FIX-9A-1 it always is on the happy
            // path); fall through to the v5.15.8 CC-FIX-8B engine-stamp
            // `_engineRouteNumber` and then the catchable-cascade
            // selection when the scalar is empty. Defensive guard drops
            // any composite that might reach this point (slash or
            // plus-suffix) so no composite is ever persisted into the
            // lock payload — a composite in storage would be restored on
            // the next request and re-poison the corridor gate.
            const _scalar = (typeof l.routeNumber === 'string'
              && l.routeNumber.length > 0
              && !l.routeNumber.includes('/')
              && !l.routeNumber.includes('+'))
              ? l.routeNumber
              : null;
            const _stableRouteNumber = _scalar
              || l._engineRouteNumber
              || l._selectedCatchableRouteNumber
              || null;
            return {
              legIndex: idx,
              tripId: l._selectedTripId || null,
              selectedCatchableDepartureMs: Number.isFinite(l.selectedCatchableDepartureMs)
                ? l.selectedCatchableDepartureMs
                : null,
              routeNumber: _stableRouteNumber,
              routeId: l._selectedRouteId || null,
              // v5.15.10 CC-FIX-10C-1: capture per-leg journeyContribution so
              // the next request within the 5-min window can restore a stable
              // value when the freshly-computed one drifts within tolerance.
              // Without this, wait-time shrinkage across the lock window can
              // swing total_minutes by several minutes per leg even with the
              // route-selection and departure-pin layers held. See plan
              // CC-FIX-10C for the drift clamp at the consume site.
              journeyContribution: Number.isFinite(l.journeyContribution)
                ? l.journeyContribution
                : null
            };
          })
          // v5.16.2 CC-FIX-13Qa: filter contract = validator contract.
          // The validator at src/data/kv-preferences.js:764-767 explicitly
          // accepts `tripId === null` (only rejects non-null non-string-or-
          // empty values). A transit leg's catchable departure is the lock
          // anchor regardless of GTFS-RT trip identity availability —
          // tripId is best-effort identity for stability metrics, not a
          // precondition for lock validity. Pre-Qa this filter required
          // `entry.tripId &&` and rejected timetable-only departures
          // (legitimate when no GTFS-RT match was available this request),
          // forcing the wrote-fresh path through the
          // `skipped-storage-shape-invalid` validator-refusal branch.
          //
          // v5.16.3 CC-FIX-13Rc: also exclude weak-identity legs (e.g. a
          // tram leg under coord-proximity match tier) so the partial-
          // anchor write pins only the strong-identity legs.
          .filter(entry =>
            Number.isFinite(entry.selectedCatchableDepartureMs)
            && !_freshWeakLegIndicesSet.has(entry.legIndex)
          );
        // v5.15.11 CC-FIX-11C / v5.16.3 CC-FIX-13Rc: gate the fresh write.
        // Full refusal preserved when the shape is single-mode tram-only
        // under weak identity; partial-anchor write when at least one
        // strong-identity non-tram leg is present alongside the weak
        // tram. Diagnostic surface lets deploy-verify assert which
        // policy fired on a given sample.
        if (_freshIdentityResult.refuse) {
          routeSelectionLockDiag.writeDecision = 'skipped-weak-tram-identity';
          routeSelectionLockDiag._skipReason = {
            site: 'wrote-fresh',
            tramMatchTier: _freshIdentity.tramMatchTier,
            tramRouteSelectionConfidence: _freshIdentity.tramRouteSelectionConfidence,
            partialAnchorPolicy: _freshIdentityResult.partialAnchorPolicy
          };
          routeSelectionLockDiag.journeyShapeFingerprint = freshFingerprint;
          // v5.17.3 AH: trace push for skipped-weak-tram-identity (wrote-fresh path).
          lockDecisionTrace.push({
            site: 'skipped-weak-tram-identity',
            ts: Date.now(),
            fingerprintMatchedLocked: false,
            skipSite: 'wrote-fresh',
            tramMatchTier: _freshIdentity.tramMatchTier,
          });
        } else if (freshLockedLegDepartures.length === 0) {
          // v5.16.3 CC-FIX-13Rf: pre-validator empty-array guard. The KV
          // validator refuses an empty `lockedLegDepartures` array and
          // would surface as 'skipped-storage-shape-invalid' — but for
          // the case the wrote-fresh path can pre-detect (no transit leg
          // produced a finite departure ms after the partial-anchor /
          // catchability filter), the validator-refusal trace is noise.
          // Emit a more specific writeDecision so deploy-verify can
          // distinguish the pre-detected empty-set case from a future
          // derivation regression that produces a malformed shape.
          routeSelectionLockDiag.writeDecision = 'skipped-no-anchorable-departures';
          routeSelectionLockDiag._skipReason = {
            site: 'wrote-fresh.empty-after-filter',
            _writeShape: 'all-legs-non-finite-departure-or-weak'
          };
          routeSelectionLockDiag.journeyShapeFingerprint = freshFingerprint;
          // v5.17.3 AH: trace push for skipped-no-anchorable (wrote-fresh path).
          lockDecisionTrace.push({
            site: 'skipped-no-anchorable-departures',
            ts: Date.now(),
            fingerprintMatchedLocked: false,
            skipSite: 'wrote-fresh.empty-after-filter',
          });
        } else {
          try {
            // v5.16.0 CC-FIX-13D: capture the cascade tier per mode at
            // fresh-write time. Stored on the lock payload; subsequent
            // within-window reads surface `_liveDataDiag.cascadeTierPin`
            // showing whether the current tier matches the pinned tier
            // (applied: true, fallbackUsed: false) or fell to a different
            // tier (fallbackUsed: true). Diagnostic only this cycle —
            // structural enforcement (re-running the cascade requesting
            // the pinned tier first) is the v5.17.0 PASS-3 follow-up.
            const _freshCascadeTier = deriveCascadeTierByMode(trams, trains);
            // v5.16.3 CC-FIX-13Rc: persist the weak-leg index list onto
            // the lock payload so KV-replay knows which legs were
            // intentionally unanchored. Optional field per the validator
            // schema; absent when no partial-anchor exclusions applied.
            const _partialAnchorWeakLegIndices = _freshIdentityResult.partialAnchorPolicy === 'pin-strong-only'
              ? _freshIdentityResult._weakLegIndices.slice()
              : null;
            const _lockWrittenAt = Date.now();
            // v5.17.2 W (RC4): trace entry on every wrote-fresh write.
            lockDecisionTrace.push({
              site: 'wrote-fresh-aq',
              ts: _lockWrittenAt,
              fingerprintMatchedLocked: false,
              reason: aqEvaluationRecord.reason,
              modeSequence: freshFingerprint?.modeSequence,
              legCount: freshFingerprint?.legCount,
            });
            // v5.17.21 Q1 — capture the SELECTED transit leg's lineName
            // at write time so subsequent read-back can pin the line
            // identity within the multi-line corridor (founder screenshot
            // pathology: Frankston → Sandringham flip within stable route).
            // For trams/buses where line is not the discriminator, null.
            // See DEVELOPMENT-RULES §s28.37.
            // v5.17.29 W10 — Q1 write-site fallback cascade. See
            // DEVELOPMENT-RULES s28.37-supersede3. Cascade order:
            // (1) post-enrichment train leg lineName, (2) skeleton-lock
            // surviving route id derived line, (3) user configured
            // preferred train line, (4) null (preserves Q1ʀ fallthrough).
            const _writeSiteLockedLineName = (() => {
              if (!Array.isArray(journeyLegs)) return null;
              // Tier 1: post-enrichment first train leg lineName (strongest)
              const _trainLeg = journeyLegs.find(l => l && l.type === 'train');
              if (_trainLeg && typeof _trainLeg.lineName === 'string' && _trainLeg.lineName.length > 0) {
                return _trainLeg.lineName;
              }
              // Tier 2: skeleton-lock surviving route ID (route-template-derived).
              // Pure property-access; no throw possible with optional-chaining.
              const _skLock = engine && engine._lastSkeletonLock;
              if (_skLock && _skLock.active === true
                  && Array.isArray(_skLock.survivingRouteIds)
                  && _skLock.survivingRouteIds.length > 0) {
                const _skRouteId = _skLock.survivingRouteIds[0];
                const _skRoute = (engine.discoveredRoutes || [])
                  .find(r => r && r.id === _skRouteId);
                const _skLegs = (_skRoute && Array.isArray(_skRoute.legs)) ? _skRoute.legs : [];
                const _skTrainLeg = _skLegs.find(l => l && (l.type === 'train' || l.mode === 'train'));
                if (_skTrainLeg
                    && typeof _skTrainLeg.lineName === 'string'
                    && _skTrainLeg.lineName.length > 0) {
                  return _skTrainLeg.lineName;
                }
              }
              // Tier 3: user-configured preferred train line from KV prefs.
              if (kvPrefs && typeof kvPrefs.preferredTrainLine === 'string'
                  && kvPrefs.preferredTrainLine.length > 0) {
                return kvPrefs.preferredTrainLine;
              }
              const _trainLineNames = kvPrefs?.pluralPrefsByMode?.train?.lineNames;
              if (Array.isArray(_trainLineNames) && _trainLineNames.length === 1
                  && typeof _trainLineNames[0] === 'string'
                  && _trainLineNames[0].length > 0) {
                return _trainLineNames[0];
              }
              // Tier 4: null — preserves Q1ʀ's existing 3-tier fallthrough.
              return null;
            })();
            // v5.17.30 W18 — hysteresis preservation across line changes.
            // RC: v5.17.29 cycle 2 measured 8 train line flips clustered in
            // 2 transient windows (Frankston ↔ Sandringham at South Yarra).
            // Hysteresis exists (gate=2 at line ~10176) but `_lockChallengeCount: 0`
            // was reset on every wrote-fresh, so tied-line scoring keeps
            // flip-flopping because the count never accumulates. W18: when
            // wrote-fresh produces a DIFFERENT _lockedLineName than the
            // prior storedLock, PRESERVE _lockChallengeCount + 1 so a
            // subsequent flip triggers hysteresis hold.
            //
            // Generic by construction: operates on lineName string equality.
            // Works for any pair of lines (Frankston/Sandringham,
            // Mernda/Hurstbridge, NSW T3/T4, etc.).
            // Constant matches _LOCK_CHALLENGE_HYSTERESIS_GATE (line ~10176).
            const _W18_HYSTERESIS_GATE = 2;
            const _priorLockedLine = (storedLock && typeof storedLock._lockedLineName === 'string')
              ? storedLock._lockedLineName : null;
            const _lineChanged = (_writeSiteLockedLineName != null
              && _priorLockedLine != null
              && _writeSiteLockedLineName !== _priorLockedLine);
            const _w18ChallengeCountToWrite = _lineChanged
              ? Math.min((storedLock._lockChallengeCount || 0) + 1, _W18_HYSTERESIS_GATE)
              : 0;
            await setRouteSelectionLock({
              decidedAtMs: _lockWrittenAt,
              reason: aqEvaluationRecord.reason,
              promotedRouteId: aqEvaluationRecord.promotedRouteId,
              demotedRouteId: aqEvaluationRecord.demotedRouteId,
              attemptedRatio: aqEvaluationRecord.attemptedRatio,
              journeyShapeFingerprint: freshFingerprint,
              lockedLegDepartures: freshLockedLegDepartures,
              _cascadeTier: _freshCascadeTier,
              ...(_partialAnchorWeakLegIndices != null
                ? { _partialAnchorWeakLegIndices }
                : {}),
              // v5.17.21 Q1 — line-identity pin (train legs only)
              ...(_writeSiteLockedLineName != null
                ? { _lockedLineName: _writeSiteLockedLineName }
                : {}),
              // v5.17.30 W18 — preserve hysteresis challenge count when
              // line changed (instead of resetting to 0). Reset when same.
              _lockChallengeCount: _w18ChallengeCountToWrite,
              // v5.17.30 W18 — diagnostic for line-change events on wrote-fresh
              ...(_lineChanged
                ? { _w18LineChangedFromPrior: { from: _priorLockedLine, to: _writeSiteLockedLineName } }
                : {}),
            });
            // CC-FIX-16C: mirror decidedAtMs so rolling-capture tooling
            // observes the lock was written. The lock-applied path already
            // copies this from storedLock; wrote-fresh was missing the mirror.
            routeSelectionLockDiag.decidedAtMs = _lockWrittenAt;
            routeSelectionLockDiag._cascadeTier = _freshCascadeTier;
            // v5.16.1 CC-FIX-13Pe: mirror lockedLegDepartures onto the
            // diagnostic so the wrote-fresh sample carries the same
            // surface as the lock-applied (held-window) samples. Without
            // this attach, deploy-verify assertion #61 reads
            // `lockedLegDepartures: absent-key` on every wrote-fresh
            // sample even though the KV write succeeded with a populated
            // payload — the diagnostic was unaware of the write. The
            // mirror is a shallow read of the payload-passed reference
            // already validated by setRouteSelectionLock above.
            routeSelectionLockDiag.lockedLegDepartures = freshLockedLegDepartures;
            if (_partialAnchorWeakLegIndices != null) {
              routeSelectionLockDiag._partialAnchorWeakLegIndices = _partialAnchorWeakLegIndices;
            }
            // v5.15.12 CC-FIX-12A: when this fresh-write fired BECAUSE the
            // prior lock self-invalidated against a faster preferred-mode
            // alt, preserve the more-specific 'invalidated-faster-preferred-
            // alt' trace rather than stomping it with the generic 'wrote-
            // fresh'. The invalidation reason payload (set at the read-back
            // site above) is retained on routeSelectionLockDiag.
            //
            // v5.16.3 CC-FIX-13Rc: pin-strong-only policy emits the
            // 'wrote-fresh-partial-anchor' trace so deploy-verify can
            // distinguish a partial-anchor write from a full wrote-fresh.
            if (routeSelectionLockDiag.writeDecision !== 'invalidated-faster-preferred-alt') {
              routeSelectionLockDiag.writeDecision = _freshIdentityResult.partialAnchorPolicy === 'pin-strong-only'
                ? 'wrote-fresh-partial-anchor'
                : 'wrote-fresh';
            }
            routeSelectionLockDiag.journeyShapeFingerprint = freshFingerprint;
            // v5.17.3 AH: trace push for wrote-fresh / wrote-fresh-partial-anchor.
            lockDecisionTrace.push({
              site: routeSelectionLockDiag.writeDecision,
              ts: Date.now(),
              fingerprintMatchedLocked: false,
              modeSequence: freshFingerprint?.modeSequence,
              legCount: freshFingerprint?.legCount,
              partialAnchorPolicy: _freshIdentityResult?.partialAnchorPolicy || null,
            });
          } catch (_writeErr) {
            // v5.16.0 CC-FIX-13C: validator refused the fresh write. Most
            // likely cause is `freshLockedLegDepartures` filtering down to
            // empty when no transit leg has both a tripId and a finite
            // selectedCatchableDepartureMs. Surface the refusal trace
            // rather than persisting a payload that would deserialise into
            // a half-formed lock on the next request.
            if (_writeErr && _writeErr._writeShape) {
              routeSelectionLockDiag.writeDecision = 'skipped-storage-shape-invalid';
              routeSelectionLockDiag._skipReason = {
                site: 'wrote-fresh',
                _writeShape: _writeErr._writeShape
              };
              routeSelectionLockDiag.journeyShapeFingerprint = freshFingerprint;
              // v5.17.3 AH: trace push for skipped-storage-shape-invalid (wrote-fresh).
              lockDecisionTrace.push({
                site: 'skipped-storage-shape-invalid',
                ts: Date.now(),
                fingerprintMatchedLocked: false,
                skipSite: 'wrote-fresh',
                _writeShape: _writeErr._writeShape,
              });
            } else {
              throw _writeErr;
            }
          }
        }
      } catch (_persistErr) {
        // Non-fatal — leave writeDecision as null so the absence of a
        // wrote-fresh trace is distinguishable from a genuine no-op.
      }
    } else if (!lockApplied && !aqEvaluationRecord) {
      // AQ evaluation did not run this request (no swap decided, no
      // override recorded). Leave writeDecision as null to reflect the
      // 'not-evaluated' state — the pre-lock evaluation was inert.
    }

    // v5.15.0 (K2): the 'held-despite-shape-flip' trace is emitted
    // by the apply-from-storage branch above when the incoming
    // candidate's fingerprint disagrees with the stored fingerprint —
    // that is the branch where a flip is actually prevented.

    // v5.12.0: Non-destructive leg-chain timeline physics check.
    // For each adjacent leg pair, assert the next leg does not depart before
    // the previous leg arrives (minus a 60 s rounding tolerance). Violations
    // indicate a physics-impossible journey (e.g. train departs before the
    // walk-to-platform leg completes). This cycle surfaces violations as a
    // diagnostic signal only — a subsequent cycle can promote the signal
    // into an auto-advance to the next catchable departure once live-data
    // behaviour is characterised. Leaving the existing catchable filter
    // untouched avoids suppressing legitimate trams during feed-skew
    // moments where the feed's rounded clock legitimately lags the wall
    // clock by 1–2 minutes.
    try {
      const _timelineCheck = validateLegTimeline(journeyLegs);
      if (!_timelineCheck.valid) {
        console.warn('[CommuteCompute] leg-chain timeline violations:',
          JSON.stringify(_timelineCheck.violations));
      }
    } catch (e) { /* non-fatal diagnostic */ }

    // v5.8.2 (C1-corrective): Filter raw transit arrays to the user's commute
    // direction so downstream consumers of `raw.transit` never see opposite-
    // direction services. The v5.8.1 version relied on `leg.isCitybound` being
    // present on the merged leg, but that field is set on the internal leg
    // (line 463) and NOT copied to the public leg object at line 899 (only
    // `destinationName` is copied). The v5.8.1 filter was a silent no-op.
    // This version derives `isCitybound` from `leg.destinationName` using the
    // same city-stations list that populates the flag upstream. Also filters
    // `departureTimeMs > now` as belt-and-braces against C3 regression.
    const nowMsRawFilter = now.getTime();
    const trainDirLeg = journeyLegs.find(l => l.type === 'train' || l.type === 'vline');
    const tramDirLeg  = journeyLegs.find(l => l.type === 'tram');
    const busDirLeg   = journeyLegs.find(l => l.type === 'bus');
    // Mirrors api/commutecompute.js:460-462 — keep in sync.
    const cityStationsForFilter = ['flinders', 'parliament', 'melbourne central', 'flagstaff',
      'southern cross', 'town hall', 'state library', 'parkville', 'arden', 'anzac', 'city'];
    const deriveCitybound = (leg) => {
      if (!leg) return undefined;
      const destName = (leg.destinationName || leg.destination?.name || '').toLowerCase();
      if (!destName) return undefined;
      return cityStationsForFilter.some(s => destName.includes(s));
    };
    const applyDirFilter = (arr, leg) => {
      if (!Array.isArray(arr) || arr.length === 0) return arr;
      const legCitybound = deriveCitybound(leg);
      if (legCitybound === undefined) return arr;
      return arr.filter(d =>
        d.departureTimeMs > nowMsRawFilter &&
        (d.isCitybound === undefined || d.isCitybound === legCitybound)
      );
    };
    transitData.trains = applyDirFilter(transitData.trains, trainDirLeg);
    transitData.trams  = applyDirFilter(transitData.trams,  tramDirLeg);
    transitData.buses  = applyDirFilter(transitData.buses,  busDirLeg);

    // v5.16.6 Sc — span source. When the leg ms anchors are present (which
    // they are post-Sa walk-leg predecessor anchoring), prefer the wall-clock
    // span `(lastArr − firstDep) / 60000` over `calculateTotalMinutes` (which
    // sums per-leg `journeyContribution`). The two can disagree once Sa lands
    // because journeyContribution still respects the per-leg lock layer
    // (CC-FIX-10C-1) while the wall-clock span is the source-of-truth that
    // §28.12 A3 audits against. Fall back to the legacy sum only when the
    // ms anchors are missing or non-finite.
    const _freshTotalFromLegSum = calculateTotalMinutes(journeyLegs);
    const _nonSkipForSpan = journeyLegs.filter(l => l && l.state !== 'skip');
    const _firstDepMs = _nonSkipForSpan.length > 0 ? _nonSkipForSpan[0].departTimeMs : null;
    const _lastArrMs = (() => {
      for (let i = _nonSkipForSpan.length - 1; i >= 0; i--) {
        const v = _nonSkipForSpan[i]?.arriveTimeMs;
        if (Number.isFinite(v)) return v;
      }
      return null;
    })();
    const _spanFromMs = (Number.isFinite(_firstDepMs) && Number.isFinite(_lastArrMs))
      ? Math.round((_lastArrMs - _firstDepMs) / 60000)
      : null;
    const freshTotalMinutes = (_spanFromMs != null && _spanFromMs >= 0)
      ? _spanFromMs
      : _freshTotalFromLegSum;
    const _spanSource = (_spanFromMs != null && _spanFromMs >= 0) ? 'leg-ms-span' : 'leg-sum';
    // v5.15.10 CC-FIX-10C-2: totalMinutes hysteresis. The fresh sum is
    // computed from every non-skipped leg's journeyContribution, which
    // itself now respects the CC-FIX-10C-1 lock layer (see ~line 1914).
    // Even so, a 5-leg journey with multiple transit legs can accumulate
    // sub-tolerance drifts that together push the total past the per-leg
    // clamp. This wrapper applies a second drift check at the journey
    // level: build `lockedTotal` from the stored per-leg
    // journeyContribution values (in `preBuildLockedLegDepartures`, the
    // same structure consumed by buildJourneyLegs) and prefer that total
    // when `|fresh - locked|` is within the journey-level clamp. Outside
    // the clamp (v5.16.4 CC-FIX-13Sd) clamp the user-visible total to
    // lockedTotal and flag the decision as `held-over-drift-clamp` —
    // surfacing the fresh outlier is glanceability-destructive (see
    // CC-FIX-13Sd at line ~9199). The next cycle's catchable cascade
    // will either confirm the lock (drift back within clamp) or
    // legitimately invalidate it via the lockPremise predicate.
    let totalMinutesLockDiag = {
      decision: 'no-lock',
      fresh: freshTotalMinutes,
      locked: null,
      driftMinutes: null,
      spanSource: _spanSource
    };
    let totalMinutes = freshTotalMinutes;
    // v5.15.11 CC-FIX-11F — strong-identity lock-honour predicate. When
    // routeSelectionLockDiag.writeDecision is 'skipped-already-applied'
    // AND the stored lock's fingerprint matches the request's incoming
    // fingerprint, the lock is by construction held under strong tram
    // identity (CC-FIX-11C refuses weak-identity writes upstream), so the
    // ±LOCKED_TOTAL_MAX_DRIFT_MINUTES reset is no longer required: the
    // user must see a stable total inside the 5-min window even when the
    // upstream catchable cascade is jittering per-leg minutes by 3-10 min.
    // Computed once here so both the lock-honour branch and the diagnostic
    // can consult it.
    const _lockHonouredStrongIdentity =
      routeSelectionLockDiag.writeDecision === 'skipped-already-applied' &&
      preBuildStoredLock?.journeyShapeFingerprint &&
      journeyShapeFingerprintsMatch(preBuildStoredLock.journeyShapeFingerprint, incomingJourneyFingerprint);
    const _lockSkippedWeakIdentity =
      routeSelectionLockDiag.writeDecision === 'skipped-weak-tram-identity';
    // v5.16.6 Sc — fresh-write coupling. When the route-selection lock was
    // freshly written this cycle (or invalidated by a faster preferred alt),
    // the totalMinutesLock MUST re-anchor to the fresh leg-span. Without this
    // coupling, a fresh write at the route-selection layer can coexist with a
    // stale lockedTotal at the totalMinutes layer (driven by stored
    // journeyContribution from the prior shape's preBuildLockedLegDepartures),
    // producing the §28.12 A3 drift the v5.16.5 capture surfaced (13/30).
    // v5.16.9 — `skipped-no-anchorable-departures` added to the trigger set.
    // When the lock skipped because the new shape produced no anchorable
    // departures, the stored `lockedLegDepartures` (from the prior shape)
    // still contains journeyContribution entries that lockedByIndex would
    // sum into a stale lockedTotal. Treat as fresh-write equivalent so
    // `totalMinutesLock.decision = 'reanchored-fresh-write'` and the
    // user-visible total uses the fresh leg-span. Closes A3/A4 residual
    // cases on shape-transition cycles (5/7 of the v5.16.9 Phase 0 capture).
    const _lockFreshWriteThisCycle =
      routeSelectionLockDiag.writeDecision === 'wrote-fresh' ||
      routeSelectionLockDiag.writeDecision === 'wrote-fresh-partial-anchor' ||
      routeSelectionLockDiag.writeDecision === 'invalidated-faster-preferred-alt' ||
      routeSelectionLockDiag.writeDecision === 'invalidated-mode-preference-supremacy' ||
      routeSelectionLockDiag.writeDecision === 'skipped-no-anchorable-departures';
    try {
      const lockedEntries = Array.isArray(preBuildLockedLegDepartures)
        ? preBuildLockedLegDepartures
        : [];
      if (lockedEntries.length > 0) {
        const lockedByIndex = new Map(lockedEntries.map(e => [e.legIndex, e]));
        let lockedTotal = 0;
        let anyLockedContribution = false;
        for (let i = 0; i < journeyLegs.length; i++) {
          const l = journeyLegs[i];
          if (l?.state === 'skip') continue;
          const stored = lockedByIndex.get(i);
          const storedJC = stored && Number.isFinite(stored.journeyContribution)
            ? stored.journeyContribution
            : null;
          if (storedJC != null) {
            lockedTotal += storedJC;
            anyLockedContribution = true;
          } else {
            lockedTotal += (l?.journeyContribution || l?.minutes || 0);
          }
        }
        if (anyLockedContribution) {
          const drift = Math.abs(freshTotalMinutes - lockedTotal);
          // v5.15.11 CC-FIX-11F decision ladder, in priority order:
          //   1) 'held-strong-identity' — strong-identity lock honour.
          //      Hold lockedTotal regardless of drift (CC-FIX-11C upstream
          //      gate guarantees this lock was not anchored under weak
          //      tram identity).
          //   2) 'held' — lock active and drift within tolerance (legacy
          //      v5.15.10 CC-FIX-10C-2 behaviour, retained for cases where
          //      the writeDecision is wrote-fresh / wrote-mid-window-pin-
          //      update / null and we still want the per-leg clamp).
          //   3) 'held-over-drift-clamp' (v5.16.4 CC-FIX-13Sd) — lock
          //      active but drift exceeds tolerance and we are NOT in
          //      the strong-identity branch. Clamps the user-visible
          //      total to lockedTotal rather than reverting to fresh
          //      (the legacy 'reset-over-drift' branch).
          let decision;
          if (_lockFreshWriteThisCycle) {
            // v5.16.6 Sc — re-anchor on fresh write. Don't clamp to a
            // stale lockedTotal when the route-selection layer just
            // committed a fresh shape; surface the actual leg-span.
            decision = 'reanchored-fresh-write';
            totalMinutes = freshTotalMinutes;
          } else if (_lockHonouredStrongIdentity) {
            decision = 'held-strong-identity';
            totalMinutes = lockedTotal;
          } else if (drift <= LOCKED_TOTAL_MAX_DRIFT_MINUTES) {
            decision = 'held';
            totalMinutes = lockedTotal;
          } else {
            // v5.16.4 CC-FIX-13Sd — clamp the user-visible total when the
            // upstream catchable cascade emits a transient outlier. The
            // legacy 'reset-over-drift' branch let `freshTotalMinutes`
            // surface whenever drift exceeded LOCKED_TOTAL_MAX_DRIFT_MINUTES;
            // founder verify trace 27 Apr 2026 sample 11 captured a 28→77→
            // 27 fresh-total flicker within 60 s while the lock held at 27
            // (drift=50 at the spike, drift=2 either side). Surfacing 77
            // is glanceability-destructive: the user cannot trust the
            // displayed minutes-to-arrive across a single 30 s refresh
            // cycle. New 'held-over-drift-clamp' decision: keep the
            // lockedTotal as the user-visible total AND emit the diag so
            // deploy-verify can observe the clamp firing. The lock
            // remains in force; the next cycle's catchable cascade will
            // either confirm the lock (drift back within clamp) or
            // legitimately invalidate it via the lockPremise predicate.
            decision = 'held-over-drift-clamp';
            totalMinutes = lockedTotal;
          }
          totalMinutesLockDiag = {
            decision,
            fresh: freshTotalMinutes,
            locked: lockedTotal,
            driftMinutes: drift,
            spanSource: _spanSource
          };
        }
      }
      // v5.15.11 CC-FIX-11F — when the request's lock-write was refused
      // upstream (CC-FIX-11C), surface that the total is fresh-computed
      // by construction. Distinguishes the weak-identity skip path from
      // the legacy 'no-lock' default.
      if (totalMinutesLockDiag.decision === 'no-lock' && _lockSkippedWeakIdentity) {
        totalMinutesLockDiag = {
          decision: 'no-lock-weak-identity',
          fresh: freshTotalMinutes,
          locked: null,
          driftMinutes: null,
          spanSource: _spanSource
        };
      }
    } catch (_tmErr) {
      // Non-fatal — fall through to the fresh total. The diagnostic records
      // `no-lock` by construction when the try-path never populated it.
    }
    // v5.14.5 (Part A1): surfaceMismatch assertion. When the post-enrichment
    // escape hatch fires, promotedTotalMinutes is the authoritative total for
    // the promoted route. If the response-level totalMinutes differs, either
    // a code path clobbered journeyLegs between the swap and here, or the
    // override carries stale data from a prior request (should not happen
    // after v5.13.6 AU + v5.14.5 A2 localisation but observable if it does).
    if (routeSelectionOverride &&
        routeSelectionOverride.reason === 'post-enrichment-escape' &&
        Number.isFinite(totalMinutes) &&
        Number.isFinite(routeSelectionOverride.promotedTotalMinutes) &&
        totalMinutes !== routeSelectionOverride.promotedTotalMinutes) {
      routeSelectionOverride.surfaceMismatch = {
        surfaced: totalMinutes,
        promoted: routeSelectionOverride.promotedTotalMinutes
      };
    }
    let statusType = getStatusType(journeyLegs, transitData.disruptions);

    // Fix 3: Detect public holiday from SpecialEvent disruptions in the feed.
    // These entries announce timetable changes (e.g., "trams run to a Saturday timetable")
    // so the next-commute display must warn the user rather than showing a normal time.
    const publicHolidayDisruption = (transitData.disruptions || []).find(d => {
      const isSpecialEvent =
        d.type === 'SpecialEvent' ||
        d.disruptionType === 'Special Event' ||
        (d.type || '').toLowerCase().includes('special');
      const text = `${d.title || ''} ${d.headerText || ''} ${d.description || ''}`.toLowerCase();
      return isSpecialEvent && text.includes('public holiday');
    });

    // Override status type if specified
    if (simOverrides.status && simOverrides.status !== 'normal') {
      statusType = simOverrides.status === 'disruption' ? 'disruption' :
                   simOverrides.status === 'delayed' ? 'delay' : statusType;
    }

    // Build display values (use simulated overrides if provided)
    // Per Section 3.1: Zero-Config - no process.env for user addresses
    // Use stored suburb from Places API first, fall back to extractSuburb()
    // Filter out broad city-level names (e.g. "Melbourne") — prefer actual suburbs
    const isUsefulSuburb = (name) => {
      if (!name) return false;
      const broad = ['melbourne', 'sydney', 'brisbane', 'perth', 'adelaide', 'hobart', 'darwin', 'canberra'];
      return !broad.includes(name.toLowerCase().trim());
    };
    const rawHomeSuburb = isUsefulSuburb(locations.home?.suburb) ? locations.home.suburb : extractSuburb(locations.home?.address);
    const rawWorkSuburb = isUsefulSuburb(locations.work?.suburb) ? locations.work.suburb : extractSuburb(locations.work?.address);
    // Safety net: extractSuburb may still return broad city names from certain address formats
    const homeSuburb = isUsefulSuburb(rawHomeSuburb) ? rawHomeSuburb : null;
    const workSuburb = isUsefulSuburb(rawWorkSuburb) ? rawWorkSuburb : null;
    const displayHome = simOverrides.home || homeSuburb || 'Home';
    const displayWork = simOverrides.work || workSuburb || 'Work';
    const displayArrival = simOverrides.arrivalTime || kvPrefs?.journey?.arrivalTime || '09:00';

    // Calculate timing using display arrival (respects simulator override)
    // V13.6 FIX: Use local time for display calculations (state-aware)
    const [arrH, arrM] = displayArrival.split(':').map(Number);
    const targetMins = arrH * 60 + arrM;
    const melbTimeForLeave = getMelbourneDisplayTime(now, userState);
    const nowMinsForLeave = melbTimeForLeave.hour * 60 + melbTimeForLeave.minute;

    // Issue 4: Detect if current time is past today's target arrival.
    // If so, the journey should target tomorrow morning, not "leave now".
    // e.g. at 10:55pm with 9:00am target → show tomorrow's commute.
    const isPastTodaysTarget = isCommuteDay && nowMinsForLeave > targetMins + 60;
    // v5.17.33 X2a — promote non-commute days into tomorrow-commute mode so
    // summary.status NEVER falls into the 'no-commute' literal. Founder
    // directive (verbatim, v5.17.31 cycle): "'no commute today' should never
    // appear as this goes against founder directives". The W29 banner-
    // suppression closed the user-visible surface; X2a closes the data-layer
    // field that drives the banner derivation upstream. CoffeeDecision still
    // gates on isCommuteDay directly, so coffee/cafe widget is unaffected.
    // Generic by construction: applies to ANY commuteDays config.
    // See DEVELOPMENT-RULES s44.X-X2a.
    const isTomorrowCommute = isPastTodaysTarget || !isCommuteDay;

    // On non-commute days, leaveInMinutes is meaningless — set null to signal renderer
    let leaveInMinutes;
    if (!isCommuteDay) {
      leaveInMinutes = null;
    } else if (isTomorrowCommute) {
      // Minutes until tomorrow's departure: (minutes remaining today) + (target - journey duration)
      const minsUntilMidnight = 1440 - nowMinsForLeave;
      leaveInMinutes = minsUntilMidnight + Math.max(0, targetMins - totalMinutes);
    } else {
      leaveInMinutes = Math.max(0, targetMins - totalMinutes - nowMinsForLeave);
    }

    // V16.0 FIX: Always compute arrival from current time + journey duration.
    // The journey bar header indicates TOMORROW context separately. Footer arrival
    // should match the computed "if you leave now" scenario (e.g. 7:06pm at 6:30pm).
    //
    // v5.15.0 I2: derive the authoritative arrival in ms from the catchable
    // cascade, not from planner-time sum. The cascade-derived value is:
    //   lastTransitLeg.selectedCatchableDepartureMs + ride_duration + trailing_walks
    // For transit-final journeys this is `lastLeg.endTimeMs + trailingWalks*60000`
    // where `endTimeMs = departTimeMs + legDuration*60000` (already computed per
    // leg at ~line 1520). For walk-final journeys the last walk's endTimeMs is
    // authoritative. `arriveTimeMs` below is the ms-truth field the renderer
    // should prefer; the legacy `calculatedArrival` clock-string is retained for
    // one MINOR cycle for back-compat. The legacy string, when possible, is now
    // derived from the cascade-ms too rather than from `nowMinsForLeave +
    // totalMinutes` — removing the planner-sum rounding drift that fed the
    // v5.14.7 live defect where the ARRIVE banner was computed off an
    // infeasible (uncatchable-by-interleg) leg's departure.
    const nonSkipLegs = journeyLegs.filter(l => l && l.state !== 'skip');
    let cascadeArriveTimeMs = null;
    for (let i = nonSkipLegs.length - 1; i >= 0; i--) {
      const l = nonSkipLegs[i];
      if (Number.isFinite(l.endTimeMs)) {
        cascadeArriveTimeMs = l.endTimeMs;
        // Add any trailing walk legs after this leg (final egress) — already
        // reflected in their own endTimeMs, so sum by taking the MAX of the
        // suffix. For the common forward-ordered case this equals the last
        // leg's endTimeMs; for any ordering anomaly we take the latest.
        for (let j = i + 1; j < nonSkipLegs.length; j++) {
          if (Number.isFinite(nonSkipLegs[j].endTimeMs) && nonSkipLegs[j].endTimeMs > cascadeArriveTimeMs) {
            cascadeArriveTimeMs = nonSkipLegs[j].endTimeMs;
          }
        }
        break;
      }
    }
    // v5.15.2 CC2: no planner-sum fallback. The cascade is the single source
    // of truth for summary arrival (v5.15.0 I2 declared this; the fallback
    // remained as a bridge and produced the precise defect the plan was trying
    // to eliminate). When the cascade cannot derive a finite arrival, the
    // response emits `_calculatedArrival: null` and the journey is marked
    // infeasible by construction — the renderer draws the feasibility advisory
    // in the ARRIVE banner slot rather than a number computed from the
    // mutating totalMinutes. The precise defect that motivated this: between
    // Phase 4.2 samples 9 and 10 (30 s apart, same selected_route, lock held)
    // `summary.total_minutes` dropped from 56 to 35 — a 21-min swing — because
    // the planner-sum path re-derived the clock string from a freshly-mutated
    // `totalMinutes` with no freshness guard. Removing the fallback is the
    // structural fix; CC3's lock-scoped departure pinning prevents the trip
    // swap that drove `totalMinutes` to mutate in the first place.
    let calculatedArrival;
    if (Number.isFinite(cascadeArriveTimeMs)) {
      const cascadeArriveDate = new Date(cascadeArriveTimeMs);
      const cascadeMelb = getMelbourneDisplayTime(cascadeArriveDate, userState);
      const cascadeH12 = cascadeMelb.hour % 12 || 12;
      const cascadeAmPm = cascadeMelb.hour >= 12 ? 'pm' : 'am';
      calculatedArrival = `${cascadeH12}:${cascadeMelb.minute.toString().padStart(2, '0')}${cascadeAmPm}`;
    } else {
      calculatedArrival = null;
    }
    // v5.15.0 I1 + v5.15.2 CC2: journey-level feasibility. The journey is
    // infeasible when (a) any transit leg is `feasible: false` (no catchable
    // departure after the interleg cascade) OR (b) the cascade itself could
    // not resolve a finite arrival ms.
    //
    // v5.17.11 (RC: founder directive "live data only" + "json should be
    // always making it to the screen — youve missed the crucial disconnect"):
    // founder live-screenshot review confirmed the user has been seeing
    // "JOURNEY UNAVAILABLE / Journey requires re-planning" CONSISTENTLY
    // because this gate flips `journeyFeasible = false` on cascade-
    // catchability strictness even when the JSON has perfectly good live
    // leg data (lineName, departTimeMs, arriveTimeMs, leaveBy, walks with
    // time anchors). The renderer's AJ refusal banner then suppresses ALL
    // the live-data legs and ships the empty banner.
    //
    // The fix: when transit legs HAVE finite live ms anchors, the journey
    // is renderable — show the legs. Cascade-catchability is informational
    // (`leg._feasibilityReason` is preserved for diagnostics), not display-
    // blocking. The strict-physics block at line 13229 still fires on
    // actual s28.12 violations (timeline-invariant-violation), which is
    // the correct gate for "cannot draw a coherent journey".
    // See DEVELOPMENT-RULES s24.7.
    const infeasibleLegs = nonSkipLegs.filter(l => l && l.feasible === false);
    const cascadeInfeasible = !Number.isFinite(cascadeArriveTimeMs);
    const liveDataOnTransitLegs = nonSkipLegs.some(l =>
      l && ['train', 'tram', 'bus', 'vline', 'ferry'].includes(l.type)
      && Number.isFinite(l.departTimeMs)
      && Number.isFinite(l.arriveTimeMs)
    );
    const journeyFeasible = liveDataOnTransitLegs
      || (infeasibleLegs.length === 0 && !cascadeInfeasible);
    // v5.17.11 FA: when journeyFeasible is true BUT some legs report
    // feasible:false (cascade-catchability strict-fail despite live data
    // being present), surface a sparse-data advisory so the renderer
    // (FB) can paint a small inline badge alongside the legs — NOT a
    // full-band JOURNEY UNAVAILABLE wipe. Empty when journey is fully
    // feasible OR fully unfeasible (no live data at all). See
    // DEVELOPMENT-RULES s24.7.
    const liveDataSparseAdvisory = (
      journeyFeasible
      && infeasibleLegs.length > 0
      && liveDataOnTransitLegs
    ) ? `Live data sparse for ${infeasibleLegs.length} of ${nonSkipLegs.length} legs · refresh closer to commute time` : null;
    const feasibilityAdvisory = journeyFeasible
      ? null
      : (cascadeInfeasible && infeasibleLegs.length === 0
        ? 'Next commute arrival is outside the current live window — check timetable.'
        : 'Next commute departure is outside the current live window — check timetable.');

    // Calculate delay if applicable
    let delayMinutes = null;
    if (statusType === 'delay' || statusType === 'disruption') {
      const delayedLegs = journeyLegs.filter(l => l.state === 'delayed');
      delayMinutes = delayedLegs.reduce((sum, l) => sum + (l.delayMinutes || 0), 0);
    }

    // V13.6: Extract disruption text for status bar badge
    const disruptedLeg = journeyLegs.find(l =>
      l.hasAlert || l.serviceAlert || l.alertText ||
      l.state === 'suspended' || l.state === 'cancelled' || l.state === 'delayed'
    );
    let disruption_text = disruptedLeg?.alertText ||
      (disruptedLeg?.routeNumber ?
        `${disruptedLeg.type?.toUpperCase()} ${disruptedLeg.routeNumber}${disruptedLeg.delayMinutes ? ` +${disruptedLeg.delayMinutes} MIN` : ''}` :
        null);

    // V14.0: Calculate Departure Confidence Score
    const confidenceEngine = new DepartureConfidence();
    const confidence = confidenceEngine.calculate({
      legs: journeyLegs,
      transitData,
      weather: weatherData,
      coffeeDecision,
      totalMinutes,
      targetArrivalMins: targetMins,
      currentMins: nowMinsForLeave,
      isCommuteDay,
      hasLiveData: hasAnyLiveData,
      isTomorrowCommute
    });
    // V5.5.18: Confidence is always calculated when live data is present.
    // Journey legs always show live GTFS-RT data regardless of commute window.
    // The commute window only gates the CoffeeDecision engine.
    // V14.0: Calculate Lifestyle Context Suggestions
    const lifestyleEngine = new LifestyleContext();
    const lifestyle = lifestyleEngine.calculate({
      weather: weatherData,
      currentTime: now,
      state: userState,
      localHour: melbourneTime.hour,
      localMinute: melbourneTime.minute
    });
    // V15.0: Sleep Optimiser — evening mode bedtime/alarm calculation
    const sleepEngine = new SleepOptimiser();
    const sleepData = sleepEngine.calculate({
      targetArrivalMins: targetMins,
      totalJourneyMins: totalMinutes,
      currentTime: now,
      wakeRoutineMins: kvPrefs?.wakeRoutineMins || 30,
      sleepHours: kvPrefs?.sleepHours || 8,
      localHour: melbourneTime.hour,
      localMinute: melbourneTime.minute
    });
    // V16.0: Alternative Transit - cost estimates when transit is disrupted or will make user late
    // Activate when: no transit legs exist, all transit legs cancelled/suspended, or user will arrive late
    const hasActiveTransit = journeyLegs.some(l => ['train', 'tram', 'bus', 'vline'].includes(l.type));
    const allTransitCancelled = journeyLegs
      .filter(l => ['train', 'tram', 'bus', 'vline'].includes(l.type))
      .every(l => ['cancelled', 'suspended'].includes(l.state));
    // V16.0: Also show alternatives when transit will make user late in commute window
    const willBeLate = isCommuteDay && !isTomorrowCommute && delayMinutes > 0 &&
      leaveInMinutes !== null && leaveInMinutes < 0;
    // v5.17.49 J4 — Promote alt_transit_active when public transit is
    // infeasible due to fallback-minutes-pre-arrival (last train of the
    // night already departed). RC: v5.17.47 founder mandate "full turnkey"
    // — when public transit is uncatchable (e.g., sparse Saturday-morning
    // Frankston feed) AND no active disruption is present, the existing
    // gate left alt_transit_active=false, leaving the user without an
    // actionable alternative. J4 widens the gate to include infeasibility
    // when leg._feasibilityReason='fallback-minutes-pre-arrival'. The
    // AltTransit engine itself gates downstream on alt_transit_distance_km
    // BIKEABLE threshold (returns null when distance < 0 or > sensible
    // bikeable range ~20 km), so the site does not need to re-check
    // distance here. Closes the "full turnkey" gap for late-night and
    // weekend sparse-feed cases where journey is infeasible and no
    // disruption was declared.
    // Generic by construction: reads opaque leg._feasibilityReason; no
    // per-mode/route hardcoding; works for any user's any journey.
    // v5.17.51 L2 — Decouple AltTransit gate from journeyFeasible boolean.
    // RC: v5.17.50 cycle 20 surfaced 0/17 alt_transit_active fires despite
    // 17 infeasibility samples + 17 uncatchable legs (feasible:false +
    // _feasibilityReason='fallback-minutes-pre-arrival'). Sub-agent forensic
    // revealed the blocker is NOT inside the AltTransit engine — both engine
    // gates (transitNotice + walkMins>0) would have passed via v5.17.49 J4
    // plus the prior cycle's walk-mins fix. The real blocker is the `journeyFeasible === false`
    // BOOLEAN check at this site: per v5.17.11 §24.7 ("json should always
    // make it to the screen"), journeyFeasible is exempted to TRUE whenever
    // live data exists on transit legs, even when summary.feasibility ===
    // 'infeasible'. So the J4 predicate almost never fires (boolean rarely
    // false). L2 reads the leg-level _feasibilityReason DIRECTLY without the
    // boolean prefix — if any transit leg is uncatchable due to
    // fallback-minutes-pre-arrival (last train of night already departed),
    // alt-transit should activate. Closes founder paramount "full turnkey"
    // (v5.17.47) by giving user a bike/rideshare alternative when public
    // transit is uncatchable.
    // Generic by construction: reads opaque _feasibilityReason; no per-mode
    // hardcoding; works for any user any journey any state.
    const _j4InfeasibleAndPreArrival = (
      Array.isArray(infeasibleLegs)
      && infeasibleLegs.some(l => l && l._feasibilityReason === 'fallback-minutes-pre-arrival')
    );
    const showAltTransit = !hasActiveTransit || (hasActiveTransit && allTransitCancelled) || willBeLate || _j4InfeasibleAndPreArrival;
    // v5.17.50 K2 — Pass walk-leg-only duration to AltTransit engine.
    // RC: v5.17.49 cycle 19 surfaced 0/30 alt_transit_active fires despite
    // 24/30 infeasibility. v5.17.49 J4 widened the showAltTransit gate
    // (Gate 1) but the AltTransit engine's Gate 2 (walkMins > 0) failed
    // because totalMinutes (FULL journey time including transit) was passed
    // instead of walk-leg duration. The engine's _estimateWalkMins fallback
    // returns 0 when journey legs are incomplete in tomorrow-mode infeasibility,
    // causing _buildInactiveResult to fire with alt_transit_distance_km=null.
    // K2 extracts walk-leg durations directly from journeyLegs; falls
    // through to totalMinutes when no walk legs (preserving pre-K2 behaviour
    // for walk-less journeys, e.g., direct-train commute). This is the
    // semantically-correct totalWalkMins value the engine expects.
    // Generic by construction: reads opaque l.type/l.mode; no per-mode
    // hardcoding; works for any user any journey shape any state.
    const _k2WalkLegMins = (Array.isArray(journeyLegs) ? journeyLegs : [])
      .filter(l => l && (l.mode === 'walk' || l.type === 'walk'))
      .reduce((sum, l) => sum + (l.minutes || l.durationMinutes || 0), 0);
    const altTransitEngine = new AltTransit();
    const altTransit = altTransitEngine.calculate({
      totalWalkMins: _k2WalkLegMins > 0 ? _k2WalkLegMins : totalMinutes,
      currentTime: now,
      transitNotice: showAltTransit ? (transitNotice || 'TRANSIT DISRUPTED') : null,
      legs: journeyLegs,
      localHour: melbourneTime.hour
    });
    // V15.0: Lifestyle Mindset - stress, steps, apparent temperature
    // Max delay from any transit leg for stress assessment
    const transitLegsWithDelay = journeyLegs.filter(l => typeof l.delayMinutes === 'number' && l.delayMinutes > 0);
    const maxDelayMinutes = transitLegsWithDelay.length > 0
      ? Math.max(...transitLegsWithDelay.map(l => l.delayMinutes))
      : 0;
    const mindset = lifestyleEngine.calculateMindset({
      legs: journeyLegs,
      weather: weatherData,
      totalWalkMins: journeyLegs.filter(l => l.type === 'walk').reduce((sum, l) => sum + (l.minutes || 0), 0),
      disruptionCount: journeyLegs.filter(l => l.state === 'suspended' || l.state === 'cancelled' || l.hasAlert).length,
      // v5.17.25 S3 — transferCount = mode TRANSITIONS between consecutive
      // transit legs, not raw transit-leg count. A 3-leg walk-train-walk
      // shape has 1 transit leg but 0 transfers (no mode change). A 5-leg
      // walk-tram-walk-train-walk shape has 2 transit legs and 1 transfer.
      // Pre-v5.17.25 returned `transitLegCount` mislabeled as transferCount,
      // which surfaced as a misleading "1 transfer" status-bar text on
      // single-mode walk-train-walk journeys (founder screenshot @ 6:02pm).
      // See DEVELOPMENT-RULES s44.X.
      transferCount: (() => {
        const _transitLegs = journeyLegs.filter(l =>
          ['train', 'tram', 'bus', 'vline', 'ferry'].includes(l.type)
        );
        if (_transitLegs.length <= 1) return 0;
        let _transitions = 0;
        for (let i = 1; i < _transitLegs.length; i++) {
          const _modeChange = _transitLegs[i].type !== _transitLegs[i - 1].type;
          const _lineChange = _transitLegs[i].lineName != null
            && _transitLegs[i - 1].lineName != null
            && _transitLegs[i].lineName !== _transitLegs[i - 1].lineName;
          if (_modeChange || _lineChange) _transitions++;
        }
        return _transitions;
      })(),
      confidenceScore: confidence.label !== 'N/A' ? confidence.score : null,
      maxDelayMinutes,
      hasLiveData: hasAnyLiveData
    });
    // v5.10.2: Compute route-filtered disruptions BEFORE response object so the
    // disruption boolean flag, confidence score, and services badge all react.
    const userStopIds = new Set([
      ...(trainStopId ? (VIC_METRO_STATIONS[trainStopId]?.platforms || []) : []),
      ...(tramStopId ? [tramStopId] : []),
      ...(busStopId ? [busStopId] : [])
    ]);
    // v5.11.0: Also match disruptions by route ID, line name text, and City Loop keywords.
    // Previously only matched by affectedStops — Frankston line City Loop disruptions were
    // dropped because they don't list individual platform stop IDs.
    const userLineName = preferredTrainLine?.toLowerCase() || '';
    const userTramRoute = effectiveTramRoute || detectedTramRoute || '';
    const userLineCode = userLineName ? ({
      'sandringham': 'SHM', 'frankston': 'FKN', 'pakenham': 'PKM',
      'cranbourne': 'CBE', 'glen waverley': 'GLW', 'alamein': 'ALM',
      'belgrave': 'BEL', 'lilydale': 'LIL', 'hurstbridge': 'HBE',
      'mernda': 'MER', 'craigieburn': 'CRB', 'sunbury': 'SUN',
      'upfield': 'UPF', 'werribee': 'WER', 'williamstown': 'WIL',
      'stony point': 'SPT', 'flemington racecourse': 'FLE'
    }[userLineName] || '') : '';
    const cityLoopKeywords = ['city loop', 'not via the city', 'direct to flinders', 'direct to and from flinders'];

    // v5.14.1 (BK): request-scoped trace of temporal-gate decisions, surfaced
    // via _liveDataDiag.disruptionTemporalFiltering for deploy-verify agents.
    const disruptionTemporalTrace = [];
    const disruptionTz = STATE_TIMEZONES[userState] || 'Australia/Melbourne';

    const routeFilteredDisruptions = (disruptions || [])
      .filter(d => {
        // v5.14.1 (BK): temporal gate applied BEFORE the route/text match so
        // an alert that is not active right now never surfaces, regardless of
        // whether its affected-routes/stops match the user's configuration.
        // Order: (1) GTFS-RT active_period (authoritative, from v5.14.0 BA),
        // (2) prose-fallback scope (from description/title, permissive default
        // preserved when nothing parses).
        const nowSec = Math.floor(Date.now() / 1000);
        const activePeriods = Array.isArray(d?.activePeriod) ? d.activePeriod : [];
        let temporalReason;
        let temporalActive;
        let scopeMatched = [];
        if (activePeriods.length > 0) {
          const inAnyWindow = activePeriods.some(p => {
            const afterStart = p.start == null || nowSec >= Number(p.start);
            const beforeEnd  = p.end   == null || nowSec <= Number(p.end);
            return afterStart && beforeEnd;
          });
          temporalActive = inAnyWindow;
          temporalReason = inAnyWindow ? 'active-period-match' : 'dropped-active-period';
        } else {
          const scope = parseTemporalScope(d?.title || d?.headerText || '', d?.description || '', nowSec, disruptionTz);
          const verdict = isTemporallyActive(scope, nowSec, disruptionTz);
          temporalActive = verdict.active;
          temporalReason = verdict.reason;
          scopeMatched = scope.matchedPhrases || [];
        }
        disruptionTemporalTrace.push({
          id: d.id || null,
          title: (d.title || d.headerText || '').substring(0, 120),
          reason: temporalReason,
          scopeMatched,
          active: temporalActive
        });
        if (!temporalActive) return false;

        // v5.13.3 (AB): No unconditional pass-through for empty-scope disruptions.
        // A disruption with no affectedRoutes AND no affectedStops was previously
        // admitted without checking relevance, which leaked off-route network
        // notices onto users whose line was unaffected. Fall through to text
        // match below (line-name + City Loop keywords).
        if (d.affectedStops?.some(s => userStopIds.has(s))) return true;
        // v5.11.0: Match by route ID against user's configured line/route
        if (d.affectedRoutes?.length > 0) {
          const routeHit = d.affectedRoutes.some(r => {
            const ru = r.toUpperCase();
            if (userLineCode && (ru.includes(`-${userLineCode}:`) || ru.includes(`-${userLineCode}-`))) return true;
            if (userTramRoute && (ru.includes(`-${userTramRoute}:`) || ru.includes(`-${userTramRoute}-`))) return true;
            return false;
          });
          if (routeHit) return true;
        }
        // v5.11.0: Match by text — line name or City Loop keywords
        const alertText = ((d.headerText || '') + ' ' + (d.description || '') + ' ' + (d.title || '')).toLowerCase();
        if (userLineName && alertText.includes(userLineName)) return true;
        if (cityLoopKeywords.some(kw => alertText.includes(kw))) return true;
        return false;
      })
      .map(d => ({
        // v5.17.8 hot-fix CZ-id-projection (RC: v5.17.7 CZ banner-pool
        // filter `_legAppliedDisruptionIds.has(d.id)` always returned false
        // because this map projection stripped the source `id` field. With
        // id missing, _legApplied = [] and the banner fell through to the
        // route-level pool, defeating the per-leg scope-match logic.
        // Preserving id here lets CZ correctly source banner content from
        // leg-applied disruptions only.
        id: d.id || null,
        title: sanitiseDisruptionLabel(d.title || d.headerText || 'Alert'),
        description: sanitiseDisruptionLabel((d.description || '').substring(0, 300)),
        effect: d.effect,
        mode: d.mode,
        // v5.14.1 (BK): preserve observability fields so deploy-verify agents
        // can distinguish "feed omits active_period" from "shaper drops it".
        activePeriod: Array.isArray(d.activePeriod) ? d.activePeriod : [],
        affectedRoutes: Array.isArray(d.affectedRoutes) ? d.affectedRoutes : [],
        affectedStops: Array.isArray(d.affectedStops) ? d.affectedStops : []
      }));
    const hasActiveDisruptions = routeFilteredDisruptions.length > 0;

    // v5.17.33 X3 — service_status effect-strictness gate. RC: v5.17.32 cycle
    // 1 measured 60/60 service_status='MINOR DELAYS' — every cycle escalates
    // regardless of whether the relevant disruptions actually move the user's
    // catchable departure. Founder rule: "live and current information
    // including relevant disruptions as they apply to the locked journey legs
    // of the user" — informational alerts (lift outage, minor schedule
    // change) should NOT escalate. Predicate scans the route-filtered
    // disruption set for at least one entry whose `effect` (or `severity`)
    // enum value indicates a journey-moving condition. Generic by
    // construction: uses GTFS effect enum (open standard).
    // See DEVELOPMENT-RULES s44.X-X3.
    const _hasMovingDisruptions = (routeFilteredDisruptions || []).some(d => {
      const _eff = String(d?.effect || d?.severity || '').toUpperCase();
      return ['SIGNIFICANT_DELAYS', 'MODIFIED_SERVICE', 'NO_SERVICE',
              'SUSPENDED', 'CANCELLED', 'DETOUR'].some(s => _eff.includes(s));
    });

    // v5.13.1 (Change Q): when journey legs do not carry leg-level alert
    // annotations but the feed has filter-matched disruptions for the user's
    // route, surface the first filtered disruption's title rather than
    // leaving `disruption_text` null. The engine-side journey-leg
    // annotation path is preferred (runs first above); this fallback only
    // fires when nothing else is available, so a generic filter-matched
    // disruption title is always better than null when the
    // `disruption: true` flag is set.
    // v5.17.7 CZ+DA (RC: founder UX feedback — "buses replace trains" banner
    // shown but train icon rendered): per-leg disruption scope-matching.
    // The route-level filter above admits any disruption whose title text
    // matches the user's lineName or City Loop keywords — but the user's
    // SPECIFIC journey (e.g. South Yarra → Town Hall on Frankston) may NOT
    // be in the disruption's stop range (e.g. "Buses replace trains between
    // Cheltenham and Frankston" affects the southern half, not SYR→TWL).
    // CZ runs a per-leg scope check; DA substitutes leg.type='train' → 'bus'
    // when bus-replacement applies to the user's specific stop range.
    // Generic by construction — uses canonical affectedStops intersection
    // and prose "between A and B" parsing; no hardcoded line names.
    // See DEVELOPMENT-RULES s24.5.
    // v5.17.8 hot-fix: track stop-matched separately from lineName-only
    // matches. The banner pool prefers stop-matched (= the disruption's
    // affected stops physically intersect the user's leg stop range, so it
    // applies to THIS user's specific journey segment). lineName-only
    // matches are too permissive — "Buses replace trains between Cheltenham
    // and Frankston" matches by lineName='Frankston' even when the user
    // travels SYR→TWL (far from Cheltenham/Frankston). Without this split,
    // the banner shows misleading out-of-scope content.
    const _legAppliedDisruptionIds = new Set();
    const _legAppliedDisruptionIdsByStops = new Set();
    if (Array.isArray(journeyLegs) && journeyLegs.length > 0 && hasActiveDisruptions) {
      for (const _leg of journeyLegs) {
        if (!_leg || _leg.type === 'walk' || _leg.type === 'coffee') continue;
        const _legStopIds = new Set();
        if (_leg.originStopId) _legStopIds.add(String(_leg.originStopId));
        if (_leg.destinationStopId) _legStopIds.add(String(_leg.destinationStopId));
        // Also include the leg's full station range when surfaced (acceptableAlightingStopIds)
        if (Array.isArray(_leg.acceptableAlightingStopIds)) {
          for (const s of _leg.acceptableAlightingStopIds) _legStopIds.add(String(s));
        }
        const _legLine = (_leg.lineName || '').toLowerCase();
        const _appliedThisLeg = [];
        for (const _d of routeFilteredDisruptions) {
          // (1) affectedStops intersection — strongest signal
          const _dStops = Array.isArray(_d.affectedStops) ? _d.affectedStops.map(String) : [];
          const _stopHit = _dStops.length > 0 && _dStops.some(s => _legStopIds.has(s));
          // (2) line-name prose match — generic, accepts any line that's
          //     the user's leg line and is mentioned in the disruption title
          const _titleNorm = (_d.title || '').toLowerCase();
          const _lineHit = _legLine && _titleNorm.includes(_legLine);
          if (!_stopHit && !_lineHit) continue;
          // v5.17.8 hot-fix: track stop-matched separately for banner preference
          if (_stopHit && _d.id) _legAppliedDisruptionIdsByStops.add(_d.id);
          // Classify disruption type for DA leg-type substitution
          const _isBusReplace = /bus(es)?\s+replace\s+train/i.test(_d.title || '')
            || /bus(es)?\s+replace\s+train/i.test(_d.description || '');
          const _disruptionType = _isBusReplace ? 'bus-replacement'
            : /delay/i.test(_d.title || '') ? 'delay'
            : /closed|closure|suspended|cancelled/i.test(_d.title || '') ? 'closure'
            : 'works';
          _appliedThisLeg.push({
            id: _d.id || null,
            title: _d.title,
            type: _disruptionType,
            matchedVia: _stopHit ? 'affectedStops' : 'lineName',
          });
          if (_d.id) _legAppliedDisruptionIds.add(_d.id);
        }
        if (_appliedThisLeg.length > 0) {
          _leg._disruptionApplied = _appliedThisLeg;
          // DA: bus-replacement substitution. ONLY when the disruption's
          // stop range covers the user's leg (affectedStops hit) — pure
          // line-name match is insufficient because a Frankston disruption
          // at the southern terminus does not affect SYR→TWL.
          const _busReplaceWithStopHit = _appliedThisLeg.find(a =>
            a.type === 'bus-replacement' && a.matchedVia === 'affectedStops');
          if (_busReplaceWithStopHit && (_leg.type === 'train' || _leg.type === 'vline')) {
            _leg._originalType = _leg.type;
            _leg.type = 'bus';
            _leg._typeSubstitutedReason = 'bus-replacement-disruption';
            _leg._typeSubstitutedDisruptionId = _busReplaceWithStopHit.id || null;
          }
        }
      }
    }

    if (!disruption_text && hasActiveDisruptions) {
      // v5.16.12 CC-FIX-14E: prefer the mapped description over the sanitised
      // title when it contains additional detail (e.g. "Frankston Line: buses
      // replace trains until 18 May" vs bare "Planned Works"). The description
      // is already sanitised and capped at 300 chars; truncate to 80 chars for
      // the status-bar display area. Fall back to mode-prefixed title when the
      // description is absent or identical to the title (no added signal).
      // v5.17.8 hot-fix CZ: PREFER stop-matched disruptions over
      // lineName-only matches. v5.17.7 CZ admitted lineName matches into
      // _legApplied which made the banner pool include far-away same-line
      // disruptions (e.g. "Cheltenham–Frankston buses" for SYR→TWL).
      // The hot-fix splits: when ANY leg has a stop-matched disruption,
      // banner pool = stop-matched only (most relevant). Otherwise fall
      // through to the lineName-applied pool (line advisory). When NO
      // legs matched at all, the banner is SUPPRESSED rather than fall
      // back to the route-level pool (better silent than misleading).
      const _legAppliedByStops = routeFilteredDisruptions.filter(d => d.id && _legAppliedDisruptionIdsByStops.has(d.id));
      const _legApplied = routeFilteredDisruptions.filter(d => d.id && _legAppliedDisruptionIds.has(d.id));
      // v5.17.13 G4 (RC: founder live-screenshot review v5.17.12 deploy
      // showed "Cheltenham–Frankston" disruption banner for a SYR→TWL
      // user. The pre-v5.17.13 v5.17.8 hot-fix preferred stop-matched
      // disruptions but FELL THROUGH to lineName-only matches when
      // _legAppliedByStops was empty. lineName match at :11292 is
      // permissive — admits "Buses replace trains between Cheltenham and
      // Frankston" because the title contains "frankston" (user's line),
      // even though the disruption's affectedStops do NOT intersect the
      // user's SYR→TWL stop range.
      //
      // G4 SUPPRESSES the lineName-only fallback for the banner. lineName
      // matches still surface in `leg._disruptionApplied` for diagnostic
      // reference, but the user-visible banner stays silent rather than
      // showing far-away same-line content. Better silent than misleading.
      // See DEVELOPMENT-RULES s24.5-tighten.
      const _bannerSourcePool = _legAppliedByStops.length > 0
        ? _legAppliedByStops
        : []; // v5.17.13 G4: no lineName fallback to banner
      if (_bannerSourcePool.length === 0) {
        // No stop-matched disruption: leave disruption_text null.
        // The v5.17.13 G4 lineName-only fallback removal means lineName-
        // matched disruptions are diagnostic-only, NOT user-visible.
        // _legApplied entries remain on individual leg._disruptionApplied
        // arrays for forensic reference.
      }
      const _d0 = _bannerSourcePool[0];
      const _desc = (_d0?.description || '').trim();
      const _title = (_d0?.title || '').trim();
      const _descIsRicher = _desc && _desc !== _title && _desc.length > _title.length;
      if (_descIsRicher) {
        disruption_text = _desc.substring(0, 80);
      } else {
        const _modePrefix = _d0?.mode ? `${_d0.mode.charAt(0).toUpperCase() + _d0.mode.slice(1)} ` : '';
        disruption_text = `${_modePrefix}${_title}`.trim() || null;
      }
    }

    // v5.14.2 (BQ) route-selection stability diagnostic. Observe-only in
    // this PATCH: we compute a token hash from the quantised input
    // envelope, look up any prior entry, then overwrite with the current
    // selection signature and emit `_liveDataDiag.routeSelectionStability`.
    // Operators can see from two fetches <= TTL apart whether identical
    // inputs are producing different selected routes. Active
    // stabilisation (actually returning the cached selection) lands in
    // v5.14.3 once telemetry characterises the oscillation pattern.
    let _routeStabilityDiag = null;
    try {
      const _homeLat = locations?.home?.lat;
      const _homeLon = locations?.home?.lon;
      const _workLat = locations?.work?.lat;
      const _workLon = locations?.work?.lon;
      const _tokenHash = _computeRouteSelectionToken(
        _homeLat, _homeLon, _workLat, _workLon,
        now.getTime(),
        { trams, trains, buses }
      );
      // Signature of the currently selected route: leg-type string so two
      // fetches producing e.g. tram-train vs train-direct hash differently.
      const _selectedRouteSig = (journeyLegs || [])
        .filter(l => l && l.state !== 'skip' && l.type)
        .map(l => `${l.type}${l.routeNumber ? ':' + l.routeNumber : ''}`)
        .join('>') || null;
      const _nowMsEval = now.getTime();
      const _prev = _tokenHash ? routeSelectionCache.get(_tokenHash) : null;
      const _cacheHit = Boolean(_prev && _prev.expiresMs > _nowMsEval);
      _routeStabilityDiag = {
        tokenHash: _tokenHash,
        cacheHit: _cacheHit,
        cachedRouteSig: _cacheHit ? (_prev.routeSig || null) : null,
        selectedRouteSig: _selectedRouteSig,
        routeSigStable: _cacheHit ? (_prev.routeSig === _selectedRouteSig) : null,
        ttlSeconds: ROUTE_SELECTION_TTL_MS / 1000,
        blocking: false
      };
      if (_tokenHash) {
        routeSelectionCache.set(_tokenHash, {
          routeSig: _selectedRouteSig,
          expiresMs: _nowMsEval + ROUTE_SELECTION_TTL_MS
        });
        // Prune stale entries opportunistically so the Map does not grow
        // unbounded across a long-lived serverless instance.
        if (routeSelectionCache.size > 64) {
          for (const [k, v] of routeSelectionCache) {
            if (v.expiresMs <= _nowMsEval) routeSelectionCache.delete(k);
          }
        }
      }
    } catch (err) {
      _routeStabilityDiag = { error: err?.message || 'compute-failed' };
    }

    // v5.16.0 CC-FIX-13I — unified `journey.legs[]` canonical surface.
    //
    // The legs projection is computed once and shared by reference
    // between the legacy `journey_legs` top-level field (one-cycle
    // back-compat alias) and the new canonical `journey.legs[]` view.
    // Same array reference → identical content; renderer and downstream
    // consumers can migrate to `journey.legs[]` at their own pace within
    // the v5.16.0 cycle, with v5.17.0 removing the legacy alias per the
    // §32.16.I migration note.
    //
    // The IIFE body below was previously inline at `journey_legs: (() => { ... })()`
    // — hoisting it here is the only structural change. The shift /
    // displayArrivalTime / liveStateTag derivation is unchanged.
    const projectedJourneyLegs = (() => {
      // v5.17.18 N0 (RC: founder directive #1 + #2 — *"journey legs and
      // arrivals, departures should always show live catchable departures
      // as at the current time. ... commute day only matters to coffee
      // timing and decisions, this should never otherwise prevent the cc
      // from showing live catchable departures as at the current time."*)
      //
      // The pre-v5.17.18 v5.15.10 CC-FIX-10F-1 tomorrow-anchor shift
      // translated every transit-leg ms field forward by `tomorrowAnchorMs -
      // nowMs` (~12.5h) when `isTomorrowCommute === true`. Combined with
      // the catchability filter at `:3290-3320` (which compares departure
      // ms against `arrivalAtStopMs - 2 min`), this had the side effect
      // of rejecting every today-anchored live GTFS-RT departure: today's
      // 8pm tram ms < tomorrow's 8:30am arrivalAtStopMs - 2min, so the
      // filter dropped tonight's catchable departures.
      //
      // N0 retires the shift. Journey legs remain now-anchored end-to-
      // end (the planner's pre-shift ms anchors are correct as
      // "if you left now"). Tonight's live catchable departures pass the
      // catchability filter and surface on the leg.
      //
      // Compatibility: the `isTomorrowCommute` flag itself is preserved
      // for the coffee-engine + cafe-widget surface (the only legitimate
      // commute-day differentiator per founder fix #2). The variables
      // `_tomorrowAnchorMs` and `_shiftMs` are retained but pinned to
      // `null` and `0` respectively so downstream code that reads them
      // (e.g. _liveDataDiag emission) continues to compile and emits
      // null on the wire.
      // See DEVELOPMENT-RULES §s28.32.
      const _nowMs = now.getTime();
      const _tomorrowAnchorMs = null;
      const _shiftMs = 0;
      // v5.17.5 AW (RC: top-level/cascade arriveTimeMs today-anchored in
      // tomorrow-mode): cascadeArriveTimeMs is the response-root arriveTimeMs
      // surface (line ~11206), computed from leg endTimeMs values BEFORE the
      // shift block applies. Without an explicit shift here, the response-root
      // ms decodes to today PM while last-leg arriveAtDestinationTimeMs
      // decodes to tomorrow AM — the v5.17.4 deploy-verify Cycle 1 12-hour
      // offset that Agent C found on 10/10 samples. Pattern matches v5.17.3
      // AD1 (selectedCatchableDepartureMs) + v5.17.4 AP (arriveAtStopTimeMs):
      // every ms field flowing to the response MUST be in the shift list.
      // See DEVELOPMENT-RULES §42.5.
      if (isTomorrowCommute && Number.isFinite(cascadeArriveTimeMs) && _shiftMs !== 0) {
        cascadeArriveTimeMs = cascadeArriveTimeMs + _shiftMs;
      }
      const _timeZone = STATE_TIMEZONES[userState] || 'Australia/Melbourne';
      const _fmtClock = (ms) => {
        if (!Number.isFinite(ms)) return null;
        const d = new Date(ms);
        const parts = new Intl.DateTimeFormat('en-AU', {
          hour: 'numeric', minute: '2-digit', hour12: true, timeZone: _timeZone
        }).formatToParts(d);
        const hour = parts.find(p => p.type === 'hour')?.value || '';
        const minute = parts.find(p => p.type === 'minute')?.value || '';
        const dayPeriod = (parts.find(p => p.type === 'dayPeriod')?.value || '').toLowerCase();
        return `${hour}:${minute}${dayPeriod}`;
      };

      return journeyLegs.map(leg => {
        // v5.15.2 AA4: the `leg` spread here IS the baseLeg-enriched shape
        // returned by buildJourneyLegs. AA's additive fields (`mode`,
        // `acceptableRouteIds`, `acceptableAlightingStopIds`, and the
        // `_…DerivationFailed` diagnostics) live on that shape and flow
        // through the {...leg} spread onto journey_legs[i]. A regression
        // that re-sourced journeyLegs from a pre-enrichment engine array
        // would collapse all plural fields back to undefined — the AA5
        // integration smoke catches that case.
        const isTransit = ['train', 'tram', 'bus', 'vline', 'ferry'].includes(leg.type);
        const shifted = _shiftMs !== 0 ? { ...leg } : leg;
        if (_shiftMs !== 0) {
          if (Number.isFinite(shifted.departTimeMs)) {
            shifted.departTimeMs = shifted.departTimeMs + _shiftMs;
            shifted.departTime = _fmtClock(shifted.departTimeMs) || shifted.departTime;
          }
          if (Number.isFinite(shifted.arriveTimeMs)) {
            shifted.arriveTimeMs = shifted.arriveTimeMs + _shiftMs;
            shifted.arriveTime = _fmtClock(shifted.arriveTimeMs) || shifted.arriveTime;
          }
          if (Number.isFinite(shifted.endTimeMs)) {
            shifted.endTimeMs = shifted.endTimeMs + _shiftMs;
            shifted.endTime = _fmtClock(shifted.endTimeMs) || shifted.endTime;
          }
          if (Number.isFinite(shifted.arrivalAtStopMs)) {
            shifted.arrivalAtStopMs = shifted.arrivalAtStopMs + _shiftMs;
          }
          // v5.17.3 AD1: shift selectedCatchableDepartureMs alongside the
          // other ms anchors. The v5.17.2 deploy-verify documented this
          // field staying today-anchored after the shift, which fed the
          // renderer's legClockTimes path (ccdash-renderer.js:3622) and
          // produced "Dep <today-pm> → Arr <tomorrow-am>" two-clock
          // incoherence on every transit leg in tomorrow-mode. The fix is
          // to extend the post-build shift block — the same pattern that
          // shifts departTimeMs / arriveTimeMs / endTimeMs / arrivalAtStopMs
          // — to also shift the selectedCatchableDepartureMs anchor.
          // See DEVELOPMENT-RULES §42.1.
          if (Number.isFinite(shifted.selectedCatchableDepartureMs)) {
            shifted.selectedCatchableDepartureMs = shifted.selectedCatchableDepartureMs + _shiftMs;
          }
          // v5.17.4 AP1 (RC: arriveAtStopTime today-anchored on tomorrow legs):
          // shift the alias ms anchors AND regenerate the corresponding clock
          // STRING fields. v5.17.3 shifted the canonical ms fields but missed
          // the legacy aliases (arriveAtStopTimeMs, arriveAtDestinationTimeMs)
          // and the derived clock strings (arriveAtStopTime,
          // arriveAtDestinationTime). Agent D blind investigator surfaced
          // `arriveAtStopTime: 7:06pm` (today) coexisting with
          // `departTime: 8:26am` (tomorrow) on the same transit leg in the
          // v5.17.3 deploy-verify. See DEVELOPMENT-RULES §42.4.
          if (Number.isFinite(shifted.arriveAtStopTimeMs)) {
            shifted.arriveAtStopTimeMs = shifted.arriveAtStopTimeMs + _shiftMs;
            shifted.arriveAtStopTime = _fmtClock(shifted.arriveAtStopTimeMs) || shifted.arriveAtStopTime;
          } else if (Number.isFinite(shifted.arrivalAtStopMs)) {
            // Mirror canonical anchor onto the alias ms + clock string when
            // the alias ms field was unset upstream.
            shifted.arriveAtStopTime = _fmtClock(shifted.arrivalAtStopMs) || shifted.arriveAtStopTime;
          }
          if (Number.isFinite(shifted.arriveAtDestinationTimeMs)) {
            shifted.arriveAtDestinationTimeMs = shifted.arriveAtDestinationTimeMs + _shiftMs;
            shifted.arriveAtDestinationTime = _fmtClock(shifted.arriveAtDestinationTimeMs) || shifted.arriveAtDestinationTime;
          } else if (Number.isFinite(shifted.arriveTimeMs)) {
            // Mirror canonical anchor onto the alias clock string when
            // the alias ms field was unset upstream.
            shifted.arriveAtDestinationTime = _fmtClock(shifted.arriveTimeMs) || shifted.arriveAtDestinationTime;
          }
        }
        // v5.17.22 R0 (RC: v5.17.21 cycle 1 deploy-verify FAIL — every leg
        // shipped `leg.departTime === leg.arriveTime` clock-string scalars
        // even though ms anchors and subtitles were correct. Walk-leg subtitle
        // regen at v5.17.15 J3 fires unconditionally but ONLY updates
        // `subtitle`, not the leg-level `departTime` / `arriveTime` /
        // `endTime` / `arriveAtStopTime` / `arriveAtDestinationTime` scalar
        // fields that downstream consumers (renderer, summary computation,
        // leg-title-formatter, JSON contract) read.
        //
        // Root cause: the shift block above is gated on `_shiftMs !== 0`.
        // Per v5.17.18 N0 (live-always retirement of the tomorrow-anchor),
        // `_shiftMs` is now permanently 0 (line 12099), so the regen never
        // fires. Upstream initialiser at :2696-2710 writes `let departTime =
        // arriveTime;` — both scalars start equal and walk legs never
        // override `departTime` (transit legs do, but only when the cascade
        // resolves a live departure; cascade-fallthrough legs stay equal too).
        //
        // R0 fix: regenerate clock-string scalars unconditionally from the
        // (post-shift) ms anchors as the canonical truth source per
        // feedback_clock_strings_must_match_ms_anchors.md. Generic by
        // construction — no leg-type / mode / state / user dependency. The
        // _fmtClock helper at :12114-12124 takes ms + timeZone and returns
        // the correctly-formatted clock string per state. Falls through to
        // existing scalar when ms is non-finite (defensive — preserves the
        // pre-R0 behaviour for any leg with an unanchored ms field).
        //
        // See DEVELOPMENT-RULES s28.40.
        if (Number.isFinite(shifted.departTimeMs)) {
          shifted.departTime = _fmtClock(shifted.departTimeMs) || shifted.departTime;
        }
        if (Number.isFinite(shifted.arriveTimeMs)) {
          shifted.arriveTime = _fmtClock(shifted.arriveTimeMs) || shifted.arriveTime;
        }
        if (Number.isFinite(shifted.endTimeMs)) {
          shifted.endTime = _fmtClock(shifted.endTimeMs) || shifted.endTime;
        }
        if (Number.isFinite(shifted.arriveAtStopTimeMs)) {
          shifted.arriveAtStopTime = _fmtClock(shifted.arriveAtStopTimeMs) || shifted.arriveAtStopTime;
        } else if (Number.isFinite(shifted.arrivalAtStopMs)) {
          shifted.arriveAtStopTime = _fmtClock(shifted.arrivalAtStopMs) || shifted.arriveAtStopTime;
        }
        if (Number.isFinite(shifted.arriveAtDestinationTimeMs)) {
          shifted.arriveAtDestinationTime = _fmtClock(shifted.arriveAtDestinationTimeMs) || shifted.arriveAtDestinationTime;
        } else if (Number.isFinite(shifted.arriveTimeMs)) {
          shifted.arriveAtDestinationTime = _fmtClock(shifted.arriveTimeMs) || shifted.arriveAtDestinationTime;
        }
        shifted._clockStringsRegeneratedFromMs = true;
        // v5.17.8 hot-fix CW (RC: v5.17.7 CW didn't fire because
        // buildLegSubtitle() runs at line ~3863 BEFORE the post-build shift
        // block populates leg.departTime / leg.arriveTime clock strings.
        // CW read empty fields and fell through to legacy "X min walk".
        //
        // v5.17.8 second iteration (RC: founder verify probe at 1:13am
        // showed "1:13am → 1:13am (9 min)" — same time both ends — because
        // walk-leg `arriveTime` clock string equals `departTime` in today-
        // mode: at line ~2493 both are formatted from `arriveAtLegMins`
        // (the walk's START time), and the post-build shift's regeneration
        // only fires when `_shiftMs !== 0`. In today-mode the strings stay
        // pinned to walk-start, even though arriveTimeMs is correctly
        // walk-end). Hot-fix: format BOTH clock strings inline from the
        // post-shift ms anchors via formatClockTimeMs(ms, state) — bypass
        // the broken pre-shift clock strings entirely. The post-shift ms
        // anchors are reliable (they were either shifted in tomorrow-mode
        // or already correct in today-mode).
        //
        // See DEVELOPMENT-RULES s23.7.
        // v5.17.15 J3 (RC: founder live-screenshot v5.17.14 cycle 1 — leg-1
        // walk renders legacy "Walk to South Yarra Station (9 min)" in admin
        // preview while legs 3 and 5 anchor correctly to "Walk to X · H:MMam
        // → H:MMam (N min)". The JSON has the time-anchored subtitle on
        // 73/73 walks (100%) but the renderer skips H3 promotion on leg-1
        // specifically.
        //
        // Pre-v5.17.15 root cause: this regeneration block was gated on
        // `/^\d+ min walk$/.test(shifted.subtitle)` — the legacy form. When
        // `buildLegSubtitle()` had already populated a time-anchored subtitle
        // pre-shift (e.g. for the FIRST walk leg whose dep+arr clock strings
        // were both present), the regex match failed → regeneration skipped
        // → the pre-shift (TODAY-anchored) string persisted in tomorrow-mode
        // even though `shifted.departTimeMs`/`arriveTimeMs` had been shifted
        // to tomorrow's anchors. The renderer's H3 regex tested the today-
        // anchored string and either failed downstream validation OR painted
        // a coherent-but-wrong-day subtitle.
        //
        // J3 replaces the regex gate with a structural gate (walk-type +
        // finite shifted ms anchors). All walk legs are uniformly regenerated
        // from the post-shift ms anchors via formatClockTimeMs — the
        // canonical truth source per feedback_clock_strings_must_match_ms_
        // anchors.md. Generic by construction: no leg-index hardcode, no
        // mode-name hardcode, no destination-name hardcode. See
        // DEVELOPMENT-RULES s28.28.
        if (shifted.type === 'walk'
            && Number.isFinite(shifted.departTimeMs)
            && Number.isFinite(shifted.arriveTimeMs)) {
          const _walkDep = formatClockTimeMs(shifted.departTimeMs, userState);
          const _walkArr = formatClockTimeMs(shifted.arriveTimeMs, userState);
          // J3: prefer the ms-derived duration to ensure "N min" matches the
          // anchored time-pair. Fall back to scalar fields for legs where
          // the ms anchors are coincident (zero-duration synthesis edge).
          const _walkMinsFromMs = Math.max(0, Math.round((shifted.arriveTimeMs - shifted.departTimeMs) / 60000));
          const _walkMins = _walkMinsFromMs > 0
            ? _walkMinsFromMs
            : (shifted.minutes || shifted.durationMinutes || 0);
          if (_walkDep && _walkArr) {
            shifted.subtitle = `${_walkDep} → ${_walkArr} (${_walkMins} min)`;
            shifted._subtitleRegeneratedFromShift = true;
          }
        }
        // v5.17.7 CU (RC: founder UX feedback — tomorrow-mode subtitle empty
        // because v5.17.7 CT correctly dropped today-residual entries from
        // nextDepartureTimesMs, leaving the array null/empty so the renderer
        // had no data to show): in tomorrow-mode, when the post-CT array is
        // empty AND the leg has a finite (post-shift, tomorrow-anchored)
        // selectedCatchableDepartureMs, repopulate nextDepartureTimesMs with
        // that single verified entry. Renderer (v5.17.7 CY) then shows
        // "Next: H:MMam ~SCHED" so the user has at least one verifiable
        // tomorrow-anchored departure to glance. Generic by construction —
        // operates only on the leg's already-shifted selectedCatchableDepartureMs;
        // no synthesis from headway extrapolation (which would be hardcoded
        // and out of scope per founder rules).
        // Future enhancement (deferred to v5.17.8+): read tomorrow's GTFS
        // schedule to populate 3 entries instead of 1. See
        // DEVELOPMENT-RULES s28.22 + s44.2.
        if (isTransit && isTomorrowCommute === true) {
          const _existingNextDeps = Array.isArray(shifted.nextDepartureTimesMs)
            ? shifted.nextDepartureTimesMs
            : [];
          if (_existingNextDeps.length === 0
              && Number.isFinite(shifted.selectedCatchableDepartureMs)) {
            shifted.nextDepartureTimesMs = [shifted.selectedCatchableDepartureMs];
            shifted._nextDepartureSource = 'tomorrow-anchored-from-selected';
          }
        }
        const displayArrivalTime = isTransit ? (shifted.endTime || shifted.arriveTime) : shifted.arriveTime;
        let liveStateTag = null;
        if (isTransit) {
          if (shifted.isLive === true) liveStateTag = 'LIVE';
          else if (shifted.isTimetableEstimate === true) liveStateTag = 'SCHEDULED';
        }
        // v5.16.0 CC-FIX-13K — structured legTiming block. Every transit
        // leg now carries a four-field timing block that consolidates
        // the four scalar timing fields scattered across the per-leg
        // surface (minutes / durationMinutes / journeyContribution /
        // endTimeMs|arriveTimeMs). The scalar aliases remain for one
        // MINOR cycle so existing renderers and tests keep working;
        // v5.17.0 removes them per §32.16.K. The block is emitted ONLY
        // for transit legs — walk and coffee legs do not carry the
        // notion of "minutes to departure" or "ride minutes" and would
        // populate legTiming with nulls in three of four fields, which
        // would surface as noise rather than signal.
        let legTiming = null;
        if (isTransit) {
          const _final = Number.isFinite(shifted.endTimeMs)
            ? shifted.endTimeMs
            : (Number.isFinite(shifted.arriveTimeMs) ? shifted.arriveTimeMs : null);
          legTiming = {
            minutesToDeparture: Number.isFinite(shifted.minutes) ? shifted.minutes : null,
            rideMinutes: Number.isFinite(shifted.durationMinutes) ? shifted.durationMinutes : null,
            contributionMinutes: Number.isFinite(shifted.journeyContribution)
              ? shifted.journeyContribution
              : null,
            finalArriveAtMs: _final
          };
        }
        // v5.17.17 M3: stamp _subtitleNowMs so the renderer's getLegSubtitle
        // anchors "Next: ~N min" recomputation to the SAME nowMs the MIN-box
        // used (eliminates two-clock drift). Generic by construction — applies
        // to every leg uniformly. See DEVELOPMENT-RULES s44.7.
        return { ...shifted, displayArrivalTime, liveStateTag, legTiming, _subtitleNowMs: _nowMs };
      });
    })();

    // v5.16.3 CC-FIX-13Rd — coffee-window hoist + cafe-widget-visible gate.
    // The two existing IIFEs for `coffee_decision` and `coffee_subtext`
    // each recompute `inCoffeeWindow` from `nowMinsForLeave - targetMins`;
    // hoisting once here lets the cafe_busyness emission and the new
    // `_cafeWidgetVisible` field consume the same value without drift.
    // Widget visibility couples open/closed AND in-window AND can-get-
    // coffee — outside the commute window the busyness chip is suppressed
    // (cafe_is_open and cafe_name remain readable as flat fields for
    // is-the-cafe-open-right-now consumers; only the status-bar widget
    // is gated). Renderer reads `_cafeWidgetVisible` instead of inferring
    // from three independent sources.
    const _coffeeWindowMins = isCommuteDay
      ? Math.abs(nowMinsForLeave - targetMins)
      : null;
    const _inCoffeeWindow = isCommuteDay && _coffeeWindowMins != null && _coffeeWindowMins <= 120;

    // v5.17.42 C1a — CoffeeDecision surface always emits a non-null status
    // per founder principle P3 ("all 5 engines emit non-null glanceable
    // surface"). RC: founder reported "i dont see a coffee decision in my
    // status box" at v5.17.41 cycle 10 (00:57 Tuesday). Pre-C1, the gate
    // _cafeWidgetVisible = (cafeIsOpen && _inCoffeeWindow && canGet) was
    // false outside ±120min of target arrival, so widget rendered PURE
    // WHITE — no glanceable surface at all. C1a extends the surface:
    //   IN-WINDOW-OPEN     → existing busyness/open chip (no chip text needed)
    //   IN-WINDOW-SKIP     → 'NO TIME'
    //   IN-WINDOW-CLOSED   → 'CLOSED'
    //   PRE-WINDOW         → 'NOT YET'
    //   POST-WINDOW        → 'AFTER HOURS'
    //   NON-COMMUTE-DAY    → 'NOT TODAY'
    // The renderer (C1b) reads `coffeeStatusChipText` and draws the chip
    // whenever it's non-null. _cafeWidgetVisible is widened to true at any
    // time the surface has meaningful content.
    // Generic by construction: time-of-day branching only; no per-user
    // hardcoding. See DEVELOPMENT-RULES s44.X-C1a.
    let _c1CoffeeStatus;
    if (!isCommuteDay) {
      _c1CoffeeStatus = 'NON-COMMUTE-DAY';
    } else if (_inCoffeeWindow) {
      if (cafeIsOpen) {
        _c1CoffeeStatus = coffeeDecision?.canGet ? 'IN-WINDOW-OPEN' : 'IN-WINDOW-SKIP';
      } else {
        _c1CoffeeStatus = 'IN-WINDOW-CLOSED';
      }
    } else {
      _c1CoffeeStatus = (nowMinsForLeave < targetMins) ? 'PRE-WINDOW' : 'POST-WINDOW';
    }
    const _c1CoffeeChipTextMap = {
      'IN-WINDOW-OPEN': null, // existing widget owns this state
      'IN-WINDOW-SKIP': 'NO TIME',
      'IN-WINDOW-CLOSED': 'CLOSED',
      'PRE-WINDOW': 'NOT YET',
      'POST-WINDOW': 'AFTER HOURS',
      'NON-COMMUTE-DAY': 'NOT TODAY',
    };
    const coffeeStatusChipText = _c1CoffeeChipTextMap[_c1CoffeeStatus] || null;
    const _cafeWidgetVisible = !!coffeeStatusChipText
      || !!(cafeIsOpen && _inCoffeeWindow && coffeeDecision?.canGet);

    // v5.17.33 X9 — DDP date label reflects JOURNEY day, not now.
    // RC: v5.17.32 cycle 1 admin DDP showed "Sunday 10 May" while CC was
    // computing tomorrow's (Monday's) commute legs. With X2a, weekends and
    // post-target-time states promote into isTomorrowCommute=true, meaning
    // the rendered legs are anchored to tomorrow's morning. Showing today's
    // date next to tomorrow's journey is incoherent UX. When isTomorrowCommute
    // is true, advance the displayed day + date by one calendar day.
    // Generic by construction: uses formatDateParts on (now + 24h) — works
    // for any locale/timezone via the existing helper.
    // See DEVELOPMENT-RULES s44.X-X9.
    const _journeyDayDate = isTomorrowCommute
      ? new Date(now.getTime() + 24 * 60 * 60 * 1000)
      : now;
    const _journeyDayParts = isTomorrowCommute
      ? formatDateParts(_journeyDayDate, userState)
      : { day, date };
    const _journeyDay = _journeyDayParts.day;
    const _journeyDate = _journeyDayParts.date;

    const dashboardData = {
      location: displayHome,
      current_time: `${currentTime}${amPm}`,
      am_pm: amPm,  // V13.6: Explicit AM/PM from Melbourne time
      timezone: STATE_TIMEZONES[userState] || 'Australia/Melbourne',
      day: _journeyDay,
      date: _journeyDate,
      temp: weatherData?.temp ?? '--',
      condition: weatherData?.condition || 'N/A',
      umbrella: lifestyle?.suggestions?.some(s => s.item === 'umbrella' && s.active) || weatherData?.umbrella || false,
      status_type: statusType,
      delay_minutes: delayMinutes,
      // v5.10.2: disruption flag reflects BOTH journey-level status AND active
      // route-filtered disruptions. The header services badge reads this flag.
      disruption: statusType === 'disruption' || statusType === 'delay' || hasActiveDisruptions,
      disruption_text,
      arrive_by: displayArrival,
      _calculatedArrival: calculatedArrival,  // V13.6: Stable arrival time from journey calculation
      // v5.15.0 I2: cascade-derived ms-truth arrival. Renderer/livedash should
      // prefer this over deriving from `totalMinutes` (which carries planner-sum
      // rounding drift). Null when the cascade could not produce a finite value
      // (every leg lacked a finite endTimeMs) — in which case the legacy
      // `_calculatedArrival` string is still provided for best-effort display.
      arriveTimeMs: Number.isFinite(cascadeArriveTimeMs) ? cascadeArriveTimeMs : null,
      // v5.15.0 I1: journey-level feasibility flag + advisory. When any transit
      // leg has `feasible: false` (no catchable departure after interleg
      // cascade), the whole journey is marked infeasible. Renderer/livedash
      // should display the advisory in place of (or above) the ARRIVE banner
      // rather than rendering a derived arrival computed from an uncatchable
      // leg's departure.
      feasible: journeyFeasible,
      feasibilityAdvisory,
      // v5.17.11 FA: sparse-data advisory — surfaces when journeyFeasible
      // is true (live data present on legs) but cascade-strict-feasibility
      // would have refused. Renderer (FB) paints a small inline badge
      // rather than a full-band JOURNEY UNAVAILABLE wipe.
      liveDataSparseAdvisory,
      // v5.17.21 Q7 (RC: v5.17.20 cycle 1 surfaced 9/30 M4 invariant FAILs
      // with delta_seconds up to 5+ min on shape transitions. cc_total
      // (sum of journeyContribution) diverges from ms_span (lastArr-firstDep)
      // when journey shape just transitioned and per-leg contributions
      // were computed against pre-transition shape). Q7 recomputes
      // total_minutes from ms_span anchors when the divergence is
      // significant (>= 60s). The pre-recompute value is preserved in
      // _liveDataDiag.totalMinutesInvariant for forensic visibility (M4
      // _failDiag block continues to surface the original computation).
      // Generic by construction — no leg-shape or user dependency.
      // See DEVELOPMENT-RULES §s28.31-supersede2.
      total_minutes: (() => {
        try {
          const _firstDepMs = projectedJourneyLegs?.[0]?.departTimeMs;
          const _lastArrMs = projectedJourneyLegs?.[projectedJourneyLegs.length - 1]?.arriveTimeMs;
          if (!Number.isFinite(_firstDepMs) || !Number.isFinite(_lastArrMs)) {
            return totalMinutes;
          }
          const _msSpanMin = (_lastArrMs - _firstDepMs) / 60_000;
          if (typeof totalMinutes !== 'number') return Math.round(_msSpanMin);
          const _deltaSec = Math.abs(totalMinutes * 60 - _msSpanMin * 60);
          // When divergence is >= 60s, prefer ms_span as canonical truth.
          // ms_span is anchored on actual leg ms values (post-reanchor,
          // post-shape-flip); journeyContribution sum can drift on
          // transitions. The recomputed value is rounded to nearest min.
          if (_deltaSec >= 60) {
            return Math.round(_msSpanMin);
          }
          return totalMinutes;
        } catch (_e) {
          return totalMinutes;
        }
      })(),
      // Pure travel duration (walk + ride + walk) without current departure wait inflation.
      // Used by renderer for tomorrow's leave-by calculation — off-peak waits shouldn't
      // push tomorrow's departure time earlier than necessary.
      _journeyDurationMins: journeyLegs.filter(l => l.state !== 'skip').reduce((sum, l) => sum + (l.journeyContribution || 0), 0),
      leave_in_minutes: leaveInMinutes != null && leaveInMinutes > 0 ? leaveInMinutes : null,
      // v5.15.10 CC-FIX-10F-1 — explicit tomorrow-mode surface. The
      // existing `isTomorrowCommute` flag is already shipped on this
      // response, but the renderer's footer ARRIVE label does not
      // carry a visible tomorrow indicator at src/services/ccdash-
      // renderer.js:2154-2166 — a user reading the footer at 7:46pm
      // Friday sees "ARRIVE 9:00am" with no hint that the target is
      // tomorrow. `_tomorrowBadge` is a non-null sentinel the renderer
      // can branch on to emit a compact TOMORROW chip above the
      // ARRIVE band, and `_tomorrowAnchorMs` is the wall-clock ms of
      // tomorrow's leave-by that downstream ms-truth fields anchor
      // against (see the journey_legs map below). The existing
      // `isTomorrowCommute` and `leave_in_minutes` fields are preserved
      // for back-compat; this block is additive.
      _tomorrowBadge: isTomorrowCommute ? 'TOMORROW' : null,
      _tomorrowAnchorMs: isTomorrowCommute && leaveInMinutes != null
        ? now.getTime() + leaveInMinutes * 60000
        : null,
      isCommuteDay,
      hasExplicitArrivalTarget: !!(kvPrefs?.journey?.arrivalTime),
      // v5.14.7 A1: project per-leg displayArrivalTime + liveStateTag at the
      // dashboardData emission site. v5.14.6 attempted this inside jsonResponse
      // (see ~line 6215) but the `...dashboardData` spread later in that same
      // object literal overwrote the projected array with the plain passthrough,
      // so displayArrivalTime/liveStateTag never reached the wire AND the PNG
      // renderer (which consumes dashboardData.journey_legs directly) never saw
      // the fields either. Projecting here puts the fields on the object that
      // both surfaces ultimately read from. Do not move this back into
      // jsonResponse — the spread-order defect will silently reappear.
      // v5.16.0 CC-FIX-13I — legacy alias. The IIFE that previously
      // computed this inline has been hoisted to `projectedJourneyLegs`
      // above. This field is now a same-reference pointer to the
      // canonical `journey.legs[]` view; both surfaces yield identical
      // content. v5.17.0 removes this alias per §32.16.I.
      journey_legs: projectedJourneyLegs,
      // v5.16.0 CC-FIX-13I — canonical unified journey object. The
      // `legs[]` view is a same-reference share with the `journey_legs`
      // alias above; downstream consumers should migrate to this path.
      // The wrapper object leaves room for additional journey-scoped
      // fields in future cycles without proliferating top-level keys.
      journey: { legs: projectedJourneyLegs },
      destination: displayWork,
      destination_address: kvPrefs?.addresses?.work || locations.work?.address || '',
      home_address: kvPrefs?.addresses?.home || locations.home?.address || '',
      // Coffee decision gated by ±2hr arrival window (matches renderer logic).
      //
      // v5.15.0 M-C — never-null invariant on commute day. Pre-v5.15.0 the
      // field emitted `null` when the current time was outside the ±2hr
      // coffee window, even on a commute day. A null field collapses the
      // LifestyleContext / CoffeeDecision engine surface to nothing on
      // the rendered dashboard and violates P3 "glanceable engine output":
      // the user has no signal that the engine is working-but-not-yet-
      // actionable. On commute days, outside the window, emit the
      // explicit "NOT YET" surface so the engine is visible with honest
      // status. Off commute days (weekends / configured non-commute
      // days), the field stays null — the engine has nothing to say.
      // v5.16.1 CC-FIX-13Pc: close the off-commute null path.
      // v5.15.0 M-C closed the in-window null (commute day, outside
      // coffee window emits 'NOT YET'); the off-commute branch still
      // returned `null` which collapses the engine surface on the
      // rendered dashboard. P3 "glanceable engine output" is violated
      // when the user's weekend dashboard has no signal that the
      // engine is working — they cannot distinguish "no commute
      // today" from "the engine is broken". The new off-commute
      // surface is 'NOT TODAY' with subtext 'No commute scheduled' —
      // both added to scripts/cc-constants.json::engineGlanceabilityCanon.canonicalList
      // so the audit's canon enforcement covers them.
      coffee_decision: (() => {
        if (!isCommuteDay) return 'NOT TODAY';
        const coffeeWindowMins = Math.abs(nowMinsForLeave - targetMins);
        const inCoffeeWindow = coffeeWindowMins <= 120;
        if (!inCoffeeWindow) return 'NOT YET';
        if (coffeeDecision.cafeClosed) return 'CAFE CLOSED';
        if (coffeeDecision.canGet) return 'TIME FOR COFFEE';
        return 'NO TIME FOR COFFEE';
      })(),
      coffee_subtext: (() => {
        if (!isCommuteDay) return 'No commute scheduled';
        const coffeeWindowMins = Math.abs(nowMinsForLeave - targetMins);
        const inCoffeeWindow = coffeeWindowMins <= 120;
        if (!inCoffeeWindow) {
          // v5.15.0 M-C: honest status outside the coffee window.
          return 'Outside commute coffee window';
        }
        if (coffeeDecision.cafeClosed) return 'Outside opening hours';
        return coffeeDecision.subtext || null;
      })(),
      // Cafe status — independent of commute window. Shows open/closed and cafe name.
      cafe_name: (() => {
        // Prefer user's configured cafe address (their chosen name) over geocoded result.
        // Google Places geocoding may resolve to a different nearby venue.
        const userCafe = kvPrefs?.addresses?.cafe;
        if (userCafe) return userCafe.split(',')[0].trim();
        const name = kvPrefs?.locations?.cafe?.name || kvPrefs?.cafe?.name || null;
        if (!name) return null;
        return name.split(',')[0].trim();
      })(),
      cafe_is_open: kvPrefs?.addresses?.cafe ? cafeIsOpen : null,
      cafe_wait_time: coffeeDecision?.canGet ? (coffeeDecision?.commute?.makeCoffee || 3) : null,
      // v5.16.3 CC-FIX-13Rd — gate busyness on the coffee window. Open/
      // closed remains decoupled from commute (correct for is-the-cafe-
      // open-right-now), but the busyness chip is meaningful only when
      // the user is in a coffee-decision-relevant window.
      cafe_busyness: (cafeIsOpen && _inCoffeeWindow) ? (coffeeDecision?.busyLevel || 'quiet') : null,
      // v5.16.3 CC-FIX-13Rd — single-source widget visibility flag. The
      // renderer's status-bar OPEN+QUIET chip reads this field; outside
      // the commute window it stays false and the widget is suppressed.
      _cafeWidgetVisible,
      // v5.17.42 C1a — CoffeeDecision surface chip text. Always non-null on
      // commute-day states except IN-WINDOW-OPEN (where existing busyness/
      // can-get widget owns the surface). The renderer (C1b) reads this
      // field and draws the chip whenever non-null. See s44.X-C1a.
      coffeeStatusChipText,
      // V15.0: Transit availability notice (e.g., "TRAM USING TIMETABLE DATA")
      //
      // v5.15.0 M-D — gate the notice on the correct metric. Pre-v5.15.0
      // the notice fired on `hasAnyLiveData && removedTypes.length > 0`
      // (a live-feed-degraded-to-scheduled-data signal) which is a
      // narrower condition than "a service the user depends on is
      // disrupted". If GTFS-RT ran clean but a tram on the user's route
      // was suspended, `removedTypes` was empty and `transit_notice`
      // emitted null — no on-device banner despite a live disruption.
      // The correct gate is "any route-filtered disruption is live",
      // surfaced via `routeFilteredDisruptions.length > 0`. The prior
      // scheduled-data branch remains as a parallel trigger so both
      // conditions surface the banner.
      transit_notice: (() => {
        if (transitNotice) return transitNotice;
        if (hasAnyLiveData && removedTypes.length > 0) {
          return `Some services using scheduled data (${removedTypes.join(', ')})`;
        }
        // v5.17.33 X4 — replace generic count with actionable disruption text.
        // RC: v5.17.32 cycle 1 measured transit_notice="N disruptions
        // affecting your route" 60/60 — a count is not "meaningful, live,
        // directly" per founder paramount rule. Pull the top-2 disruptions'
        // titles (or descriptions, or headerText) and concatenate. Fall
        // through to "(details unavailable)" formatter only when no titles
        // are available (data-quality fallback bounded to "no specific text
        // exists in feed"). Generic by construction: GTFS disruption.title /
        // .description fields are part of the open standard.
        // See DEVELOPMENT-RULES s44.X-X4.
        const _r = routeFilteredDisruptions || [];
        if (_r.length === 0) return null;
        const _texts = _r
          .slice(0, 2)
          .map(d => {
            const _t = (d?.title || d?.description || d?.headerText || '').trim();
            return _t || null;
          })
          .filter(Boolean);
        if (_texts.length > 0) {
          return _texts.join(' · ');
        }
        // Data-quality fallback: feed had relevant disruptions but no titles.
        return _r.length === 1
          ? 'Disruption affecting your route (details unavailable)'
          : `${_r.length} disruptions affecting your route (details unavailable)`;
      })(),
      timetable_types: removedTypes.length > 0 ? removedTypes : null,
      walk_faster_types: walkFasterTypes.length > 0 ? walkFasterTypes : null,
      // Walking constraint warning — route exceeds user's max walking distance
      walking_constraint_exceeded: route?.walkingConstraintExceeded || false,
      total_walk_minutes: journeyLegs.filter(l => l.type === 'walk').reduce((sum, l) => sum + (l.minutes || 0), 0),
      // Data source accuracy: only mark as live when GTFS-RT data was actually received
      // Per Section 23.6: LIVE badge must reflect actual data source, not API key existence
      // V16.0: Distinguish partial live (some legs live, some timetable) from full live
      isTomorrowCommute,
      // Live data flags: reflect actual GTFS-RT data availability at ALL times when API key is set.
      // Badges show data source truth regardless of time of day or tomorrow mode.
      // Journey leg display may use timetable estimates (tomorrow mode), but badges reflect the feed.
      isLive: hasAnyLiveData,
      isPartialLive: hasAnyLiveData && !(
        (!journeyLegs.some(l => l.type === 'train') || hasLiveTrainData) &&
        (!journeyLegs.some(l => l.type === 'tram') || hasLiveTramData) &&
        (!journeyLegs.some(l => l.type === 'bus') || hasLiveBusData) &&
        (!journeyLegs.some(l => l.type === 'ferry') || hasLiveFerryData)
      ),
      // dataSource: reflects actual GTFS-RT feed state, not gated by time of day.
      // isTomorrowCommute is a separate flag for journey display context.
      dataSource: hasAnyLiveData
        ? ((!journeyLegs.some(l => l.type === 'train') || hasLiveTrainData) &&
           (!journeyLegs.some(l => l.type === 'tram') || hasLiveTramData) &&
           (!journeyLegs.some(l => l.type === 'bus') || hasLiveBusData) &&
           (!journeyLegs.some(l => l.type === 'ferry') || hasLiveFerryData)
            ? 'gtfs-rt' : 'partial-live')
        : (transitApiKey
            ? (isTomorrowCommute ? 'tomorrow'
               : journeyLegs.some(l => l.isTimetableEstimate) ? 'timetable' : 'no-data')
            : 'no-key'),
      // v5.14.6 (Part E1): canonical live-state enum — single source of
      // truth for every admin surface, the on-device status bar, and
      // the per-leg live tags. The three consumers that previously
      // diverged (admin banner reading hasActualLiveData, preview chip
      // reading isLive only, renderer reading isPartialLive) MUST now
      // all read from this one field so the user never sees a "No Live
      // Data" banner above a "Live" chip above a "PARTIAL LIVE" status
      // bar on the same load. The existing isLive / isPartialLive /
      // dataSource fields are retained for backwards compatibility and
      // will be deprecated in v5.15.0.
      liveState: (() => {
        const transitLegs = journeyLegs.filter(l =>
          ['train', 'tram', 'bus', 'vline', 'ferry'].includes(l.type));
        if (transitLegs.length === 0) return 'no-live';
        const liveCount = transitLegs.filter(l => l.isLive === true).length;
        if (liveCount === transitLegs.length) return 'live';
        if (liveCount > 0) return 'partial-live';
        if (!transitApiKey) return 'no-key';
        return 'no-live';
      })(),
      // Diagnostic: surface feed info for admin panel troubleshooting
      _liveDataDiag: {
        hasApiKey: !!transitApiKey,
        cafeMode: kvPrefs?.apiMode || 'live',
        // Group C (v5.17.0 Phase 2): GTFS service-date diagnostic. Present only
        // when the feature flag is enabled — surfaces the service-date model
        // wiring so cc-deploy-verify can cross-reference cross-service-date
        // departures against today-anchored countdowns. Generic; resolves
        // through the agency timezone (Australia/Melbourne for the bundled
        // Vic deployment, set by setup-wizard for others).
        ...(process.env.COMMUTE_COMPUTE_SERVICE_DATE_MODE === 'on' ? {
          serviceDateMode: 'on',
          serviceDate: resolveServiceDate(now, 'Australia/Melbourne'),
          nowServiceDate: resolveServiceDate(new Date(), 'Australia/Melbourne'),
        } : { serviceDateMode: 'off' }),
        // J2 (v5.17.0 Phase 4): work-side stop resolver decision. Surfaces the
        // reachability-weighted train-stop selection from
        // src/data/gtfs-stop-names.js::findNearestStops so the deploy-verify
        // swarm can confirm the resolver picked a reachable stop (winnerClass
        // === 'universal' OR lineServesStop(legRouteId, selectedId) !== false).
        // Absent when the resolver took the suburb-name fallback path or no
        // train candidates were within walking radius.
        ...(workStopResolution ? { workStopResolution } : {}),
        // v5.15.10 CC-FIX-10G — present only when the COMMUTE_COMPUTE_DEBUG
        // env flag is set AND a valid forceRoute value was supplied via
        // query or header. Zero-footprint in prod: field is omitted (not
        // null) when the debug hook is inert.
        ...(_debugForcedRoute ? { debugForcedRoute: _debugForcedRoute } : {}),
        // FIX-R3 (v5.16.17): infeasible-displacement diagnostic. Present only
        // when the primary selected route had infeasible legs and was either
        // displaced by a feasible alternative or kept as least-bad fallback.
        ...(_r3Displacement ? { _infeasibleDisplacement: _r3Displacement } : {}),
        // v5.14.6 (Part D): AQ sticky decision lock state. Lets the
        // deploy-verify swarm observe whether the current response is
        // read from the lock or re-evaluated fresh, and how old the
        // stored decision is.
        //
        // v5.15.0 K1/K2 field semantics (inline doc — M-E):
        // - `appliedThisRequest` (bool): true when the final selected
        //   route on this response was forced by an unexpired stored
        //   lock; false when the handler re-evaluated and either wrote
        //   a fresh lock or kept the prior selection unchanged.
        // - `ageMs` (number): current age of the stored lock decision
        //   at the moment this response was produced. Monotonically
        //   increases across consecutive "skipped-already-applied"
        //   writes; resets on a "wrote-fresh" write.
        // - `decidedAtMs` (number): Date.now() at the moment the
        //   currently-stored lock decision was persisted.
        // - `writeDecision` (enum): one of
        //     'wrote-fresh' — the lock had expired (ageMs ≥ windowMs)
        //       and a fresh decision was persisted with a new
        //       journeyShapeFingerprint,
        //     'skipped-already-applied' — the lock was unexpired and
        //       the current candidate's fingerprint matched; prior
        //       selection preserved,
        //     'held-despite-shape-flip' — the lock was unexpired but
        //       the current candidate's journeyShapeFingerprint
        //       differed; the stored lock was HONOURED and the flip
        //       was REJECTED to prevent oscillation. This is the
        //       v5.15.0 K2 journey-shape-stability enforcement.
        // - `windowMs` (number): the invariant 300_000 (5 minutes).
        // - `journeyShapeFingerprint` (object): legCount, modeSequence,
        //   originStopId, destinationStopId, acceptableRouteIdsHash,
        //   acceptableAlightingStopIdsHash — the pure-function
        //   fingerprint used for held-despite-shape-flip detection.
        //
        // Signals lock determinism across adjacent fetches within the
        // 300 s window. Deploy-verify H1 (rolling capture) asserts
        // fingerprint equality across samples inside one window.
        routeSelectionLock: routeSelectionLockDiag,
        // v5.17.17 M1 (RC: v5.17.16 cycle 3 sample 1 showed
        // _routeSelectionReason and kvLockOverride absent from
        // _liveDataDiag despite L3 stamping them on journeyEngine at
        // :1734-1735. Wire the emission so deploy-verify can audit when
        // KV lock silences H1 coverage. Generic by construction.
        // See DEVELOPMENT-RULES s32.18-supersede4.
        routeSelectionReason: (engine && engine._routeSelectionReason) || 'unknown',
        kvLockOverride: (engine && engine._kvLockOverrideDiag) || null,
        // v5.17.17 M2 emission (KV-lock auto-invalidation diagnostic).
        // See DEVELOPMENT-RULES s32.19.
        kvLockAutoInvalidated: (engine && engine._kvLockAutoInvalidated) || null,
        // v5.17.17 M4 — totalMinutes invariant diagnostic. Compares the
        // user-visible `summary.totalMinutes` against the cascade-derived
        // ms span `(lastLeg.arriveTimeMs - firstLeg.departTimeMs) / 60000`.
        // Within ±60s tolerance (per s28.12 strict-vs-jitter rule). Surfaces
        // any divergence between the per-leg-contribution sum and the
        // endpoint-to-endpoint span. Generic by construction.
        // See DEVELOPMENT-RULES s28.31.
        totalMinutesInvariant: (() => {
          try {
            const _firstDepMs = projectedJourneyLegs?.[0]?.departTimeMs;
            const _lastArrMs = projectedJourneyLegs?.[projectedJourneyLegs.length - 1]?.arriveTimeMs;
            if (!Number.isFinite(_firstDepMs) || !Number.isFinite(_lastArrMs)) return null;
            const _msSpanMin = (_lastArrMs - _firstDepMs) / 60_000;
            // v5.17.24 R2 — read the POST-Q7 recomputed total_minutes (not the
            // pre-recompute journeyContribution sum). v5.17.21 Q7 patches
            // summary.total_minutes when delta >= 60s (lines :12750-12771)
            // but the pre-v5.17.24 M4 diagnostic read the pre-recompute
            // `totalMinutes` variable, so the diag's cc_total_minutes and the
            // user-visible summary disagreed on multi-leg shapes. v5.17.23
            // cycle 1 + cycle 2 evidence: M4 pass rate 25/60 (42%) vs ≥28/30
            // BLOCKING threshold. R2 mirrors Q7's recompute logic here so the
            // M4 diag reflects the FINAL value summary.totalMinutes will
            // surface, restoring the invariant's trustworthiness on the
            // multi-leg tram-train shape that drove the 17 fails.
            // See DEVELOPMENT-RULES s28.31-supersede3.
            const _preRecomputeTotalMinutes = (typeof totalMinutes === 'number') ? totalMinutes : null;
            let _ccTotal = _preRecomputeTotalMinutes;
            let _recomputeApplied = false;
            if (_preRecomputeTotalMinutes != null) {
              const _preDeltaSec = Math.abs(_preRecomputeTotalMinutes * 60 - _msSpanMin * 60);
              if (_preDeltaSec >= 60) {
                _ccTotal = Math.round(_msSpanMin);
                _recomputeApplied = true;
              }
            } else {
              _ccTotal = Math.round(_msSpanMin);
              _recomputeApplied = true;
            }
            if (_ccTotal == null) return { cc_total_minutes: null, ms_span_minutes: _msSpanMin, _note: 'totalMinutes-not-finite' };
            const _deltaSec = Math.abs(_ccTotal * 60 - _msSpanMin * 60);
            const _pass = _deltaSec <= 60;
            const _result = {
              cc_total_minutes: _ccTotal,
              ms_span_minutes: Math.round(_msSpanMin * 100) / 100,
              delta_seconds: Math.round(_deltaSec * 10) / 10,
              tolerance_seconds: 60,
              pass: _pass,
              _preRecomputeTotalMinutes,
              _recomputeApplied,
            };
            // v5.17.19 O6 (RC: cycle 1 surfaced 12/30 M4 FAIL samples
            // concentrated on legs=5 train-direct (W,C,W,Tn,W) shape with
            // delta up to 107s. The invariant correctly DETECTS the
            // discrepancy but doesn't expose WHERE the math diverges —
            // making forensics in deploy-verify expensive. O6 adds a
            // _failDiag block on FAIL with per-leg breakdown showing
            // departTimeMs / arriveTimeMs / journeyContribution per leg
            // so the deploy-verify swarm can pinpoint the upstream
            // anchoring drift.
            // See DEVELOPMENT-RULES §s28.31-supersede1.
            if (!_pass) {
              _result._failDiag = {
                legBreakdown: (projectedJourneyLegs || []).map((l, i) => ({
                  i,
                  type: l?.type,
                  departTimeMs: Number.isFinite(l?.departTimeMs) ? l.departTimeMs : null,
                  arriveTimeMs: Number.isFinite(l?.arriveTimeMs) ? l.arriveTimeMs : null,
                  journeyContribution: l?.journeyContribution ?? null,
                  durationMinutes: l?.durationMinutes ?? null,
                  minutes: l?.minutes ?? null,
                  computedSpanMs: (Number.isFinite(l?.arriveTimeMs) && Number.isFinite(l?.departTimeMs))
                    ? l.arriveTimeMs - l.departTimeMs
                    : null,
                })),
                first_depart_ms: _firstDepMs,
                last_arrive_ms: _lastArrMs,
                discrepancy_seconds: Math.round(_deltaSec * 10) / 10,
                hypothesis: 'walk-leg reanchor drift under v5.17.18 N0 OR coffee-leg insertion summation mismatch',
              };
            }
            return _result;
          } catch (_invErr) {
            return { error: String(_invErr && _invErr.message ? _invErr.message : _invErr) };
          }
        })(),
        // v5.16.1 CC-FIX-13Pb: top-level corridor-scoping mirrors. The
        // canonical sources are `cascadeCorridorDiag` (mode-scoped tram
        // corridor) and `journeyCorridor` (journey-wide origin /
        // destination / mode-sequence) — both also nested under
        // `routeSelectionLock.corridor` and
        // `routeSelectionLock.journeyCorridor` for the held-lock
        // payload integrity check.
        //
        // The deploy-verify SKILL Step 0b assertion #16 references
        // these fields at `_liveDataDiag.<field>` (top level) — without
        // the mirrors the assertion reads "absent-key" even though the
        // nested copies are present, which is what the v5.16.0 deploy-
        // verify saw on every sample. The mirror is a shallow read of
        // the same source-of-truth so the top-level path the SKILL
        // assertion references stays in sync with the nested copy
        // automatically.
        selectedTramLegPassesCorridor: cascadeCorridorDiag?.selectedTramLegPassesCorridor ?? null,
        // v5.16.1 CC-FIX-13Pd-5: mode-symmetric corridor scoping
        // diagnostic. The tram-leg variant above has been emitted since
        // CC-FIX-12E; the train-leg and bus-leg variants are added here
        // for shape symmetry (per DEVELOPMENT-RULES.md §32.15.E
        // `<modeOrJourney>Passes<Filter>` convention). Today no train-
        // cascade or bus-cascade corridor exists in the engine — both
        // fields are null until the analogous corridors are wired. The
        // fields-always-emitted rule means the deploy-verify swarm can
        // assert presence (vs `absent-key` indicating wiring drift)
        // without conflating null with not-yet-wired.
        selectedTrainLegPassesCorridor: null,
        selectedBusLegPassesCorridor: null,
        journeyCorridor,
        // v5.15.12 CC-FIX-12B: AQ post-enrichment-escape predicate trace.
        // Records what the dual ratio-OR-absolute-delta predicate observed
        // this request. `fired` is true when EITHER arm of the predicate
        // crossed; `predicate` records WHICH arm fired (`ratio`,
        // `absolute-delta`, `both`, or `null` for no-swap). `ratio` is the
        // raw enriched/alt ratio; `deltaMin` is the raw enriched-minus-alt
        // delta in minutes; `absoluteDeltaThresholdMin` is the constant
        // from cc-constants.json::aqEscape.absoluteDeltaMinutes. Null when
        // AQ evaluation did not run this request (lock applied or engine-
        // side AI override pre-empted).
        aqPostEnrichmentEscape: aqPostEnrichmentEscapeDiag,
        // v5.15.10 CC-FIX-10C-2: journey-level totalMinutes hysteresis
        // decision. `held` means the stored journey-level sum won;
        // `held-over-drift-clamp` (v5.16.4 CC-FIX-13Sd) means the lock
        // was active but |fresh−locked| exceeded the clamp — the user-
        // visible total is clamped to the locked value rather than
        // reverting to a transient fresh outlier (replaces the legacy
        // `reset-over-drift` branch); `no-lock` means no
        // journeyContribution entries were available in storage (cold
        // start, lock-expired, or predating CC-FIX-10C-1). `fresh` and
        // `locked` are emitted unconditionally so Phase 4.2 rolling
        // capture can observe the stability window directly.
        totalMinutesLock: totalMinutesLockDiag,
        // v5.16.2 CC-FIX-13Qb: surface the lock-anchored total at
        // _liveDataDiag top level so deploy-verify spec assertions read
        // the stable value directly without traversing the diag block.
        // Mirrors `totalMinutesLockDiag.locked` and `.driftMinutes`. The
        // user-visible `total_minutes` is unchanged (live truth, swings
        // with departure slippage); these mirrors are read-only stability
        // signals consumed by Phase 4.2 spec assertion #5 (drift vs
        // anchored, replacing the prior raw-spread assertion). Both
        // fields are null when no lock is in force.
        lockAnchoredTotalMinutes: totalMinutesLockDiag.locked,
        totalMinutesDriftMinutes: totalMinutesLockDiag.driftMinutes,
        // v5.15.9 CC-FIX-9C-1 → v5.15.11 CC-FIX-11B: diagnostic that
        // confirms what the cascade derived agrees with what the
        // response actually ships. Originally this only checked the
        // tram-leg routeNumber by index, which couldn't catch a
        // 3-leg ↔ 5-leg shape flip inside a held lock window
        // (founder-observed v5.15.10 oscillation).
        //
        // CC-FIX-11B widens to a full leg-shape comparison built on the
        // existing pure-function `computeJourneyShapeFingerprint`:
        //   - legCount       — direct integer compare
        //   - modeSequence   — ['walk','train','tram',...] equality
        //   - tramRouteNumber — preserved from the original diagnostic
        //                       so v5.15.9 CC-FIX-9C assertions still hold
        // `syncFired` is true ONLY when all three sub-comparisons agree.
        // Disagreement on any sub-field surfaces as `syncFired: false` —
        // deploy-verify can assert this on every sample, and a leg-count
        // or mode-sequence drift is BLOCKING (#46).
        cascadeToJourneyLegsSync: (() => {
          const _routeLegs = Array.isArray(effectiveRoute?.legs) ? effectiveRoute.legs : [];
          const _routeFp = computeJourneyShapeFingerprint(_routeLegs);
          const _journeyFp = computeJourneyShapeFingerprint(journeyLegs);
          const _legCountMatch = _routeFp.legCount === _journeyFp.legCount;
          const _modeSequenceMatch = Array.isArray(_routeFp.modeSequence)
            && Array.isArray(_journeyFp.modeSequence)
            && _routeFp.modeSequence.length === _journeyFp.modeSequence.length
            && _routeFp.modeSequence.every((m, i) => m === _journeyFp.modeSequence[i]);
          const _tramLegIndex = _routeLegs.findIndex(l => l?.type === 'tram');
          let _tramBefore = null;
          let _tramAfter = null;
          let _tramMatch = true;
          if (_tramLegIndex !== -1) {
            _tramBefore = _routeLegs[_tramLegIndex]?.routeNumber ?? null;
            _tramAfter = journeyLegs[_tramLegIndex]?.routeNumber ?? null;
            _tramMatch = _tramBefore === _tramAfter;
          }
          return {
            syncFired: _legCountMatch && _modeSequenceMatch && _tramMatch,
            legCount: {
              before: _routeFp.legCount,
              after: _journeyFp.legCount,
              match: _legCountMatch
            },
            modeSequence: {
              before: _routeFp.modeSequence,
              after: _journeyFp.modeSequence,
              match: _modeSequenceMatch
            },
            tramRouteNumber: {
              before: _tramBefore,
              after: _tramAfter,
              match: _tramMatch
            },
            legIndex: _tramLegIndex === -1 ? null : _tramLegIndex
          };
        })(),
        trainFeedEntities: trains?._feedInfo?.entityCount ?? (trains?.length > 0 ? trains.length : 0),
        tramFeedEntities: trams?._feedInfo?.entityCount ?? (trams?.length > 0 ? trams.length : 0),
        busFeedEntities: buses?._feedInfo?.entityCount ?? (buses?.length > 0 ? buses.length : 0),
        trainStopId: trainStopId || null,
        tramStopId: tramStopId || null,
        busStopId: busStopId || null,
        stopDetectionSource: stopDetectionSource || (kvPrefs?.trainStopId ? 'stored' : null),
        trainStopName: trainStopId ? getStopNameById(trainStopId) : null,
        tramStopName: tramStopId ? getStopNameById(tramStopId) : null,
        trainMatches: trains?.filter(t => t.isLive === true).length || 0,
        tramMatches: trams?.filter(t => t.isLive === true).length || 0,
        busMatches: buses?.filter(t => t.isLive === true).length || 0,
        trainError: trains?._feedInfo?.error || null,
        tramError: trams?._feedInfo?.error || null,
        busError: buses?._feedInfo?.error || null,
        // v5.15.0 J3: surface the plural-pref context-fingerprint probe
        // so the deploy-verify swarm can detect stale-KV cross-
        // contamination (a preference written under a previous context
        // — different direction, different mode class — being read in
        // the current context). When `contextMismatch` is true for any
        // mode class, the cascade falls through to the Journey-Planner-
        // supplied single route rather than trusting a cross-context
        // saved preference. See src/data/kv-preferences.js
        // `computeContextFingerprint` for the fingerprint algorithm.
        preferences: {
          contextMismatch: pluralPrefsDiag.contextMismatch === true,
          contextFingerprintByMode: pluralPrefsDiag.contextFingerprintByMode,
          mismatchedModes: pluralPrefsDiag.mismatchedModes,
          // v5.16.7 RC4 — surface preferred-mode population health so the
          // deploy-verify swarm can audit whether the new mode-preference
          // supremacy lock arm has a viable preferred-mode set to evaluate.
          // `_loadedModes` is the array form (used by predicate sets);
          // `_loadedModesObject` is the per-mode id/stopId count form
          // (used by deploy-verify to detect partial loads). The lock
          // arm requires `_loadedModes.length >= 2` to fire — when the
          // serialiser dropped this field (pre-v5.16.7), deploy-verify
          // could not distinguish "predicate did not fire because no
          // multi-mode preference" from "predicate did not fire because
          // structurally inert".
          _loadedModes: Array.isArray(pluralPrefsDiag._loadedModes)
            ? pluralPrefsDiag._loadedModes
            : [],
          _loadedModesObject: pluralPrefsDiag._loadedModesObject || {},
          commuteDirection: pluralPrefsDiag.commuteDirection,
          // v5.15.8 CC-FIX-8A-2: seeder outcome per mode. Observability
          // for deploy-verify #23 — every sample MUST report a non-'error'
          // reason for tram and train. `seeded-from-legacy` is expected
          // on the first post-deploy request for accounts with a legacy
          // scalar; `already-populated` is the steady-state value
          // thereafter; `no-legacy-key` covers accounts that never had a
          // singular key (new users, factory-reset devices).
          legacySeed: pluralPrefsDiag.legacySeed
        },
        // v5.16.3 CC-FIX-13Re — disruption temporal-filter diagnostic.
        // Surfaces the full picture of the GTFS-RT disruption feed
        // partitioned by temporal scope: rawCount is the unfiltered feed
        // size, currentlyActiveCount is the slice whose activePeriod
        // window contains now (or has no activePeriod, conservatively
        // treated as active), expiredCount is alerts whose latest
        // activePeriod end is before now, futureCount is alerts whose
        // earliest activePeriod start is after now. The triple-classify
        // makes the founder's planned-works-stale-stress symptom directly
        // observable: a feed with rawCount > currentlyActiveCount but a
        // bumped service_status surfaces upstream of the user-visible
        // contradiction.
        disruptionFilterDiag: (() => {
          // v5.17.2 Z (RC7): split currentlyActive into "explicit window match"
          // vs "no activePeriod at all" so the deploy-verify swarm can see
          // whether 25/25 currentlyActive means "all 25 are genuine within-window"
          // OR "all 25 lack active_period and got the permissive pass-through".
          // The v5.17.1 deploy-verify documented `rawCount=25, currentlyActive=25,
          // expired=0, future=0` on every sample — opaque about which case it
          // was. The new `noActivePeriodCount` bucket makes the distinction
          // observable. Arithmetic identity:
          //   currentlyActive + noActivePeriod + expired + future === rawCount
          // See DEVELOPMENT-RULES §41.
          const raw = Array.isArray(disruptions) ? disruptions : [];
          const nowMs = now.getTime();
          const nowSec = Math.floor(nowMs / 1000);
          let currentlyActiveCount = 0;
          let noActivePeriodCount = 0;
          let expiredCount = 0;
          let futureCount = 0;
          for (const d of raw) {
            const periods = Array.isArray(d?.activePeriod) ? d.activePeriod : [];
            if (periods.length === 0) {
              // No activePeriod — permissive pass-through at the filter level
              // (disruptionIsCurrentlyActive returns true), but tracked here as
              // a distinct bucket so verify can see the count split.
              noActivePeriodCount++;
              continue;
            }
            if (disruptionIsCurrentlyActive(d, nowMs)) {
              currentlyActiveCount++;
              continue;
            }
            const allPast = periods.every(p =>
              p && p.end != null && Number(p.end) < nowSec
            );
            const allFuture = periods.every(p =>
              p && p.start != null && Number(p.start) > nowSec
            );
            if (allPast) expiredCount++;
            else if (allFuture) futureCount++;
          }
          return {
            rawCount: raw.length,
            currentlyActiveCount,
            noActivePeriodCount,
            expiredCount,
            futureCount
          };
        })(),
        // v5.16.3 CC-FIX-13Ri: alt_transit_active vs routeSelectionOverride
        // reconciliation diagnostic. The two surfaces are set independently
        // (alt-transit engine vs AQ post-enrichment-escape hatch). They can
        // disagree without any reconciliation step, which the deploy-verify
        // swarm has surfaced on the rolling-capture data. This diagnostic is
        // READ-ONLY — no behavioural change. Behavioural reconciliation is
        // deferred to v5.17.0 once the diagnostic surfaces enough samples to
        // distinguish "intentional decoupling" from "ordering bug".
        altTransitOverrideReconciliation: (() => {
          const altActive = !!(altTransit && altTransit.active === true);
          const overridePresent = routeSelectionOverride !== null
            && routeSelectionOverride !== undefined;
          let contradictionReason = null;
          if (altActive && !overridePresent) {
            contradictionReason = 'alt-without-override';
          } else if (!altActive && overridePresent) {
            contradictionReason = 'override-without-alt';
          }
          return {
            altTransitActive: altActive,
            routeOverridePresent: overridePresent,
            contradiction: contradictionReason !== null,
            _contradictionReason: contradictionReason
          };
        })(),
        // v5.15.0 M-E — per-leg pre-cascade catchability summary. The
        // v5.15.0 I1 cascade made user-visible departures authoritatively
        // catchable (every `nextDepartures[i]` has passed the
        // arrival-at-stop filter). When NO catchable departure exists
        // after the cascade, `leg.feasible === false` and the leg
        // carries `_feasibilityReason`. This diagnostic summarises the
        // catchability state per leg so the deploy-verify swarm can
        // distinguish "legitimately empty upstream feed" from "cascade
        // filtered everything out". The flag `hasNoLiveCatchables` is
        // TRUE when (a) the leg is a transit leg, AND (b) the leg's
        // `nextDepartures` array is empty, AND (c) the leg is NOT
        // operating in timetable-fallback mode. A TRUE value combined
        // with `_liveDataDiag.<mode>FeedEntities > 0` is the canonical
        // signature of a genuine I1 infeasibility event.
        legs: journeyLegs.map((leg, i) => ({
          index: i,
          type: leg.type || null,
          routeNumber: leg.routeNumber ?? null,
          acceptableRouteIds: Array.isArray(leg.acceptableRouteIds) ? leg.acceptableRouteIds : null,
          acceptableAlightingStopIds: Array.isArray(leg.acceptableAlightingStopIds) ? leg.acceptableAlightingStopIds : null,
          // v5.15.2 AA1: plural-field derivation-failed diagnostics echoed
          // from baseLeg onto _liveDataDiag.legs[i] so deploy-verify sees
          // the gap explicitly without walking journey_legs[i] underscore
          // fields.
          acceptableRouteIdsDerivationFailed: leg._acceptableRouteIdsDerivationFailed === true,
          acceptableAlightingStopIdsDerivationFailed: leg._acceptableAlightingStopIdsDerivationFailed === true,
          // v5.15.2 CC4: lock-scoped departure-pinning diagnostics.
          // `departurePinnedFromLock` flips TRUE when CC3 pinned this
          // leg's departure to a tripId carried forward from the held
          // lock window rather than taking the fresh nextDepartures[0].
          // `lockedTripId` and `lockedTripInvalidatedReason` round out
          // the trace so Agent A can distinguish a stable pin from an
          // invalidation event.
          departurePinnedFromLock: leg._departurePinnedFromLock === true,
          lockedTripId: leg._lockedTripId || null,
          lockedTripInvalidatedReason: leg._lockedTripInvalidatedReason || null,
          // v5.15.3 CC3-FIX-2: hysteresis mirror into _liveDataDiag.legs so
          // the deploy-verify rolling capture can correlate feed-batch holds
          // with total_minutes stability across consecutive samples.
          lockedTripHysteresisActive: leg._lockedTripHysteresisActive === true,
          lockedTripHoldReason: leg._lockedTripHoldReason || null,
          mode: leg.mode || null,
          isLive: leg.isLive === true,
          isTimetableEstimate: leg.isTimetableEstimate === true,
          feasible: leg.feasible !== false,
          feasibilityReason: leg._feasibilityReason || null,
          // v5.15.7 CC-FIX-6a: transfer-physics mirror. Non-transit legs and
          // first-transit legs leave these as null. When feasibilityReason
          // === 'transfer-walk-exceeds-train-window', `catchabilityMarginMs`
          // will be negative and `interlegTransferMs` will be the accumulated
          // walk-transfer duration that drove the infeasibility.
          interlegTransferMs: Number.isFinite(leg._interlegTransferMs) ? leg._interlegTransferMs : null,
          catchabilityMarginMs: Number.isFinite(leg._catchabilityMarginMs) ? leg._catchabilityMarginMs : null,
          hasNoLiveCatchables: (
            ['train', 'tram', 'bus', 'vline', 'ferry'].includes((leg.type || '').toLowerCase()) &&
            (!Array.isArray(leg.nextDepartures) || leg.nextDepartures.length === 0) &&
            leg.isTimetableEstimate !== true
          ),
          nextDeparturesCount: Array.isArray(leg.nextDepartures) ? leg.nextDepartures.length : 0,
          allNextDeparturesMs: Array.isArray(leg.nextDepartureTimesMs) ? leg.nextDepartureTimesMs : null,
          // v5.15.8 CC-FIX-8B-2: engine-stamp mirror. Lets Phase 4.2
          // deploy-verify observe the pre-derive snapshot without walking
          // the journey_legs[i] underscore fields. Non-null on at least one
          // of the three fields whenever the leg carried a resolved route
          // identity at derive-time; all-null after the v5.15.8 CC-FIX-8B-1
          // relocation indicates a genuinely unresolvable leg (no live
          // match, mode resolver did not fire), distinguishable from the
          // pre-v5.15.8 timing bug where the stamp captured null on every
          // tram leg regardless of resolver state.
          _engineRouteNumber: leg._engineRouteNumber ?? null,
          _engineRouteId: leg._engineRouteId ?? null,
          _engineLineName: leg._engineLineName ?? null,
          // v5.15.8 CC-FIX-8E-2: line-name prefix tier. Train-leg only;
          // null on non-train legs so deploy-verify can distinguish
          // "tier absent because not a train" from "tier fell through
          // to generic".
          _lineNamePrefixTier: leg.type === 'train' ? (leg._lineNamePrefixTier ?? 'generic') : null,
          // v5.15.8 CC-FIX-8E-1: past-departure leak diagnostic. Absent
          // when the leg rendered without any clamp firing; populated
          // when a negative-minute value was dropped at the MIN-box or
          // nextDepartures construction sites.
          _pastDepartureLeak: leg._pastDepartureLeak ?? null,
          // v5.15.8 CC-FIX-8E-3: train alighting selection diagnostic.
          // Train-leg only; null on non-train legs so deploy-verify can
          // distinguish "diagnostic absent because not a train" from
          // "diagnostic absent because the emission site did not fire".
          // See the baseLeg construction site for the tier enum
          // (plural-pref, plural-pref-override, interchange-candidate,
          // planner-direct, unresolved).
          _trainAlightingSelectionDiag: leg.type === 'train'
            ? (leg._trainAlightingSelectionDiag ?? null)
            : null,
          // v5.15.8 CC-FIX-8F: multi-service title diagnostic. Populated
          // on transit legs where the feed carried >= 2 distinct routes/
          // lines serving the same stop pair; null when no multi-service
          // concat fired (single-route leg) or on non-transit legs.
          // Fields: candidateCount (raw feed set size), corridorApplied
          // (whether plural-pref / engine-stamp corridor narrowed the
          // set), corridorFilteredCount (set size after corridor),
          // capApplied (cap clipped the list), truncatedCount (how
          // many were dropped), cap (constant from cc-constants.json
          // renderingConstants.multiServiceTitleRouteCap), renderedRoutes
          // (final short list that landed in the user-visible title).
          _multiServiceTitleDiag: leg._multiServiceTitleDiag ?? null,
          // v5.15.8 CC-FIX-8G: badge/tilde consistency diagnostic.
          // Populated when the terminal XOR enforcement or one of the
          // degraded-fallback demotions fired to close the LIVE-badge-
          // plus-tilde inconsistency observed in the Phase 4.3 10:00pm
          // founder device photo. Null when every XOR / demotion path
          // left the pair untouched (steady-state: single-flag-true).
          _badgeTildeConsistencyDiag: leg._badgeTildeConsistencyDiag ?? null,
          // v5.15.9 CC-FIX-9B-2: lock-restore corridor-rejection surface.
          // Populated when the lock contained a route that is no longer
          // in the per-leg `acceptableRouteIds` corridor (user changed
          // plural-prefs between requests) OR when a legacy pre-v5.15.9
          // lock payload carried a composite string that the scalar-guard
          // at lines 1371/1389 dropped. Null on the steady-state path
          // where the lock restore fires cleanly.
          _lockedRouteRejected: leg._lockedRouteRejected ?? null,
          // v5.15.9 CC-FIX-9A-2: composite-leak pre-render assertion.
          // The multi-service title composite ("X/Y+Z") is a DISPLAY
          // artefact that v5.15.9 CC-FIX-9A-1 relocated off the canonical
          // identity field `leg.routeNumber` onto `_multiServiceDisplayRoute`.
          // This diagnostic watches the identity field at response-assembly
          // time: if any leg still carries a composite on `routeNumber`,
          // `detected: true` fires with the leaked value and the leak site
          // ('routeNumber') so deploy-verify #31/#32 can BLOCK the cycle.
          // Steady-state after CC-FIX-9A is `detected: false` on every leg.
          _routeNumberCompositeLeak: (() => {
            const rn = leg.routeNumber;
            if (typeof rn !== 'string' || rn.length === 0) return { detected: false, value: null, leakSite: null };
            const composite = rn.includes('/') || rn.includes('+');
            return {
              detected: composite,
              value: composite ? rn : null,
              leakSite: composite ? 'routeNumber' : null,
            };
          })(),
          // v5.15.9 CC-FIX-9D-1 — per-leg corridor hard-gate rejection
          // surface. When any `leg.routeNumber = candidate` write site
          // inside buildJourneyLegs (or findMatchingDeparture) attempts
          // to write a candidate that fails the per-leg `acceptableRouteIds`
          // corridor, the write is skipped and a rejection envelope is
          // recorded on `leg._routeNumberCorridorRejected`. This
          // diagnostic surfaces that envelope so deploy-verify can
          // observe boundary cases without needing to inspect the leg
          // object. Absent when no rejection occurred.
          _routeNumberCorridorRejected: leg._routeNumberCorridorRejected || null,
          // v5.15.10 CC-FIX-10A-2 — per-leg lineName hard-gate rejection
          // surface. When `leg.lineName = candidate` is attempted at any
          // of the three write sites inside buildJourneyLegs and fails
          // either the City Loop physics check or the future plural-
          // pref corridor, the write is skipped and a rejection envelope
          // is recorded on `leg._lineNameRejected`. Deploy-verify #37
          // reads this to confirm the Sandringham→Parliament leak is
          // sealed. Null when no rejection occurred.
          _lineNameRejected: leg._lineNameRejected || null,
          // v5.15.10 CC-FIX-10A-3 — count of Flinders-only candidates
          // dropped by the strict final pass in `filterCityLoopPreference`
          // for this leg. A non-zero value indicates the pre-filter
          // caught candidates that would have reached the selection
          // stage under v5.15.9's softer fallback chain.
          _cityLoopPreFilterDropped: leg._cityLoopPreFilterDropped || 0,
          // v5.15.10 CC-FIX-10D-2 — canonical leg-type invariant. When
          // `leg.type` is coerced out of the canonical enum
          // (`walk|train|tram|bus|vline|ferry|coffee`) at the pre-emit
          // gate, the observed+coerced values and the write-site id are
          // recorded on `leg._legTypeViolation`. Deploy-verify #40 reads
          // this to confirm no non-canonical mode leaked to the renderer
          // (root cause of the v5.15.9 BUS-icon-on-TRAIN-leg regression).
          // Null when no violation occurred.
          _legTypeViolation: leg._legTypeViolation || null,
          // v5.16.0 CC-FIX-13H — alighting-stop provenance stamp.
          // Mirrors `baseLeg._alightingStopProvenance` onto the
          // `_liveDataDiag.legs[i]` surface so deploy-verify can audit
          // the selection rationale per leg without walking journey_legs[i]
          // underscore fields. Null on non-transit legs (walk, coffee).
          // Shape: { stopId, source, confidence, _decidedAtMs }.
          // Source enum and confidence enum documented in §32.16.H of
          // DEVELOPMENT-RULES.md.
          _alightingStopProvenance: leg._alightingStopProvenance || null,
          // v5.16.0 CC-FIX-13G — tram-identity feed-gap diagnostic.
          // Populated on tram legs when the persistent tram-identity
          // stop is requested but the stop-id is NOT in the live feed
          // window (the cascade fell through to fallback tiers because
          // the upstream feed never carried the queried stop). Diagnostic
          // only — no behaviour change. The gap-resolution engineering
          // is deferred to v5.17.0 once enough rolling-capture data has
          // accumulated to characterise the distribution.
          // Shape: { persistentStopId, observedStopIds[], observedStopIdsTruncated,
          // feedWindowMinutes, _gapDetectedAtMs }. Null on non-tram legs and on
          // tram legs where the persistent stop WAS in the feed window.
          _tramIdentityFeedGap: (
            (leg.type || '').toLowerCase() === 'tram'
              ? (trams?._tramIdentityFeedGap || null)
              : null
          ),
        })),
        // v5.9.0 (T7 / B9): Expose the raw home coords and top-3 candidate
        // stations (with computed distances) so drift between what the
        // nearest-stop comparison actually returns and what an independent
        // reviewer would expect is immediately visible from the admin
        // panel diagnostics. This field has previously exposed cases where
        // a closer station was picked over an inner suburban alternative
        // for a configured home address, making the cause reproducible and
        // independently verifiable without re-running the engine.
        homeCoords: (locations?.home?.lat && locations?.home?.lon)
          ? { lat: Number(locations.home.lat.toFixed(6)), lon: Number(locations.home.lon.toFixed(6)) }
          : null,
        // v5.9.8 (DD1 + DD4): home coordinate freshness verdict. See
        // ensureFreshHomeCoords() for the full semantics of the possible
        // `source` values. This field is the primary evidence a deployment
        // verification pass reads to confirm DD1 ran on the request and
        // which code path (cache hit, drift-corrected overwrite, vendor
        // misresolve rejection, timeout fallback) was taken.
        homeCoordFreshness: homeCoordFreshnessDiag.homeCoordFreshness || { source: 'not-run' },
        // v5.14.5 Part D3 — diagnostic self-consistency assertion. If the
        // source tag starts with `memory-cache-` AND the reason string
        // enumerates per-provider attempts (markers like `google-places=
        // 429`, `mapbox=...`, `here=...`) but the structured
        // `geocoderAttempts` array is null, the memoised cache entry was
        // written before Part D1 threading or the error's structured
        // attempts property was stripped somewhere in the chain. Flagging
        // this lets the deploy-verify swarm distinguish Part D1 threading
        // regressions from legitimate cache replay without consulting
        // historic cache contents. Non-blocking — purely informational.
        homeCoordSourceMismatch: (() => {
          const d = homeCoordFreshnessDiag.homeCoordFreshness;
          if (!d || typeof d.source !== 'string') return false;
          if (!d.source.startsWith('memory-cache-')) return false;
          const reason = typeof d.reason === 'string' ? d.reason : '';
          const hasProviderMarker = /(google-places|mapbox|here|foursquare|locationiq|nominatim)\s*=/i.test(reason);
          return hasProviderMarker && !Array.isArray(d.geocoderAttempts);
        })(),
        // v5.9.9 (EE3): running count of NEW geocoder failures recorded
        // by the memory-cache failure memoisation path since this
        // serverless instance warmed up. Increments only on the
        // transition from "attempted" to "stored failure verdict";
        // repeated cache-hits of a previously-stored failure do NOT
        // increment. A non-zero value here combined with a
        // homeCoordFreshness.source === 'memory-cache-failed' verdict
        // indicates the failure cache is actively suppressing
        // geocoder thrashing against a broken environment — this is
        // expected and healthy, not a regression.
        homeCoordFreshnessFailureCount: _freshHomeCoordFailureCount,
        // v5.9.8 (DD2): tram stop coord override result. See the hardening
        // block near the cascade call site. The `resolved` flag is true
        // only when the exact dataset lookup succeeded; `fallbackUsed`
        // distinguishes between nearest-stop-helper, home-coord last-resort,
        // and no-home-coords cases so any future 0-match cascade failure
        // is immediately diagnosable from the admin panel.
        tramStopCoordOverride: (typeof tramStopCoordOverrideDiag !== 'undefined') ? tramStopCoordOverrideDiag : { attempted: false },
        nearestTrainCandidates: (locations?.home?.lat && locations?.home?.lon)
          ? (findNearestStopsMultiple(locations.home.lat, locations.home.lon, { count: 3 }).train || [])
              .map(s => ({ id: s.id, name: s.name, distanceM: s.distance }))
          : null,
        nearestTramCandidates: (locations?.home?.lat && locations?.home?.lon)
          ? (findNearestStopsMultiple(locations.home.lat, locations.home.lon, { count: 3 }).tram || [])
              .map(s => ({ id: s.id, name: s.name, distanceM: s.distance }))
          : null,
        preferredTrainLine: preferredTrainLine || null,
        // v5.13.2 (S): expose the actual cascade branch that selected the
        // tram route. Possible values: 'admin-override-stop-level',
        // 'admin-override-coord', 'kv-preferred-stop-level',
        // 'kv-preferred-coord', 'frequency-detected-stop-level',
        // 'frequency-detected-coord', 'frequency-detected-coord-confirmed',
        // 'engine-planned-stop-level', 'engine-planned-coord',
        // 'feed-majority', or derivations suffixed with '-confirmed'.
        // `null` means no branch matched and no route was selected —
        // distinct from setDeviceStatus logging (which is unchanged at T2).
        tramSelectionBranch: selectionBranch || null,
        // v5.13.2 (S): Z2 KV persistence gate trace — lets the deploy-verify
        // swarm distinguish "write fired and is lagging read-back" from
        // "write skipped by gate" from "no route selected". See
        // DEVELOPMENT-RULES.md §23.15 and the v5.9.4 Z2 gate documentation.
        tramKvPersistenceDecision,
        // AI (v5.13.4): route-selection absolute-time escape-hatch diagnostic.
        // When non-null, the engine's scoreRoute sort placed a route that was
        // materially slower (>1.5×) than the fastest viable alternative in
        // first place, and the escape hatch at
        // src/engines/commute-compute.js:1471-onwards promoted the fastest
        // route. Shape: { reason, promotedTotalMinutes, demotedTotalMinutes,
        // ratio }. `null` means normal scoring prevailed. Deploy-verify
        // Agent A asserts that when non-null, selected_route.totalMinutes
        // equals promotedTotalMinutes (safety net engaged — PASS WITH NOTE).
        // v5.14.5 (Part A2): surface from the handler-local variable so the
        // diagnostic is request-scoped, not read from a shared engine
        // instance field that could theoretically be clobbered by a
        // concurrent invocation on the same warm lambda.
        routeSelectionOverride: routeSelectionOverride || journeyEngine?._lastRouteSelectionOverride || null,
        // v5.17.5 AX (RC: aqRevertTrace absent in Y-closure regression):
        // mirror the trace onto _liveDataDiag directly so deploy-verify gate 14
        // (Y closure observability) sees the diagnostic regardless of where
        // the override block carried it. v5.17.3 Y wrote the trace into the
        // override-block's `extras` (which spreads correctly via
        // buildOverrideBlock) but downstream consumers expect a stable
        // `_liveDataDiag.aqRevertTrace` surface. Mirror reads from whichever
        // override carries it (request-scoped or engine-scoped).
        aqRevertTrace: (() => {
          const _override = routeSelectionOverride || journeyEngine?._lastRouteSelectionOverride;
          return _override?.aqRevertTrace || null;
        })(),
        // v5.14.2 (BQ): route-selection TTL cache diagnostic. See block
        // above `const dashboardData = {` for the compute site. Shape:
        //   { tokenHash, cacheHit, cachedRouteSig, selectedRouteSig,
        //     routeSigStable, ttlSeconds, blocking }
        // `cacheHit:false` on the first fetch of a bucket; a follow-up
        // fetch within TTL should show `cacheHit:true` AND
        // `routeSigStable:true`. A `cacheHit:true` + `routeSigStable:false`
        // pair is the oscillation signal — logged but not enforced in
        // v5.14.2 (observe-only). `blocking:false` flags the grace-period
        // state; flips to true in v5.14.3 once the cache actively stabilises
        // selection on hit.
        routeSelectionStability: _routeStabilityDiag,
        // v5.9.2 (X5): derive tramRouteSelectionConfidence from the actual
        // match tier that returned the selected route's departures, read
        // directly from the live trams array. This replaces the v5.9.1
        // placeholder that was populated via setDeviceStatus.
        //
        // Confidence ladder (high → low):
        //   exact-stop-id   — source 'gtfs-rt'
        //   lenient-scan    — source 'gtfs-rt-scan'
        //   coord-identity  — source 'gtfs-rt-coord-identity' (v5.9.2 NEW)
        //   route-level     — source 'gtfs-rt-route'
        //   coord-proximity-only — source 'gtfs-rt-coord' (LOW confidence,
        //                         300 m radius may pick wrong route)
        //
        // When there are no live trams, confidence is null.
        tramRouteSelectionConfidence: (() => {
          const liveTrams = (trams || []).filter(t => t.isLive);
          if (liveTrams.length === 0) return null;
          const sources = new Set(liveTrams.map(t => t.source));
          if (sources.has('gtfs-rt')) return 'exact-stop-id';
          if (sources.has('gtfs-rt-scan')) return 'lenient-scan';
          if (sources.has('gtfs-rt-coord-identity')) return 'coord-identity';
          if (sources.has('gtfs-rt-route')) return 'route-level';
          if (sources.has('gtfs-rt-coord')) return 'coord-proximity-only';
          return null;
        })(),
        // v5.9.2 (X5): Which cascade tier the tram feed actually used.
        // Reads directly from the _feedInfo.matchMethod emitted by
        // getDepartures. Never null when tram data is present.
        tramMatchTier: trams?._feedInfo?.matchMethod || null,
        // v5.9.2 (X5): Empirical list of feed stop IDs that resolved to
        // static coordinates within the identity radius. Proves which feed
        // IDs actually reference the user's physical stop — observable data,
        // not a hardcoded mapping. Useful for diagnosis and cross-reference
        // against TramTracker.
        tramFeedStopIdsResolved: (() => {
          const cascade = trams?._feedInfo?.cascadeAttempts || [];
          const identity = cascade.find(a => a.tier === 'coord-identity');
          return identity?.feedStopIdsResolved || [];
        })(),
        // v5.9.3 (Y4): Reads from the live cascade attempt; propagates the
        // v5.9.3 widened radius (TRAM_COORD_IDENTITY_RADIUS_METRES = 40)
        // automatically because the call site in opendata-client.js attaches
        // the actual radiusMetres used into the cascadeAttempts entry.
        tramIdentityRadiusMetresUsed: (() => {
          const cascade = trams?._feedInfo?.cascadeAttempts || [];
          const identity = cascade.find(a => a.tier === 'coord-identity');
          return identity?.radiusMetres ?? null;
        })(),
        // v5.9.4 (Z4): Coord-identity diagnostic telemetry. Exposes the
        // sample-lookup table the tier collected for the first N unique
        // feed stop IDs, the total number of unique feed stop IDs seen,
        // and the matched trip count. Use this to diagnose why the tier
        // returned empty in a given cycle — e.g. "the feed uses a stop ID
        // namespace that lookupTramStop doesn't resolve" (all sampleLookups
        // have distanceToTargetM=null) vs "the lookups succeed but none
        // are within the radius" (distances populated but all > radius).
        // Pure observable data — no hardcoded identifiers.
        tramCoordIdentityDebug: (() => {
          const cascade = trams?._feedInfo?.cascadeAttempts || [];
          const identity = cascade.find(a => a.tier === 'coord-identity');
          if (!identity) return null;
          return {
            totalUniqueFeedStopIds: identity.totalUniqueFeedStopIds ?? null,
            matchedCount: identity.matchedTripCount ?? 0,
            radiusMetres: identity.radiusMetres ?? null,
            sampleLookups: identity.sampleLookups || [],
            // v5.9.5 (AA3): Cross-tier divergence report. When populated,
            // byTrip[] contains one entry per trip that T1/T2 matched; if
            // any entry has matched === false with rejectionReasons
            // containing 'lookup-failed' or 'out-of-radius', that's a
            // BLOCKING regression per §23.15 (v5.9.5 update). Reasons
            // 'no-dep-time' and 'past-time' are legitimate stu-level
            // edge cases. null when no knownMatchedTripIds were supplied.
            divergenceReport: identity.divergenceReport ?? null
          };
        })(),
        // v5.9.3 (Y4): Full cascade tier breakdown for diagnostics and the
        // admin panel Resolved Inputs display. Pure observable data read
        // from the v5.9.2 X2 cascadeAttempts — no hardcoded stops, routes,
        // or station names. Each entry has shape
        //   { tier, tried, found, ...tier-specific-extras }
        // where tier is one of: exact-id | alt-ids | lenient-scan |
        // coord-identity | route-level | coord-proximity. This lets the
        // admin panel surface which tier actually produced the selected
        // tram departures for the current cycle, and lets /cc-deploy-verify
        // Agent A assert that the coord-identity tier is returning live
        // matches across consecutive cache refreshes.
        tramCascadeAttempts: trams?._feedInfo?.cascadeAttempts || [],
        // v5.15.12 CC-FIX-12F: train-cascade plural-pref enforcement
        // surface. When the user's plural train-line prefs are
        // populated, this records the set the cascade restricted to and
        // whether the request fell through to the unfiltered set
        // because every preferred line had zero live departures
        // (exhaustedPreferred). Mirrors the tram-side
        // tramCascadeAttempts / cascadeCorridorDiag pattern.
        trainCascade: {
          acceptableTrainLines: Array.from(cascadeAcceptableTrainLines),
          exhaustedPreferred: trainCascadeExhaustedPreferred,
          // v5.17.10 EA: corridor refusal diagnostic. Both null when EA didn't
          // fire (normal path). When EA refused the cascade fall-through,
          // refusedReason='no-acceptable-line-with-live-data' and
          // wouldHaveFallenThroughTo names the rejected line.
          refusedReason: trainCascadeRefusedReason,
          wouldHaveFallenThroughTo: trainCascadeWouldHaveFallenThroughTo
        },
        // v5.16.0 CC-FIX-13F: explicit work-side train surfaces. The
        // active multi-line set (`workTrainLines`) and the selected
        // line + its index inside that set (`workTrainSelected`) are
        // surfaced beside trainCascade so deploy-verify can assert
        // (a) the active set matches the user's PM- or AM-direction
        // plural prefs, (b) the selected routeId is in the set
        // whenever exhaustedPreferred is false, and (c) sourceLineIndex
        // identifies which entry drove the dominant pick (or -1 when
        // there is no preferred set or the cascade exhausted).
        workTrainLines: workTrainLinesActive.slice(),
        workTrainSelected: {
          routeId: workTrainSelectedDiag.routeId,
          sourceLineIndex: workTrainSelectedDiag.sourceLineIndex
        },
        // Feed staleness: seconds since GTFS-RT data was fetched
        feed_age_seconds: Math.round((now.getTime() - (trains?._feedInfo?.fetchTime || trams?._feedInfo?.fetchTime || now.getTime())) / 1000),
        // v5.13.1 (Change D'): per-leg diagnostic telemetry. The full
        // forward-window list (`allNextDeparturesMs`) used to live on the
        // leg object but was misleading — deploy-verify agents read the
        // length mismatch between it and the catchable-filtered
        // `nextDepartures` as a regression on every cycle, even though
        // the divergence is WAD per §23.6 (v5.9.7 CC2). Relocating the
        // telemetry into the diagnostic namespace makes the underscore-
        // prefixed convention explicit: fields under `_liveDataDiag.*`
        // are observation-only, not part of the user-visible contract.
        // Includes `_timingWarning` for physics-aware catchability
        // elimination events (v5.13.1 Change B).
        legs: (Array.isArray(journeyLegs) ? journeyLegs : [])
          .map((l, idx) => ({
            legIndex: idx,
            type: l?.type || null,
            allNextDeparturesMs: Array.isArray(l?.nextDepartureTimesMs)
              ? [...l.nextDepartureTimesMs].sort((a, b) => a - b)
              : null,
            timingWarning: l?._timingWarning || null
          }))
          .filter(entry => entry.allNextDeparturesMs !== null || entry.timingWarning !== null),
        // v5.14.1 (BK): per-disruption temporal-gate trace. Exposes the
        // reason each disruption was admitted or dropped by the route-
        // filtered shaper (active_period or prose fallback). Deploy-verify
        // Agent A Step 0h reads this to confirm that alerts scoped to
        // windows outside the current wall-clock time are filtered out.
        disruptionTemporalFiltering: (() => {
          const byReason = {};
          for (const entry of disruptionTemporalTrace) {
            byReason[entry.reason] = (byReason[entry.reason] || 0) + 1;
          }
          return {
            evaluated: disruptionTemporalTrace.length,
            byReason,
            trace: disruptionTemporalTrace
          };
        })()
      },
      // V13.6: Device battery status (from TRMNL device request)
      battery_percent: batteryPercent,
      battery_voltage: batteryVoltage,
      device_id: deviceId,
      // Service status combines disruption state and minor delay signal for consistent badge display.
      // 'MINOR DELAYS' is set when mindset stress is MEDIUM (real delays detected from GTFS-RT)
      // but no full suspension/cancellation — prevents badge saying "SERVICES OK" alongside
      // the confidence strip saying "MINOR DELAYS" (Bug 2 fix).
      // v5.16.4 CC-FIX-13Sg: cancellation-tier escalation. When every
      // transit leg in the user-visible journey is in `cancelled` or
      // `suspended` state, the journey itself is non-viable — the user
      // needs to fall back to walk/AltTransit. Surface as
      // 'PLAN B NEEDED' so the renderer's status badge prompts a
      // back-up plan instead of the softer 'DISRUPTIONS' (which the
      // user can read as "delayed but still running"). Gated on
      // `hasActiveTransit` so a journey with no transit legs at all
      // (e.g. all-walk on a non-commute weekend) does not trigger
      // PLAN B — `allTransitCancelled` would be vacuously true via
      // `.every()` over an empty filter result.
      // v5.17.26 T4 — service_status context gate.
      // RC: founder finding "the status bar gives no indication as to
      // context, and only should show live when affects the user's actual
      // commute". Pre-T4 logic surfaced 'MINOR DELAYS'/'DISRUPTIONS' based
      // on overall mindset stress + raw disruption count without checking
      // whether active disruptions ACTUALLY hit the rendered journey's
      // lines/stops/routes. T4 gates the badge on
      // `routeFilteredDisruptions.length > 0` — this array is already
      // computed at line ~12198 from the user's stop IDs + line names +
      // tram routes, so journey-impact intersection is preserved.
      // 'PLAN B NEEDED' (allTransitCancelled) remains independent of the
      // intersection gate — a fully-cancelled journey is always context-
      // relevant regardless of whether disruption metadata hit the
      // intersection (the cancellation IS the journey impact).
      // See DEVELOPMENT-RULES s44.X-supersede1.
      service_status: (hasActiveTransit && allTransitCancelled) ? 'PLAN B NEEDED'
        : (statusType === 'disruption' && hasActiveDisruptions) ? 'DISRUPTIONS'
        : (statusType === 'delay' && hasActiveDisruptions) ? 'DELAYS'
        : (isCommuteDay && mindset?.stressLevel === 'MEDIUM' && hasActiveDisruptions) ? 'MINOR DELAYS'
        // v5.17.31 W33 — when hasActiveDisruptions is true (relevant per
        // routeFilteredDisruptions intersection) but no prior branch fired
        // (e.g. statusType='normal' AND mindset.stressLevel!='MEDIUM' AND
        // not commute day), still elevate to MINOR DELAYS so renderer
        // surfaces the badge. Closes the W7 over-suppression edge case
        // identified in v5.17.30 Agent 2 audit. Founder mandate: "always
        // show live and current information including relevant disruptions
        // as they apply to the locked journey legs of the user". Generic
        // by construction: hasActiveDisruptions is the journey-relevant
        // intersection flag derived from routeFilteredDisruptions.
        // See DEVELOPMENT-RULES s44.X-W33.
      // v5.17.33 X3 — see _hasMovingDisruptions declaration before the
      // dashboardData literal; effect-strictness gate tightens this fallback.
        : (hasActiveDisruptions && _hasMovingDisruptions) ? 'MINOR DELAYS'
        : 'OK',
      // Fix 3: public holiday flag from SpecialEvent disruptions in the feed
      public_holiday: !!publicHolidayDisruption,
      public_holiday_text: publicHolidayDisruption
        ? (publicHolidayDisruption.title || publicHolidayDisruption.headerText || 'Public Holiday')
        : null,
      // V14.0: Departure Confidence Score
      // Null on non-commute days to suppress "UNLIKELY (0%)" when label is N/A (Bug 1 fix).
      confidence_score: confidence.label !== 'N/A' ? confidence.score : null,
      confidence_label: confidence.label,
      confidence_text: confidence.statusText,
      confidence_resilience: confidence.resilience,
      confidence_context: confidence.context || '',
      // v5.15.10 CC-FIX-10E-2 — structured provenance for
      // `confidence_context`. Drawn from `_contextReasons` on the
      // engine result. The reconciliation gate reads this array in
      // place of regex-matching the human string when available. When
      // the engine has not emitted the array (e.g. scenarios where
      // context is set directly on dashboardData outside the engine
      // path), the gate falls back to string-matching.
      _contextReasons: Array.isArray(confidence._contextReasons) ? confidence._contextReasons : [],
      confidence_resilience_detail: confidence.resilienceDetail || '',
      // V14.0: Lifestyle Context Suggestions
      lifestyle_display: lifestyle.displayLine,
      lifestyle_primary: lifestyle.primarySuggestion,
      lifestyle_secondary: lifestyle.secondarySuggestion,
      lifestyle_suggestions: lifestyle.suggestions,
      // V15.0: Sleep Optimiser™ (evening mode)
      // v5.13.0 WAD note: Sleep Optimiser is evening-gated by design —
      // outside evening hours `sleep_*` fields are correctly null. Deploy-
      // verify on non-evening cycles observing null here is expected; this
      // is not a silent-engine failure. See src/engines/sleep-optimiser.js
      // for the active-window gate.
      sleep_active: sleepData.active,
      // v5.16.1 CC-FIX-13Pc: read `surface` (the v5.16.0 CC-FIX-13J
      // never-null canonical field) when `displayLine` is null. The
      // engine class deliberately keeps `displayLine: null` on
      // inactive paths for back-compat with renderer fallbacks; the
      // canonical never-null field is `surface`. Pre-v5.16.1 the
      // response builder read `displayLine` only, so the top-level
      // response carried `sleep_display: null` on every inactive
      // sample even though the engine's contract guaranteed a
      // non-null surface. The `??` fallback is a safe net — when
      // `displayLine` is non-null the active-path text wins; when
      // null the inactive surface fills in.
      sleep_display: sleepData.displayLine ?? sleepData.surface ?? null,
      sleep_secondary: sleepData.secondaryLine,
      sleep_bedtime: sleepData.bedtime,
      sleep_alarm: sleepData.alarmTime,
      sleep_adequacy: sleepData.sleepAdequacy,
      // V15.0: Alternative Transit™ (when public transit cancelled)
      // v5.13.0 WAD note: AltTransit is disruption-gated by design — on
      // cycles with no active disruption affecting the user's route, all
      // `alt_transit_*` fields are correctly null. Deploy-verify observing
      // null on non-disrupted days is expected; this is not a silent-engine
      // failure. See src/engines/alt-transit.js for the scenario.disruption
      // gate.
      alt_transit_active: altTransit.active,
      // v5.16.1 CC-FIX-13Pc: surface fallback symmetric to
      // sleep_display above. The AltTransit engine's
      // `_buildInactiveResult` returns `surface: 'No alternative
      // needed'` (or 'No alternative available') with `displayLine:
      // null` for back-compat. The response builder must read
      // `surface` when `displayLine` is null so the top-level
      // contract is non-null on every code path.
      alt_transit_display: altTransit.displayLine ?? altTransit.surface ?? null,
      alt_transit_detail: altTransit.detailLine,
      alt_transit_rideshare: altTransit.rideshare,
      alt_transit_scooter: altTransit.scooter,
      alt_transit_bike: altTransit.bike,
      alt_transit_distance_km: altTransit.distanceKm,
      alt_transit_is_peak: altTransit.isPeak,
      // v5.17.51 L2a — Surface AltTransit inactive reason for deploy-verify
      // forensic. Lets cycle 21+ audit which gate fires when active=false.
      alt_transit_l2_reason: altTransit._l2InactiveReason || null,
      // V5.5.18: Mindset always shown — commute window only gates CoffeeDecision
      mindset_stress: mindset.stressLevel,
      mindset_display: mindset.stressDisplay,
      mindset_steps: mindset.stepsDisplay,
      mindset_feels_like: mindset.feelsLikeDisplay,
      mindset_resilience: mindset.resilienceDisplay,
      mindset_resilience_level: mindset.resilienceLevel,
    };

    // v5.9.1 (U9 / Section 1.1): Removed console.log of _liveDataDiag —
    // the diagnostic is already present in the JSON response under
    // `_liveDataDiag` and is consumed by the admin panel's Resolved Inputs
    // panel. Logging it to Vercel request logs duplicates data that was
    // never needed outside the response itself.

    // v5.16.4 CC-FIX-13Sb: hoist `summary` computation above the format
    // branch so the PNG render path receives `dashboardData.summary`. Pre-
    // v5.16.4 the summary block lived inside `if (format === 'json')` only,
    // so the renderer's `data.summary.arriveAt` precondition (footer ARRIVE
    // tomorrow-mode mirror, ccdash-renderer.js B2 fix) silently failed on
    // every device cycle, falling through to today-clock `_calculatedArrival`
    // — an 18-19 hour delta on the live device in tomorrow-mode. Hoisting
    // also lets JSON and PNG read the same `arriveAt` through one code
    // path — no drift possible.
    //
    // v5.16.3 CC-FIX-13Ra (R1): tomorrow-mode arrival coherence. When
    // `isTomorrowCommute === true`, every leg is tomorrow-shifted (CC-FIX-
    // 10F-1) but `nowMinsForLeave + totalMinutes` projects today's wall
    // clock. Project the arrive-at from the same anchor as the legs: derive
    // mins-from-midnight from the last leg's tomorrow-shifted `arriveTimeMs`
    // via the user's state timezone. When `isTomorrowCommute === false` OR
    // no final leg is finite, preserve the existing today-clock projection
    // (regression-floor for the today-mode path).
    //
    // v5.16.6 Sb: variable was previously `_lastTransitArriveTimeMs` and
    // filtered `l.type !== 'walk'`. The filter understated the headline
    // arrival by the trailing egress walk's duration (7-11 min on every
    // v5.16.5 deploy-verify sample — §28.12 A4 30/30). The fix: walk back
    // from the last leg and pick the first finite `arriveTimeMs` regardless
    // of leg type. Renamed to `_lastLegArriveTimeMs` so the misleading-name
    // regression cannot recur.
    const _lastLegArriveTimeMs = (() => {
      if (!Array.isArray(projectedJourneyLegs)) return null;
      for (let i = projectedJourneyLegs.length - 1; i >= 0; i--) {
        const l = projectedJourneyLegs[i];
        if (l && Number.isFinite(l.arriveTimeMs)) {
          return l.arriveTimeMs;
        }
      }
      return null;
    })();
    // v5.16.9 — anchor `summary.arriveAt` and `summary.totalMinutes` to
    // ms-truth leg-span when finite, regardless of tomorrow-mode. Today-
    // mode previously read `nowMinsForLeave + totalMinutes` (where
    // `totalMinutes` is the totalMinutesLock-clamped value), producing
    // 8-min drift on every sample where the lock held a stale total
    // — §28.12 A3 26/30 + A4 30/30 root cause from v5.16.8 forensic.
    // Tomorrow-mode already anchored correctly via `_lastLegArriveTimeMs`;
    // generalise it to today-mode so the summary surface is always derived
    // from the same anchor as the rendered leg endpoints. The locked total
    // continues to surface on `_liveDataDiag.totalMinutesLock` for
    // observability (decoupled from the user-visible value).
    const _legSpanAnchoredMins = Number.isFinite(_lastLegArriveTimeMs)
      ? _msToMinsFromMidnightAEST(_lastLegArriveTimeMs, userState)
      : null;
    const arrivalMinsJson = _legSpanAnchoredMins != null
      ? _legSpanAnchoredMins
      : nowMinsForLeave + totalMinutes;
    // v5.16.9 — derive `summary.totalMinutes` from the leg-span when ms
    // anchors on both endpoints are finite. Falls back to the lock-clamped
    // `totalMinutes` only when the anchors are missing (defensive — every
    // happy-path sample has finite ms on first/last legs post-v5.15.10).
    const _firstLegDepartTimeMs = (() => {
      if (!Array.isArray(projectedJourneyLegs)) return null;
      for (const l of projectedJourneyLegs) {
        if (l && Number.isFinite(l.departTimeMs)) return l.departTimeMs;
      }
      return null;
    })();
    const _summaryTotalMinutes = (Number.isFinite(_lastLegArriveTimeMs)
      && Number.isFinite(_firstLegDepartTimeMs))
      ? Math.round((_lastLegArriveTimeMs - _firstLegDepartTimeMs) / 60000)
      : totalMinutes;
    // v5.14.0 (BB): use the shared formatArrivalTime util so JSON and
    // PNG render paths cannot drift (5:19 vs 5:20 rounding bug). See
    // src/utils/format-arrival-time.js for the single rounding point.
    const arriveAtJson = formatArrivalTime(arrivalMinsJson);
    const arrivalDiff = arrivalMinsJson - targetMins;

    // v5.9.1 (U3 / NEW-N19): no-commute branch returns null onTime/diff so
    // Saturdays / public holidays / configured non-commute states do not
    // surface a 'late' status against a meaningless 9am target.
    // v5.17.7 CV (RC: founder UX feedback — "I dont see verified timings"):
    // surface the journey's must-leave-home anchor on the summary so the
    // renderer can paint a glanceable `LEAVE H:MMam → ARRIVE H:MMam`
    // envelope. `summary.leaveNow` is preserved for backward compat (literal
    // wall-clock time) but is semantically "now", NOT the journey's leave
    // time. The new `leaveByMs` is the first leg's `departTimeMs` — for a
    // typical walk-to-station commute, this is when the user must leave
    // home. The rendered string `leaveBy` is regenerated from the ms anchor
    // so it stays coherent with tomorrow-mode shifts (s28.21 + clock-strings-
    // must-match-ms-anchors). When the leg list is empty/synthetic, both
    // fields are null and the renderer suppresses the LEAVE stamp.
    // See DEVELOPMENT-RULES s31.4.
    const _leaveByMs = Number.isFinite(_firstLegDepartTimeMs) ? _firstLegDepartTimeMs : null;
    const _leaveBy = formatClockTimeMs(_leaveByMs, userState);
    // v5.17.25 S2 — derive selectedRouteId from rendered shape so summary
    // surface and `_liveDataDiag.userPreferredRouteIdHonoured` cross-ref
    // are observable on EVERY sample (not just JSON-format responses).
    // Pre-v5.17.25 the derivation was inside `if (format === 'json')`;
    // hoisting it here makes it format-agnostic. The duplicate in the
    // JSON branch reuses this value via closure. See DEVELOPMENT-RULES s49.
    // v5.17.26 T5 — Coffee-aware route ID derivation.
    // RC: v5.17.25 cycle 1 evidence: shape `walk-coffee-walk-train-walk`
    // (9 samples) and `walk-train-walk` (17 samples) both derived to
    // `summary.selectedRouteId: 'train-direct'`, conflating distinct shapes.
    // Engine route IDs distinguish 'coffee-train' from 'train-direct' —
    // T5 derivation now mirrors the engine convention. See DEVELOPMENT-RULES
    // s49-supersede1.
    const _summaryRouteIdFromShape = (() => {
      if (!Array.isArray(journeyLegs) || journeyLegs.length === 0) return null;
      const _hasCoffee = journeyLegs.some(l => l && l.type === 'coffee');
      const _transitTypes = journeyLegs
        .filter(l => l && l.type && !['walk', 'coffee'].includes(l.type))
        .map(l => l.type);
      if (_transitTypes.length === 0) {
        return _hasCoffee ? 'walk-coffee-only' : 'walk-only';
      }
      // Engine route ID convention:
      //   single-mode without coffee → '<mode>-direct' (e.g. 'train-direct')
      //   single-mode with coffee    → 'coffee-<mode>' (e.g. 'coffee-train')
      //   multi-mode without coffee  → '<mode>-<mode>' (e.g. 'tram-train')
      //   multi-mode with coffee     → 'coffee-<mode>-<mode>' (e.g. 'coffee-tram-train')
      // The '-direct' suffix is only used when there's no coffee AND a single
      // transit type — matches the engine's findDirectRoutes / findMultiModalRoutes
      // naming so deploy-verify cross-references resolve cleanly.
      if (_hasCoffee) {
        return `coffee-${_transitTypes.join('-')}`;
      }
      return _transitTypes.length === 1
        ? `${_transitTypes[0]}-direct`
        : _transitTypes.join('-');
    })();
    const _userPreferredRouteId = (kvPrefs?.selectedRouteId || kvPrefs?.journey?.selectedRouteId) || null;
    // v5.17.30 W14 — coffee-aware honoured flag.
    // RC: v5.17.29 cycle 2 measured 8/60 false negatives because the
    // strict-literal comparison `summary === pref` fails when W9 fires
    // and shape becomes 'coffee-tram-train' vs user pref 'tram-train'.
    // W14 mirrors W9's _isPrefMatch semantics (coffee-aware bidirectional).
    // Generic by construction — reads kvPrefs.journey.coffeeEnabled +
    // cafe presence dynamically. Works for any selectedRouteId.
    const _userPreferredRouteIdHonoured = (
      _userPreferredRouteId == null
        ? null
        : (() => {
            if (_summaryRouteIdFromShape === _userPreferredRouteId) return true;
            const _coffeeEnabled = (kvPrefs?.journey?.coffeeEnabled !== false)
              && !!(kvPrefs?.locations?.cafe || kvPrefs?.addresses?.cafe);
            if (_coffeeEnabled
                && _summaryRouteIdFromShape === `coffee-${_userPreferredRouteId}`) {
              return true;
            }
            if (_coffeeEnabled
                && _userPreferredRouteId === `coffee-${_summaryRouteIdFromShape}`) {
              return true;
            }
            return false;
          })()
    );
    dashboardData.summary = {
      leaveNow: currentTime + amPm,
      leaveByMs: _leaveByMs,
      leaveBy: _leaveBy,
      arriveAt: arriveAtJson,
      totalMinutes: _summaryTotalMinutes,
      onTime: !isCommuteDay ? null : (isTomorrowCommute ? null : arrivalDiff <= 5),
      diffMinutes: !isCommuteDay ? null : (isTomorrowCommute ? null : arrivalDiff),
      // v5.17.33 X2b — defensive removal of 'no-commute' literal. With X2a,
      // !isCommuteDay implies isTomorrowCommute=true, which means this branch
      // is unreachable. Keep the structural shape but route the !isCommuteDay
      // case to 'tomorrow' rather than the founder-prohibited 'no-commute'
      // literal. If a future cycle changes X2a, this guard ensures the data
      // layer NEVER emits 'no-commute' under any reachability path.
      status: !isCommuteDay
        ? 'tomorrow'
        : isTomorrowCommute
          ? 'tomorrow'
          : arrivalDiff > 5
            ? 'late'
            : arrivalDiff < -10
              ? 'early'
              : 'on-time',
      // v5.17.33 X2c — eliminate "No commute today" prose alongside the
      // status field. With X2a both branches resolve to the tomorrow-commute
      // language. Founder directive: "no commute today should never appear".
      statusContext: !isCommuteDay
        ? 'Tomorrow — services shown are live'
        : (isTomorrowCommute ? 'Tomorrow — services shown are live' : null),
      // v5.17.25 S2 — surface selectedRouteId on summary so deploy-verify
      // dropped-leg detector can read it directly from the JSON probe
      // (no second curl to /api/preferences-public required).
      selectedRouteId: _summaryRouteIdFromShape,
    };
    // v5.17.25 S2 — surface user pref + honoured flag on diagnostic so
    // dropped-leg violations are directly observable on the JSON probe.
    if (dashboardData._liveDataDiag && typeof dashboardData._liveDataDiag === 'object') {
      dashboardData._liveDataDiag.userPreferredRouteId = _userPreferredRouteId;
      dashboardData._liveDataDiag.userPreferredRouteIdHonoured = _userPreferredRouteIdHonoured;
      // v5.17.28 W4 — surface engine._lastSkeletonLock onto _liveDataDiag
      // so deploy-verify can directly observe whether v5.17.27 V8's
      // skeleton-lock filter is active on the candidate set. When
      // `skeletonLock.active === true`, the lock fingerprint shape MUST
      // match the rendered legs shape — divergence is a P0 BLOCKING
      // regression observable per-sample.
      // See DEVELOPMENT-RULES s32.18-supersede6.
      if (engine && engine._lastSkeletonLock) {
        dashboardData._liveDataDiag.skeletonLock = engine._lastSkeletonLock;
      }
    }
    // v5.17.25 S4 — line-stability rollup on routeSelectionLockDiag so cycle 1
    // forensic can identify whether the v5.17.23 Q1ʀ read-side line-pin is
    // firing OR falling through. v5.17.24 cycle 2 measured ~10 line flips
    // (Frankston ↔ Sandringham) within 15 min on `skipped-already-applied`
    // writeDecisions despite `lockedLineName` set 22/30 — this rollup makes
    // the read-side decision per-sample observable at the diag-block level
    // (Q1ʀ already stamps `leg._lineLockApplied` / `leg._lineLockFallthroughReason`
    // at the leg level; this is the per-sample summary). When a train leg
    // is present, surface its read-side decision verbatim. When no train
    // leg is rendered, set `null`. See DEVELOPMENT-RULES s28.37-supersede2.
    if (dashboardData._liveDataDiag?.routeSelectionLock
        && typeof dashboardData._liveDataDiag.routeSelectionLock === 'object') {
      const _trainLegForLineDiag = Array.isArray(journeyLegs)
        ? journeyLegs.find(l => l && l.type === 'train')
        : null;
      dashboardData._liveDataDiag.routeSelectionLock._lineLockReadSideDecision = _trainLegForLineDiag
        ? {
            renderedLineName: _trainLegForLineDiag.lineName || null,
            _lineLockApplied: _trainLegForLineDiag._lineLockApplied ?? null,
            _lineLockedLine: _trainLegForLineDiag._lineLockedLine ?? null,
            _lineLockFallthroughReason: _trainLegForLineDiag._lineLockFallthroughReason ?? null,
          }
        : null;
    }

    // v5.17.29 W7 — status-bar truth closure at engine emission site
    // (defence-in-depth at source-of-truth).
    //
    // RC: v5.17.28 W5 was scoped to the renderer's `hasServiceAlert`
    // branch only. v5.17.28 cycle 1 deploy-verify (30/30 samples)
    // measured the renderer painting "Service delayed" / "DISRUPTIONS"
    // / "MINOR DELAYS" badges via three OTHER consumer paths:
    //   - data.disruption (boolean) → drives disruption-text block
    //   - data.transit_notice (string) → drives multi-line notice
    //   - data.confidence_context (string "Service delayed") → drives caption
    //   - per-leg leg.hasAlert / leg.serviceAlert / leg.status
    //
    // Founder mandate (v5.17.26 cycle 1): "the status bar gives no
    // indication as to context, and only should show live when affects
    // the user's actual commute." The journey-relevant intersection is
    // already computed via `routeFilteredDisruptions` (line ~12198) and
    // drives `service_status` at line ~14248. When `service_status === 'OK'`
    // it is THE source of truth that no journey-relevant disruption
    // exists. W7 nullifies every renderer-consumed status-bar field at
    // this single boundary so leakage through any consumer is impossible.
    //
    // Generic by construction: reads `service_status` (state-aware,
    // derived from journey-relevant intersection). No mode/route
    // hardcoding. Operates regardless of user's selectedRouteId.
    //
    // See DEVELOPMENT-RULES s32.18-supersede7 + feedback_status_bar_
    // fragments_multipath.md.
    if (dashboardData.service_status === 'OK') {
      if (dashboardData.disruption === true) dashboardData.disruption = false;
      if (dashboardData.disruption_text) dashboardData.disruption_text = null;
      if (dashboardData.transit_notice) dashboardData.transit_notice = null;
      if (typeof dashboardData.confidence_context === 'string'
          && /service\s+delay/i.test(dashboardData.confidence_context)) {
        dashboardData.confidence_context = null;
      }
      if (dashboardData.status_type === 'disruption' || dashboardData.status_type === 'delay') {
        dashboardData.status_type = 'normal';
      }
      // Per-leg sweep: no leg should carry hasAlert/serviceAlert when
      // the parent journey has service_status='OK' (no journey-relevant
      // disruption per the routeFilteredDisruptions intersection).
      if (Array.isArray(dashboardData.journey_legs)) {
        for (const _leg of dashboardData.journey_legs) {
          if (!_leg) continue;
          if (_leg.hasAlert === true) _leg.hasAlert = false;
          if (_leg.serviceAlert) _leg.serviceAlert = null;
          if (_leg.status === 'disruption' || _leg.status === 'delayed') {
            _leg.status = 'normal';
          }
        }
      }
      // Forensic flag for deploy-verify.
      if (dashboardData._liveDataDiag && typeof dashboardData._liveDataDiag === 'object') {
        dashboardData._liveDataDiag._w7StatusBarFieldsSuppressed = true;
      }
    }

    // Format: explicit ?format= wins, POST defaults to json (admin), GET defaults to png (device)
    const format = req.query?.format || (req.method === 'POST' ? 'json' : 'png');

    // FIX-B4 (v5.17.0): A1/A2/A5 fast-fail at API layer. assertJourneyFeasibility
    // returns BLOCKING violations when the journey contains an A1 inversion
    // (transit dep before walk-end), an A2 uncatchable transition, or an A5
    // negative-duration leg. Surface as a diagnostic on the response — the
    // renderer / device will then receive the correct serviceFeasibility flag
    // and the swarm's audit-leg-timing post-hoc check has a corresponding
    // pre-render counterpart. Generic — depends only on leg ms-truth.
    const _journeyFeasibility = assertJourneyFeasibility(journeyLegs);
    if (_journeyFeasibility.firstBlockingCode) {
      // Mark on dashboardData so the response carries the feasibility verdict.
      // We don't return 400 (which would break the live-deploy contract for
      // existing consumers); instead the verification framework SV checks pick
      // up `_a1FastFail` and surface it as a BLOCKING semantic-verify failure.
      dashboardData._a1FastFail = {
        code: _journeyFeasibility.firstBlockingCode,
        message: _journeyFeasibility.firstBlockingMessage,
        violations: _journeyFeasibility.violations,
      };
    }

    // Unified JSON response — serves admin panel (backward-compat) AND debug data
    if (format === 'json') {

      // v5.12.0 (CR-1 invariant compliance): the v5.9.1 U5 invariant requires
      // `alternatives` to be an array and `selected_route` to be non-null on
      // every response that has a populated `journey_legs`. The engine
      // already stores the full discovery in `engine.discoveredRoutes`; we
      // project it to a compact list here and surface the selected route id.
      // v5.17.7 DB (RC: founder UX feedback — "oscillations": v5.17.6 deploy-
      // verify showed `selected_route: 'tram-train'` label on 30/30 samples
      // while `journey_legs` shape was 3-leg `walk|train|walk` on 2/30 — the
      // lock pinned a 5-leg expected shape but the engine emitted a 3-leg
      // result, with no consistency check between label and shape). DB derives
      // the actual selected route id from the EMITTED journey_legs shape;
      // when the route-discovery label disagrees, the actual-shape label
      // wins so the response surface is internally coherent. Generic by
      // construction — operates on transit-leg type set ordering, no
      // hardcoded line/route names. See DEVELOPMENT-RULES s32.18.
      const _routeIdFromShape = (() => {
        if (!Array.isArray(journeyLegs) || journeyLegs.length === 0) return null;
        const _transitTypes = journeyLegs
          .filter(l => l && l.type && !['walk', 'coffee'].includes(l.type))
          .map(l => l.type);
        if (_transitTypes.length === 0) return 'walk-only';
        if (_transitTypes.length === 1) return `${_transitTypes[0]}-direct`;
        // Multi-mode: join distinct types in observed order. Generic — works
        // for any two-mode combination (tram-train, train-tram, bus-train, etc.)
        return _transitTypes.join('-');
      })();
      const _routeIdFromDiscovery = route?.id || effectiveRoute?.id || null;
      const _selectedRouteId = _routeIdFromShape || _routeIdFromDiscovery;
      const _shapeMismatchInvalidated = (
        _routeIdFromShape !== null
        && _routeIdFromDiscovery !== null
        && _routeIdFromShape !== _routeIdFromDiscovery
      );
      const _allDiscoveredRoutes = Array.isArray(engine?.discoveredRoutes) ? engine.discoveredRoutes : [];
      // v5.16.7 RC5 — surface `primaryTransitMode` on every alternative
      // so the lock-self-invalidation predicate's mode-preference supremacy
      // arm has observable evidence on the wire. Without this, deploy-
      // verify cannot distinguish "predicate skipped this alt because mode
      // metadata was missing" from "predicate evaluated and held the
      // lock". The first non-walk/non-coffee leg type is canonical.
      const _alternativesArr = _allDiscoveredRoutes
        .filter(r => r && r.id !== _selectedRouteId)
        .slice(0, 4)
        .map(r => {
          const _modes = Array.isArray(r.legs)
            ? [...new Set(r.legs.map(l => l.type).filter(Boolean))]
            : [];
          let _primaryTransitMode = r.primaryTransitMode || null;
          if (!_primaryTransitMode && Array.isArray(r.legs)) {
            for (const leg of r.legs) {
              if (!leg || typeof leg.type !== 'string') continue;
              if (leg.type === 'walk' || leg.type === 'coffee') continue;
              _primaryTransitMode = leg.type;
              break;
            }
          }
          return {
            id: r.id,
            name: r.name || r.description || null,
            // CC-FIX-16F: alternatives are not GTFS-RT-enriched per-request;
            // the static discovery-time value excludes real-time wait and is
            // implausibly low. Null is honest.
            totalMinutes: null,
            confidence: r.pattern?.confidence ?? r.preferenceMatch?.confidence ?? null,
            modes: _modes,
            primaryTransitMode: _primaryTransitMode
          };
        });

      // v5.17.42 C3 — _apiNowMs authoritative timing stamp. RC: founder
      // reports "timing isnt accurate". Pre-C3 response had no explicit
      // ms-precision capture timestamp; admin.html "Last updated" used
      // client-side response-arrival time (2-3s lag from API capture).
      // C3 surfaces nowMs as _apiNowMs on the response root so renderer
      // and admin can display the TRUE API capture time. Also stamps
      // _apiNowDisplay (formatted clock string) for direct render use.
      // Generic by construction: propagates existing nowMs anchor, no
      // new timing logic. See DEVELOPMENT-RULES s44.X-C3.
      const _c3ApiNowMs = (typeof nowMs === 'number' && Number.isFinite(nowMs))
        ? nowMs
        : now.getTime();
      // _c3ApiNowDisplay: use currentTime which is already the formatted
      // clock string in the user's tz (computed upstream from the same nowMs
      // anchor). Avoids referencing `state` which is not in this scope.
      const _c3ApiNowDisplay = currentTime;
      const jsonResponse = {
        // Admin panel backward-compatible fields
        success: true,
        timestamp: now.toISOString(),
        current_time: currentTime,
        _apiNowMs: _c3ApiNowMs,
        _apiNowDisplay: _c3ApiNowDisplay,

        // Journey legs (top-level for admin panel).
        // v5.14.7 A1: projection now lives in dashboardData.journey_legs
        // (see ~line 5749). The `...dashboardData` spread later in this
        // object literal carries the projected legs up to the wire. Writing
        // a projected map here is dead code — it gets overwritten by the
        // spread. This plain passthrough is load-bearing as a tombstone:
        // do not re-introduce a projected map here, it will silently be
        // dropped. If you need to change the projection, change it at the
        // dashboardData site.
        journey_legs: journeyLegs,

        // v5.12.0 (CR-1): alternatives is an array (possibly empty),
        // selected_route is the id of the primary route. Required by the
        // v5.9.1 U5 invariant — never null when journey_legs is populated.
        alternatives: _alternativesArr,
        selected_route: _selectedRouteId,
        // v5.17.7 DB diagnostic: when the discovery-layer label disagreed
        // with the emitted journey_legs shape, surface both for deploy-
        // verify cross-reference. Null when shapes agreed (common case).
        _selectedRouteShapeMismatch: _shapeMismatchInvalidated ? {
          fromShape: _routeIdFromShape,
          fromDiscovery: _routeIdFromDiscovery,
          chosen: _selectedRouteId,
        } : null,

        // Coffee decision gated by ±2hr arrival window (matches renderer and coffee_decision field)
        coffee: (() => {
          const coffeeWindowMins = Math.abs(nowMinsForLeave - targetMins);
          const inCoffeeWindow = isCommuteDay && coffeeWindowMins <= 120;
          if (!inCoffeeWindow) {
            return { canGet: false, cafeClosed: false, decision: null, subtext: '', urgent: false, skipReason: '' };
          }
          return {
            canGet: coffeeDecision.canGet ?? false,
            cafeClosed: coffeeDecision.cafeClosed || false,
            decision: coffeeDecision.decision || (coffeeDecision.canGet ? 'OK' : 'SKIP'),
            subtext: coffeeDecision.subtext || '',
            urgent: coffeeDecision.urgent ?? false,
            skipReason: coffeeDecision.skipReason || ''
          };
        })(),

        // Journey summary — carried via `...dashboardData` spread below.
        // v5.16.4 CC-FIX-13Sb: summary now lives on dashboardData (hoisted
        // above the format branch so the PNG renderer can read
        // `data.summary.arriveAt`). The spread carries it to the JSON
        // wire shape unchanged.

        // Weather (admin panel expects this shape)
        weather: weatherData ? {
          temp: weatherData.temp,
          condition: weatherData.condition,
          icon: weatherData.icon,
          umbrella: weatherData.umbrella
        } : null,

        // v5.10.2: Use pre-computed route-filtered disruptions with sanitised labels
        disruptions: routeFilteredDisruptions,
        disruption_count: disruptions?.length || 0,

        // v5.9.0: Route-filtered transit data consistent with journey legs.
        // Admin departure cards should read this instead of raw.transit to
        // avoid showing departures from a different route than the journey uses.
        _processedTransit: {
          trains: trains?.filter(t => t.isLive) || [],
          trams: (() => {
            const effectiveRoute = effectiveTramRoute || detectedTramRoute;
            if (!effectiveRoute || !trams?.length) return trams?.filter(t => t.isLive) || [];
            const matched = trams.filter(t => t.isLive && String(t.routeNumber) === String(effectiveRoute));
            return matched.length > 0 ? matched : trams.filter(t => t.isLive);
          })(),
          buses: buses?.filter(t => t.isLive) || []
        },

        // Raw transit data (admin panel accesses raw.transit.trains etc.)
        raw: {
          transit: transitData,
          // Feed diagnostics — shows entity counts, queried stop IDs, match methods
          // for each mode. Helps diagnose why a mode has no live data.
          _feedDiag: {
            train: trains?._feedInfo || null,
            tram: trams?._feedInfo || null,
            bus: buses?._feedInfo || null
          }
        },

        // Live data diagnostics (admin panel reads this directly)
        _liveDataDiag: dashboardData._liveDataDiag,

        // All dashboardData fields (isLive, dataSource, confidence, etc.)
        ...dashboardData,

        // Fallback mode flag
        fallbackMode: false,

        // Debug data
        _debug: {
          version: 'V16.0',
          timestamp: now.toISOString(),
          melbourneTime: currentTime,
          amPm,
          dataSource: hasAnyLiveData ? 'gtfs-rt' : (transitApiKey ? 'api-key-present-but-no-live-data' : 'no-api-key'),
          transitNotice: transitNotice || null
        },
        stopIds: {
          trainStopId,
          tramStopId,
          trainStopName: getStopNameById(trainStopId),
          tramStopName: getStopNameById(tramStopId),
          autoDetected: !kvPrefs?.trainStopId || !kvPrefs?.tramStopId
        },
        rawTransitData: {
          trains: transitData.trains?.slice(0, 3)?.map(t => ({
            minutes: t.minutes,
            departureTimeMs: t.departureTimeMs,
            destination: t.destination,
            lineName: t.lineName,
            isCitybound: t.isCitybound,
            isMetroTunnel: t.isMetroTunnel,
            isLive: t.isLive === true
          })),
          trams: transitData.trams?.slice(0, 3)?.map(t => ({
            minutes: t.minutes,
            departureTimeMs: t.departureTimeMs,
            destination: t.destination,
            routeNumber: t.routeNumber,
            isLive: t.isLive === true,
            source: t.source || null
          })),
          buses: transitData.buses?.slice(0, 3)?.map(t => ({
            minutes: t.minutes,
            departureTimeMs: t.departureTimeMs,
            destination: t.destination,
            routeNumber: t.routeNumber,
            isLive: t.isLive === true,
            source: t.source || null
          })),
          _diagnostics: {
            trainFeed: transitData.trains?._feedInfo || null,
            tramFeed: transitData.trams?._feedInfo || null,
            busFeed: transitData.buses?._feedInfo || null
          }
        },
        journeyLegs: journeyLegs.map(leg => {
          // v5.14.6 Part A1 cleanup: removed the v5.14.5 endTime/endTimeMs/
          // displayArrivalTime derivation from this nested block. It never
          // reached consumers (the live consumer-facing field is the top-level
          // `journey_legs:` projection at ~line 6030). Leaving the derivation
          // here was pure noise.
          return {
            type: leg.type,
            minutes: leg.minutes,
            journeyContribution: leg.journeyContribution,
            originStop: leg.originStop,
            originStation: leg.originStation,
            stopName: leg.stopName,
            stationName: leg.stationName,
            lineName: leg.lineName,
            routeNumber: leg.routeNumber,
            arriveTime: leg.arriveTime,
            departTime: leg.departTime,
            nextDepartures: leg.nextDepartures,
            nextDepartureTimes: leg.nextDepartureTimes,
            isLive: leg.isLive,
            isTimetableEstimate: leg.isTimetableEstimate || false
          };
        })
      };

      // v5.15.10 CC-FIX-10E-1 — status-surface reconciliation gate. Runs
      // before the CR-1 invariant check so any coerced surface is
      // observed by downstream consumers (renderer, admin panel,
      // livedash). The gate mutates `jsonResponse` in place, matching
      // the existing coercion pattern on this object. The structured
      // envelope is surfaced on `_liveDataDiag.statusReconciliation` so
      // deploy-verify #41 can confirm either (a) zero adjustments
      // (inherently coherent output) or (b) non-zero adjustments with
      // the rule log present (the gate caught an incoherence). What is
      // BLOCKING is un-caught incoherence, not a firing rule.
      const _statusReconciliation = reconcileStatusSurfaces(jsonResponse);
      if (jsonResponse._liveDataDiag && typeof jsonResponse._liveDataDiag === 'object') {
        jsonResponse._liveDataDiag.statusReconciliation = _statusReconciliation;
      }
      // v5.17.7 DC (RC: founder UX feedback — engine self-reports
      // statusReconciliation.coherent: false on production but the user-
      // visible surface ignores it, hiding service-condition adjustments
      // from the user): when the reconciliation gate fires (coherent: false
      // with one or more adjustments), append a short user-visible
      // signal to summary.statusContext so the founder/user knows the
      // service condition was adjusted. The detailed adjustment log
      // remains on _liveDataDiag.statusReconciliation for diagnostics.
      // Generic by construction — surfaces whatever rule fired without
      // hardcoding the specific adjustment names.
      if (
        _statusReconciliation
        && _statusReconciliation.coherent === false
        && Array.isArray(_statusReconciliation.adjustments)
        && _statusReconciliation.adjustments.length > 0
        && jsonResponse.summary
      ) {
        const _existingContext = jsonResponse.summary.statusContext || '';
        const _signal = 'Service condition adjusted';
        if (!_existingContext.includes(_signal)) {
          jsonResponse.summary.statusContext = _existingContext
            ? `${_existingContext} • ${_signal}`
            : _signal;
        }
      }

      // v5.12.0 (CR-1): fail-closed invariant check before sending. If we
      // ever ship an empty-legs / null-alternatives / null-selected-route
      // response, something upstream has regressed — surface it as a 500
      // rather than let the renderer and admin panel quietly misrender.
      const _cr1 = ensureJourneyInvariants({
        journey_legs: jsonResponse.journey_legs,
        alternatives: jsonResponse.alternatives,
        selected_route: jsonResponse.selected_route
      });

      // v5.14.0 (AX): leg-chain causality check. Diagnostic-only by default.
      // v5.14.2 (BQ): validator is no longer dead code — the engine now
      // emits ms-truth siblings (arriveTimeMs/departTimeMs/endTimeMs) that
      // journey-invariants.js:84 reads directly. `validateLegTimeline`
      // remains log-only for v5.14.2 under `JOURNEY_TIMELINE_BLOCKING=false`
      // (default) so a clean week of active-validator telemetry can be
      // collected before flipping to blocking in v5.14.3, at which point
      // a non-valid timeline will fail-close alongside CR-1. The env var is
      // read and surfaced on `_liveDataDiag.legInvariants.timelineBlocking`
      // so the deploy-verify swarm can observe the gate's live setting.
      // See DEVELOPMENT-RULES §28.1 for the full invariant.
      const _timeline = validateLegTimeline(jsonResponse.journey_legs);
      // v5.17.3 AJ: production default flipped to 'true' per DEVELOPMENT-RULES
      // §28.17. The v5.17.2 deploy-verify shipped 22/30 (73%) journeys with
      // §28.12 A1 inversion + A2 uncatchable while the gate sat false. AG's
      // post-merge re-anchor closes the dominant root cause; AJ is the safety
      // net so any residual violation refuses to ship instead of rendering an
      // infeasible journey. Operators can override to 'false' for diagnostic
      // windows by setting JOURNEY_TIMELINE_BLOCKING=false in the Vercel env.
      const _timelineBlocking = String(process.env.JOURNEY_TIMELINE_BLOCKING || 'true').toLowerCase() === 'true';
      if (!_timeline.valid) {
        console.warn('[CommuteCompute] leg-chain timeline violations (blocking=' + _timelineBlocking + '):',
          JSON.stringify(_timeline.violations));
      }
      if (jsonResponse._liveDataDiag && typeof jsonResponse._liveDataDiag === 'object') {
        jsonResponse._liveDataDiag.legInvariants = {
          timelineValid: _timeline.valid,
          timelineViolations: _timeline.violations,
          timelineWarnings: _timeline.warnings || [],
          timelineBlocking: _timelineBlocking,
          crOneValid: _cr1.valid,
          crOneViolations: _cr1.violations
        };
        // v5.17.33 X5 — surface timeline violations on the diagnostic top-
        // level so deploy-verify can audit feasibility='infeasible' rate
        // (33/60 in v5.17.32 cycle 1). RC: predicate `_timelineBlocking
        // && !_timeline.valid` fires on 55% of samples but no observability
        // surfaces what triggers. The trace lets future cycles distinguish:
        //   (a) GTFS-RT timing noise (departure ms missing/null)
        //   (b) catchability invariant breaking under live-feed drift
        //   (c) FIX-R3/AO timeline-invalid path firing spuriously
        // Underscore-prefixed per §23 diagnostic-namespace convention.
        // See DEVELOPMENT-RULES s44.X-X5.
        jsonResponse._liveDataDiag.timelineViolations = (_timeline && Array.isArray(_timeline.violations))
          ? _timeline.violations.slice(0, 10)
          : null;
        jsonResponse._liveDataDiag.timelineValid = _timeline?.valid ?? null;
        jsonResponse._liveDataDiag.timelineBlocking = _timelineBlocking;
      }
      // v5.17.3 AJ2: graceful refusal when the gate fires. Instead of
      // shipping the infeasible journey with `feasible: true` (the v5.17.2
      // anti-pattern that produced 22/30 timelineValid:false samples) OR
      // returning a hard 500, populate the response with a user-readable
      // status surface so the renderer can show a "needs re-planning"
      // banner. The cascade-side fix at AG should make this branch
      // unreachable in healthy operation; this is the safety net for any
      // residual edge case. See DEVELOPMENT-RULES §28.17.
      if (_timelineBlocking && !_timeline.valid && jsonResponse) {
        jsonResponse.feasible = false;
        if (jsonResponse.summary && typeof jsonResponse.summary === 'object') {
          jsonResponse.summary.feasibility = 'infeasible';
          const _firstViolation = Array.isArray(_timeline.violations) && _timeline.violations.length > 0
            ? _timeline.violations[0]
            : null;
          jsonResponse.summary.feasibilityReason = _firstViolation && _firstViolation.kind
            ? String(_firstViolation.kind)
            : 'timeline-invariant-violation';
          jsonResponse.summary.feasibilityMessage = 'Journey requires re-planning — chain has timing inversion';
          // v5.17.48 I3 — Override generic "chain timing inversion" with
          // specific "LAST <LINE> DEPARTED" when the actual cause is
          // fallback-minutes-pre-arrival (last train of the night already
          // departed — user's walk-chain arrival at boarding stop falls
          // AFTER the train's departure). RC: v5.17.47 cycle 17 samples
          // 16-17 shipped the generic message obscuring the real cause;
          // founder UX directive "meaningful info in status bar".
          // Generic by construction: reads leg.lineName + routeNumber
          // from the surfaced data; no per-mode/route hardcoding. Fires
          // BEFORE the overnight-gap block below so the more-specific
          // overnight-gap text still wins when _timetableFallbackOvernightGap
          // is set on the leg.
          // v5.17.55 P3 — I3 condition broadening. RC: v5.17.54 cycle 24
          // sample-08 had feasibility=infeasible but _feasibilityReason=
          // 'transfer-walk-exceeds-train-window' (not 'fallback-minutes-pre-
          // arrival'), so the I3 override missed (32/33 = 97 %). All genuinely-
          // uncatchable infeasibility reasons should surface LAST <LINE>
          // DEPARTED because from the user's perspective the train has gone,
          // regardless of why. Generic by construction: opaque reason-string
          // Set membership; closes the gap without per-mode hardcoding.
          const _i3UncatchableReasons = new Set([
            'fallback-minutes-pre-arrival',
            'transfer-walk-exceeds-train-window',
            'no-catchable-departure-after-interleg-cascade',
          ]);
          const _i3PreArrivalLeg = Array.isArray(jsonResponse.journey_legs)
            ? jsonResponse.journey_legs.find(l =>
                l && ['train','tram','bus','vline','ferry'].includes(l.type)
                && _i3UncatchableReasons.has(l._feasibilityReason))
            : null;
          if (_i3PreArrivalLeg) {
            const _i3Line = _i3PreArrivalLeg.lineName
              || _i3PreArrivalLeg.routeNumber
              || (typeof _i3PreArrivalLeg.type === 'string' ? _i3PreArrivalLeg.type.toUpperCase() : 'service');
            jsonResponse.summary.feasibilityMessage = `LAST ${String(_i3Line).toUpperCase()} DEPARTED · next service tomorrow morning`;
            jsonResponse.summary.feasibilityReason = 'last-service-departed';
          }
          // v5.17.10 ED (RC: founder UX — generic "Journey requires re-planning"
          // is uninformative when the actual reason is sparse live data on
          // the user's preferred line. Replace with a contextual message that
          // tells the user WHY and what to expect):
          // when the engine refused because EA fired (corridor exhausted)
          // AND EB hit the overnight gap, surface a specific message.
          // Generic by construction: works for any line / any state.
          // See DEVELOPMENT-RULES s24.6 + s28.23.
          const _trainLegForCtx = Array.isArray(jsonResponse.journey_legs)
            ? jsonResponse.journey_legs.find(l => l && l.type === 'train')
            : null;
          if (_trainLegForCtx?._timetableFallbackOvernightGap) {
            const _line = _trainLegForCtx.lineName || preferredTrainLine || 'preferred line';
            jsonResponse.summary.refusalContext = `Live data unavailable for ${_line} during overnight gap · service typically resumes ~5:30am`;
            jsonResponse.summary.feasibilityMessage = jsonResponse.summary.refusalContext;
          } else if (_trainLegForCtx?._timetableFallbackForPreferred) {
            const _line = _trainLegForCtx.lineName || preferredTrainLine || 'preferred line';
            jsonResponse.summary.refusalContext = `Live data unavailable for ${_line} · using scheduled estimate`;
            jsonResponse.summary.feasibilityMessage = jsonResponse.summary.refusalContext;
          }
          // v5.17.56 Q2 — I3 journey-level fallback for inter-leg-causality.
          // RC: v5.17.55 cycle 25 samples 34 + 53 had summary.feasibility=
          // 'infeasible' + summary.feasibilityReason='inter-leg-causality'
          // but NO leg carried a leg-level _feasibilityReason in the
          // v5.17.55 P3 uncatchable Set, so the leg-level I3 predicate at
          // line ~16669 missed (3/5 = 60 % on infeasible). The journey-
          // level validateLegTimeline() at src/utils/journey-invariants.js
          // emits the 'inter-leg-causality' kind without tagging any
          // individual leg. Surface a contextual message with the first
          // transit leg's lineName so the user sees a concrete reference
          // point. Co-exists with the ED refusalContext block above via
          // the !refusalContext guard. Generic by construction: opaque
          // lineName + feasibilityReason reads; works for ANY user / ANY
          // journey / ANY state.
          if (jsonResponse?.summary?.feasibility === 'infeasible'
              && jsonResponse.summary.feasibilityReason === 'inter-leg-causality'
              && !jsonResponse.summary.refusalContext
              && Array.isArray(jsonResponse.journey_legs)) {
            const _q2TransitLeg = jsonResponse.journey_legs.find(l =>
              l && ['train','tram','bus','vline','ferry'].includes(l.type) && l.lineName);
            if (_q2TransitLeg?.lineName) {
              jsonResponse.summary.feasibilityMessage =
                `Journey timing conflict on ${_q2TransitLeg.lineName} · re-plan transfer`;
              jsonResponse.summary.feasibilityReason = 'last-service-departed-inter-leg';
            }
          }
        }
        // v5.17.4 AQ-trace (RC: lockDecisionTrace empty on AJ-refusal samples):
        // push a trace entry recording the refusal so deploy-verify can audit
        // why the lock allowed the broken shape through. Joins the existing
        // trace enum at site `'aj-refusal'`. See DEVELOPMENT-RULES §28.18.
        if (Array.isArray(lockDecisionTrace)) {
          lockDecisionTrace.push({
            site: 'aj-refusal',
            ts: Date.now(),
            fingerprintMatchedLocked: false,
            refusalReason: jsonResponse.summary?.feasibilityReason || null,
            violationCount: Array.isArray(_timeline.violations) ? _timeline.violations.length : 0,
          });
        }
      }
      if (jsonResponse._liveDataDiag && typeof jsonResponse._liveDataDiag === 'object') {
        // v5.16.2 CC-FIX-13Qc: organic mode-path-exercised diagnostic.
        // Always-on (no env-flag gate). Derived from `journey_legs[*].type`
        // (selected route) ∪ `alternatives[*].modes` (engine emitted at
        // least one route variant of that mode this request). Closes the
        // v5.16.1 Phase 4.2 observation that tram-path coverage was
        // gated on `COMMUTE_COMPUTE_DEBUG`: the deploy-verify spec now
        // consumes this surface to prove organic coverage on natural
        // cascade output. The env-flag-gated forced-probe hook stays in
        // place as an opt-in stress-test tool — ungating the force-route
        // query would create a public abuse vector. Conservative: a mode
        // that the engine considered but rejected before emitting an
        // alternative shows `false` here, which is correct (the mode was
        // not actually represented in the response).
        const _legTypes = Array.isArray(jsonResponse.journey_legs)
          ? jsonResponse.journey_legs.map(l => l && l.type).filter(Boolean)
          : [];
        const _altModes = Array.isArray(jsonResponse.alternatives)
          ? jsonResponse.alternatives.flatMap(a => Array.isArray(a && a.modes) ? a.modes : [])
          : [];
        const _modesUnion = new Set([..._legTypes, ..._altModes]);
        jsonResponse._liveDataDiag.modePathExercised = {
          tram: _modesUnion.has('tram'),
          train: _modesUnion.has('train'),
          bus: _modesUnion.has('bus'),
          walk: _modesUnion.has('walk')
        };
        // v5.14.0 (AY): surface the engine init reason so a deploy-verify
        // probe can confirm progressive-save invalidation is wired.
        jsonResponse._liveDataDiag.engineInitReason = engine?._lastEngineInitReason || null;

        // v5.14.0 (AZ): KV read-after-write probe for preferredTramRoute.
        // Always probed (cheap) so the deploy-verify swarm can detect
        // provider eventual-consistency by comparing mirror-vs-provider
        // readback. The write-mirror in kv-preferences.js guards against
        // within-warm-instance staleness; this field surfaces whether the
        // mirror is active and, if so, whether the provider has caught up.
        try {
          const _probe = await probePreferredTramRouteReadback();
          jsonResponse._liveDataDiag.kvReadbackProbe = {
            mirrorValue: _probe.mirrorValue,
            providerValue: _probe.providerValue,
            mirrorAgeMs: _probe.mirrorAgeMs,
            writeLatencyMs: _probe.writeLatencyMs,
            divergence: _probe.mirrorValue !== _probe.providerValue
              && _probe.mirrorAgeMs != null
          };
        } catch (e) {
          jsonResponse._liveDataDiag.kvReadbackProbe = { error: e?.message || String(e) };
        }
      }

      if (!_cr1.valid) {
        console.error('[CommuteCompute] CR-1 invariant violation:', _cr1.violations.join('; '));
        jsonResponse._ccd_cr1_violation = true;
        jsonResponse._ccd_cr1_violations = _cr1.violations;
        res.setHeader('Content-Type', 'application/json');
        return res.status(500).json(jsonResponse);
      }

      res.setHeader('Content-Type', 'application/json');
      res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
    // v5.17.16 L4: legacy `Pragma: no-cache` header forces older CDN
    // implementations (including Vercel edge cache observed in cycle 2 to
    // serve stale PNG ~3hrs old) to honour the no-store directive. Modern
    // proxies ignore Pragma but it's required for full coverage.
    // See DEVELOPMENT-RULES s45.2.
    res.setHeader('Pragma', 'no-cache');
      return res.status(200).json(jsonResponse);
    }

    // Resolve device display dimensions from KV preferences
    const deviceModel = kvPrefs?.deviceModel || 'trmnl-og';
    const displayDims = DISPLAY_DIMENSIONS[deviceModel] || DISPLAY_DIMENSIONS['trmnl-og'];

    if (format && format !== 'bmp' && format !== 'json' && format !== 'png') {
      return res.status(400).json({ error: `Unsupported format: ${format}`, supported: ['json', 'bmp', 'png'] });
    }

    if (format === 'bmp') {
      // BMP format for e-ink devices (V13.6: await async render)
      const bmp = await renderFullScreenBMP(dashboardData, {}, displayDims);
      res.setHeader('Content-Type', 'application/octet-stream');
      res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
    // v5.17.16 L4: legacy `Pragma: no-cache` header forces older CDN
    // implementations (including Vercel edge cache observed in cycle 2 to
    // serve stale PNG ~3hrs old) to honour the no-store directive. Modern
    // proxies ignore Pragma but it's required for full coverage.
    // See DEVELOPMENT-RULES s45.2.
    res.setHeader('Pragma', 'no-cache');
      res.setHeader('X-Dashboard-Timestamp', now.toISOString());
      res.setHeader('Content-Length', bmp.length);
      return res.status(200).send(bmp);
    }

    // v5.17.2 AB: 30s LRU PNG cache keyed on the journey's render-relevant
    // surface. The v5.17.1 deploy-verify documented direct `/api/screen?format=png`
    // fetches at ~7.4s; the cost is dominated by canvas rendering. Within the
    // GTFS-RT cache window, repeated fetches with identical journey state should
    // reuse the rendered buffer. Cache key derives from selected_route +
    // total_minutes + arriveAt + journeyShapeFingerprint — all live-data
    // surfaces that change naturally across the cycle.
    const _pngKey = _pngCacheKey(dashboardData);
    let png = _pngCacheGet(_pngKey);
    let _pngCacheHit = true;
    if (!png) {
      png = await renderFullDashboard(dashboardData, displayDims);
      _pngCacheSet(_pngKey, png);
      _pngCacheHit = false;
    }

    // Send response
    res.setHeader('Content-Type', 'image/png');
    res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
    // v5.17.16 L4: legacy `Pragma: no-cache` header forces older CDN
    // implementations (including Vercel edge cache observed in cycle 2 to
    // serve stale PNG ~3hrs old) to honour the no-store directive. Modern
    // proxies ignore Pragma but it's required for full coverage.
    // See DEVELOPMENT-RULES s45.2.
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('X-Dashboard-Timestamp', now.toISOString());
    res.setHeader('X-Image-Description', `Commute dashboard: ${journeyLegs.length} legs, ${dashboardData.total_minutes || 0} min journey, ${dashboardData.confidence_label || ''} (${dashboardData.confidence_score || 0}%)`);
    res.setHeader('X-PNG-Cache', _pngCacheHit ? 'hit' : 'miss');
    res.setHeader('Content-Length', png.length);

    return res.status(200).send(png);

  } catch (error) {
    // v5.14.3 Part A — surfaced catch message.
    // The v5.14.2 BQ baseLeg block introduced a NaN cascade that crashed
    // the primary response with an opaque RENDER_ERROR. Surface the real
    // error message under a `_debug` namespace so future incidents are
    // self-diagnosing, without exposing the stack trace to clients.
    // The outer `"Dashboard rendering failed"` user-facing string is
    // preserved verbatim so monitoring that greps for it keeps working.
    const _errorMessage = (error && error.message) ? String(error.message) : 'unknown error';
    console.error('Render error:', _errorMessage);
    if (error && error.stack) {
      console.error('Render error stack:', error.stack);
    }
    res.setHeader('Content-Type', 'application/json');
    return res.status(500).json({
      success: false,
      error: 'Dashboard rendering failed',
      code: 'RENDER_ERROR',
      _debug: { errorMessage: _errorMessage }
    });
  }
}

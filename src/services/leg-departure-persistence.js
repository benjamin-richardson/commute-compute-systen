// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Angus Bergman
// Dual-licensed under AGPL-3.0 and commercial terms — see LICENSE.
//
// v5.17.35 Z1 — leg-departure-persistence: merge persisted + fresh GTFS-RT
// departure entries with decay filtering.
//
// Founder directive (verbatim, v5.17.35 cycle): "where unavailable, the
// previous live departures should be used and adjusted by the minute down
// until the next matching gtfs data comes through to verify so we dont have
// dropped information - same goes with trams and other transit modes".
//
// This module is pure: no I/O, no KV access, no clock reads (now is passed
// as parameter). Designed to be invoked once per transit leg after the
// engine has computed `feedLiveDeps` (current GTFS-RT batch) and after
// `getPersistedLegDepartures(leg)` has been read from KV. The returned
// `entries` array becomes the leg's `nextDepartureTimesMs` source.
//
// Generic by construction:
//  - mode-agnostic (operates on opaque entry objects)
//  - no hardcoded line/route/stop pairs
//  - GTFS open-standard field names (ms, tripId, routeId)

const PERSIST_GRACE_MS = 60_000;        // 60 s — clock-drift tolerance
const CONFIRM_MS_WINDOW = 90_000;       // ±90 s — match-by-routeId+ms tolerance
const MAX_ENTRIES = 10;                  // forward-window cap (matches v5.17.x sites)

/**
 * @param {object} persistedEntry  { ms, routeId, tripId }
 * @param {object} freshEntry      { ms, routeId, tripId }
 * @returns {boolean} true when fresh matches persisted (confirms it)
 */
function _entriesMatch(persistedEntry, freshEntry) {
  if (!persistedEntry || !freshEntry) return false;
  // Strong identity: same tripId (when both have one).
  if (persistedEntry.tripId && freshEntry.tripId
      && persistedEntry.tripId === freshEntry.tripId) {
    return true;
  }
  // Weaker identity: same routeId + ms within tolerance.
  if (persistedEntry.routeId && freshEntry.routeId
      && persistedEntry.routeId === freshEntry.routeId
      && Math.abs(persistedEntry.ms - freshEntry.ms) <= CONFIRM_MS_WINDOW) {
    return true;
  }
  return false;
}

/**
 * Merge persisted (from KV) and fresh (from current GTFS-RT batch) entries
 * into a single forward window.
 *
 * Algorithm:
 *  1. Decay-filter both arrays — drop entries with `ms < now - PERSIST_GRACE_MS`.
 *  2. For each fresh entry: if it matches a persisted entry, mark as live with
 *     incremented confirmCount; else add as new live (confirmCount=1).
 *  3. For each persisted entry NOT matched by fresh: keep with source='persisted'.
 *  4. Cap at MAX_ENTRIES, sorted by ms ascending.
 *
 * @param {Array<object>} persistedRaw  may be null/undefined
 * @param {Array<object>} freshRaw      may be null/undefined
 * @param {number} nowMs                injected now (for testability)
 * @returns {{entries: Array<object>, anyLive: boolean, anyPersisted: boolean}}
 */
export function mergePersistedAndFreshDepartures(persistedRaw, freshRaw, nowMs) {
  const cutoff = nowMs - PERSIST_GRACE_MS;
  const persisted = Array.isArray(persistedRaw)
    ? persistedRaw.filter(e => e && Number.isFinite(e.ms) && e.ms >= cutoff)
    : [];
  // Fresh entries from feed: drop ms <= now (the user cannot catch a past departure).
  const fresh = Array.isArray(freshRaw)
    ? freshRaw.filter(e => e && Number.isFinite(e.ms) && e.ms > nowMs)
    : [];

  // Track which persisted entries were confirmed by a fresh match.
  const confirmedPersistedIdx = new Set();
  const merged = [];

  for (const f of fresh) {
    let matchedIdx = -1;
    for (let i = 0; i < persisted.length; i++) {
      if (confirmedPersistedIdx.has(i)) continue;
      if (_entriesMatch(persisted[i], f)) {
        matchedIdx = i;
        break;
      }
    }
    if (matchedIdx >= 0) {
      const p = persisted[matchedIdx];
      confirmedPersistedIdx.add(matchedIdx);
      merged.push({
        // Preserve the persisted ms (anchor stability across feed-batch boundaries).
        ms: p.ms,
        capturedAtMs: nowMs,
        source: 'live',
        routeId: f.routeId || p.routeId || null,
        tripId: f.tripId || p.tripId || null,
        confirmCount: (Number.isFinite(p.confirmCount) ? p.confirmCount : 0) + 1,
      });
    } else {
      // Fresh entry with no persisted match — new live entry.
      merged.push({
        ms: f.ms,
        capturedAtMs: nowMs,
        source: 'live',
        routeId: f.routeId || null,
        tripId: f.tripId || null,
        confirmCount: 1,
      });
    }
  }

  // Carry forward persisted entries that were NOT confirmed by fresh.
  for (let i = 0; i < persisted.length; i++) {
    if (confirmedPersistedIdx.has(i)) continue;
    const p = persisted[i];
    merged.push({
      ms: p.ms,
      capturedAtMs: p.capturedAtMs || nowMs,
      // Re-tag as 'persisted' since fresh batch did not confirm.
      source: 'persisted',
      routeId: p.routeId || null,
      tripId: p.tripId || null,
      confirmCount: Number.isFinite(p.confirmCount) ? p.confirmCount : 1,
    });
  }

  merged.sort((a, b) => a.ms - b.ms);

  // v5.17.39 T1 — final-pass dedupe by ms. RC: live JSON probe (Tuesday 8pm)
  // showed tram leg's nextDepartureTimesMs with 3 duplicate ms pairs (e.g.
  // [m1, m1, m2, m2, m3, m4, m5, m6, m6, m7]). Root cause: _entriesMatch
  // returns false when BOTH tripId AND routeId are null on the persisted
  // AND the fresh entry (common for raw-feed-direct + timetable paths).
  // Identical ms values then enter the union as separate entries; the W4
  // aggressive write persists the duplicate set, which compounds on every
  // subsequent merge cycle.
  //
  // T1 collapses entries with identical ms, preferring source='live' over
  // 'persisted', then higher confirmCount as tie-break. Generic by
  // construction: ms-only key (no hardcoded mode/route/line).
  // See DEVELOPMENT-RULES s44.X-T1.
  const _t1Dedupe = (arr) => {
    const seen = new Map();
    for (const e of arr) {
      if (!e || !Number.isFinite(e.ms)) continue;
      const prev = seen.get(e.ms);
      if (!prev) {
        seen.set(e.ms, e);
      } else {
        // Tie-break: prefer source='live' over 'persisted'; then higher confirmCount.
        const score = (x) => (x.source === 'live' ? 1000 : 0)
          + (Number.isFinite(x.confirmCount) ? x.confirmCount : 0);
        if (score(e) > score(prev)) seen.set(e.ms, e);
      }
    }
    return Array.from(seen.values()).sort((a, b) => a.ms - b.ms);
  };
  const deduped = _t1Dedupe(merged);
  const capped = deduped.slice(0, MAX_ENTRIES);
  return {
    entries: capped,
    anyLive: capped.some(e => e.source === 'live'),
    anyPersisted: capped.some(e => e.source === 'persisted'),
  };
}

/**
 * Journey Invariants — CR-1 enforcement + leg-chain physics validator
 *
 * v5.12.0 (Turnkey remediation): Centralised invariant checks that every
 * `/api/commutecompute` JSON response must satisfy before being shipped.
 *
 *   1. ensureJourneyInvariants({ journey_legs, alternatives, selected_route })
 *      CR-1 (v5.9.1 U5) requires journey_legs non-empty AND alternatives
 *      is an array AND selected_route non-null whenever journey_legs is
 *      populated. Returns { valid, violations: string[] }.
 *
 *   2. validateLegTimeline(legs)
 *      Leg-chain causality: for each adjacent pair, the next leg must not
 *      depart before the previous leg arrives (minus a 60 s rounding
 *      tolerance). A journey that violates this is physically impossible
 *      and must never render to the user. Returns
 *      { valid, violations: [{ legIndex, expected, actual, deficitMs }] }.
 *
 * These utilities have no external dependencies and are safe to import
 * from both `src/engines/*` and `api/*`. They do not themselves emit
 * diagnostics; callers decide how to respond (re-route, annotate, fail
 * closed with a 500, etc.).
 *
 * Copyright (c) 2026 Angus Bergman
 * SPDX-License-Identifier: AGPL-3.0-or-later
 * Dual-licensed under AGPL-3.0 and commercial terms — see LICENSE
 */

/**
 * Rounding tolerance applied to leg-to-leg timing comparisons.
 * Wall-clock anchors in the feed sometimes round to the nearest 30 s on
 * either side of a stop; 60 s absorbs that without admitting any real
 * physics violation.
 */
export const TIMELINE_TOLERANCE_MS = 60_000;

/**
 * CR-1 invariant: journey_legs populated + alternatives is array +
 * selected_route non-null (when journey_legs is non-empty).
 *
 * @param {{ journey_legs: any, alternatives: any, selected_route: any }} payload
 * @returns {{ valid: boolean, violations: string[] }}
 */
export function ensureJourneyInvariants({ journey_legs, alternatives, selected_route } = {}) {
  const violations = [];

  if (!Array.isArray(journey_legs)) {
    violations.push('journey_legs is not an array');
  } else if (journey_legs.length === 0) {
    violations.push('journey_legs is empty');
  }

  if (!Array.isArray(alternatives)) {
    violations.push('alternatives is not an array (must be [] or a list of route summaries)');
  }

  const legsPopulated = Array.isArray(journey_legs) && journey_legs.length > 0;
  const selectedMissing = selected_route === null || selected_route === undefined;
  if (legsPopulated && selectedMissing) {
    violations.push('selected_route is null/undefined while journey_legs is populated');
  }

  return { valid: violations.length === 0, violations };
}

/**
 * Leg-chain causality: every transition must satisfy
 *   legs[i].departTimeMs >= legs[i-1].arriveTimeMs - TIMELINE_TOLERANCE_MS
 *
 * Legs without wall-clock anchors (typical of walk-only chains) are
 * skipped — they are duration-based and cannot violate causality on
 * their own.
 *
 * v5.13.1: each violation now includes a `suggestedAdvanceIndex` when the
 * violating leg carries an `allNextDeparturesMs` (or equivalent) array.
 * The index points to the first entry in that array that satisfies the
 * causality constraint — callers choose whether to auto-advance the
 * displayed departure or surface a warning. The validator itself never
 * mutates legs.
 *
 * v5.15.10 CC-FIX-10B-2 — INTRA-LEG invariants in addition to the
 * existing inter-leg causality check:
 *   - Every leg: `arriveTimeMs >= departTimeMs - TIMELINE_TOLERANCE_MS`
 *     (a leg cannot arrive before it departs; the same tolerance admits
 *     rounding on either anchor).
 *   - Transit legs: `arrivalAtStopMs <= departTimeMs +
 *     TIMELINE_TOLERANCE_MS` (user must reach the boarding stop at or
 *     before the vehicle departs). Walk legs are exempt — `arrivalAtStopMs`
 *     and `departTimeMs` coincide by construction (the walk starts at the
 *     moment the user reaches its start point).
 *
 * Intra-leg violations push entries with `kind: 'intra-leg-inversion'`.
 * Inter-leg causality violations carry `kind: 'inter-leg-causality'` (or
 * an undefined `kind` for pre-10B-2 back-compat).
 *
 * @param {Array<object>} legs
 * @returns {{ valid: boolean, violations: Array<object> }}
 */
export function validateLegTimeline(legs) {
  const violations = [];
  if (!Array.isArray(legs) || legs.length === 0) {
    return { valid: true, violations };
  }

  const TRANSIT_TYPES = new Set(['train', 'tram', 'bus', 'vline', 'ferry']);

  // Intra-leg inversion checks (every leg, independent of chain length).
  for (let i = 0; i < legs.length; i++) {
    const leg = legs[i];
    if (!leg) continue;
    const depart = leg.departTimeMs ?? leg.departureTimeMs ?? null;
    const arrive = leg.arriveTimeMs ?? leg.arrivalTimeMs ?? null;
    const atStop = leg.arrivalAtStopMs ?? leg.arriveAtStopTimeMs ?? null;

    if (Number.isFinite(depart) && Number.isFinite(arrive)) {
      if (arrive < depart - TIMELINE_TOLERANCE_MS) {
        violations.push({
          kind: 'intra-leg-inversion',
          legIndex: i,
          legType: leg.type,
          field: 'arriveTimeMs',
          expected: depart,
          actual: arrive,
          deficitMs: depart - arrive,
        });
      }
    }

    if (leg.type && TRANSIT_TYPES.has(leg.type)
        && Number.isFinite(depart) && Number.isFinite(atStop)) {
      if (atStop > depart + TIMELINE_TOLERANCE_MS) {
        violations.push({
          kind: 'intra-leg-inversion',
          legIndex: i,
          legType: leg.type,
          field: 'arrivalAtStopMs',
          expected: depart,
          actual: atStop,
          deficitMs: atStop - depart,
        });
      }
    }
  }

  // Inter-leg causality (adjacent legs).
  for (let i = 1; i < legs.length; i++) {
    const prev = legs[i - 1];
    const curr = legs[i];

    const prevArriveMs = prev?.arriveTimeMs ?? prev?.arrivalTimeMs ?? null;
    const currDepartMs = curr?.departTimeMs ?? curr?.departureTimeMs ?? null;

    if (prevArriveMs === null || currDepartMs === null) continue;

    if (currDepartMs < prevArriveMs - TIMELINE_TOLERANCE_MS) {
      // v5.13.1: suggest the first catchable entry from the leg's forward-
      // window list when available. Callers decide whether to advance the
      // displayed departure or annotate the leg.
      const forwardList = Array.isArray(curr?.allNextDeparturesMs)
        ? curr.allNextDeparturesMs
        : (Array.isArray(curr?.nextDepartureTimesMs) ? curr.nextDepartureTimesMs : null);
      let suggestedAdvanceIndex = null;
      if (forwardList) {
        const idx = forwardList.findIndex(ms => ms >= prevArriveMs - TIMELINE_TOLERANCE_MS);
        suggestedAdvanceIndex = idx >= 0 ? idx : null;
      }

      violations.push({
        kind: 'inter-leg-causality',
        legIndex: i,
        prevType: prev.type,
        currType: curr.type,
        expected: prevArriveMs,
        actual: currDepartMs,
        deficitMs: prevArriveMs - currDepartMs,
        suggestedAdvanceIndex
      });
    }
  }

  return { valid: violations.length === 0, violations };
}

export default { ensureJourneyInvariants, validateLegTimeline, TIMELINE_TOLERANCE_MS };

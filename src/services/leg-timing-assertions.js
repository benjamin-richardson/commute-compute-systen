// Copyright (c) 2026 Angus Bergman
// SPDX-License-Identifier: AGPL-3.0-or-later
// Dual-licensed under AGPL-3.0 and commercial terms — see LICENSE

/**
 * leg-timing-assertions — fast-fail invariants for journey legs (CC v5.17.0).
 *
 * `audit-leg-timing.mjs` enforces §28.12 A1-A5 contracts post-render. v5.17.0
 * adds these same assertions at the API request handler so impossible journeys
 * never surface to the renderer / device. Better to return a 400 with a
 * diagnostic than to render a journey whose train departs before the user
 * walks to the stop.
 *
 * Contract:
 * - A1 (inter-leg dependency): legs[i].departTimeMs >= legs[i-1].arriveTimeMs
 * - A2 (catchability ceiling): walk → transit gap in [0, 30 min]
 * - A3 (timing accuracy): |summary.totalMinutes - actualSpan| <= 60 s
 * - A4 (arrival coherence): summary.arriveAt within ±60 s of last-leg arrival
 * - A5 (wall-clock monotonicity): legs[i].arriveTimeMs >= legs[i].departTimeMs
 */

const TOLERANCE_S = 60;

/**
 * Run the A1 inter-leg dependency assertion across journey_legs.
 * Returns an array of violations. Empty array == PASS.
 */
export function assertA1(journeyLegs) {
  const violations = [];
  if (!Array.isArray(journeyLegs)) return violations;
  for (let i = 1; i < journeyLegs.length; i++) {
    const prev = journeyLegs[i - 1];
    const cur = journeyLegs[i];
    if (!prev || !cur) continue;
    const prevArr = prev.arriveTimeMs;
    const curDep = cur.departTimeMs;
    if (Number.isFinite(prevArr) && Number.isFinite(curDep) && curDep < prevArr) {
      const gapSec = (prevArr - curDep) / 1000;
      violations.push({
        code: 'A1_INVERSION',
        legIndex: i,
        legType: cur.type,
        prevArr,
        curDep,
        gapSec,
        message: `legs[${i}] (${cur.type}) starts ${gapSec.toFixed(2)}s BEFORE legs[${i - 1}] (${prev.type}) ends`,
      });
    }
  }
  return violations;
}

/**
 * Run A2 (walk → transit catchability) — buffer must be in [0, 30 min].
 */
export function assertA2(journeyLegs) {
  const violations = [];
  if (!Array.isArray(journeyLegs)) return violations;
  for (let i = 1; i < journeyLegs.length; i++) {
    const prev = journeyLegs[i - 1];
    const cur = journeyLegs[i];
    if (!prev || !cur) continue;
    if (prev.type !== 'walk') continue;
    const transitTypes = ['train', 'tram', 'bus', 'vline', 'ferry'];
    if (!transitTypes.includes(cur.type)) continue;
    const walkArr = prev.arriveTimeMs;
    const transDep = cur.departTimeMs;
    if (!Number.isFinite(walkArr) || !Number.isFinite(transDep)) continue;
    const bufferSec = (transDep - walkArr) / 1000;
    if (bufferSec < 0) {
      violations.push({
        code: 'A2_UNCATCHABLE',
        legIndex: i,
        legType: cur.type,
        walkArr,
        transDep,
        bufferSec,
        message: `legs[${i}] (${cur.type}) departs ${(-bufferSec).toFixed(2)}s before walk completes — UNCATCHABLE`,
      });
    } else if (bufferSec > 30 * 60) {
      violations.push({
        code: 'A2_LONG_WAIT',
        legIndex: i,
        legType: cur.type,
        walkArr,
        transDep,
        bufferSec,
        message: `legs[${i}] (${cur.type}) has ${(bufferSec / 60).toFixed(1)}min wait after walk — exceeds 30 min ceiling`,
      });
    }
  }
  return violations;
}

/**
 * Run A5 (per-leg monotonicity) — arriveTimeMs >= departTimeMs.
 */
export function assertA5(journeyLegs) {
  const violations = [];
  if (!Array.isArray(journeyLegs)) return violations;
  for (let i = 0; i < journeyLegs.length; i++) {
    const leg = journeyLegs[i];
    if (!leg) continue;
    const dep = leg.departTimeMs;
    const arr = leg.arriveTimeMs;
    if (Number.isFinite(dep) && Number.isFinite(arr) && arr < dep) {
      violations.push({
        code: 'A5_NEGATIVE_DURATION',
        legIndex: i,
        legType: leg.type,
        dep,
        arr,
        message: `legs[${i}] (${leg.type}) arriveTimeMs ${arr} < departTimeMs ${dep}`,
      });
    }
  }
  return violations;
}

/**
 * Composite: run A1 + A2 + A5 against journey_legs.
 * Returns { violations: [], firstBlockingCode: string|null }.
 *
 * A1 and A5 violations are BLOCKING (impossible chain).
 * A2_UNCATCHABLE is BLOCKING.
 * A2_LONG_WAIT is a warning, not blocking.
 */
export function assertJourneyFeasibility(journeyLegs) {
  const violations = [
    ...assertA1(journeyLegs),
    ...assertA2(journeyLegs),
    ...assertA5(journeyLegs),
  ];
  const blocking = violations.find(v =>
    v.code === 'A1_INVERSION' || v.code === 'A2_UNCATCHABLE' || v.code === 'A5_NEGATIVE_DURATION'
  );
  return {
    violations,
    firstBlockingCode: blocking ? blocking.code : null,
    firstBlockingMessage: blocking ? blocking.message : null,
  };
}

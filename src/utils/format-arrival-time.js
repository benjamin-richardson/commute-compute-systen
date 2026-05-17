/**
 * formatArrivalTime — shared arrival-time formatter (JSON ↔ PNG parity)
 *
 * v5.14.0 Change BB: collapses the two historical rounding sites
 * (api/commutecompute.js inline `Math.floor` + renderer-side logic)
 * into a single pure function with one rounding point. This prevents
 * the 5:19 JSON / 5:20 PNG drift that surfaced on v5.13.6.
 *
 * Contract:
 *   - Accepts minutes-from-midnight (may exceed 1440 for journeys that
 *     cross midnight; caller is responsible for representing the date
 *     context elsewhere).
 *   - Rounds to the nearest whole minute exactly once.
 *   - Returns a 12-hour formatted string, lower-case am/pm, no space.
 *
 * Copyright (c) 2026 Angus Bergman
 * SPDX-License-Identifier: AGPL-3.0-or-later
 * Dual-licensed under AGPL-3.0 and commercial terms — see LICENSE
 */

/**
 * @param {number} arrivalMins Minutes from midnight (may exceed 1440).
 * @returns {string} e.g. "5:19am", "12:00pm", "11:59pm".
 */
export function formatArrivalTime(arrivalMins) {
  const m = Math.round(Number(arrivalMins) || 0);
  const h24 = ((Math.floor(m / 60) % 24) + 24) % 24;
  const min = ((m % 60) + 60) % 60;
  const h12 = h24 % 12 || 12;
  const ampm = h24 >= 12 ? 'pm' : 'am';
  return `${h12}:${String(min).padStart(2, '0')}${ampm}`;
}

export default { formatArrivalTime };

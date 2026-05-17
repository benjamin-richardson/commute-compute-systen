// Copyright (c) 2026 Angus Bergman
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Timing constants loader (v5.15.2 CC1)
 *
 * Reads scripts/cc-constants.json::timingConstants and exports each named
 * constant. This is the single source of truth for every ms / second /
 * minute value used in runtime pipeline logic — catchability buffers,
 * cache TTLs, forward-window caps, and the route-selection-lock window.
 *
 * The v5.15.1 21-min total_minutes jitter (samples 9→10, 30 s apart, same
 * selected_route, lock held) had its root cause in a 75 000 ms GTFS-RT
 * cache TTL hardcoded at src/services/opendata-client.js:274 that did
 * not align with the 300 000 ms lock window. Centralising the constants
 * here makes the timing contract a single, reviewable block of JSON.
 *
 * No-hardcoded-timing invariant (DEVELOPMENT-RULES.md §34): runtime code
 * in src/ and api/ MUST import from this module rather than declaring
 * ms/second/minute literals inline. Enforced by monitor/no-hardcoded-identity.mjs
 * (Part DD extension).
 */

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

const __dirname = dirname(fileURLToPath(import.meta.url));
const CONSTANTS_PATH = resolve(__dirname, '../../scripts/cc-constants.json');

function loadTimingConstants() {
  const parsed = JSON.parse(readFileSync(CONSTANTS_PATH, 'utf8'));
  const block = parsed.timingConstants;
  if (!block || typeof block !== 'object') {
    throw new Error(
      'timing-constants.js: scripts/cc-constants.json is missing the timingConstants block — the no-hardcoded-timing invariant cannot be upheld without it',
    );
  }
  const pick = (key) => {
    const entry = block[key];
    if (!entry || typeof entry.value !== 'number' || !Number.isFinite(entry.value)) {
      throw new Error(
        `timing-constants.js: timingConstants.${key}.value is missing or non-finite in scripts/cc-constants.json`,
      );
    }
    return entry.value;
  };
  return {
    GTFS_RT_CACHE_TTL_MS: pick('GTFS_RT_CACHE_TTL_MS'),
    LEG_CATCHABILITY_BUFFER_MS: pick('LEG_CATCHABILITY_BUFFER_MS'),
    TIMETABLE_ESTIMATE_BUFFER_MS: pick('TIMETABLE_ESTIMATE_BUFFER_MS'),
    FORWARD_WINDOW_MAX_MINUTES: pick('FORWARD_WINDOW_MAX_MINUTES'),
    ROUTE_SELECTION_LOCK_WINDOW_MS: pick('ROUTE_SELECTION_LOCK_WINDOW_MS'),
    FIRST_TRANSIT_BUFFER_MS: pick('FIRST_TRANSIT_BUFFER_MS'),
  };
}

const constants = loadTimingConstants();

export const GTFS_RT_CACHE_TTL_MS = constants.GTFS_RT_CACHE_TTL_MS;
export const LEG_CATCHABILITY_BUFFER_MS = constants.LEG_CATCHABILITY_BUFFER_MS;
export const TIMETABLE_ESTIMATE_BUFFER_MS = constants.TIMETABLE_ESTIMATE_BUFFER_MS;
export const FORWARD_WINDOW_MAX_MINUTES = constants.FORWARD_WINDOW_MAX_MINUTES;
export const ROUTE_SELECTION_LOCK_WINDOW_MS = constants.ROUTE_SELECTION_LOCK_WINDOW_MS;
export const FIRST_TRANSIT_BUFFER_MS = constants.FIRST_TRANSIT_BUFFER_MS;

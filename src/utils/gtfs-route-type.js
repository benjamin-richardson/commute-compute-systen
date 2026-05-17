/**
 * GTFS route_type → CCDash leg-type helper — v5.15.2 BB
 *
 * Canonical GTFS Static/Realtime route_type mapping, loaded from
 * scripts/cc-constants.json::gtfsRouteTypeMapping (the single source of
 * truth — there is no parallel mapping anywhere in src/ or api/).
 *
 * Per GTFS spec:
 *   0  = tram / light rail
 *   1  = metro / subway / underground
 *   2  = rail / regional train / heavy rail
 *   3  = bus
 *   4  = ferry
 *   5  = cable car (collapsed to 'bus' for CCDash rendering)
 *   6  = aerial / gondola (collapsed to 'bus')
 *   7  = funicular (collapsed to 'bus')
 *   11 = trolleybus (collapsed to 'bus')
 *   12 = monorail (collapsed to 'train')
 *
 * Melbourne metro heavy rail is route_type=2.
 *
 * History: v5.15.1's deploy-verify caught a BUS-icon regression on train
 * legs. Root cause was an inline `{ 0: 'train', 1: 'tram', 2: 'bus', 3:
 * 'vline' }` literal at src/services/journey-planner.js:387 and :782 —
 * GTFS-noncompliant by every key (tram misread as train, metro as tram,
 * rail as bus). This helper replaces both.
 *
 * Copyright (c) 2026 Angus Bergman
 * SPDX-License-Identifier: AGPL-3.0-or-later
 * Dual-licensed under AGPL-3.0 and commercial terms — see LICENSE
 */

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

const __dirname = dirname(fileURLToPath(import.meta.url));
const CONSTANTS_PATH = resolve(__dirname, '../../scripts/cc-constants.json');

/**
 * Load the mapping block fresh on each call. A module-level cache is NOT
 * used because the Part BB3 contract test mutates the file under test and
 * relies on re-read to confirm the helper has no second hardcoded source.
 * The cost (a single ~4 kB JSON read per call) is negligible relative to
 * GTFS-RT feed latency.
 */
function loadMapping() {
  const raw = readFileSync(CONSTANTS_PATH, 'utf8');
  const parsed = JSON.parse(raw);
  const block = parsed?.gtfsRouteTypeMapping;
  if (!block || typeof block !== 'object') {
    throw new Error(
      'gtfsRouteTypeMapping missing from scripts/cc-constants.json — ' +
      'the canonical GTFS route_type mapping must be present for leg classification.'
    );
  }
  return block;
}

/**
 * gtfsRouteTypeToLegType(routeType) → 'tram' | 'train' | 'bus' | 'ferry' | null
 *
 * Returns the canonical CCDash leg-type for a GTFS route_type. Accepts
 * numeric or string input. Unknown / null / undefined route_type returns
 * null — the explicit "no classification" signal. Callers MUST handle
 * null by preserving their own engine-stamped `leg.type` rather than
 * silently substituting a default mode. The default-to-'bus' behaviour
 * in pre-v5.15.10 builds was the root of the BUS-icon-on-a-TRAIN-leg
 * regression surfaced in v5.15.9 deploy-verify — a single unknown GTFS
 * route_type anywhere in the selection cascade would poison the leg
 * classification with 'bus' and bypass the renderer's mode-icon
 * dispatch (ccdash-renderer.js drawModeIcon switches on leg.type).
 */
export function gtfsRouteTypeToLegType(routeType) {
  if (routeType == null) return null;
  const key = String(routeType);
  const mapping = loadMapping();
  const value = mapping[key];
  if (typeof value === 'string' && value.length > 0) {
    return value;
  }
  return null;
}

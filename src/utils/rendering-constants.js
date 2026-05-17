// Copyright (c) 2026 Angus Bergman
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Rendering constants loader (v5.15.8 CC-FIX-8F)
 *
 * Reads scripts/cc-constants.json::renderingConstants and exports each
 * named constant that governs the e-ink leg-card layout and the multi-
 * service title construction in api/commutecompute.js.
 *
 * The canonical rendering contract lives in the JSON block — the
 * founder's device photos across the v5.15.6–v5.15.7 Phase 4.3 captures
 * showed the leg-card surface drifting between the planner output and
 * the renderer. Centralising the semantic keys here removes the drift
 * risk between producer (api/commutecompute.js) and consumer
 * (src/services/ccdash-renderer.js).
 */

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

const __dirname = dirname(fileURLToPath(import.meta.url));
const CONSTANTS_PATH = resolve(__dirname, '../../scripts/cc-constants.json');

function loadRenderingConstants() {
  const parsed = JSON.parse(readFileSync(CONSTANTS_PATH, 'utf8'));
  const block = parsed.renderingConstants;
  if (!block || typeof block !== 'object') {
    throw new Error(
      'rendering-constants.js: scripts/cc-constants.json is missing the renderingConstants block',
    );
  }
  const pickNumber = (key) => {
    const entry = block[key];
    if (!entry || typeof entry.value !== 'number' || !Number.isFinite(entry.value)) {
      throw new Error(
        `rendering-constants.js: renderingConstants.${key}.value is missing or non-finite in scripts/cc-constants.json`,
      );
    }
    return entry.value;
  };
  return {
    MULTI_SERVICE_TITLE_ROUTE_CAP: pickNumber('multiServiceTitleRouteCap'),
  };
}

const constants = loadRenderingConstants();

export const MULTI_SERVICE_TITLE_ROUTE_CAP = constants.MULTI_SERVICE_TITLE_ROUTE_CAP;

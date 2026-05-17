/**
 * Public preferences endpoint - Serverless Version
 *
 * Returns a SAFE read-only subset of user preferences for deploy-verify
 * orchestrators (cc-deploy-verify SKILL Step 0a-init). Surfaces the user's
 * configured journey identity (addresses + stop IDs + selected route +
 * arrival time + state) so the orchestrator can auto-set up cross-reference
 * tabs (Source C tramTRACKER tracker ID, Source D PTV form-fill, Source E
 * Google Maps URL) without manual hardcoded examples in the SKILL prompt.
 *
 * v5.17.24 R4 — replaces the localStorage-read-only path that required
 * Chrome MCP + admin.html to extract config. Closes the v5.17.23 cycle 2
 * finding "no public preferences endpoint exists; orchestrator must read
 * localStorage from admin tab".
 *
 * Safe-by-construction: explicitly allowlists fields. NEVER includes:
 *   - API keys / device tokens / auth credentials
 *   - User-identifying info beyond addresses (which the user voluntarily
 *     configured for the journey-planning service)
 *   - Internal KV state, write tokens, etc.
 *
 * Generic by construction: works for any user, any state, any GTFS feed.
 *
 * Copyright (c) 2026 Angus Bergman
 * SPDX-License-Identifier: AGPL-3.0-or-later
 * Dual-licensed under AGPL-3.0 and commercial terms — see LICENSE
 *
 * See DEVELOPMENT-RULES s47.
 */

import { getPreferences } from '../src/data/kv-preferences.js';

function setCorsHeaders(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
}

export default async function handler(req, res) {
  setCorsHeaders(res);
  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }
  if (req.method !== 'GET') {
    return res.status(405).json({ error: 'method-not-allowed', allowed: ['GET'] });
  }

  try {
    const prefs = await getPreferences();
    if (!prefs || typeof prefs !== 'object') {
      return res.status(404).json({ error: 'no-preferences-configured' });
    }

    // Allowlist safe fields. Mirror the schema the cc-deploy-verify SKILL
    // Step 0a-init expects (per DEVELOPMENT-RULES s48). DO NOT add fields
    // here without confirming they don't expose secrets or API keys.
    const safe = {
      addresses: {
        home: prefs.addresses?.home || null,
        work: prefs.addresses?.work || null,
        cafe: prefs.addresses?.cafe || null,
      },
      stops: {
        tramStopId: prefs.tramStopId || null,
        trainStopId: prefs.trainStopId || null,
        busStopId: prefs.busStopId || null,
      },
      journey: {
        selectedRouteId: prefs.selectedRouteId || null,
        arrivalTime: prefs.journey?.arrivalTime || null,
        coffeeEnabled: prefs.journey?.coffeeEnabled ?? null,
      },
      state: prefs.state || null,
      _prefsEpoch: prefs._prefsEpoch || null,
      _schemaVersion: 'v5.17.24',
    };

    return res.status(200).json(safe);
  } catch (err) {
    return res.status(500).json({
      error: 'preferences-fetch-failed',
      detail: err && err.message ? String(err.message) : 'unknown-error',
    });
  }
}

/**
 * /api/version - Version Information Endpoint
 *
 * Returns system version, component versions, and build info.
 * Used by the global system footer on all admin panel tabs.
 *
 * Per DEVELOPMENT-RULES.md Section 7.4: Renderer version must match spec compliance.
 *
 * Copyright (c) 2026 Angus Bergman
 * SPDX-License-Identifier: AGPL-3.0-or-later
 * Dual-licensed under AGPL-3.0 and commercial terms — see LICENSE
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const versionData = require('../VERSION.json');

const SYSTEM_VERSION = versionData.system?.version || '0.0.0';
const comp = versionData.components || {};
const fw = versionData.firmware || comp.firmware || {};
const specs = versionData.specs || {};

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
  res.setHeader('Cache-Control', 'public, max-age=300'); // Cache 5 min

  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }

  // Build date from deployment — use Melbourne timezone (Vercel runs in UTC)
  const buildDate = process.env.VERCEL_GIT_COMMIT_SHA
    ? new Date().toLocaleDateString('en-CA', { timeZone: 'Australia/Melbourne' })
    : '2026-01-31';

  // V5.6.9: All version data read from VERSION.json — no hardcoded version strings.
  // Previous hardcoded component versions caused audit false positives when the
  // static analyser matched a component version instead of the system version.
  res.json({
    version: `v${SYSTEM_VERSION}`,
    date: buildDate,
    system: {
      version: SYSTEM_VERSION,
      name: versionData.system?.name || 'Commute Compute System',
      // v5.17.3 AK: surface VERSION.json::system.codename so the deploy-verify
      // swarm can confirm the cycle's identity at the wire. v5.17.2 omitted
      // this field, producing a wire/contract regression Agent B flagged.
      codename: versionData.system?.codename || null,
      copyright: '© 2026 Angus Bergman',
      license: 'AGPL-3.0'
    },
    // Founder Principle P3 (v5.14.3): glanceable engine canon.
    // Canonical list matches scripts/cc-constants.json::engineGlanceabilityCanon.canonicalList.
    // Any drift here against the constants file is a blocking audit failure (G15).
    engines: [
      'CommuteCompute',
      'DepartureConfidence',
      'LifestyleContext',
      'SleepOptimiser',
      'AltTransit'
    ],
    components: {
      commutecompute: {
        version: `v${comp.commutecompute?.version || '0.0'}`,
        name: comp.commutecompute?.name || 'CommuteCompute Engine',
        description: comp.commutecompute?.description || '',
        locked: comp.commutecompute?.locked ?? false
      },
      renderer: {
        version: `v${comp.renderer?.version || '0.0'}`,
        name: comp.renderer?.name || 'CCDash Renderer',
        spec: comp.renderer?.spec || '',
        description: comp.renderer?.description || '',
        locked: comp.renderer?.locked ?? false
      },
      setupWizard: { version: `v${comp.setupWizard?.version || '0.0'}`, locked: comp.setupWizard?.locked ?? false },
      livedash: { version: `v${comp.livedash?.version || '0.0'}`, locked: comp.livedash?.locked ?? false },
      admin: { version: `v${comp.adminPanel?.version || '0.0'}`, locked: comp.adminPanel?.locked ?? false },
      firmware: {
        version: fw.version ? `CC-FW-${fw.version}` : 'CC-FW-0.0.0',
        locked: fw.locked ?? false,
        description: fw.description || ''
      }
    },
    specs: {
      dashboard: specs.dashboard || {}
    },
    environment: process.env.VERCEL ? 'vercel-production' : 'development',
    commit: process.env.VERCEL_GIT_COMMIT_SHA?.substring(0, 7) || 'local',
    // AL (v5.13.4): expanded deployment identity for post-deploy verification.
    // The top-level `commit` field is preserved for backwards compatibility;
    // new consumers should prefer `deployment.*` which carries the full SHA,
    // the branch, and the deploy timestamp so the deploy-verify swarm can
    // cross-reference a given response against the exact deployment that
    // produced it.
    deployment: {
      commit: process.env.VERCEL_GIT_COMMIT_SHA?.substring(0, 7) || 'local',
      commitFull: process.env.VERCEL_GIT_COMMIT_SHA || 'local',
      branch: process.env.VERCEL_GIT_COMMIT_REF || 'unknown',
      deployedAt: process.env.VERCEL_DEPLOYMENT_CREATED_AT || new Date().toISOString()
    },
    repoUrls: {
      gitlab: 'https://gitlab.com/angusbergman/commute-compute-system/-/raw/main/VERSION.json'
    }
  });
}

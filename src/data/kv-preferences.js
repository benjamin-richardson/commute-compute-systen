// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Angus Bergman
// Part of the Commute Compute System™ — https://gitlab.com/angusbergman/commute-compute-system

import Redis from 'ioredis';

/**
 * KV-Based Preferences Storage
 *
 * Zero-Config compliant storage using Redis (via Vercel Marketplace).
 * Per DEVELOPMENT-RULES Section 3.1: Users must NEVER configure server-side env vars.
 * Per Section 11.8: Direct endpoints must load API key from persistent storage.
 *
 * Supports multiple Redis connection methods:
 *   1. Vercel KV env vars (KV_REST_API_URL / KV_REST_API_TOKEN) — legacy
 *   2. Upstash Marketplace env vars (UPSTASH_REDIS_REST_URL / UPSTASH_REDIS_REST_TOKEN)
 *   3. Native Redis via ioredis (REDIS_URL)
 *   4. In-memory fallback for local development
 *
 * Redis provides persistent key-value storage across serverless invocations.
 * Falls back to in-memory storage for local development.
 *
 * Copyright (c) 2026 Angus Bergman
 * SPDX-License-Identifier: AGPL-3.0-or-later
 * Dual-licensed under AGPL-3.0 and commercial terms — see LICENSE
 */

// Keys for stored preferences
const KEYS = {
  API_KEY: 'cc:api:transit_key',
  GOOGLE_KEY: 'cc:api:google_key',
  PREFERENCES: 'cc:preferences',
  STATE: 'cc:state',
  DEVICE_STATUS: 'cc:device:status',  // V13.6: Device battery and status
  SETUP_COMPLETE: 'cc:setup_complete',  // Setup wizard completion flag
  STATION_OVERRIDES: 'cc:station_overrides',  // User station preference overrides
  PREFERRED_TRAM_ROUTE: 'cc:preferred_tram_route',  // Pinned tram route number for consistency
  PREFERRED_TRAM_STOP: 'cc:preferred_tram_stop',    // Stop ID paired with preferred route (for stale-route detection)
  PREFERRED_TRAM_ROUTES: 'cc:preferred_tram_routes', // Ordered list of preferred tram route numbers (e.g. ['12', '109'])
  // v5.12.0: Two-in-a-row coord-tier persistence candidate. Coord-tier
  // selections (T6 coord-proximity) cannot write directly to
  // preferred_tram_route because the Z2 gate demands stop-level confidence.
  // This candidate slot lets two consecutive coord-tier cycles promote the
  // candidate to preferred_tram_route when they agree within 10 minutes,
  // eliminating the flip-flop behaviour observed when GTFS-RT returns
  // sparse T1–T5 data and the cascade falls to the 300 m fuzzy fallback.
  TRAM_ROUTE_CANDIDATE: 'cc:tram_route_candidate',
  // v5.9.0 (T6 / B8): train-line stability lock — mirrors the tram lock
  // structure. preferredTrainLine is paired with preferredTrainStation so
  // a lock from one station does not carry over to another.
  PREFERRED_TRAIN_LINE: 'cc:preferred_train_line',
  PREFERRED_TRAIN_STATION: 'cc:preferred_train_station',
  // v5.9.1 (U4): one-off migration flag. When a v5.9.1+ request reads this
  // key and finds it unset, it wipes every preferred-route/line/stop KV
  // entry (to clear stale values that survived v5.9.0's live-gated
  // invalidation) and then sets this key to true. Subsequent requests skip
  // the wipe. See plan file for the full rationale.
  V591_MIGRATION_DONE: 'cc:v591_migration_done',
  // v5.9.4 (Z3): one-off migration flag. v5.9.3's naive write-once guard
  // allowed non-stop-level cascade wins to persist to an empty KV on cold
  // start, poisoning the stored tram route preference with a coord-tier
  // or route-level heuristic result. The v5.9.4 corrective adds a stop-
  // level gate to the write guard, but any value already stored by v5.9.3
  // is suspect and must be cleared once. When a v5.9.4+ request finds this
  // key unset, it wipes cc:preferred_tram_route + cc:preferred_tram_stop
  // and sets this key to true. Train preferences are left alone because
  // the train cascade was not affected.
  V594_MIGRATION_DONE: 'cc:v594_migration_done',
  // v5.9.6 (BB4): one-off migration flag. The v5.9.0-through-v5.9.5 train
  // cascade wrote `cc:preferred_train_line` / `cc:preferred_train_station`
  // without a stop-level confidence gate — a dominant-line count from the
  // live feed (which could include broad-fallback or route-level entries)
  // was sufficient to persist the value. Any previously-stored train
  // preference is therefore suspect. On first v5.9.6+ request, clear the
  // two train preference keys and set this flag. The v5.9.6 BB3 gate
  // prevents recurrence. Symmetric with v5.9.4 Z3 but for train keys.
  V596_MIGRATION_DONE: 'cc:v596_migration_done',
  // v5.9.8 (DD4): one-off migration flag for the home coordinate drift
  // repair. Pre-v5.9.8 code paths persisted `locations.home.lat` and
  // `locations.home.lon` without validating them against a fresh geocode
  // of `locations.home.address`. Any drift between the stored coord and
  // the address the geocoder actually resolves (from Setup Wizard write
  // vs. later admin panel edit, geocoder vendor drift, manual pin drag,
  // or geocoder-tier fallback between configuration and read) poisons
  // every downstream consumer: the nearest-stop finder picks the wrong
  // boarding station, the tram cascade's coord-identity tier compares
  // feed stops against the wrong target, and walk-leg distances are
  // computed from the wrong origin. On first v5.9.8+ request, re-geocode
  // `locations.home.address` (if present) and overwrite the stored
  // lat/lon with the fresh values, then set this flag so the wipe runs
  // exactly once. The v5.9.8 DD1 per-request drift check is a defensive
  // safety net that catches any future drift after the migration.
  V598_HOME_COORD_MIGRATION_DONE: 'cc:v598_home_coord_migration_done',
  // v5.14.0 (AY): monotonic preferences epoch. Every successful save path
  // (/api/sync-config, /api/admin/setup-complete, any future per-field
  // endpoint) calls bumpPrefsEpoch(), and the commute handler's prefsHash
  // includes the epoch — so a warm-instance engine is forced to rebuild
  // on the next request after ANY preference edit, including progressive
  // wizard saves that don't touch the canonical prefsHash inputs (walk
  // pace, coffee toggle, headway override, arrival time, cafe address).
  // See DEVELOPMENT-RULES §28.7 and §28.8 for the invariant.
  PREFS_EPOCH: 'cc:prefs_epoch',
  // v5.15.7 CC-FIX-2b: runtime stop → routes observation accumulator.
  // Per-stop payload is keyed by `observedStopRoutes:${mode}:${stopId}`,
  // where `mode` is the transit mode class ('tram' at present; the
  // corridor-enforcement design can be extended to bus/train later by
  // rotating the key prefix). Value shape:
  //   { ids: string[], lastObservedAtMs: number, observationCount: number }
  // `ids` is the sorted-ascending, deduplicated set of route short-names
  // observed at the stop via stop-level (T1–T4) GTFS-RT entries — coord-
  // proximity (T6) observations are intentionally excluded upstream to
  // avoid poisoning the corridor with routes that happen to pass within
  // 300 m but don't actually serve the stop. The accumulator is refreshed
  // per commute-compute request but writes are gated to only fire when
  // the incoming set differs from the stored value (so steady-state cost
  // is zero KV writes per request). It exists as a safety belt for the
  // v5.15.7 CC-FIX-2a static-GTFS-derived VIC_TRAM_STOP_ROUTES: when the
  // static map is empty (no extended GTFS archive committed) or missing
  // a specific stop (new stop, rare terminus), the runtime accumulator
  // converges over 1–2 cycles after the first stop-level observation.
  OBSERVED_STOP_ROUTES_PREFIX: 'observedStopRoutes:',
  // v5.14.6 (Part D), window extended v5.14.7 (G1), fingerprint added
  // v5.15.0 (K2): sticky decision lock on the AQ post-enrichment-
  // escape evaluation. Consecutive requests within the lock window
  // (ROUTE_SELECTION_LOCK_WINDOW_MS = 300 s = 5 min) honour the stored
  // decision so a ~1% shift in enrichedSelectedTotal across a cache
  // boundary cannot flip the displayed route/leg count. The journey-
  // shape fingerprint (legCount + modeSequence + origin/dest IDs +
  // acceptable sets hash) is carried in the payload so a structural
  // flip mid-window (e.g. 5-leg → 3-leg) is detected and held.
  // Payload shape: {
  //   decidedAtMs, reason, promotedRouteId, demotedRouteId,
  //   attemptedRatio, journeyShapeFingerprint,
  //   lockedLegDepartures                              // v5.15.2 CC3
  // }.
  // lockedLegDepartures (v5.15.2 CC3): an Array<{ legIndex: number,
  // tripId: string|null, selectedCatchableDepartureMs: number }>. Written
  // alongside `promotedRouteId` when the lock is fresh; read on subsequent
  // Pass-2 cascades so a leg's selected departure stays pinned to the same
  // GTFS-RT trip across cache-refresh boundaries inside one locked window.
  // Additive — legacy consumers ignore the field; only v5.15.2+ readers
  // consult it.
  // Backing TTL is 2× window (600 s) so a crashed write cannot leave a
  // stale lock pinned indefinitely.
  ROUTE_SELECTION_LOCK: 'cc:route_selection_lock',
  // v5.15.0 (J1 + J3): plural, context-fingerprinted route + alighting
  // stop preferences. The KV key is derived dynamically from a context
  // fingerprint (direction + modeClass) so AM and PM, and tram vs train
  // vs bus, do not cross-contaminate. No hardcoded route number or stop
  // id appears in the key — identity flows from the fingerprint only.
  // Actual keys have the shape `cc:pref:routes:${fingerprint}`.
  // Payload shape: { ids, stopIds, updatedAtMs, contextFingerprint }.
  PREF_ROUTES_PREFIX: 'cc:pref:routes:',
  // v5.17.35 Z1 — departure window persistence per leg. Founder directive
  // (verbatim): "where unavailable, the previous live departures should be
  // used and adjusted by the minute down until the next matching gtfs data
  // comes through to verify so we dont have dropped information". Stored
  // keyed by stopId + line-direction so per-leg state survives GTFS-RT
  // feed-batch boundaries. Composite key shape:
  //   `cc:leg-deps:${stopId}:${lineName-or-routeNumber}:${direction}`
  // Payload shape: { departures: [{ ms, capturedAtMs, source, routeId,
  // tripId, confirmCount }], lastRefreshMs, legMeta }.
  // TTL 1800 s (30 min) — caps cross-day pollution.
  // See DEVELOPMENT-RULES s44.X-Z1.
  PERSISTED_LEG_DEPARTURES_PREFIX: 'cc:leg-deps',
  // v5.17.47 H1 — Walk-chain arrivalAtStopMs hysteresis.
  // Persists per-transit-leg arrivalAtStopMs so subsequent requests can
  // detect when mergeConsecutiveWalkLegs produces a different topology
  // that propagates a > 10 min arrivalAtStopMs shift via
  // reanchorArrivalAtStopMs. Key shape:
  //   `cc:leg-arr:${stopId}:${lineName-or-routeNumber}:${direction}`
  // Payload: { arrivalAtStopMs, lastRefreshMs, legShapeFingerprint }
  // TTL 600 s (10 min) — short enough that stale walk projections don't
  // persist beyond their useful window; long enough to absorb the 30-s
  // sample cadence of deploy-verify rolling captures.
  // See DEVELOPMENT-RULES s44.X-H1.
  PERSISTED_LEG_ARRIVAL_PREFIX: 'cc:leg-arr'
};

// In-memory fallback for local development (no KV configured)
const memoryStore = new Map();

// Cached clients
let vercelKvClient = null;
let upstashClient = null;

/**
 * Get Vercel KV client (uses REST API directly)
 */
async function getVercelKv() {
  if (vercelKvClient) return vercelKvClient;

  // Check standard KV vars, then Vercel Marketplace prefixed vars (store name: CCKV)
  const restUrl = process.env.KV_REST_API_URL || process.env.CCKV_REST_API_URL;
  const restToken = process.env.KV_REST_API_TOKEN || process.env.CCKV_REST_API_TOKEN;
  if (!restUrl || !restToken) {
    return null;
  }

  vercelKvClient = createRestClient(restUrl, restToken);
  return vercelKvClient;
}

/**
 * Simple REST client for Redis (no external dependencies)
 * Works with both Vercel KV (legacy) and Upstash Marketplace env vars
 */
function createRestClient(baseUrl, token) {
  return {
    async get(key) {
      const response = await fetch(`${baseUrl}/get/${encodeURIComponent(key)}`, {
        headers: { Authorization: `Bearer ${token}` }
      });
      const data = await response.json();
      // Unwrap JSON.stringify encoding from set() — matches ioredis client pattern
      if (data.result !== null && data.result !== undefined) {
        try { return JSON.parse(data.result); } catch { return data.result; }
      }
      return data.result;
    },
    async set(key, value, options) {
      let url = `${baseUrl}/set/${encodeURIComponent(key)}/${encodeURIComponent(JSON.stringify(value))}`;
      if (options?.ex) url += `/EX/${options.ex}`;
      const response = await fetch(url, {
        headers: { Authorization: `Bearer ${token}` }
      });
      const data = await response.json();
      return data.result === 'OK';
    },
    async del(key) {
      const response = await fetch(`${baseUrl}/del/${encodeURIComponent(key)}`, {
        headers: { Authorization: `Bearer ${token}` }
      });
      const data = await response.json();
      return data.result;
    },
    async keys(pattern) {
      const response = await fetch(`${baseUrl}/keys/${encodeURIComponent(pattern)}`, {
        headers: { Authorization: `Bearer ${token}` }
      });
      const data = await response.json();
      return data.result || [];
    }
  };
}

/**
 * Get Redis client (uses REST API directly - no hanging imports)
 */
async function getUpstashClient() {
  if (upstashClient) return upstashClient;

  // Try Upstash REST env vars, then Vercel Marketplace prefixed vars (store name: CCKV)
  const upstashUrl = process.env.UPSTASH_REDIS_REST_URL || process.env.CCKV_REST_API_URL;
  const upstashToken = process.env.UPSTASH_REDIS_REST_TOKEN || process.env.CCKV_REST_API_TOKEN;
  if (upstashUrl && upstashToken) {
    upstashClient = createRestClient(upstashUrl, upstashToken);
    return upstashClient;
  }

  // Try REDIS_URL as REST client (Upstash URLs only — REST API is Upstash-specific)
  if (process.env.REDIS_URL && process.env.REDIS_URL.includes('upstash.io')) {
    try {
      const redisUrl = process.env.REDIS_URL;
      const url = new URL(redisUrl);
      const token = url.password;
      const hostname = url.hostname;

      if (token && hostname) {
        const restUrl = `https://${hostname}`;
        upstashClient = createRestClient(restUrl, token);
        return upstashClient;
      }
    } catch (e) {
      console.error('[KV]', { operation: 'parseRedisUrl', error: e.message, timestamp: new Date().toISOString() });
    }
  }

  // Try Redis Cloud (or other native Redis) via ioredis
  if (process.env.REDIS_URL) {
    try {
      // Wire protocol client for REDIS_URL (works with any Redis provider)
      const client = new Redis(process.env.REDIS_URL, {
        maxRetriesPerRequest: 1,
        connectTimeout: 5000,
        commandTimeout: 5000,
        lazyConnect: true
      });

      // Create wrapper with get/set/del/keys interface
      upstashClient = {
        async get(key) {
          await client.connect().catch(() => {});
          const value = await client.get(key);
          return value ? JSON.parse(value) : null;
        },
        async set(key, value, options) {
          await client.connect().catch(() => {});
          if (options?.ex) {
            await client.set(key, JSON.stringify(value), 'EX', options.ex);
          } else {
            await client.set(key, JSON.stringify(value));
          }
          return true;
        },
        async del(key) {
          await client.connect().catch(() => {});
          return await client.del(key);
        },
        async keys(pattern) {
          await client.connect().catch(() => {});
          return await client.keys(pattern);
        }
      };

      return upstashClient;
    } catch (e) {
      console.error('[KV]', { operation: 'ioredisClientInit', error: e.message, timestamp: new Date().toISOString() });
    }
  }

  return null;
}

/**
 * Check if Redis storage is available
 * Supports: Vercel KV (legacy), Upstash Marketplace, Redis Cloud (native)
 */
function isKvAvailable() {
  // Check Vercel KV standard vars or Marketplace prefixed vars (store name: CCKV)
  const hasVercelKv = !!((process.env.KV_REST_API_URL || process.env.CCKV_REST_API_URL) && (process.env.KV_REST_API_TOKEN || process.env.CCKV_REST_API_TOKEN));
  // Check Upstash direct vars
  const hasUpstash = !!(process.env.UPSTASH_REDIS_REST_URL && process.env.UPSTASH_REDIS_REST_TOKEN);
  // Check REDIS_URL (works with both Upstash and Redis Cloud)
  const hasRedisUrl = !!process.env.REDIS_URL;

  return hasVercelKv || hasUpstash || hasRedisUrl;
}

/**
 * Get all KV-related env vars for debugging
 */
export function getKvEnvStatus() {
  return {
    // Vercel KV standard
    KV_REST_API_URL: process.env.KV_REST_API_URL ? 'set' : 'missing',
    KV_REST_API_TOKEN: process.env.KV_REST_API_TOKEN ? 'set' : 'missing',
    KV_URL: process.env.KV_URL ? 'set' : 'missing',
    // Vercel Marketplace prefixed (store name: CCKV)
    CCKV_REST_API_URL: process.env.CCKV_REST_API_URL ? 'set' : 'missing',
    CCKV_REST_API_TOKEN: process.env.CCKV_REST_API_TOKEN ? 'set' : 'missing',
    CCKV_URL: process.env.CCKV_URL ? 'set' : 'missing',
    // Upstash direct
    UPSTASH_REDIS_REST_URL: process.env.UPSTASH_REDIS_REST_URL ? 'set' : 'missing',
    UPSTASH_REDIS_REST_TOKEN: process.env.UPSTASH_REDIS_REST_TOKEN ? 'set' : 'missing',
    // Native Redis
    REDIS_URL: process.env.REDIS_URL ? 'set' : 'missing'
  };
}

/**
 * Get the active Redis client (Upstash Marketplace, legacy Vercel KV, or native Redis)
 * Returns null quickly if no Redis env vars are configured.
 * Returned client supports: get(key), set(key, value, options?), del(key), keys(pattern)
 */
export async function getClient() {
  // Fast path: if no KV env vars are set, use memory fallback immediately
  if (!isKvAvailable()) {
    return null;
  }

  // Wrap client initialization with timeout to prevent hanging
  try {
    const clientPromise = (async () => {
      // Prefer Vercel KV if env vars are set
      const vercelClient = await getVercelKv();
      if (vercelClient) return vercelClient;

      // Fall back to Upstash client
      return await getUpstashClient();
    })();

    // 3 second timeout for client initialization
    const client = await withTimeout(clientPromise, 3000, null);
    return client;
  } catch (e) {
    console.error('[KV]', { operation: 'getClient', error: e.message, timestamp: new Date().toISOString() });
    return null;
  }
}

/**
 * Wrap a promise with a timeout
 */
function withTimeout(promise, ms, fallback) {
  return Promise.race([
    promise,
    new Promise((_, reject) =>
      setTimeout(() => reject(new Error(`KV operation timeout after ${ms}ms`)), ms)
    )
  ]).catch(err => {
    console.error('[KV]', { operation: 'withTimeout', error: err.message, timestamp: new Date().toISOString() });
    return fallback;
  });
}

/**
 * Get a value from storage
 * @param {string} key - Storage key
 * @returns {Promise<any>} - Stored value or null
 */
async function get(key) {
  try {
    const client = await getClient();
    if (client) {
      // 5 second timeout to prevent hanging
      const value = await withTimeout(client.get(key), 5000, null);
      return value;
    }
    return memoryStore.get(key) || null;
  } catch (error) {
    console.error('[KV]', { operation: 'get', key, error: error.message, timestamp: new Date().toISOString() });
    return memoryStore.get(key) || null;
  }
}

/**
 * Set a value in storage
 * @param {string} key - Storage key
 * @param {any} value - Value to store
 * @returns {Promise<boolean>} - Success status
 */
async function set(key, value, options) {
  try {
    const client = await getClient();
    if (client) {
      // 5 second timeout to prevent hanging.
      // v5.17.35 Z1 — pass-through `options` (e.g. {ex: 1800}) so TTL-bearing
      // writes (route-selection lock at :929, leg-departure persistence) actually
      // apply their TTL on Redis instead of being silently dropped.
      const _setArgs = options ? [key, value, options] : [key, value];
      const result = await withTimeout(client.set(..._setArgs), 5000, false);
      // v5.9.1 (U9 / Section 1.1): Removed console.log of every KV set —
      // generated ~40 log lines per request on Vercel. If a KV write
      // diagnostic is needed, read the KV state directly via the admin
      // panel instead of polluting the log stream.
      return result !== false;
    }
    // console.warn retained on the memory-fallback branch because it
    // signals a configuration error (no Redis) that the operator must
    // address; this happens at most once per cold-start.
    console.warn('[KV]', { operation: 'set', key, storage: 'memory-fallback', warning: 'No Redis client — data will NOT persist', timestamp: new Date().toISOString() });
    memoryStore.set(key, value);
    return false;
  } catch (error) {
    console.error('[KV]', { operation: 'set', key, error: error.message, timestamp: new Date().toISOString() });
    memoryStore.set(key, value);
    return false;
  }
}

/**
 * Get Transport Victoria OpenData API key
 * Per Section 11.8: Zero-Config compliant API key retrieval
 * @returns {Promise<string|null>}
 */
export async function getTransitApiKey() {
  const key = await get(KEYS.API_KEY);
  return key;
}

/**
 * Set Transport Victoria OpenData API key
 * @param {string} apiKey - The API key to store
 * @returns {Promise<boolean>}
 */
export async function setTransitApiKey(apiKey) {
  return await set(KEYS.API_KEY, apiKey);
}

/**
 * Get Google Places API key
 * @returns {Promise<string|null>}
 */
export async function getGoogleApiKey() {
  return await get(KEYS.GOOGLE_KEY);
}

/**
 * Set Google Places API key
 * @param {string} apiKey - The API key to store
 * @returns {Promise<boolean>}
 */
export async function setGoogleApiKey(apiKey) {
  return await set(KEYS.GOOGLE_KEY, apiKey);
}

/**
 * Get user state (VIC, NSW, etc.)
 * @returns {Promise<string|null>}
 */
export async function getUserState() {
  return await get(KEYS.STATE) || 'VIC';
}

/**
 * Set user state
 * @param {string} state - State code (VIC, NSW, QLD, etc.)
 * @returns {Promise<boolean>}
 */
export async function setUserState(state) {
  return await set(KEYS.STATE, state);
}

/**
 * Get full preferences object.
 *
 * v5.14.0 (AY): attaches `_prefsEpoch` (monotonic integer, 0 when unset)
 * so the commute handler can include the epoch in its warm-engine
 * prefsHash without a second KV round-trip. `_prefsEpoch` is diagnostic
 * metadata — it is never persisted back into PREFERENCES by setPreferences.
 *
 * @returns {Promise<Object>}
 */
export async function getPreferences() {
  const prefs = await get(KEYS.PREFERENCES);
  const epoch = await getPrefsEpoch();
  const base = prefs && typeof prefs === 'object' ? prefs : {};
  return { ...base, _prefsEpoch: epoch };
}

/**
 * Set full preferences object
 * @param {Object} preferences - Preferences to store
 * @returns {Promise<boolean>}
 */
export async function setPreferences(preferences) {
  return await set(KEYS.PREFERENCES, preferences);
}

/**
 * V13.6: Get device status (battery, last seen)
 * @returns {Promise<Object|null>}
 */
export async function getDeviceStatus() {
  return await get(KEYS.DEVICE_STATUS);
}

/**
 * V13.6: Set device status (called when device reports battery)
 * @param {Object} status - { battery_percent, battery_voltage, device_id, last_seen }
 * @returns {Promise<boolean>}
 */
export async function setDeviceStatus(status) {
  const value = {
    ...status,
    updated_at: new Date().toISOString()
  };
  try {
    const client = await getClient();
    if (client) {
      const result = await withTimeout(client.set(KEYS.DEVICE_STATUS, value, { ex: 86400 }), 5000, false);
      // v5.9.1 (U9 / Section 1.1): console.log of every device-status
      // write removed — same reason as the generic KV set above.
      return true;
    }
    console.warn('[KV]', { operation: 'setDeviceStatus', storage: 'memory-fallback', warning: 'No Redis client — data will NOT persist', timestamp: new Date().toISOString() });
    memoryStore.set(KEYS.DEVICE_STATUS, value);
    return false;
  } catch (error) {
    console.error('[KV]', { operation: 'setDeviceStatus', error: error.message, timestamp: new Date().toISOString() });
    memoryStore.set(KEYS.DEVICE_STATUS, value);
    return false;
  }
}

/**
 * Get storage status for debugging
 * @returns {Promise<Object>}
 */
export async function getStorageStatus() {
  return {
    kvAvailable: isKvAvailable(),
    hasTransitKey: !!(await getTransitApiKey()),
    hasGoogleKey: !!(await getGoogleApiKey()),
    state: await getUserState()
  };
}

/**
 * Get setup complete flag
 * @returns {Promise<Object|null>}
 */
export async function getSetupComplete() {
  return await get(KEYS.SETUP_COMPLETE);
}

/**
 * Set setup complete flag
 * @param {Object} value - { timestamp, source }
 * @returns {Promise<boolean>}
 */
export async function setSetupComplete(value) {
  return await set(KEYS.SETUP_COMPLETE, value);
}

/**
 * Get station overrides — user-preferred stops for specific leg types
 * @returns {Promise<Object|null>} e.g. { tram_board: { stopId: '123', name: 'Tivoli Rd' }, train_board: { ... } }
 */
export async function getStationOverrides() {
  return await get(KEYS.STATION_OVERRIDES);
}

/**
 * Set station overrides — persist user stop preferences
 * @param {Object} overrides - e.g. { tram_board: { stopId: '123', name: 'Tivoli Rd' }, train_board: { stopId: '456', name: 'Hawksburn' } }
 * @returns {Promise<boolean>}
 */
export async function setStationOverrides(overrides) {
  return await set(KEYS.STATION_OVERRIDES, overrides);
}

// v5.14.0 (AZ): preferred-tram-route write-mirror. Guards against KV
// provider read-after-write inconsistency observed in v5.13.6 live-fetch
// pairs where Fetch 2 read null after Fetch 1 wrote '58'. Mirror entries
// expire after TRAM_ROUTE_MIRROR_TTL_MS so a stale process-local value
// does not outlive KV. Exposed via probePreferredTramRouteReadback() for
// _liveDataDiag observability.
const TRAM_ROUTE_MIRROR_TTL_MS = 30_000;
const tramRouteMirror = { value: null, writtenAtMs: 0 };
let lastTramRouteWriteLatencyMs = null;

/**
 * Get preferred tram route number (pinned for consistency across refreshes).
 *
 * v5.14.0 (AZ): reads the in-memory write-mirror first when its entry is
 * within TTL; falls through to the provider otherwise. This closes the
 * within-warm-instance read-after-write gap; cross-instance reads still
 * hit KV (correct — the mirror is process-local).
 * @returns {Promise<string|null>} e.g. '58' or null
 */
export async function getPreferredTramRoute() {
  const now = Date.now();
  if (tramRouteMirror.writtenAtMs > 0
      && (now - tramRouteMirror.writtenAtMs) <= TRAM_ROUTE_MIRROR_TTL_MS) {
    return tramRouteMirror.value;
  }
  return await get(KEYS.PREFERRED_TRAM_ROUTE);
}

/**
 * Set preferred tram route number.
 *
 * v5.14.0 (AZ): records the write-latency and updates the in-memory
 * mirror on success so a subsequent getPreferredTramRoute() in the same
 * warm instance returns the just-written value even if the upstream KV
 * provider has eventual-consistency semantics.
 * @param {string|null} routeNumber - e.g. '58' or null to clear
 * @returns {Promise<boolean>}
 */
export async function setPreferredTramRoute(routeNumber) {
  const startMs = Date.now();
  const ok = await set(KEYS.PREFERRED_TRAM_ROUTE, routeNumber);
  lastTramRouteWriteLatencyMs = Date.now() - startMs;
  if (ok) {
    tramRouteMirror.value = routeNumber;
    tramRouteMirror.writtenAtMs = Date.now();
  }
  return ok;
}

/**
 * v5.14.0 (AZ): read-after-write probe. Returns the mirror + provider
 * view of cc:preferred_tram_route at the moment of the call, plus the
 * latency of the last observed set. Consumed by the commute handler's
 * _liveDataDiag.kvReadbackProbe field. Pure observation — does not
 * mutate state.
 * @returns {Promise<{mirrorValue: string|null, providerValue: string|null, mirrorAgeMs: number|null, writeLatencyMs: number|null}>}
 */
export async function probePreferredTramRouteReadback() {
  const providerValue = await get(KEYS.PREFERRED_TRAM_ROUTE);
  const mirrorAgeMs = tramRouteMirror.writtenAtMs > 0
    ? Date.now() - tramRouteMirror.writtenAtMs
    : null;
  return {
    mirrorValue: tramRouteMirror.writtenAtMs > 0 ? tramRouteMirror.value : null,
    providerValue: providerValue ?? null,
    mirrorAgeMs,
    writeLatencyMs: lastTramRouteWriteLatencyMs
  };
}

/**
 * Get the stop ID that was active when preferredTramRoute was last written.
 * Used to detect stale route KV when the user changes their tram stop.
 * @returns {Promise<string|null>}
 */
export async function getPreferredTramStop() {
  return await get(KEYS.PREFERRED_TRAM_STOP);
}

/**
 * Set (or clear) the stop ID paired with the preferred tram route.
 * @param {string|null} stopId - stop ID string, or null to clear
 * @returns {Promise<boolean>}
 */
export async function setPreferredTramStop(stopId) {
  return await set(KEYS.PREFERRED_TRAM_STOP, stopId);
}

/**
 * Get the ordered list of preferred tram route numbers.
 * Routes are tried in order — first matching route is used.
 * Returns null if not configured (fall back to nearest-stop selection).
 * @returns {Promise<string[]|null>} e.g. ['12', '109'] or null
 */
export async function getPreferredTramRoutes() {
  return await get(KEYS.PREFERRED_TRAM_ROUTES);
}

/**
 * v5.12.0: Two-in-a-row coord-tier persistence candidate.
 * Returns `{ route, tier, stopId, timestamp }` or null.
 */
export async function getTramRouteCandidate() {
  return await get(KEYS.TRAM_ROUTE_CANDIDATE);
}

/**
 * Write or clear the coord-tier candidate. `candidate` shape:
 *   { route: string, tier: string, stopId: string|null, timestamp: number }
 * Pass null to clear.
 */
export async function setTramRouteCandidate(candidate) {
  return await set(KEYS.TRAM_ROUTE_CANDIDATE, candidate);
}

/**
 * v5.16.0 (CC-FIX-13C): pure schema validator for the AQ route-selection
 * lock payload. The lock encodes a route-selection decision; storing one
 * that has lost its leg-departure pinning is worse than storing nothing
 * — the next request would re-derive stale leg ms from a half-formed
 * payload. The validator is the single source of truth for the
 * canonical write/read shape.
 *
 * Returns `{valid, reason}`:
 *   - `{valid: true,  reason: null}` for a null payload (clearing the lock)
 *     or a complete payload.
 *   - `{valid: false, reason: 'rejected-non-object-payload'}` when the
 *     payload is defined but not a plain object.
 *   - `{valid: false, reason: 'rejected-missing-journey-shape-fingerprint'}`
 *     when `journeyShapeFingerprint` is absent or non-object.
 *   - `{valid: false, reason: 'rejected-missing-leg-departures'}` when
 *     `lockedLegDepartures` is absent or empty (and the payload is not a
 *     clear). Locks always pin at least one transit leg by construction.
 *   - `{valid: false, reason: 'rejected-invalid-leg-departure-entry'}`
 *     when any entry in `lockedLegDepartures` does not match
 *     `{legIndex: integer, tripId: string|null, selectedCatchableDepartureMs: finite}`.
 *     v5.16.2 CC-FIX-13Qa note: `tripId === null` is intentionally
 *     accepted. A transit leg's lock anchor is its catchable departure
 *     ms; tripId is best-effort GTFS-RT identity for stability metrics
 *     and is legitimately null on timetable-only departures (no GTFS-RT
 *     match available this request). The upstream
 *     `freshLockedLegDepartures` filter (api/commutecompute.js) is
 *     aligned to the same rule — see CC-FIX-13Qa.
 *   - `{valid: false, reason: 'rejected-invalid-cascade-tier'}` when an
 *     optional `_cascadeTier` is present but malformed (must be
 *     `{tram: string|null, train: string|null, discoveredAtMs: finite}`).
 *
 * Pure — no KV access. The setter throws on `valid: false`; the getter
 * returns null and logs `_lockStoredShape: 'invalid-discarded'`.
 *
 * @param {object|null|undefined} payload
 * @returns {{ valid: boolean, reason: string|null }}
 */
export function validateRouteSelectionLockPayload(payload) {
  // null/undefined payload (clearing the lock) is always valid.
  if (payload == null) return { valid: true, reason: null };
  if (typeof payload !== 'object' || Array.isArray(payload)) {
    return { valid: false, reason: 'rejected-non-object-payload' };
  }
  // v5.17.30 W15 — mandate decidedAtMs as required finite number.
  // RC: v5.17.29 cycle 2 measured ageMs=null on 60/60 samples because
  // this validator accepted payloads with decidedAtMs=undefined/null.
  // Lock-applied path then computes
  //   ageMs = Date.now() - storedLock.decidedAtMs → NaN
  // breaking hysteresis (count never increments / never gates). Stop
  // bad payloads at the gate so callers must always pass `Date.now()`.
  // Generic by construction: data-format rule, not user-specific.
  if (typeof payload.decidedAtMs !== 'number' || !Number.isFinite(payload.decidedAtMs)) {
    return {
      valid: false,
      reason: 'decidedAtMs-not-finite-number',
      _writeShape: { decidedAtMs: payload.decidedAtMs },
    };
  }
  if (!payload.journeyShapeFingerprint
      || typeof payload.journeyShapeFingerprint !== 'object'
      || Array.isArray(payload.journeyShapeFingerprint)) {
    return { valid: false, reason: 'rejected-missing-journey-shape-fingerprint' };
  }
  const lld = payload.lockedLegDepartures;
  if (!Array.isArray(lld) || lld.length === 0) {
    return { valid: false, reason: 'rejected-missing-leg-departures' };
  }
  for (const entry of lld) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      return { valid: false, reason: 'rejected-invalid-leg-departure-entry' };
    }
    if (!Number.isInteger(entry.legIndex)) {
      return { valid: false, reason: 'rejected-invalid-leg-departure-entry' };
    }
    if (entry.tripId !== null
        && (typeof entry.tripId !== 'string' || entry.tripId.length === 0)) {
      return { valid: false, reason: 'rejected-invalid-leg-departure-entry' };
    }
    if (!Number.isFinite(entry.selectedCatchableDepartureMs)) {
      return { valid: false, reason: 'rejected-invalid-leg-departure-entry' };
    }
  }
  // v5.16.0 (CC-FIX-13D): _cascadeTier is OPTIONAL on the lock payload.
  // When present, it pins the cascade tier observed at lock-write time
  // per transit mode so subsequent within-window reads can surface a
  // diagnostic (`cascadeTierPin`) showing whether the live cascade
  // matched the pinned tier or fell to an alternative. Shape:
  //   { tram: string|null, train: string|null, discoveredAtMs: finite }
  // Pre-v5.16.0 payloads omit the field; that is valid (pre-existing
  // canonical shape). When present, the shape MUST be canonical or the
  // payload is rejected — a malformed pin is worse than no pin.
  if (Object.prototype.hasOwnProperty.call(payload, '_cascadeTier')
      && payload._cascadeTier !== null
      && payload._cascadeTier !== undefined) {
    const ct = payload._cascadeTier;
    if (typeof ct !== 'object' || Array.isArray(ct)) {
      return { valid: false, reason: 'rejected-invalid-cascade-tier' };
    }
    if (!Number.isFinite(ct.discoveredAtMs)) {
      return { valid: false, reason: 'rejected-invalid-cascade-tier' };
    }
    for (const modeKey of ['tram', 'train']) {
      const v = ct[modeKey];
      if (v != null && typeof v !== 'string') {
        return { valid: false, reason: 'rejected-invalid-cascade-tier' };
      }
    }
  }
  // v5.16.3 (CC-FIX-13Rc): _partialAnchorWeakLegIndices is OPTIONAL on
  // the lock payload. When present, it records the journey-leg indices
  // that were intentionally excluded from `lockedLegDepartures` because
  // the live identity at lock-write time was too weak to anchor them
  // (e.g. a tram leg under coord-proximity match tier alongside a
  // strong-identity train leg). Shape: array of non-negative integers.
  // KV-replay consumers read this list to restore the partial-anchor
  // intent — anchored legs hold to their stored departure ms; unanchored
  // legs re-evaluate from the cascade per request.
  if (Object.prototype.hasOwnProperty.call(payload, '_partialAnchorWeakLegIndices')
      && payload._partialAnchorWeakLegIndices !== null
      && payload._partialAnchorWeakLegIndices !== undefined) {
    const wli = payload._partialAnchorWeakLegIndices;
    if (!Array.isArray(wli)) {
      return { valid: false, reason: 'rejected-invalid-partial-anchor-weak-legs' };
    }
    for (const idx of wli) {
      if (!Number.isInteger(idx) || idx < 0) {
        return { valid: false, reason: 'rejected-invalid-partial-anchor-weak-legs' };
      }
    }
  }
  // v5.17.21 Q1 — _lockedLineName is OPTIONAL on the lock payload. When
  // present (typically for train legs in multi-line corridors), it pins
  // the LINE identity within the route lock so subsequent within-window
  // reads can detect line-flip oscillation (e.g. Frankston ↔ Sandringham
  // on a stable train-direct route at South Yarra Station). Tram/bus
  // legs leave this null. Generic by construction — no hardcoded line
  // names. See DEVELOPMENT-RULES §s28.37.
  if (Object.prototype.hasOwnProperty.call(payload, '_lockedLineName')
      && payload._lockedLineName !== null
      && payload._lockedLineName !== undefined) {
    if (typeof payload._lockedLineName !== 'string' || payload._lockedLineName.length === 0) {
      return { valid: false, reason: 'rejected-invalid-locked-line-name' };
    }
  }
  // v5.17.21 Q3 — _lockChallengeCount is OPTIONAL non-negative integer.
  // Tracks consecutive lock-premise challenges for hysteresis: predicate
  // holds at <2, invalidates at >=2. Reset to 0 on wrote-fresh.
  // See DEVELOPMENT-RULES §s28.35-supersede1.
  if (Object.prototype.hasOwnProperty.call(payload, '_lockChallengeCount')
      && payload._lockChallengeCount !== null
      && payload._lockChallengeCount !== undefined) {
    if (!Number.isInteger(payload._lockChallengeCount) || payload._lockChallengeCount < 0) {
      return { valid: false, reason: 'rejected-invalid-lock-challenge-count' };
    }
  }
  return { valid: true, reason: null };
}

/**
 * v5.14.6 (Part D): get the stored AQ route-selection lock.
 *
 * Unlike the tram-route mirror above, this reader has NO in-memory
 * mirror — cross-instance determinism is the whole point of the lock,
 * so a warm-lambda process-local cache would undo the fix. Reads MUST
 * hit the configured KV provider.
 *
 * v5.16.0 (CC-FIX-13C): on schema-invalid load, return null and log
 * `_lockStoredShape: 'invalid-discarded'`. Legacy stored locks that
 * pre-date the canonical shape (e.g. lacking `lockedLegDepartures`)
 * gracefully expire via this read-side discard rather than carrying
 * stale leg pinning forward.
 *
 * @returns {Promise<{decidedAtMs: number, reason: string, promotedRouteId: string|null, demotedRouteId: string|null, attemptedRatio: number|null, journeyShapeFingerprint: object, lockedLegDepartures: Array<{legIndex: number, tripId: string|null, selectedCatchableDepartureMs: number}>}|null>}
 */
export async function getRouteSelectionLock() {
  const stored = await get(KEYS.ROUTE_SELECTION_LOCK);
  if (stored == null) return null;
  const _shape = validateRouteSelectionLockPayload(stored);
  if (!_shape.valid) {
    // Observability only — never throw on read.
    console.warn('[CommuteCompute] route-selection lock storage shape invalid:',
      JSON.stringify({ _lockStoredShape: 'invalid-discarded', reason: _shape.reason }));
    return null;
  }
  return stored;
}

/**
 * v5.14.6 (Part D): write the AQ route-selection lock. Pass null to
 * clear. `reason` mirrors the AQ `override.reason` values:
 *   'post-enrichment-escape'
 *   'post-enrichment-escape-reverted'
 *   'post-enrichment-escape-post-swap-mutation'
 *   'no-swap'
 *
 * v5.16.0 (CC-FIX-13C): refuses to persist a payload missing canonical
 * fields (`journeyShapeFingerprint`, non-empty `lockedLegDepartures`
 * with finite ms / integer legIndex / null-or-string tripId). Throws
 * with `err._writeShape` set to the validator reason; the caller
 * degrades to `writeDecision: 'skipped-storage-shape-invalid'` rather
 * than persisting a stale-pinning payload.
 *
 * @param {object|null} payload
 * @returns {Promise<boolean>}
 * @throws {Error} when payload fails {@link validateRouteSelectionLockPayload}
 */
export async function setRouteSelectionLock(payload) {
  const _shape = validateRouteSelectionLockPayload(payload);
  if (!_shape.valid) {
    const err = new Error(`route-selection lock payload invalid: ${_shape.reason}`);
    err._writeShape = _shape.reason;
    throw err;
  }
  // v5.15.0 (K2): 600 s TTL = 2× ROUTE_SELECTION_LOCK_WINDOW_MS. If a
  // write site crashes after mutating but before the next request, the
  // lock auto-expires shortly after its window would have; nothing
  // relies on the TTL matching the window exactly.
  return await set(KEYS.ROUTE_SELECTION_LOCK, payload, { ex: 600 });
}

/**
 * v5.15.0 (K2): compute a stable journey-shape fingerprint. Captures
 * the STRUCTURAL identity of a journey — leg count, mode sequence,
 * origin + destination stop IDs, and a hash of each leg's acceptable
 * route + alighting sets — and deliberately EXCLUDES durations and
 * specific departure times. Live-data churn (a 1-min walk-duration
 * shift, a departure list update) does NOT change the fingerprint, so
 * the lock does not over-reject legitimate within-window re-renders.
 * A genuine structural flip (5-leg → 3-leg, tram → bus, different
 * origin stop) DOES change the fingerprint and is held.
 *
 * @param {Array<object>} legs
 * @returns {{
 *   legCount: number,
 *   modeSequence: string[],
 *   originStopId: string|null,
 *   destinationStopId: string|null,
 *   acceptableRouteIdsHash: string,
 *   acceptableAlightingStopIdsHash: string
 * }}
 */
export function computeJourneyShapeFingerprint(legs) {
  const list = Array.isArray(legs) ? legs : [];
  const modeSequence = list.map(l => (l && typeof l.type === 'string' ? l.type : 'unknown'));
  const firstTransit = list.find(l => l && l.type && l.type !== 'walk' && l.type !== 'coffee');
  const lastTransit = [...list].reverse().find(l => l && l.type && l.type !== 'walk' && l.type !== 'coffee');
  const originStopId = firstTransit && (firstTransit.originStopId || firstTransit.stopId || null);
  const destinationStopId = lastTransit && (lastTransit.destinationStopId || lastTransit.arrivalStopId || null);
  const sortedJoin = (arr) => Array.isArray(arr) ? arr.slice().sort().join(',') : '';
  const routeIdsJoined = list.map(l => sortedJoin(l?.acceptableRouteIds)).join('|');
  const alightingJoined = list.map(l => sortedJoin(l?.acceptableAlightingStopIds)).join('|');
  const hash = (s) => {
    // Tiny deterministic hash (FNV-1a 32-bit). Not for security — for
    // cheap equality comparison between fingerprints.
    let h = 0x811c9dc5;
    for (let i = 0; i < s.length; i++) {
      h ^= s.charCodeAt(i);
      h = (h * 0x01000193) >>> 0;
    }
    return h.toString(16).padStart(8, '0');
  };
  return {
    legCount: list.length,
    modeSequence,
    originStopId: originStopId || null,
    destinationStopId: destinationStopId || null,
    acceptableRouteIdsHash: hash(routeIdsJoined),
    acceptableAlightingStopIdsHash: hash(alightingJoined)
  };
}

/**
 * v5.15.2 (CC3): look up the locked-leg departure entry for a given leg
 * index. Returns `null` when the lock is missing, has no
 * lockedLegDepartures array, or no entry matches `legIndex`. Pure — no KV
 * access.
 *
 * @param {object|null} lockPayload - Result of getRouteSelectionLock()
 * @param {number} legIndex
 * @returns {{ legIndex: number, tripId: string|null, selectedCatchableDepartureMs: number }|null}
 */
export function getLockedLegDeparture(lockPayload, legIndex) {
  if (!lockPayload || !Array.isArray(lockPayload.lockedLegDepartures)) return null;
  if (!Number.isInteger(legIndex)) return null;
  const entry = lockPayload.lockedLegDepartures.find(e => e && e.legIndex === legIndex);
  return entry || null;
}

/**
 * v5.17.35 Z1 — departure window persistence: composite KV key builder.
 *
 * Produces a stable key keyed on (stopId, lineDirection) where lineDirection
 * is `${lineName-or-routeNumber}:${direction}`. The key is sanitised — slashes,
 * spaces, and colons in line/route names are replaced with hyphens so the key
 * is safe for Redis key syntax. Direction is `city` for citybound trains,
 * `outbound` for outbound trains, or `any` for trams/buses (mode-agnostic
 * direction).
 *
 * @param {string|number} stopId - GTFS stop ID (boarding stop)
 * @param {string} lineOrRouteName - leg.lineName ?? leg.routeNumber
 * @param {string|null} direction - 'city' | 'outbound' | null/'any'
 * @returns {string|null} - canonical KV key, or null if stopId/line missing
 */
export function legPersistenceKey(stopId, lineOrRouteName, direction) {
  if (stopId == null || stopId === '') return null;
  if (lineOrRouteName == null || lineOrRouteName === '') return null;
  const _sanitize = (s) => String(s).trim().toLowerCase()
    .replace(/[\s\/]+/g, '-')
    .replace(/[^a-z0-9\-:]/g, '');
  const _stop = _sanitize(stopId);
  const _line = _sanitize(lineOrRouteName);
  const _dir = direction ? _sanitize(direction) : 'any';
  return `${KEYS.PERSISTED_LEG_DEPARTURES_PREFIX}:${_stop}:${_line}:${_dir}`;
}

/**
 * v5.17.35 Z1 — read persisted departure window for a leg.
 * Returns null when no payload exists or payload shape invalid.
 *
 * @param {object} leg - the transit leg (uses originStopId/boardingStopId, lineName, routeNumber, isCitybound)
 * @returns {Promise<{departures: Array, lastRefreshMs: number, legMeta: object}|null>}
 */
export async function getPersistedLegDepartures(leg) {
  if (!leg || typeof leg !== 'object') return null;
  // v5.17.38 U1 — extend train-side stop identity. RC: v5.17.37 cycle 6
  // observed train _persistedHorizonMins=None 60/60 because trams populate
  // `leg.originStop` (string name) at api/commutecompute.js:2629, but
  // trains populate `leg.originStation` (different field) at :2652. The
  // previous fallback chain missed train-side stops entirely → read
  // returned null → persistence never engaged for trains. Generic by
  // construction: applies to any future leg using originStation /
  // origin.stopId / origin.id. No hardcoded line/route.
  // See DEVELOPMENT-RULES s44.X-U1.
  const _stopId = leg.originStopId
    || leg.boardingStopId
    || leg.originStop
    || leg.originStation
    || leg.origin?.stopId
    || leg.origin?.id
    || null;
  const _lineOrRoute = leg.lineName || leg.routeNumber || null;
  if (!_stopId || !_lineOrRoute) return null;
  // v5.17.37 V2 — direction normalisation. RC: v5.17.36 cycle 5 had
  // train _persistedHorizonMins=None 60/60 because leg.isCitybound is
  // undefined on some requests and true/false on others, drifting the
  // KV key per-request. Read key 'cc:leg-deps:SYR:frankston-line:any'
  // vs write key 'cc:leg-deps:SYR:frankston-line:city' → cross-request
  // persistence carryover broken. Fix: uniform 'any' across all transit
  // modes. The (stopId + lineName) composite is unique enough — opposite-
  // direction services depart from the OTHER platform (different GTFS
  // stopId). Confirmed in cycles 4-5 for trams (60/60 horizon populated).
  // Generic by construction: same key shape across train/tram/bus/vline/ferry.
  // See DEVELOPMENT-RULES s44.X-V2.
  const _direction = 'any';
  const key = legPersistenceKey(_stopId, _lineOrRoute, _direction);
  if (!key) return null;
  const stored = await get(key);
  if (stored == null) return null;
  // Shape validation: read-side discard on malformed payload.
  if (typeof stored !== 'object' || !Array.isArray(stored.departures)) return null;
  return stored;
}

/**
 * v5.17.35 Z1 — write the merged departure window for a leg.
 * Fire-and-forget: caller should NOT await this for the user-facing response.
 *
 * @param {object} leg - the transit leg
 * @param {Array<{ms: number, capturedAtMs: number, source: string, routeId: string|null, tripId: string|null, confirmCount: number}>} entries
 * @returns {Promise<boolean>}
 */
export async function setPersistedLegDepartures(leg, entries) {
  if (!leg || typeof leg !== 'object') return false;
  if (!Array.isArray(entries)) return false;
  // v5.17.38 U1 — extend train-side stop identity. RC: v5.17.37 cycle 6
  // observed train _persistedHorizonMins=None 60/60 because trams populate
  // `leg.originStop` (string name) at api/commutecompute.js:2629, but
  // trains populate `leg.originStation` (different field) at :2652. The
  // previous fallback chain missed train-side stops entirely → read
  // returned null → persistence never engaged for trains. Generic by
  // construction: applies to any future leg using originStation /
  // origin.stopId / origin.id. No hardcoded line/route.
  // See DEVELOPMENT-RULES s44.X-U1.
  const _stopId = leg.originStopId
    || leg.boardingStopId
    || leg.originStop
    || leg.originStation
    || leg.origin?.stopId
    || leg.origin?.id
    || null;
  const _lineOrRoute = leg.lineName || leg.routeNumber || null;
  if (!_stopId || !_lineOrRoute) return false;
  // v5.17.37 V2 — direction normalisation. RC: v5.17.36 cycle 5 had
  // train _persistedHorizonMins=None 60/60 because leg.isCitybound is
  // undefined on some requests and true/false on others, drifting the
  // KV key per-request. Read key 'cc:leg-deps:SYR:frankston-line:any'
  // vs write key 'cc:leg-deps:SYR:frankston-line:city' → cross-request
  // persistence carryover broken. Fix: uniform 'any' across all transit
  // modes. The (stopId + lineName) composite is unique enough — opposite-
  // direction services depart from the OTHER platform (different GTFS
  // stopId). Confirmed in cycles 4-5 for trams (60/60 horizon populated).
  // Generic by construction: same key shape across train/tram/bus/vline/ferry.
  // See DEVELOPMENT-RULES s44.X-V2.
  const _direction = 'any';
  const key = legPersistenceKey(_stopId, _lineOrRoute, _direction);
  if (!key) return false;
  const payload = {
    departures: entries.slice(0, 10),
    lastRefreshMs: Date.now(),
    legMeta: {
      type: leg.type,
      originStopId: _stopId,
      lineName: leg.lineName || null,
      routeNumber: leg.routeNumber || null,
      isCitybound: leg.isCitybound ?? null,
    },
  };
  // v5.17.36 W2 — extend TTL from 30 min to 1 hour. RC: v5.17.35 cycle 4
  // observed 15/60 samples with train ndeps=0; some of these are TTL expiries
  // after a 30-min idle window. The founder checks the e-ink 1-2x per hour
  // outside commute windows, so 30 min was too short. 1 hour bridges typical
  // idle-then-glance patterns while still capping cross-day pollution (the
  // 60-s decay-filter still drops past-due entries; horizon is at most 1 h
  // forward).
  // See DEVELOPMENT-RULES s44.X-W2.
  return await set(key, payload, { ex: 3600 });
}

/**
 * v5.17.47 H1 — Walk-chain arrivalAtStopMs hysteresis helpers.
 *
 * RC: v5.17.46 cycle 16 forensic surfaced 4 of 5 unjustified leg.departTimeMs
 * jumps caused by mergeConsecutiveWalkLegs topology flip propagating to
 * reanchorArrivalAtStopMs. The merge produces different walk-chain topologies
 * across consecutive 30s samples when live data is sparse, and the propagation
 * shifts downstream transit leg arrivalAtStopMs by +5/+8/+31/+93 min.
 *
 * H1 persists the per-transit-leg arrivalAtStopMs after each request. On the
 * next request, after reanchorArrivalAtStopMs computes the new value, the
 * caller compares to the persisted snapshot. When the shift exceeds 10 min
 * AND the persisted value is still future (i.e., a valid catchability anchor)
 * AND no route flip occurred, the caller PREFERS the persisted value to
 * preserve cross-sample stability. The downstream cascade then re-selects
 * leg.departTimeMs against the stable arrivalAtStopMs.
 *
 * Generic by construction: ms-only check; same KV key derivation as Z1 (U1
 * stop-id fallback chain + V2 'any' direction); no per-mode/per-route
 * hardcoding. TTL 600s (10 min) caps stale-projection blast radius.
 *
 * See DEVELOPMENT-RULES s44.X-H1.
 */
function legArrivalPersistenceKey(stopId, lineOrRoute, direction) {
  if (!stopId || !lineOrRoute) return null;
  return `${NAMESPACE.PERSISTED_LEG_ARRIVAL_PREFIX}:${stopId}:${lineOrRoute}:${direction || 'any'}`;
}

export async function getPersistedLegArrival(leg) {
  if (!leg || typeof leg !== 'object') return null;
  // Same stop-id fallback chain as Z1 U1 + V2 direction normalisation
  const _stopId = leg.originStopId
    || leg.boardingStopId
    || leg.originStop
    || leg.originStation
    || leg.origin?.stopId
    || leg.origin?.id
    || null;
  const _lineOrRoute = leg.lineName || leg.routeNumber || null;
  if (!_stopId || !_lineOrRoute) return null;
  const key = legArrivalPersistenceKey(_stopId, _lineOrRoute, 'any');
  if (!key) return null;
  const stored = await get(key);
  if (stored == null) return null;
  if (typeof stored !== 'object' || !Number.isFinite(stored.arrivalAtStopMs)) return null;
  return stored;
}

export async function setPersistedLegArrival(leg, arrivalAtStopMs) {
  if (!leg || typeof leg !== 'object') return false;
  if (!Number.isFinite(arrivalAtStopMs)) return false;
  const _stopId = leg.originStopId
    || leg.boardingStopId
    || leg.originStop
    || leg.originStation
    || leg.origin?.stopId
    || leg.origin?.id
    || null;
  const _lineOrRoute = leg.lineName || leg.routeNumber || null;
  if (!_stopId || !_lineOrRoute) return false;
  const key = legArrivalPersistenceKey(_stopId, _lineOrRoute, 'any');
  if (!key) return false;
  const payload = {
    arrivalAtStopMs,
    lastRefreshMs: Date.now(),
    legShapeFingerprint: `${_stopId}:${_lineOrRoute}`,
  };
  return await set(key, payload, { ex: 600 });
}

/**
 * v5.15.3 (CC3-FIX-1): detailed variant of isLockedTripStillCatchable
 * returning a three-field object that carries a hysteresis signal for the
 * feed-batch-boundary case. GTFS-RT batches publish trips in waves; a
 * locked trip can drop out of the rolling feed window for one refresh
 * cycle before reappearing. If the stored `selectedCatchableDepartureMs`
 * is still forward-in-time, hold the pin for that cycle — this absorbs the
 * boundary flicker that produced the sample-9 21-min total_minutes swing
 * observed in the v5.15.2 post-deploy rolling capture. Genuine
 * cancellation (stored ms falls behind `nowMs - bufferMs`) still
 * invalidates the pin immediately.
 *
 * Returns:
 *   { stillCatchable: true,  hysteresisActive: false, reason: null }
 *     — tripId present in fresh feed and fresh ms is still forward-in-time
 *   { stillCatchable: true,  hysteresisActive: true,  reason: 'feed-batch-boundary-hold' }
 *     — tripId absent from fresh feed BUT stored ms is still forward-in-time
 *   { stillCatchable: false, hysteresisActive: false, reason: 'trip-no-longer-catchable' }
 *     — stored ms has fallen behind nowMs - bufferMs
 *   { stillCatchable: false, hysteresisActive: false, reason: 'no-lock-entry' }
 *     — lockedEntry missing or malformed
 *   { stillCatchable: false, hysteresisActive: false, reason: 'invalid-clock-args' }
 *     — nowMs / bufferMs not finite
 *
 * Pure — no KV access, no wall-clock read.
 *
 * @param {{ tripId: string|null, selectedCatchableDepartureMs: number }|null} lockedEntry
 * @param {Array<{ tripId?: string|null, departureMs?: number }>} currentNextDepartures
 * @param {number} nowMs
 * @param {number} bufferMs
 * @returns {{ stillCatchable: boolean, hysteresisActive: boolean, reason: string|null }}
 */
export function isLockedTripStillCatchableDetailed(lockedEntry, currentNextDepartures, nowMs, bufferMs) {
  if (!lockedEntry || !lockedEntry.tripId) {
    return { stillCatchable: false, hysteresisActive: false, reason: 'no-lock-entry' };
  }
  if (!Number.isFinite(nowMs) || !Number.isFinite(bufferMs)) {
    return { stillCatchable: false, hysteresisActive: false, reason: 'invalid-clock-args' };
  }
  const departures = Array.isArray(currentNextDepartures) ? currentNextDepartures : [];
  const match = departures.find(d => d && d.tripId && d.tripId === lockedEntry.tripId);
  if (match && Number.isFinite(match.departureMs) && match.departureMs >= nowMs - bufferMs) {
    return { stillCatchable: true, hysteresisActive: false, reason: null };
  }
  // Trip is absent from fresh feed OR fresh ms has fallen below buffer.
  // Fall back to the stored departure ms: if still forward-in-time, hold
  // the pin for one refresh cycle to absorb the feed-batch boundary.
  const storedMs = lockedEntry.selectedCatchableDepartureMs;
  if (Number.isFinite(storedMs) && storedMs >= nowMs - bufferMs) {
    return { stillCatchable: true, hysteresisActive: true, reason: 'feed-batch-boundary-hold' };
  }
  return { stillCatchable: false, hysteresisActive: false, reason: 'trip-no-longer-catchable' };
}

/**
 * v5.15.2 (CC3) — boolean wrapper retained for back-compat with callers
 * that only need the "is it safe to pin?" answer. New code should call
 * `isLockedTripStillCatchableDetailed` so the hysteresis signal can be
 * surfaced in diagnostics.
 *
 * @param {{ tripId: string|null, selectedCatchableDepartureMs: number }|null} lockedEntry
 * @param {Array<{ tripId?: string|null, departureMs?: number }>} currentNextDepartures
 * @param {number} nowMs
 * @param {number} bufferMs
 * @returns {boolean}
 */
export function isLockedTripStillCatchable(lockedEntry, currentNextDepartures, nowMs, bufferMs) {
  return isLockedTripStillCatchableDetailed(lockedEntry, currentNextDepartures, nowMs, bufferMs).stillCatchable;
}

/**
 * v5.15.0 (K2): two fingerprints are "compatible" when every field
 * matches. Any difference is a shape flip.
 */
export function journeyShapeFingerprintsMatch(a, b) {
  if (!a || !b) return false;
  if (a.legCount !== b.legCount) return false;
  if ((a.originStopId || null) !== (b.originStopId || null)) return false;
  if ((a.destinationStopId || null) !== (b.destinationStopId || null)) return false;
  if (a.acceptableRouteIdsHash !== b.acceptableRouteIdsHash) return false;
  if (a.acceptableAlightingStopIdsHash !== b.acceptableAlightingStopIdsHash) return false;
  const aMode = Array.isArray(a.modeSequence) ? a.modeSequence.join(',') : '';
  const bMode = Array.isArray(b.modeSequence) ? b.modeSequence.join(',') : '';
  return aMode === bMode;
}

// ========================================================================
// v5.9.0 (T6 / B8): Preferred train line stability lock
// ========================================================================

/**
 * Get the pinned train line name (from the last good live detection).
 * Paired with getPreferredTrainStation — a lock set at one station is
 * only trusted when the current engine station matches.
 * @returns {Promise<string|null>} e.g. 'Frankston' or null
 */
export async function getPreferredTrainLine() {
  return await get(KEYS.PREFERRED_TRAIN_LINE);
}

/**
 * Set (or clear) the pinned train line name.
 * @param {string|null} lineName - Line name or null to clear
 */
export async function setPreferredTrainLine(lineName) {
  return await set(KEYS.PREFERRED_TRAIN_LINE, lineName);
}

/**
 * Get the station ID paired with the preferred train line.
 * @returns {Promise<string|null>}
 */
export async function getPreferredTrainStation() {
  return await get(KEYS.PREFERRED_TRAIN_STATION);
}

/**
 * Set (or clear) the station ID paired with the preferred train line.
 * @param {string|null} stationId
 */
export async function setPreferredTrainStation(stationId) {
  return await set(KEYS.PREFERRED_TRAIN_STATION, stationId);
}

// ========================================================================
// v5.9.1 (U4): one-off migration flag
// ========================================================================

/**
 * Check whether the v5.9.1 one-off stale-preference wipe has run.
 * @returns {Promise<boolean>}
 */
export async function getV591MigrationDone() {
  return (await get(KEYS.V591_MIGRATION_DONE)) === true;
}

/**
 * Mark the v5.9.1 one-off stale-preference wipe as done.
 * @returns {Promise<boolean>}
 */
export async function setV591MigrationDone() {
  return await set(KEYS.V591_MIGRATION_DONE, true);
}

// ========================================================================
// v5.9.4 (Z3): one-off migration flag for tram KV poisoning wipe
// ========================================================================

/**
 * Check whether the v5.9.4 one-off tram-preference wipe has run.
 * @returns {Promise<boolean>}
 */
export async function getV594MigrationDone() {
  return (await get(KEYS.V594_MIGRATION_DONE)) === true;
}

/**
 * Mark the v5.9.4 one-off tram-preference wipe as done.
 * @returns {Promise<boolean>}
 */
export async function setV594MigrationDone() {
  return await set(KEYS.V594_MIGRATION_DONE, true);
}

// ========================================================================
// v5.9.6 (BB4): one-off migration flag for train KV stop-level gate
// ========================================================================

/**
 * Check whether the v5.9.6 one-off train-preference wipe has run. The
 * wipe clears any `cc:preferred_train_line` / `cc:preferred_train_station`
 * value persisted by the v5.9.0-through-v5.9.5 train cascade, which had
 * no stop-level confidence gate. The v5.9.6 BB3 gate prevents recurrence.
 * @returns {Promise<boolean>}
 */
export async function getV596MigrationDone() {
  return (await get(KEYS.V596_MIGRATION_DONE)) === true;
}

/**
 * Mark the v5.9.6 one-off train-preference wipe as done.
 * @returns {Promise<boolean>}
 */
export async function setV596MigrationDone() {
  return await set(KEYS.V596_MIGRATION_DONE, true);
}

/**
 * v5.9.8 (DD4): Check whether the one-off home coordinate migration has
 * run. The migration re-geocodes `locations.home.address` on first
 * v5.9.8+ request and overwrites the stored lat/lon with the fresh
 * geocoder result, repairing any drift that accumulated in pre-v5.9.8
 * code paths. See KEYS.V598_HOME_COORD_MIGRATION_DONE for the full
 * rationale.
 * @returns {Promise<boolean>}
 */
export async function getV598HomeCoordMigrationDone() {
  return (await get(KEYS.V598_HOME_COORD_MIGRATION_DONE)) === true;
}

/**
 * v5.9.8 (DD4): Mark the one-off home coordinate migration as done.
 * @returns {Promise<boolean>}
 */
export async function setV598HomeCoordMigrationDone() {
  return await set(KEYS.V598_HOME_COORD_MIGRATION_DONE, true);
}

/**
 * Set the ordered list of preferred tram route numbers.
 * @param {string[]|null} routes - ordered route numbers, or null to clear
 * @returns {Promise<boolean>}
 */
export async function setPreferredTramRoutes(routes) {
  return await set(KEYS.PREFERRED_TRAM_ROUTES, routes);
}

// ========================================================================
// v5.14.0 (AY): monotonic preferences epoch
// ========================================================================

/**
 * Read the current preferences epoch. Returns 0 when the key has never
 * been written. Callers (the commute handler's prefsHash build) should
 * treat any change in this integer as a signal to rebuild the warm
 * engine on the next request.
 * @returns {Promise<number>}
 */
export async function getPrefsEpoch() {
  const v = await get(KEYS.PREFS_EPOCH);
  const n = Number.parseInt(v, 10);
  return Number.isFinite(n) && n >= 0 ? n : 0;
}

/**
 * Increment the preferences epoch by 1 and persist. Must be called from
 * every successful save path (sync-config, setup-complete, any future
 * progressive per-field save). Returns the new epoch value on success;
 * returns the previous epoch on failure (best-effort — a silent failure
 * here merely delays cache invalidation until the next successful save,
 * never serves stale data indefinitely because the widened prefsHash
 * will still catch most concrete input changes).
 * @returns {Promise<number>}
 */
export async function bumpPrefsEpoch() {
  const current = await getPrefsEpoch();
  const next = current + 1;
  const ok = await set(KEYS.PREFS_EPOCH, next);
  return ok ? next : current;
}

// ========================================================================
// v5.15.0 (J1 + J3): plural, context-fingerprinted route + alighting prefs
// ========================================================================

/**
 * v5.15.0 (J1): compute a deterministic fingerprint for a commute
 * context. The context shape is { direction, modeClass } — direction
 * is 'home-to-work' | 'work-to-home' | 'reverse-commute'; modeClass is
 * 'tram' | 'train' | 'bus' | 'vline' | 'ferry'. The fingerprint is
 * used as the key discriminator AND stored in the payload so a read
 * with a different context returns a mismatch rather than the wrong
 * ids. No hardcoded route numbers or stop ids appear here — this is
 * the identity layer.
 *
 * v5.16.0 CC-FIX-13E: an omitted or empty `direction` is normalised to
 * the canonical AM value `'home-to-work'` so legacy single-direction
 * callers continue to land at the same KV key the v5.15.x release
 * train wrote. Direction is segmented in the key, so the PM payload
 * (`work-to-home:<mode>`) sits beside the AM payload without
 * collision.
 *
 * @param {object} ctx - { direction, modeClass }
 * @returns {string} e.g. 'home-to-work:tram'
 */
export function computeContextFingerprint(ctx) {
  if (!ctx || typeof ctx !== 'object') return 'home-to-work:unknown';
  const direction = typeof ctx.direction === 'string' && ctx.direction.length > 0
    ? ctx.direction
    : 'home-to-work';
  const modeClass = typeof ctx.modeClass === 'string' && ctx.modeClass.length > 0
    ? ctx.modeClass
    : 'unknown';
  return `${direction}:${modeClass}`;
}

/**
 * v5.15.0 (J1): Get the plural route-id + alighting-stop-id set for a
 * commute context. When the stored payload's fingerprint does not match
 * the requested context (user changed mode class, ran wizard again, or
 * the KV value is a stale carry-over from a previous context), the
 * accessor returns { ids: [], stopIds: [], contextMismatch: true } so
 * callers fall through to the Journey-Planner-supplied single route —
 * this closes the stale-KV gap observed on 2026-04-20 1:01pm where a
 * cross-context tram route forced the cascade to discard closer
 * catchable departures of the user's actual route.
 *
 * @param {object} ctx - { direction, modeClass }
 * @returns {Promise<{ ids: string[], stopIds: string[], updatedAtMs: number|null, contextMismatch: boolean }>}
 */
export async function getPreferredRouteIds(ctx) {
  const fp = computeContextFingerprint(ctx);
  const key = `${KEYS.PREF_ROUTES_PREFIX}${fp}`;
  const stored = await get(key);
  if (!stored || typeof stored !== 'object') {
    return { ids: [], stopIds: [], updatedAtMs: null, contextMismatch: false };
  }
  if (stored.contextFingerprint !== fp) {
    return {
      ids: [],
      stopIds: [],
      updatedAtMs: Number.isFinite(stored.updatedAtMs) ? stored.updatedAtMs : null,
      contextMismatch: true
    };
  }
  return {
    ids: Array.isArray(stored.ids) ? stored.ids.slice() : [],
    stopIds: Array.isArray(stored.stopIds) ? stored.stopIds.slice() : [],
    updatedAtMs: Number.isFinite(stored.updatedAtMs) ? stored.updatedAtMs : null,
    contextMismatch: false
  };
}

/**
 * v5.15.0 (J1): Set the plural route-id + alighting-stop-id payload for
 * a commute context. The fingerprint is baked into both the key and the
 * payload so the stored state is self-describing. Pass empty arrays to
 * clear. Wizard callers (J2) save both slices in a single call.
 *
 * @param {object} ctx - { direction, modeClass }
 * @param {string[]} ids
 * @param {string[]} [stopIds]
 * @returns {Promise<boolean>}
 */
export async function setPreferredRouteIds(ctx, ids, stopIds = []) {
  const fp = computeContextFingerprint(ctx);
  const key = `${KEYS.PREF_ROUTES_PREFIX}${fp}`;
  const payload = {
    ids: Array.isArray(ids) ? ids.slice() : [],
    stopIds: Array.isArray(stopIds) ? stopIds.slice() : [],
    updatedAtMs: Date.now(),
    contextFingerprint: fp
  };
  return await set(key, payload);
}

/**
 * v5.15.0 (J1): Get the plural alighting-stop-id set for a commute
 * context. Backed by the same KV key as getPreferredRouteIds — routes
 * and alighting stops are always written together by the wizard, so a
 * split accessor just returns the stopIds subset of the same payload.
 * contextMismatch semantics carry through.
 *
 * @param {object} ctx - { direction, modeClass }
 * @returns {Promise<{ stopIds: string[], updatedAtMs: number|null, contextMismatch: boolean }>}
 */
export async function getPreferredAlightingStopIds(ctx) {
  const result = await getPreferredRouteIds(ctx);
  return {
    stopIds: result.stopIds,
    updatedAtMs: result.updatedAtMs,
    contextMismatch: result.contextMismatch
  };
}

/**
 * v5.15.0 (J1): Set the plural alighting-stop-id set for a commute
 * context. Merges with the existing route-ids slice at the same key so
 * a wizard save that updates only the alighting list does not clobber
 * previously-saved route ids.
 *
 * @param {object} ctx - { direction, modeClass }
 * @param {string[]} stopIds
 * @returns {Promise<boolean>}
 */
export async function setPreferredAlightingStopIds(ctx, stopIds) {
  const fp = computeContextFingerprint(ctx);
  const key = `${KEYS.PREF_ROUTES_PREFIX}${fp}`;
  const existing = await get(key);
  const ids = existing
    && typeof existing === 'object'
    && Array.isArray(existing.ids)
    && existing.contextFingerprint === fp
    ? existing.ids.slice()
    : [];
  const payload = {
    ids,
    stopIds: Array.isArray(stopIds) ? stopIds.slice() : [],
    updatedAtMs: Date.now(),
    contextFingerprint: fp
  };
  return await set(key, payload);
}

// ========================================================================
// v5.15.8 CC-FIX-8A-1: headless migration — legacy singular-pref → plural-prefs
// ========================================================================

/**
 * v5.15.8 CC-FIX-8A-1: headless migration. v5.15.0 introduced the
 * context-fingerprinted plural-prefs store at
 * `cc:pref:routes:${direction}:${modeClass}` but never retroactively seeded
 * it from the pre-v5.15.0 singular keys (`cc:preferred_tram_route`,
 * `cc:preferred_train_line`). Users with only a legacy scalar stored ship
 * an empty `pluralPrefsByMode.${modeClass}.ids` on every request, which
 * empties `cascadeAcceptableRoutes` and neuters the v5.15.7 corridor
 * filter. This seeder runs at request boundary, copies the legacy scalar
 * into the plural payload when that payload is empty, and lets the corridor
 * filter work as designed without requiring a wizard-UI migration path
 * (deferred to v5.15.9+).
 *
 * Idempotent by construction: once the plural payload has any `ids`, the
 * seeder returns without writing. Absence-tolerant: when the legacy key is
 * absent, the seeder is a no-op. Mode-scoped: only `tram` and `train` carry
 * legacy singular keys (bus + vline + ferry were added in v5.15.0 with the
 * plural store as their first-class shape).
 *
 * @param {object} ctx - { direction, modeClass }
 *   direction:  e.g. 'home-to-work'
 *   modeClass:  one of 'tram' | 'train' (others are no-op)
 * @returns {Promise<{seeded: boolean, legacyValue: string|null, reason: string}>}
 *   reason ∈ { 'already-populated', 'seeded-from-legacy', 'no-legacy-key',
 *              'unsupported-mode', 'error' }
 */
export async function seedPluralPrefsFromLegacy(ctx) {
  try {
    const modeClass = ctx?.modeClass;
    if (modeClass !== 'tram' && modeClass !== 'train') {
      return { seeded: false, legacyValue: null, reason: 'unsupported-mode' };
    }

    // (1) If the plural payload is already populated, the seeder is a no-op.
    //     Tier 1 plural-prefs authoritative forever once set (by seeder OR
    //     by a future wizard).
    const existingPlural = await getPreferredRouteIds(ctx);
    if (Array.isArray(existingPlural.ids) && existingPlural.ids.length > 0) {
      return { seeded: false, legacyValue: null, reason: 'already-populated' };
    }

    // (2) Read the mode-specific legacy singular key via the existing
    //     getter. Tram uses getPreferredTramRoute (with in-memory mirror);
    //     train uses getPreferredTrainLine.
    let legacyValue = null;
    if (modeClass === 'tram') {
      legacyValue = await getPreferredTramRoute();
    } else {
      legacyValue = await getPreferredTrainLine();
    }

    if (!legacyValue) {
      return { seeded: false, legacyValue: null, reason: 'no-legacy-key' };
    }

    // (3) Seed the plural payload. stopIds is empty — alighting-stop
    //     migration is a separate, out-of-scope pass (legacy keys for
    //     tram/train stops were paired with the route key but carry the
    //     same ambiguity; the wizard remains the authoritative source for
    //     plural stopIds).
    //
    //     Success-by-read-back: the underlying `set()` helper returns
    //     false on the memory-fallback branch even when the write
    //     persists (the return signals "no Redis", not "write failed").
    //     Trusting that boolean would surface a spurious `error` reason
    //     on local/dev/test environments. Instead we read the payload
    //     back and assert it carries the seeded id.
    await setPreferredRouteIds(ctx, [String(legacyValue)], []);
    const verify = await getPreferredRouteIds(ctx);
    if (!Array.isArray(verify.ids) || verify.ids.length === 0) {
      return { seeded: false, legacyValue: String(legacyValue), reason: 'error' };
    }
    return { seeded: true, legacyValue: String(legacyValue), reason: 'seeded-from-legacy' };
  } catch (_err) {
    return { seeded: false, legacyValue: null, reason: 'error' };
  }
}

/**
 * v5.15.7 CC-FIX-2b: get the runtime stop-level observation accumulator
 * entry for a tram stop. Returns null when no observations have been
 * accumulated yet.
 *
 * @param {string} stopId - numeric tram stop id (string)
 * @returns {Promise<{ ids: string[], lastObservedAtMs: number, observationCount: number } | null>}
 */
export async function getObservedStopRoutes(stopId) {
  if (!stopId) return null;
  const key = `${KEYS.OBSERVED_STOP_ROUTES_PREFIX}tram:${stopId}`;
  const payload = await get(key);
  if (!payload || typeof payload !== 'object') return null;
  if (!Array.isArray(payload.ids)) return null;
  return {
    ids: payload.ids.slice(),
    lastObservedAtMs: typeof payload.lastObservedAtMs === 'number' ? payload.lastObservedAtMs : 0,
    observationCount: typeof payload.observationCount === 'number' ? payload.observationCount : 0,
  };
}

/**
 * v5.15.7 CC-FIX-2b: record a stop-level observation of route short-names
 * serving a tram stop. Call with the deduplicated set of route short-
 * names seen in stop-level (T1–T4) feed entries for the given stop in
 * a single request.
 *
 * Write-gating: when the incoming sorted set matches the stored sorted
 * set exactly, the write is skipped and the function returns false.
 * Steady-state cost is zero KV writes per request. When the sets differ
 * (first observation, new route appears at the stop, cancelled route
 * disappears) a fresh payload is written with:
 *   ids: sorted-dedup of the incoming set (replaces stored)
 *   lastObservedAtMs: Date.now()
 *   observationCount: stored.observationCount + 1 (or 1 on first write)
 *
 * observationCount is consumed by src/data/gtfs-static.js::
 * getRoutesServingTramStop as a confidence gate — the corridor prefers
 * the runtime accumulator only when >= 2 independent confirmations have
 * landed, so a single spurious stop-level match does not over-narrow
 * the corridor on its first appearance.
 *
 * Return value semantics: `true` iff the write gate was CLEARED — the
 * incoming set differed from the stored set and `set(...)` was called.
 * `false` iff the gate blocked (incoming matched stored) or the inputs
 * were unusable (empty set, null stopId). The boolean is independent of
 * whether the underlying storage backend succeeded: in in-memory
 * fallback mode the returned boolean still reflects gate decision, not
 * persistence.
 *
 * @param {string} stopId - numeric tram stop id (string)
 * @param {string[]} routeShortNames - deduplicated or not; this helper sorts+dedups
 * @returns {Promise<boolean>} true iff the write gate was cleared (set was attempted)
 */
export async function recordObservedStopRoutes(stopId, routeShortNames) {
  if (!stopId) return false;
  if (!Array.isArray(routeShortNames) || routeShortNames.length === 0) return false;
  const sortedIncoming = Array.from(
    new Set(routeShortNames.filter(n => n != null && n !== '').map(String))
  ).sort();
  if (sortedIncoming.length === 0) return false;
  const key = `${KEYS.OBSERVED_STOP_ROUTES_PREFIX}tram:${stopId}`;
  const existing = await get(key);
  const existingIds = existing && typeof existing === 'object' && Array.isArray(existing.ids)
    ? existing.ids
    : [];
  const existingSorted = Array.from(new Set(existingIds.map(String))).sort();
  if (existingSorted.length === sortedIncoming.length
      && existingSorted.every((v, i) => v === sortedIncoming[i])) {
    // Write-gate hit: incoming set matches stored set exactly.
    return false;
  }
  const existingCount = existing && typeof existing === 'object'
    && typeof existing.observationCount === 'number'
    ? existing.observationCount
    : 0;
  const payload = {
    ids: sortedIncoming,
    lastObservedAtMs: Date.now(),
    observationCount: existingCount + 1,
  };
  await set(key, payload);
  return true;
}

export default {
  getClient,
  getTransitApiKey,
  setTransitApiKey,
  getGoogleApiKey,
  setGoogleApiKey,
  getUserState,
  setUserState,
  getPreferences,
  setPreferences,
  getDeviceStatus,
  setDeviceStatus,
  getStorageStatus,
  getSetupComplete,
  setSetupComplete,
  getStationOverrides,
  setStationOverrides,
  getPreferredTramRoute,
  setPreferredTramRoute,
  getPreferredTramStop,
  setPreferredTramStop,
  getPreferredTramRoutes,
  setPreferredTramRoutes,
  getTramRouteCandidate,
  setTramRouteCandidate,
  getPreferredTrainLine,
  setPreferredTrainLine,
  getPreferredTrainStation,
  setPreferredTrainStation,
  getV591MigrationDone,
  setV591MigrationDone,
  getV594MigrationDone,
  setV594MigrationDone,
  getV596MigrationDone,
  setV596MigrationDone,
  getV598HomeCoordMigrationDone,
  setV598HomeCoordMigrationDone,
  getPrefsEpoch,
  bumpPrefsEpoch,
  computeContextFingerprint,
  getPreferredRouteIds,
  setPreferredRouteIds,
  getPreferredAlightingStopIds,
  setPreferredAlightingStopIds,
  getObservedStopRoutes,
  recordObservedStopRoutes,
  KEYS
};

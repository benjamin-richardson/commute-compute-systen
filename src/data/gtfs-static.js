/**
 * Copyright (c) 2026 Angus Bergman
 * SPDX-License-Identifier: AGPL-3.0-or-later
 * Dual-licensed under AGPL-3.0 and commercial terms — see LICENSE
 */


// gtfs-static.js
import fs from "fs";
import path from "path";
import AdmZip from "adm-zip";
import { parse } from "csv-parse/sync";
import {
  VIC_METRO_STATIONS,
  VIC_TRAM_STOPS,
  VIC_BUS_STOPS,
  VIC_SUBURB_STOPS,
  VIC_TRAM_STOP_ROUTES,
} from "./vic/gtfs-reference.js";
import { getObservedStopRoutes } from "./kv-preferences.js";

const GTFS_ZIP = path.resolve("data/gtfs/gtfs.zip");

export function tryLoadStops() {
  try {
    if (!fs.existsSync(GTFS_ZIP)) return { stops: [], platformsByParent: new Map(), stopsByName: new Map() };
    const zip = new AdmZip(GTFS_ZIP);
    const entry = zip.getEntry("stops.txt");
    if (!entry) return { stops: [], platformsByParent: new Map(), stopsByName: new Map() };

    const content = entry.getData().toString("utf8");
    const rows = parse(content, { columns: true, skip_empty_lines: true });

    const platformsByParent = new Map();
    const stopsByName = new Map();

    for (const r of rows) {
      // Normalize whitespace in names for matching
      const nm = (r.stop_name || "").trim();
      if (nm) stopsByName.set(nm.toLowerCase(), r);
      if (r.parent_station) {
        if (!platformsByParent.has(r.parent_station)) platformsByParent.set(r.parent_station, []);
        platformsByParent.get(r.parent_station).push(r);
      }
    }

    return { stops: rows, platformsByParent, stopsByName };
  } catch (e) {
    // GTFS static load failed silently
    return { stops: [], platformsByParent: new Map(), stopsByName: new Map() };
  }
}

/**
 * Resolve user's origin station parent + preferred platform stop_id list using stops.txt
 * Station name should be configured via admin panel Journey Planner
 */
export function resolveOriginStationIds(cfg, gtfs) {
  const preferredPlatformCode = cfg?.stations?.origin?.preferredPlatformCode || null;
  const stationName = cfg?.stations?.origin?.name || null;
  let parentStopId = cfg?.stations?.origin?.parentStopId || null;

  // If parentStopId not configured, look up by station name (no parent)
  if (!parentStopId && stationName && gtfs?.stops?.length) {
    const station = gtfs.stops.find(s =>
      (s.stop_name || "").toLowerCase() === stationName.toLowerCase() && !s.parent_station
    );
    parentStopId = station?.stop_id || null;
  }

  const platforms = parentStopId ? (gtfs.platformsByParent.get(parentStopId) || []) : [];
  const preferredPlatform = preferredPlatformCode
    ? platforms.find(p => (p.platform_code || "").trim() === preferredPlatformCode)
    : null;

  return {
    parentStopId,
    preferredPlatformStopId: preferredPlatform?.stop_id || null,
    allPlatformStopIds: platforms.map(p => p.stop_id)
  };
}

// Alias for backward compatibility
export const resolveSouthYarraIds = resolveOriginStationIds;

/**
 * v5.15.3 AA-FIX-2: normalise a station or stop name for fuzzy matching.
 *
 * Trims whitespace, lowercases, strips the trailing "Station" / "Stn" token
 * commonly appended by journey-planner output, and collapses punctuation.
 * Never alters the user-visible name on the leg — normalisation is local to
 * the lookup helper.
 */
function normaliseStationName(name) {
  if (!name || typeof name !== "string") return "";
  return name
    .toLowerCase()
    .replace(/\bstations?\b/g, "")
    .replace(/\bstn\.?\b/g, "")
    .replace(/[^\w\s]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

// Lazy-built reverse-lookup caches: normalised name → stop_id.
let _metroStationsByName = null;
let _tramStopsByName = null;
let _busStopsByName = null;
// v5.15.4 AA-FIX-2b-2: cross-modal station-name → tram stop id cache.
// Keys in VIC_SUBURB_STOPS are already lowercased-station-name-without-"Station"
// suffix — exactly what normaliseStationName produces. No second normalisation
// pass required.
let _tramByStationName = null;

function buildMetroStationsByName() {
  const map = new Map();
  for (const entry of Object.values(VIC_METRO_STATIONS)) {
    const key = normaliseStationName(entry?.name);
    if (!key) continue;
    // Prefer the first platform stop_id — that's the GTFS-RT-matching id.
    const platforms = Array.isArray(entry.platforms) ? entry.platforms : [];
    if (platforms.length === 0) continue;
    if (!map.has(key)) map.set(key, platforms[0]);
  }
  return map;
}

function buildSimpleStopsByName(stopMap) {
  const map = new Map();
  for (const [stopId, name] of Object.entries(stopMap || {})) {
    const key = normaliseStationName(name);
    if (!key) continue;
    if (!map.has(key)) map.set(key, stopId);
  }
  return map;
}

// v5.15.4 AA-FIX-2b-2: cross-modal suburb → mode-specific stop_id.
// VIC_SUBURB_STOPS keys are already normalised (lowercased station name with
// "Station" stripped). `field` is "tram" or "bus".
function buildSuburbStopsByField(field) {
  const map = new Map();
  for (const [suburbKey, entry] of Object.entries(VIC_SUBURB_STOPS || {})) {
    const stopId = entry?.[field];
    if (!stopId) continue;
    if (!map.has(suburbKey)) map.set(suburbKey, stopId);
  }
  return map;
}

/**
 * v5.15.3 AA-FIX-2: resolve a station or stop name to a GTFS stop_id using
 * the generated static reference data. Train legs on the degenerate path
 * carry only a `destinationStopName` string — nested Tier 3 reads of
 * `destinationStation.stopId` etc. are null on this journey shape. Tier 4
 * of `deriveAcceptableAlightingStopIds` consumes this helper to close the
 * last fallback gap.
 *
 * No hardcoded name tables: the lookup walks the auto-generated
 * VIC_METRO_STATIONS / VIC_TRAM_STOPS / VIC_BUS_STOPS maps which are
 * regenerated from Transport Victoria static GTFS.
 *
 * @param {string} name — station or stop name (e.g. "Flinders Street",
 *   "Flinders Street Station")
 * @param {string} routeType — the leg's type: "train" | "tram" | "bus"
 * @returns {string|null} GTFS stop_id or null if no match.
 */
export function lookupStationIdByName(name, routeType) {
  const key = normaliseStationName(name);
  if (!key) return null;
  if (routeType === "train") {
    if (!_metroStationsByName) _metroStationsByName = buildMetroStationsByName();
    return _metroStationsByName.get(key) || null;
  }
  if (routeType === "tram") {
    // v5.15.4 AA-FIX-2b-2: VIC_TRAM_STOPS keys follow a
    // "Street Name/Cross Street #stopNumber" convention that does NOT match
    // station-name strings. When a tram leg alights at a super-stop
    // co-located with a station (e.g. a work-side terminus), the cross-modal
    // VIC_SUBURB_STOPS map carries the canonical tram stop id under .tram —
    // read it as a cross-modal fallback rather than inlining a name-to-id
    // table.
    if (!_tramStopsByName) _tramStopsByName = buildSimpleStopsByName(VIC_TRAM_STOPS);
    const direct = _tramStopsByName.get(key);
    if (direct) return direct;
    if (!_tramByStationName) _tramByStationName = buildSuburbStopsByField("tram");
    return _tramByStationName.get(key) || null;
  }
  if (routeType === "bus" || routeType === "vline") {
    if (!_busStopsByName) _busStopsByName = buildSimpleStopsByName(VIC_BUS_STOPS);
    return _busStopsByName.get(key) || null;
  }
  return null;
}

/**
 * v5.15.7 CC-FIX-2c: resolve the set of routes that physically serve a
 * tram stop, combining the static GTFS-derived reverse index with the
 * runtime observation accumulator and falling through to a
 * "corridor unknown" sentinel when neither has data for this stop.
 *
 * Priority:
 *   1. VIC_TRAM_STOP_ROUTES[stopId] — from extended-GTFS generator input
 *      (v5.15.7 CC-FIX-2a). Authoritative when populated.
 *   2. getObservedStopRoutes(stopId) — runtime KV accumulator populated
 *      from stop-level (T1–T4) GTFS-RT observations. Used when
 *      observationCount >= 2 (two independent confirmations) to avoid
 *      over-narrowing on a single spurious match.
 *   3. { ids: [], source: 'none' } — corridor unknown. Callers interpret
 *      this as "defer to the engine stamp / plural-pref set" rather
 *      than narrowing with an empty set.
 *
 * @param {string} stopId - numeric tram stop id (string)
 * @returns {Promise<{ ids: string[], source: 'static-gtfs' | 'observed-kv' | 'none' }>}
 */
export async function getRoutesServingTramStop(stopId) {
  if (!stopId) return { ids: [], source: 'none' };

  // Tier 1: static GTFS-derived map, if populated.
  const staticIds = VIC_TRAM_STOP_ROUTES && VIC_TRAM_STOP_ROUTES[stopId];
  if (Array.isArray(staticIds) && staticIds.length > 0) {
    return { ids: staticIds.slice(), source: 'static-gtfs' };
  }

  // Tier 2: runtime KV accumulator. Confidence gate: require at least two
  // independent stop-level observations before using the accumulator to
  // narrow the corridor — a single spurious stop-level match should not
  // over-constrain the cascade.
  try {
    const observed = await getObservedStopRoutes(stopId);
    if (observed
        && Array.isArray(observed.ids)
        && observed.ids.length > 0
        && observed.observationCount >= 2) {
      return { ids: observed.ids.slice(), source: 'observed-kv' };
    }
  } catch {
    // KV unavailable — fall through to 'none'. Never throws.
  }

  return { ids: [], source: 'none' };
}

/**
 * v5.15.8 CC-FIX-8E-2: resolve a train line's display name from its GTFS
 * routeId. Used by the display-layer line-name prefix cascade in
 * `api/commutecompute.js` (subtitle + title tier chain:
 * `leg.lineName → leg._engineLineName → lookupTrainLineName(leg.routeId)
 *  → generic "Train"`). Phase 4.3 12:05am founder device photo rendered
 * `"Train to <Destination>"` because all of `leg.lineName`,
 * `leg._engineLineName` were null on a TIMETABLE-mode train leg; this
 * helper closes the third tier so the subtitle carries a line-name prefix
 * whenever the routeId matches a known Melbourne Metro or V/Line code.
 *
 * Line-code table mirrors `METRO_LINE_NAMES` / `VLINE_LINE_NAMES` in
 * `src/services/opendata-client.js` — duplicated here rather than
 * imported to avoid a cross-directory services→data dependency. Slated
 * for consolidation to a shared `src/data/vic/line-names.js` in v5.16.0.
 *
 * @param {string|null|undefined} routeId - e.g. "aus:vic:vic-02-FKN:"
 * @returns {string|null} Line display name or null if no match.
 */
const _TRAIN_LINE_NAMES = {
  SHM: 'Sandringham', SAM: 'Sandringham', FKN: 'Frankston', PKM: 'Pakenham',
  CBE: 'Cranbourne', BEG: 'Belgrave', LIL: 'Lilydale', GWY: 'Glen Waverley',
  ALM: 'Alamein', HBE: 'Hurstbridge', SUY: 'Sunbury', CGB: 'Craigieburn',
  UFD: 'Upfield', WER: 'Werribee', WIL: 'Williamstown', MDD: 'Mernda',
  GEL: 'Geelong', BAL: 'Ballarat', BEN: 'Bendigo', GIP: 'Gippsland',
  SEY: 'Seymour', ART: 'Ararat', MBR: 'Maryborough', SWH: 'Swan Hill',
  ECH: 'Echuca', ALB: 'Albury', WAR: 'Warrnambool', TRA: 'Traralgon',
  BAW: 'Bairnsdale', EPC: 'Epsom', SHE: 'Shepparton',
};

export function lookupTrainLineName(routeId) {
  if (!routeId || typeof routeId !== 'string') return null;
  const match = routeId.match(/vic-0[23]-([A-Z]+)/);
  if (!match) return null;
  return _TRAIN_LINE_NAMES[match[1]] || null;
}

/**
 * v5.15.10 CC-FIX-10A-1 — reverse lookup of the line code for a given
 * display name. The forward map `_TRAIN_LINE_NAMES` is many-to-one
 * (e.g. `SHM` and `SAM` both render as `Sandringham`), so a
 * case-insensitive scan returns the first matching code. The caller
 * (api/commutecompute.js `legLineNamePassesCityLoop`) only needs to
 * distinguish Flinders-only line codes from City Loop–serving codes,
 * so any consistent code for the matching name is sufficient.
 *
 * Returns null when no code matches the name — the caller falls through
 * permissively in that case.
 *
 * @param {string|null|undefined} lineName - e.g. "Sandringham"
 * @returns {string|null} Line code or null if not found.
 */
const _TRAIN_LINE_CODES_BY_NAME = (() => {
  const map = new Map();
  for (const code in _TRAIN_LINE_NAMES) {
    const name = _TRAIN_LINE_NAMES[code];
    if (!name) continue;
    const key = name.toLowerCase();
    if (!map.has(key)) map.set(key, code);
  }
  return map;
})();

export function getTrainLineCodeFromName(lineName) {
  if (!lineName || typeof lineName !== 'string') return null;
  return _TRAIN_LINE_CODES_BY_NAME.get(lineName.toLowerCase().trim()) || null;
}

/**
 * v5.15.8 CC-FIX-8E-3: estimate the line cardinality (i.e. count of
 * distinct transit lines) serving a station from GTFS-static reference
 * data. The shipping `data/gtfs/gtfs.zip` carries only `stops.txt` (the
 * feeds that would let us JOIN stops × stop_times × trips × routes are
 * pulled in live rather than committed to the repo), so a direct line
 * count is unavailable at request time.
 *
 * Platform count is a defensible proxy: single-line intermediate stops
 * in the Melbourne metro network carry 1–2 platforms, while multi-line
 * interchange stations carry 3+ (e.g. Flinders Street, Richmond, Caulfield,
 * Footscray). A stopId argument resolves against either the station
 * record (parent) or a child platform, reading the `platforms` array
 * from `VIC_METRO_STATIONS` populated at build time from the reference
 * feed. When no match is found, returns 0 — the caller's diagnostic
 * surface distinguishes "unknown" from "known single-line".
 *
 * This helper is intentionally synchronous and O(1) over the station set
 * so it can run on the hot path during train-leg diagnostic emission.
 * No hardcoded station names — lookups walk the module-level
 * `VIC_METRO_STATIONS` map derived from GTFS reference data at build time.
 *
 * @param {string|null|undefined} stopId - Platform or parent station id
 * @returns {number} Estimated line cardinality (platform count) or 0.
 */
export function getStopLineCardinality(stopId) {
  if (!stopId || typeof stopId !== 'string') return 0;
  const id = String(stopId);
  // Scan the station map. Metro reference entries are keyed by 3-letter
  // codes; each carries a `platforms: [stop_id,...]` array. A match on
  // the parent key or any child platform id resolves the cardinality.
  for (const code in VIC_METRO_STATIONS) {
    const st = VIC_METRO_STATIONS[code];
    if (!st || !Array.isArray(st.platforms)) continue;
    if (st.platforms.includes(id)) {
      return st.platforms.length;
    }
  }
  return 0;
}

/** Build a set of stop_ids representing CBD targets (names → ids) */
export function buildTargetStopIdSet(gtfs, names = []) {
  const set = new Set();
  if (!gtfs?.stops?.length || !names?.length) return set;

  // 1) Try exact station name matches, include all their child platforms
  for (const want of names) {
    const key = (want || "").toLowerCase().trim();
    if (!key) continue;

    // Find station records (no parent) matching the name
    const stations = gtfs.stops.filter(s => !s.parent_station && (s.stop_name || "").toLowerCase() === key);

    for (const st of stations) {
      set.add(st.stop_id);
      const children = gtfs.platformsByParent.get(st.stop_id) || [];
      for (const ch of children) set.add(ch.stop_id);
    }

    // 2) As a fallback, add any stop whose name equals the desired name directly
    const direct = gtfs.stops.filter(s => (s.stop_name || "").toLowerCase() === key);
    for (const s of direct) set.add(s.stop_id);
  }

  return set;
}

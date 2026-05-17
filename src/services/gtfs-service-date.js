// Copyright (c) 2026 Angus Bergman
// SPDX-License-Identifier: AGPL-3.0-or-later
// Dual-licensed under AGPL-3.0 and commercial terms — see LICENSE

/**
 * gtfs-service-date — GTFS service-date model for CC v5.17.0.
 *
 * The OpenTripPlanner / Google Transit / Transit-app canonical pattern: operate
 * in **GTFS service-date space**, not wall-clock date space. A request for
 * "tomorrow 06:30" resolves to the service date covering tomorrow's local date
 * in the agency timezone; routing runs against that day's TripPattern set;
 * countdowns are derived at render-time as `displayed = absoluteMs - now`.
 *
 * The structural fix for ALL today-anchored countdown bugs (v5.16.16-19 had FIX-1,
 * FIX-R4, FIX-S1, FIX-S5, FIX-S6 all addressing fragments of this).
 *
 * Service-day boundary follows the GTFS spec convention: a "day" runs from local
 * midnight until the last service before the next day's first service (with a
 * 3-hour gap rule for late-night services per the Transit-app reference).
 *
 * For Victoria the agency timezone is Australia/Melbourne. Other deployments
 * configure their timezone via setup-wizard; the predicate is unchanged.
 */

const SERVICE_DAY_GAP_MIN = 180; // minutes; standard 3-hour gap

/**
 * Format a date in YYYYMMDD form (the GTFS service_date format) using the
 * given timezone. Pure: no side effects.
 */
function formatServiceDate(date, timezone) {
  const fmt = new Intl.DateTimeFormat('en-CA', {
    timeZone: timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  });
  const parts = fmt.formatToParts(date);
  const y = parts.find(p => p.type === 'year')?.value || '';
  const m = parts.find(p => p.type === 'month')?.value || '';
  const d = parts.find(p => p.type === 'day')?.value || '';
  return `${y}${m}${d}`;
}

/**
 * Get the local hour (0-23) for a date in a timezone. Pure.
 */
function localHour(date, timezone) {
  const fmt = new Intl.DateTimeFormat('en-AU', {
    timeZone: timezone,
    hourCycle: 'h23',
    hour: '2-digit',
  });
  const parts = fmt.formatToParts(date);
  const h = parts.find(p => p.type === 'hour')?.value || '0';
  return parseInt(h, 10);
}

/**
 * Resolve the service date for a given moment in time + agency timezone.
 *
 * GTFS convention: a service running 23:50 → 00:30 belongs to the day on which
 * it STARTED. So a query at 00:15 with the journey being a 06:30 service should
 * use today's service_date, not yesterday's. The 3-hour gap rule (Transit/Google)
 * handles the late-night services that span the calendar-day boundary.
 *
 * @param {Date|number} when - moment in time
 * @param {string} timezone - IANA timezone (default Australia/Melbourne)
 * @returns {string} YYYYMMDD service date
 */
export function resolveServiceDate(when, timezone = 'Australia/Melbourne') {
  const date = (when instanceof Date) ? when : new Date(when);
  const hour = localHour(date, timezone);
  // If we're in the early-morning gap window (00:00–02:59 local), the service
  // belongs to the previous calendar day per GTFS convention.
  if (hour < SERVICE_DAY_GAP_MIN / 60) {
    const yesterday = new Date(date.getTime() - 24 * 3600 * 1000);
    return formatServiceDate(yesterday, timezone);
  }
  return formatServiceDate(date, timezone);
}

/**
 * Whether two moments fall on different service dates in the given timezone.
 * The deterministic predicate for "this leg is on tomorrow's service" used to
 * replace v5.16.16-19's `_tomorrowScheduledDeparture` flag patches.
 */
export function isCrossServiceDate(whenA, whenB, timezone = 'Australia/Melbourne') {
  if (!Number.isFinite(whenA) && !(whenA instanceof Date)) return null;
  if (!Number.isFinite(whenB) && !(whenB instanceof Date)) return null;
  const a = resolveServiceDate(whenA, timezone);
  const b = resolveServiceDate(whenB, timezone);
  return a !== b;
}

/**
 * Local-date midnight epoch ms for a service date in a timezone. Used as the
 * anchor for absolute-timestamp computation (`midnight + offsetSeconds`).
 *
 * @param {string} serviceDate - YYYYMMDD
 * @param {string} timezone - IANA timezone
 * @returns {number} epoch ms of local midnight on serviceDate
 */
export function serviceDateMidnightMs(serviceDate, timezone = 'Australia/Melbourne') {
  if (typeof serviceDate !== 'string' || !/^\d{8}$/.test(serviceDate)) return null;
  const y = parseInt(serviceDate.slice(0, 4), 10);
  const m = parseInt(serviceDate.slice(4, 6), 10);
  const d = parseInt(serviceDate.slice(6, 8), 10);
  // Build a UTC date for the ymd, then offset by the timezone's offset on that day.
  const utcMidnight = Date.UTC(y, m - 1, d, 0, 0, 0);
  // Determine the timezone's offset on that date by formatting + parsing back.
  // We use Intl.DateTimeFormat with timeZone to get the local hour for utcMidnight,
  // then compute the offset.
  const localFmt = new Intl.DateTimeFormat('en-AU', {
    timeZone: timezone,
    hourCycle: 'h23',
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
  });
  const parts = localFmt.formatToParts(new Date(utcMidnight));
  const lY = parseInt(parts.find(p => p.type === 'year')?.value || '0', 10);
  const lM = parseInt(parts.find(p => p.type === 'month')?.value || '0', 10);
  const lD = parseInt(parts.find(p => p.type === 'day')?.value || '0', 10);
  const lH = parseInt(parts.find(p => p.type === 'hour')?.value || '0', 10);
  // If formatting utcMidnight in tz gives a different ymd, the tz is offset.
  // Compute true local midnight by subtracting/adding the offset.
  const localAsIfUtcMs = Date.UTC(lY, lM - 1, lD, lH, 0, 0);
  const offsetMs = localAsIfUtcMs - utcMidnight;
  return utcMidnight - offsetMs;
}

/**
 * Determine whether an epoch ms timestamp falls on a given service date in a
 * timezone. Used by the catchable-list filter to drop departures that aren't
 * on the journey's resolved service date (e.g. today's catchable when the
 * journey is tomorrow-mode).
 */
export function isMsOnServiceDate(epochMs, serviceDate, timezone = 'Australia/Melbourne') {
  if (!Number.isFinite(epochMs) || typeof serviceDate !== 'string') return null;
  return resolveServiceDate(epochMs, timezone) === serviceDate;
}

/**
 * Render a countdown in minutes from now to an absolute departure ms, BUT
 * return null when the departure is on a different service date than now.
 * The structural replacement for the FIX-S1 / FIX-R4 / FIX-S5 flag chain.
 */
export function countdownMinutesOrNull(departureMs, nowMs, timezone = 'Australia/Melbourne') {
  if (!Number.isFinite(departureMs) || !Number.isFinite(nowMs)) return null;
  if (isCrossServiceDate(departureMs, nowMs, timezone)) return null;
  return Math.round((departureMs - nowMs) / 60000);
}

// Copyright (c) 2026 Angus Bergman
// SPDX-License-Identifier: AGPL-3.0-or-later
// Licensed under AGPL-3.0
//
// v5.14.1 (BK) — prose-fallback temporal gate for GTFS-RT disruptions.
//
// The PTV GTFS-RT feed frequently omits the `active_period` TimeRange on
// planned-works alerts; the temporal scope lives only in the prose
// `description` (e.g. "9pm to 4am each night, Monday 20 April to Wednesday
// 22 April"). The v5.14.0 BA gate's permissive default therefore admitted
// such alerts on days/times they did not actually apply, surfacing a
// Mon–Wed night-works alert on a Sunday PM commute.
//
// This module provides a conservative regex-based fallback:
//   parseTemporalScope(title, description)
//     → { daysOfWeek, timeWindow, dateRange, matchedPhrases }
//   isTemporallyActive(scope, nowUnixSec, timeZone)
//     → { active, reason }
//
// Design invariants:
//   - Prose parsing is lossy. Any scope whose partial fields ALL come back
//     `null` falls through to `{ active: true, reason: 'no-scope-parsed' }`
//     — preserves the v5.14.0 BA permissive default.
//   - A scope drops the alert ONLY when at least one partial scope was
//     parsed AND explicitly excludes `now`.
//   - Day-of-week and time-of-day are evaluated in the alert's native
//     timezone (typically Australia/Melbourne), not UTC, to avoid DST
//     edge cases at the April/October boundaries.
//   - Year rollover: an "April" reference with no year is interpreted as
//     the current year; if that parses > 6 months in the past, roll to
//     next year.

const MONTHS = {
  jan: 0, january: 0,
  feb: 1, february: 1,
  mar: 2, march: 2,
  apr: 3, april: 3,
  may: 4,
  jun: 5, june: 5,
  jul: 6, july: 6,
  aug: 7, august: 7,
  sep: 8, september: 8, sept: 8,
  oct: 9, october: 9,
  nov: 10, november: 10,
  dec: 11, december: 11
};

const DAY_NAME_TO_BIT = {
  monday: 0, mon: 0,
  tuesday: 1, tue: 1, tues: 1,
  wednesday: 2, wed: 2,
  thursday: 3, thu: 3, thur: 3, thurs: 3,
  friday: 4, fri: 4,
  saturday: 5, sat: 5,
  sunday: 6, sun: 6
};

const ALL_DAYS_MASK = 0b1111111;
const WEEKDAY_MASK = 0b0011111; // Mon..Fri bits 0..4
const WEEKEND_MASK = 0b1100000; // Sat,Sun bits 5..6

function setBit(mask, bit) { return mask | (1 << bit); }
function hasBit(mask, bit) { return (mask & (1 << bit)) !== 0; }

function buildRangeMask(startBit, endBit) {
  let mask = 0;
  if (endBit >= startBit) {
    for (let b = startBit; b <= endBit; b++) mask = setBit(mask, b);
  } else {
    // wrap e.g. Fri..Mon
    for (let b = startBit; b <= 6; b++) mask = setBit(mask, b);
    for (let b = 0; b <= endBit; b++) mask = setBit(mask, b);
  }
  return mask;
}

/**
 * Parse day-of-week scope from prose.
 * Returns 7-bit mask (Mon=0..Sun=6) or null when nothing matched.
 */
function parseDayOfWeek(text, matched) {
  const lower = text.toLowerCase();

  // "weekdays" / "weekends"
  if (/\bweekdays?\b/.test(lower)) { matched.push('weekdays'); return WEEKDAY_MASK; }
  if (/\bweekends?\b/.test(lower)) { matched.push('weekends'); return WEEKEND_MASK; }

  // "every day" / "daily" / "each night" (treat as all-days)
  if (/\b(every\s*day|daily|each\s*night|every\s*night)\b/.test(lower)) {
    matched.push('all-days');
    return ALL_DAYS_MASK;
  }

  // "Monday to Wednesday" / "Mon–Wed" / "Mon-Wed"
  const rangeRe = /\b(monday|mon|tuesday|tue|tues|wednesday|wed|thursday|thu|thurs|thur|friday|fri|saturday|sat|sunday|sun)\s*(?:to|-|–|through)\s*(monday|mon|tuesday|tue|tues|wednesday|wed|thursday|thu|thurs|thur|friday|fri|saturday|sat|sunday|sun)\b/gi;
  const rangeMatch = rangeRe.exec(lower);
  if (rangeMatch) {
    const a = DAY_NAME_TO_BIT[rangeMatch[1]];
    const b = DAY_NAME_TO_BIT[rangeMatch[2]];
    if (a != null && b != null) {
      matched.push(`dow-range:${rangeMatch[1]}-${rangeMatch[2]}`);
      return buildRangeMask(a, b);
    }
  }

  // Comma/conjunction list: "Monday, Tuesday and Wednesday"
  const listRe = /\b((?:monday|mon|tuesday|tue|tues|wednesday|wed|thursday|thu|thurs|thur|friday|fri|saturday|sat|sunday|sun)(?:\s*,\s*|\s+and\s+|\s*&\s*)){1,}(?:monday|mon|tuesday|tue|tues|wednesday|wed|thursday|thu|thurs|thur|friday|fri|saturday|sat|sunday|sun)\b/gi;
  const listMatch = listRe.exec(lower);
  if (listMatch) {
    const parts = listMatch[0].split(/\s*,\s*|\s+and\s+|\s*&\s*/).map(p => p.trim()).filter(Boolean);
    let mask = 0;
    const used = [];
    for (const p of parts) {
      const bit = DAY_NAME_TO_BIT[p];
      if (bit != null) { mask = setBit(mask, bit); used.push(p); }
    }
    if (mask !== 0) {
      matched.push(`dow-list:${used.join(',')}`);
      return mask;
    }
  }

  // Single day mention — only treat as scope when paired with a time-window
  // indicator ("on Sunday", "Sundays only"). Avoid over-matching a stray
  // "Monday" that's part of a longer phrase that already matched above.
  const singleOnRe = /\b(?:on|only\s+on|every)\s+(monday|mon|tuesday|tue|tues|wednesday|wed|thursday|thu|thurs|thur|friday|fri|saturday|sat|sunday|sun)s?\b/i;
  const singleMatch = singleOnRe.exec(lower);
  if (singleMatch) {
    const bit = DAY_NAME_TO_BIT[singleMatch[1].toLowerCase()];
    if (bit != null) {
      matched.push(`dow-single:${singleMatch[1].toLowerCase()}`);
      return 1 << bit;
    }
  }

  return null;
}

/**
 * Parse a clock expression into minute-of-day [0..1440).
 * Accepts: "9pm", "9 pm", "9:30pm", "21:00", "4am", "midnight", "noon".
 */
function parseClockToMinutes(s) {
  if (!s) return null;
  const t = s.toLowerCase().trim();
  if (t === 'midnight') return 0;
  if (t === 'noon' || t === 'midday') return 12 * 60;
  // 24-hour HH:MM
  const m24 = /^(\d{1,2}):(\d{2})$/.exec(t);
  if (m24) {
    const h = parseInt(m24[1], 10), m = parseInt(m24[2], 10);
    if (h >= 0 && h <= 23 && m >= 0 && m <= 59) return h * 60 + m;
  }
  // 12-hour with optional minutes
  const m12 = /^(\d{1,2})(?::(\d{2}))?\s*(am|pm)$/.exec(t);
  if (m12) {
    let h = parseInt(m12[1], 10);
    const m = m12[2] ? parseInt(m12[2], 10) : 0;
    const ap = m12[3];
    if (h < 1 || h > 12 || m < 0 || m > 59) return null;
    if (ap === 'am') h = (h === 12) ? 0 : h;
    else h = (h === 12) ? 12 : h + 12;
    return h * 60 + m;
  }
  return null;
}

/**
 * Parse a time-of-day window from prose.
 * Returns { startMinOfDay, endMinOfDay } where start may be > end (wrap).
 * Null if nothing matches.
 */
function parseTimeWindow(text, matched) {
  const lower = text.toLowerCase();

  // "overnight" or "each night"/"every night" (without an explicit range)
  // — treat as 21:00..05:00.
  if (/\bovernight\b/.test(lower)) {
    matched.push('overnight');
    return { startMinOfDay: 21 * 60, endMinOfDay: 5 * 60 };
  }

  // "X to Y" / "X until Y" / "X - Y" / "between X and Y"
  // Time tokens: \d{1,2}(:\d{2})?\s*(am|pm) | \d{1,2}:\d{2} | midnight | noon | midday
  const timeTok = '(\\d{1,2}(?::\\d{2})?\\s*(?:am|pm)|\\d{1,2}:\\d{2}|midnight|noon|midday)';

  const betweenRe = new RegExp(`between\\s+${timeTok}\\s+and\\s+${timeTok}`, 'i');
  const toRe = new RegExp(`${timeTok}\\s*(?:to|until|-|–)\\s*${timeTok}`, 'i');

  let m = betweenRe.exec(lower) || toRe.exec(lower);
  if (m) {
    const s = parseClockToMinutes(m[1]);
    const e = parseClockToMinutes(m[2]);
    if (s != null && e != null) {
      matched.push(`time-window:${m[1]}-${m[2]}`);
      return { startMinOfDay: s, endMinOfDay: e };
    }
  }

  return null;
}

/**
 * Parse a date range like "Monday 20 April to Wednesday 22 April" or
 * "20–22 April 2026" or "from 2 May to 4 May".
 * Returns { startUnixSec, endUnixSec } (day-level, local midnight) or null.
 *
 * Year is inferred from `nowUnixSec`; if the computed start is > 6 months
 * in the past, roll forward by one year.
 */
function parseDateRange(text, nowUnixSec, timeZone, matched) {
  const lower = text.toLowerCase();
  const monthPat = Object.keys(MONTHS).join('|');

  // Pattern A: "<optional day-name> DAY MONTH [YEAR] to <optional day-name> DAY MONTH [YEAR]"
  const patA = new RegExp(
    `(?:(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday|mon|tue|tues|wed|thu|thur|thurs|fri|sat|sun)\\s+)?(\\d{1,2})\\s+(${monthPat})(?:\\s+(\\d{4}))?\\s*(?:to|until|-|–|through)\\s*(?:(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday|mon|tue|tues|wed|thu|thur|thurs|fri|sat|sun)\\s+)?(\\d{1,2})\\s+(${monthPat})(?:\\s+(\\d{4}))?`,
    'i'
  );
  let m = patA.exec(lower);
  if (m) {
    const d1 = parseInt(m[1], 10), mo1 = MONTHS[m[2]], y1 = m[3] ? parseInt(m[3], 10) : null;
    const d2 = parseInt(m[4], 10), mo2 = MONTHS[m[5]], y2 = m[6] ? parseInt(m[6], 10) : null;
    const range = buildDateRange(d1, mo1, y1, d2, mo2, y2, nowUnixSec, timeZone);
    if (range) {
      matched.push(`date-range:${d1}${m[2]}-${d2}${m[5]}`);
      return range;
    }
  }

  // Pattern B: "DAY-DAY MONTH [YEAR]" → "20-22 April" or "20–22 April 2026"
  const patB = new RegExp(
    `(\\d{1,2})\\s*(?:-|–|to)\\s*(\\d{1,2})\\s+(${monthPat})(?:\\s+(\\d{4}))?`,
    'i'
  );
  m = patB.exec(lower);
  if (m) {
    const d1 = parseInt(m[1], 10), d2 = parseInt(m[2], 10);
    const mo = MONTHS[m[3]], y = m[4] ? parseInt(m[4], 10) : null;
    const range = buildDateRange(d1, mo, y, d2, mo, y, nowUnixSec, timeZone);
    if (range) {
      matched.push(`date-range:${d1}-${d2}${m[3]}`);
      return range;
    }
  }

  return null;
}

function buildDateRange(d1, mo1, y1Raw, d2, mo2, y2Raw, nowUnixSec, timeZone) {
  const nowParts = getLocalDateParts(nowUnixSec * 1000, timeZone);
  const nowYear = nowParts.year;
  let y1 = y1Raw != null ? y1Raw : nowYear;
  let y2 = y2Raw != null ? y2Raw : y1;

  // Year rollover: if the parsed start is > 6 months in the past, roll forward
  const startGuess = unixSecForLocalMidnight(y1, mo1, d1, timeZone);
  if (startGuess == null) return null;
  const sixMonthsSec = 182 * 24 * 3600;
  if (startGuess < nowUnixSec - sixMonthsSec) {
    y1 += 1;
    if (y2Raw == null) y2 = y1;
  }
  const startSec = unixSecForLocalMidnight(y1, mo1, d1, timeZone);
  const endSec = unixSecForLocalMidnight(y2, mo2, d2, timeZone);
  if (startSec == null || endSec == null) return null;
  // End-inclusive day → end-of-day
  const endOfDaySec = endSec + 24 * 3600 - 1;
  return { startUnixSec: startSec, endUnixSec: endOfDaySec };
}

/**
 * Convert local-midnight (year, month, day) in timeZone → Unix seconds.
 * Uses Intl to find the UTC offset at that wall-clock instant.
 */
function unixSecForLocalMidnight(year, month, day, timeZone) {
  if (!Number.isFinite(year) || !Number.isFinite(month) || !Number.isFinite(day)) return null;
  // Start from a UTC guess and iterate once to correct for the timezone offset.
  const utcGuessMs = Date.UTC(year, month, day, 0, 0, 0);
  const parts = getLocalDateParts(utcGuessMs, timeZone);
  // parts describes what "utcGuessMs" reads as in the target TZ. We want the
  // wall-clock (year,month,day,00:00) in the target TZ, so compute the delta.
  const wallGuessMs = Date.UTC(parts.year, parts.month, parts.day, parts.hour, parts.minute, parts.second);
  const offsetMs = wallGuessMs - utcGuessMs;
  return Math.floor((utcGuessMs - offsetMs) / 1000);
}

/**
 * Decompose an instant (ms since epoch) into local-time parts in `timeZone`.
 */
function getLocalDateParts(ms, timeZone) {
  const d = new Date(ms);
  const fmt = new Intl.DateTimeFormat('en-GB', {
    timeZone,
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false, weekday: 'short'
  });
  const parts = {};
  for (const p of fmt.formatToParts(d)) {
    if (p.type !== 'literal') parts[p.type] = p.value;
  }
  // weekday → bit: Monday=0..Sunday=6
  const wdMap = { Mon: 0, Tue: 1, Wed: 2, Thu: 3, Fri: 4, Sat: 5, Sun: 6 };
  return {
    year: parseInt(parts.year, 10),
    month: parseInt(parts.month, 10) - 1,
    day: parseInt(parts.day, 10),
    hour: parseInt(parts.hour === '24' ? '00' : parts.hour, 10),
    minute: parseInt(parts.minute, 10),
    second: parseInt(parts.second, 10),
    weekdayBit: wdMap[parts.weekday]
  };
}

/**
 * Parse temporal scope from an alert's title + description.
 */
export function parseTemporalScope(title, description, nowUnixSec, timeZone) {
  const matched = [];
  const combined = `${title || ''}\n${description || ''}`;
  const daysOfWeek = parseDayOfWeek(combined, matched);
  const timeWindow = parseTimeWindow(combined, matched);
  const dateRange = parseDateRange(combined, nowUnixSec, timeZone, matched);
  return { daysOfWeek, timeWindow, dateRange, matchedPhrases: matched };
}

/**
 * Given a parsed scope and a current instant, decide whether the alert
 * applies right now. Permissive default when no scope was parsed.
 */
export function isTemporallyActive(scope, nowUnixSec, timeZone) {
  const { daysOfWeek, timeWindow, dateRange } = scope || {};
  if (daysOfWeek == null && timeWindow == null && dateRange == null) {
    return { active: true, reason: 'no-scope-parsed' };
  }

  const parts = getLocalDateParts(nowUnixSec * 1000, timeZone);
  const nowMinOfDay = parts.hour * 60 + parts.minute;
  const nowDayBit = parts.weekdayBit;

  // Date range — evaluate first (most specific)
  if (dateRange != null) {
    if (nowUnixSec < dateRange.startUnixSec || nowUnixSec > dateRange.endUnixSec) {
      return { active: false, reason: 'dropped-date' };
    }
  }

  // Day-of-week
  if (daysOfWeek != null && !hasBit(daysOfWeek, nowDayBit)) {
    return { active: false, reason: 'dropped-dow' };
  }

  // Time-of-day window (may wrap past midnight)
  if (timeWindow != null) {
    const { startMinOfDay, endMinOfDay } = timeWindow;
    const inWindow = startMinOfDay <= endMinOfDay
      ? (nowMinOfDay >= startMinOfDay && nowMinOfDay <= endMinOfDay)
      : (nowMinOfDay >= startMinOfDay || nowMinOfDay <= endMinOfDay);
    if (!inWindow) {
      return { active: false, reason: 'dropped-time' };
    }
  }

  // All present scopes matched
  const activeReasons = [];
  if (dateRange != null) activeReasons.push('date');
  if (daysOfWeek != null) activeReasons.push('dow');
  if (timeWindow != null) activeReasons.push('time');
  if (activeReasons.length === 3) return { active: true, reason: 'all-three-match' };
  if (activeReasons.includes('date')) return { active: true, reason: 'active-date-match' };
  if (activeReasons.includes('dow'))  return { active: true, reason: 'active-dow-match' };
  return { active: true, reason: 'active-time-match' };
}

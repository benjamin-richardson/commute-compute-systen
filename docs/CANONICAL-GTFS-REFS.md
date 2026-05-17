<!--
Copyright (c) 2026 Angus Bergman
SPDX-License-Identifier: AGPL-3.0-or-later
Dual-licensed under AGPL-3.0 and commercial terms — see LICENSE
-->

# Canonical GTFS References for Commute Compute v5.17.0

This document is the authoritative spec map for the canonical GTFS sources that v5.17.0 (Phase 1 + Phase 2) implements against. Every architectural pattern in `src/services/gtfs-reachability.js`, `src/services/gtfs-service-date.js`, and `src/services/leg-timing-assertions.js` traces back to a published spec section. New engine work that extends or modifies these patterns MUST consult this doc before designing the change, and update the relevant section when shipping.

DEVELOPMENT-RULES §36 cross-references this document as the spec map.

## 1. GTFS-RT TripDescriptor — authoritative match key

**Source:** GTFS Realtime Reference, message `TripDescriptor` in `gtfs-realtime.proto` — https://gtfs.org/documentation/realtime/reference/#message-tripdescriptor

**Key fields:**
- `trip_id` (string, optional) — the GTFS Schedule trip identifier. Authoritative when present.
- `route_id` (string, optional) — the GTFS Schedule route identifier.
- `direction_id` (uint32, optional) — direction of travel (0 or 1).
- `start_date` (string, optional) — the start date of the trip instance, format `YYYYMMDD`.
- `start_time` (string, optional) — the scheduled start time of the trip instance, format `HH:MM:SS`.
- `schedule_relationship` (enum, optional) — `SCHEDULED`, `ADDED`, `UNSCHEDULED`, `CANCELED`, `DUPLICATED`, `DELETED`.

**Canonical match keys (in order of authority):**
1. `(trip_id, start_date)` — strongest. Use when `trip_id` is present.
2. `(route_id, direction_id, start_date, start_time)` — fallback when `trip_id` is absent.
3. `(stop_id, route_id)` alone — **NEVER** use this; cross-line trip-leak source. v5.16.16's South Yarra "Sandringham leg matching Pakenham trip" symptom traces directly to this anti-pattern.

**Implementation:**
- `src/services/opendata-client.js:~880-896` (`processRouteLevelDepartures`, Phase 1) — stamps `_tripIdentitySource` (`'trip_id-direct'` / `'route-direction-only'`), `_startDate`, `_stopSequence` on every departure object as it's extracted from `tripUpdate`. The provenance field surfaces which match key was authoritative.
- `api/commutecompute.js:~4920` (`findMatchingDeparture`, Phase 2 A2-full) — among multiple route+direction-matching candidates, prefer the one whose `tripId` matches `leg._lockedTripId`, then `_tripIdentitySource === 'trip_id-direct'` over `'route-direction-only'`, then ascending `_stopSequence`. Diagnostic `_a2TripIdentityApplied` surfaces the narrowing.

**Test verification:**
- `tests/test-find-matching-departure-trip-id.js` — 4 cases covering tripId precedence, provenance preference, stopSequence tie-break, and same-provenance fall-through.

---

## 2. GTFS Schedule `stop_times.txt` — TripPattern reachability

**Source:** GTFS Schedule Reference, file `stop_times.txt` — https://gtfs.org/documentation/schedule/reference/#stop_timestxt

**Key fields:**
- `trip_id` (text, required) — identifies the trip (per `trips.txt`).
- `arrival_time` / `departure_time` (text, conditionally required) — `HH:MM:SS`, may exceed 24h for service spanning midnight.
- `stop_id` (text, required) — identifies the stop (per `stops.txt`).
- `stop_sequence` (non-negative int, required) — order of stops within the trip. Strictly increasing per trip.

**Canonical projection — TripPattern reachability set:**

For every trip on each `(route_id, direction_id)`, the set of stops served is `{stop_id ∀ stop_times row where trip_id IN trips of (route_id, direction_id)}`. OpenTripPlanner formalises this as the **TripPattern abstraction** — a TripPattern is the (route, direction, ordered stop sequence) unit that GTFS-RT updates target.

**Reachability predicate:** "Line X can reach Stop Y" iff `Y ∈ TripPattern(X).stops` for at least one TripPattern of X.

**Implementation:**
- `src/services/gtfs-reachability.js` — TripPattern-style reachability service:
  - Static seed: network-class partitioning (e.g. `metro_tunnel` vs `city_loop` for Victoria) loaded from the bundled `*-stops.txt` files plus the `METRO_TUNNEL_LINE_CODES` / `METRO_TUNNEL_STOP_IDS` / `CITY_LOOP_STOP_IDS` constants in `src/services/opendata-client.js`. Other deployments override via `setReachabilityClasses()` at boot.
  - Runtime layer: `observeTripStop(routeId, stopId)` — eventually the seed becomes redundant as GTFS-RT observations populate the live reachability map.
- `src/services/gtfs-reachability.js:~83` — `extractLineCode(routeId)` regex `/-([A-Z]{3,5}):?$/`. Matches the 3–5 letter line-code suffix in canonical Transport Vic OpenData routeIds (`aus:vic:vic-02-FKN:`, `aus:vic:vic-03-BAL:`) and equivalent Sydney CityRail / NSW formats (`syd:cityrail:line-NRTH:`). Tram/bus routeIds (`4-058-aus-1`, `4-B-aus-1`) return `null` from `extractLineCode` — by design; the network-class partitioning is meaningful for trains only in this deployment, and trams/buses fall through to coord-proximity + observation layers.
- `api/commutecompute.js:~2147` (Phase 1 A5) — engine-plan destination imputation: `if (lineServesStop(legRouteId, workTrainStopId) === false) ...` picks an alternate destination from the line's reachability class.
- `api/commutecompute.js:~2335-2400` (Phase 2 A4 primary) + `~2870-2905` (Phase 2 A4 fallback) — pre-flight CSA-style reachability filter at catchable-selection sites: rejects candidate departures where `lineServesStop(routeId, destinationStopId) === false`. Passes through `null` (insufficient classification data) and `true`. Graceful degradation: never empties the candidate pool.

**Empirical regex coverage** (verified against committed fixtures as of v5.17.0 Phase 3):

| Sample | Extracted line code | Source |
|---|---|---|
| `aus:vic:vic-02-CBE:` | `CBE` | Cranbourne line |
| `aus:vic:vic-02-FKN:` | `FKN` | Frankston line |
| `aus:vic:vic-02-PKM:` | `PKM` | Pakenham line |
| `aus:vic:vic-02-SHM:` | `SHM` | Sandringham line |
| `aus:vic:vic-03-BAL:` | `BAL` | Ballarat V/Line |
| `aus:vic:vic-03-GEL:` | `GEL` | Geelong V/Line |
| `syd:cityrail:line-NRTH:` | `NRTH` | NSW CityRail North |
| `syd:cityrail:line-WEST:` | `WEST` | NSW CityRail West |
| `4-058-aus-1` | `null` | Vic tram route 58 (no extraction by design) |

**Test verification:**
- `tests/test-gtfs-reachability.js` — 13 cases covering extraction, classification (FKN→Town Hall = false; PKM→Town Hall = true; SHM→Parkville = false), runtime observation override, and `setReachabilityClasses` for non-Vic deployments.
- `tests/test-csa-reachability-filter.js` — 4 cases covering Phase 2 A4 filter contract.

---

## 3. GTFS Schedule `calendar.txt` + `calendar_dates.txt` — service-date discipline

**Source:** GTFS Schedule Reference — https://gtfs.org/documentation/schedule/reference/#calendartxt and https://gtfs.org/documentation/schedule/reference/#calendar_datestxt

**Key fields (`calendar.txt`):**
- `service_id` (text, required) — identifies a set of dates the service runs.
- `monday`...`sunday` (enum, required) — 0 (no service) or 1 (service runs).
- `start_date` / `end_date` (text, required) — service period bounds, format `YYYYMMDD`.

**Key fields (`calendar_dates.txt`):**
- `service_id` (text, required) — joins to `calendar.txt`.
- `date` (text, required) — exception date.
- `exception_type` (enum, required) — 1 (service ADDED) or 2 (service REMOVED).

**Service-date discipline:** A request for "tomorrow 06:30" resolves to the **service date** covering tomorrow's local date in the agency timezone, then routing runs against that day's `TripPattern` set with `service_id` filtered by `calendar.txt` + `calendar_dates.txt`. **The 3-hour gap rule:** if the local time falls between 00:00 and 03:00 and the previous service-date had services running past midnight, the timestamp belongs to the *previous* service-date (per GTFS convention for late-night services).

**Implementation:**
- `src/services/gtfs-service-date.js` — encodes the 3-hour gap rule:
  - `resolveServiceDate(date, tz)` returns `YYYYMMDD` for the service-date covering the moment.
  - `isCrossServiceDate(a, b, tz)` returns true when a + b have different service-dates.
  - `serviceDateMidnightMs(serviceDateStr, tz)` returns the local-midnight ms of a service date.
  - `isMsOnServiceDate(ms, serviceDateStr, tz)` predicates a ms to a service-date.
  - `countdownMinutesOrNull(depMs, nowMs, tz)` returns null when `depMs` and `nowMs` are on different service-dates (suppresses cross-service-date countdowns at the source).
- `api/commutecompute.js:~1925` (Phase 2 Group C, feature-flagged) — `buildJourneyLegs` captures `serviceDate` and `nowServiceDate` via `resolveServiceDate(now, 'Australia/Melbourne')`. Behind `process.env.COMMUTE_COMPUTE_SERVICE_DATE_MODE === 'on'`, countdown rendering routes through `countdownMinutesOrNull` so cross-service-date departures suppress today-anchored countdowns. Wall-clock fallback unchanged when off. v5.18.0 will flip the flag default and remove the wall-clock path entirely.

**Test verification:**
- `tests/test-gtfs-service-date.js` — 10 cases covering service-date resolution, the 3-hour gap rule, cross-service-date detection, and countdown suppression.
- `tests/test-service-date-buildjourneylegs.js` — 3 cases covering Phase 2 Group C feature-flagged wiring.

---

## 4. CSA — Connection Scan Algorithm

**Source:** Dibbelt, Pajor, Strasser, Wagner. *Intriguingly Simple and Fast Transit Routing.* arxiv.org/abs/1703.05997 (and earlier 2013 paper).

**Canonical inter-leg feasibility predicate:**

For a journey of legs `L₁, L₂, ..., Lₙ`, leg `Lᵢ` can be caught from leg `Lᵢ₋₁` iff:

```
arrival[Lᵢ₋₁] + transfer_time(Lᵢ₋₁.stop, Lᵢ.stop) ≤ departure[Lᵢ]
```

When the predicate fails, the candidate connection is REJECTED before it enters the journey assembly.

**Implementation:**
- `api/commutecompute.js:~2335-2400` (Phase 2 A4 primary) — `catchableDepartures = liveData.allDepartureTimesMs.filter(depMs => depMs >= arrivalAtStopMs - estimationBuffer)` is the CSA reachability filter applied to the live-data path. Phase 2 added a SECOND filter pass on top: `lineServesStop(routeId, destinationStopId) === false` rejects candidates whose underlying trip cannot physically reach the leg's destination per the TripPattern reachability set (Section 2). The two filters compose: time-feasibility AND space-feasibility.
- `api/commutecompute.js:~2870-2905` (Phase 2 A4 fallback) — same filter on the timetable-fallback path.

**Test verification:**
- `tests/test-leg-timing-assertions.js` — 9 cases covering A1 inversion (curDep < prevArr), A2 catchability ceiling/floor, A5 wall-clock monotonicity.
- `tests/test-csa-reachability-filter.js` — Phase 2 A4 filter contract (rejection of incompatible, pass-through of unclassified/compatible, graceful degradation).

---

## 5. RAPTOR — Round-bAsed Public Transit Optimised Router

**Source:** Delling, Pajor, Werneck. *Round-Based Public Transit Routing.* Microsoft Research, 2012. https://www.microsoft.com/en-us/research/wp-content/uploads/2012/01/raptor_alenex.pdf

**Properties:**
- Round-based scan, no preprocessing.
- Pareto-optimal on the (arrival time, number of transfers) tuple.
- Powers OpenTripPlanner v2.

**CC's stance:** v5.17.0 retains its proprietary discovery scoring (multi-factor: time, transfers, walk, reliability, mode preferences) — RAPTOR's narrow Pareto criterion is intentionally not used. v5.17.0 imports two RAPTOR-aligned invariants only:
1. **TripPattern abstraction** (Section 2) — used in `gtfs-reachability.js`.
2. **Inter-leg feasibility predicate** (Section 4 / CSA) — used in Phase 2 A4 catchable filter.

The proprietary discovery scoring intentionally allows infeasible candidates to surface during the scoring phase; A4 + A2-full filter them out at selection time. This separation is structural — discovery casts a wide net, selection enforces canonical correctness.

**No direct test verification** — RAPTOR itself is not implemented in CC. Its spirit appears in the test suites for `gtfs-reachability` (Section 2) and `leg-timing-assertions` (Section 4).

---

## 6. OpenTripPlanner GTFS-RT consumption — TripPattern + validation modes

**Source:** OpenTripPlanner GTFS-RT Configuration — https://docs.opentripplanner.org/en/latest/GTFS-RT-Config/

**Key concepts CC adopts:**
- **TripPattern abstraction** (Section 2) — `gtfs-reachability.js`.
- **Validation modes** (`required-no-data` / `required` / `optional`): OTP rejects malformed TripUpdates rather than applying them. CC's lock validator (`scripts/cc-constants.json::lockShape`) enforces the same: `wrote-fresh` writes are refused when the validator detects a malformed shape (`skipped-storage-shape-invalid`, v5.16.1 CC-FIX-13Pe).

**Implementation:**
- `src/services/gtfs-reachability.js` — TripPattern-style reachability projection (Section 2).
- `src/services/opendata-client.js::processRouteLevelDepartures` — stamps trip-identity provenance on every departure for downstream validation (Section 1).
- Phase 2 §37 hardens `cc-deploy-verify/SKILL.md` to enforce the validation discipline at the verification layer: cross-reference production API timings against tramTRACKER PID + Transport Vic Real-time Departures + Journey Planner.

---

## 7. Transport Victoria OpenData routeId format

**Source:** Transport Victoria OpenData GTFS-RT feed — https://www.vic.gov.au/public-transport-timetable-api-faqs

**Observed routeId shapes (canonical for the bundled VIC deployment):**

```
aus:vic:vic-<route_type_id>-<line_code>:
```

Where:
- `aus:vic:` — country + state prefix.
- `vic-<route_type_id>` — VIC + GTFS route_type (02 = train, 03 = V/Line regional, 04 = tram, etc.).
- `<line_code>` — 3–5 uppercase letter abbreviation (FKN, PKM, NRTH, etc.).
- Trailing `:` — feed-version separator.

**`extractLineCode` regex:** `/-([A-Z]{3,5}):?$/` matches the line-code suffix on train + V/Line routeIds. Tram + bus routeIds (`4-058-aus-1`) intentionally don't match — the network-class partitioning is meaningful for trains only in the bundled VIC deployment, and trams/buses fall through to coord-proximity + observation layers.

**Future extension:** for non-Vic deployments where tram/bus routes need network-class partitioning, `setReachabilityClasses()` accepts a custom partitioning at boot. The setup-wizard in v5.18.0+ will surface this for non-Vic operators.

---

## 8. Resolver-tier reachability (v5.17.0 Phase 4)

**Source:** OpenTripPlanner Routing — Stop Selection logic — https://docs.opentripplanner.org/en/latest/Configuration/Router-Config/ — and the operational lesson from CC's v5.16.18 deploy-verify FAIL (the "Town Hall over Flinders" regression).

**The pattern.** Address-to-stop resolution at the planner tier MUST consult the TripPattern reachability set when ranking candidates. OpenTripPlanner's stop-finder applies similar reachability filters at trip-planning time so the planner does not return a journey terminating at a stop the chosen route cannot reach. CC adopts the same discipline at the upstream `findNearestStops` resolver layer.

**Score formula:**

```
score(stopId, distanceM) = getStopReachabilityWeight(stopId) * 1000 - distanceM
```

`getStopReachabilityWeight` is exported from `src/services/gtfs-reachability.js` (Phase 4 J1 addition). Returns:
- `1000` (HIGH) — universal-class stop (no exclusive `lineCodes` set, e.g. Flinders Street).
- `100` (MEDIUM) — exclusive-class stop (non-empty `lineCodes` set, e.g. Town Hall in `metro_tunnel` class).
- `1` (LOW) — unclassified.

A universal stop with up to ~900m distance penalty still beats an exclusive stop at 100m. Tie on weight → score falls through to distance.

**Implementation:**

| File:line | Purpose |
|---|---|
| `src/services/gtfs-reachability.js:~125` | `getStopReachabilityWeight(stopId)` — Phase 4 J1 export |
| `src/services/gtfs-reachability.js:~155` | `getStopClass(stopId)` — Phase 4 J1 export for diagnostic surfaces |
| `src/data/gtfs-stop-names.js::findNearestStops:307` | Train-candidate scoring loop |
| `src/data/gtfs-stop-names.js::findNearestStopsMultiple:465` | Dropdown sort using same score |
| `api/commutecompute.js:~6932` | Capture `_trainReachability` from resolver result |
| `api/commutecompute.js:~11013` | Surface as `_liveDataDiag.workStopResolution` |

**Empirical verification (Vic deployment):**

| Address | Closest train (distance) | Class | Universal alternative (distance) | Class | J1 winner |
|---|---|---|---|---|---|
| 80 Collins St, Melbourne | Town Hall (~150m) | metro_tunnel | Flinders Street (~400m) | universal | Flinders Street |
| 1 Treasury Pl, East Melbourne | Parliament (~200m) | metro_tunnel | Flinders Street (~700m) | universal | Flinders Street |
| 30 Therry St, Melbourne | Melbourne Central (~150m) | universal | — | — | Melbourne Central (no override needed) |

**Test verification:**
- `tests/test-work-stop-reachability.js` — 4 cases pinning the J1 contract: universal beats exclusive across distance penalty; single candidate selected as-is; custom partitioning honoured; identical class falls through to distance.

**Generic by construction.** Non-Vic deployments register their own class partitioning via `setReachabilityClasses({ ... })` at boot. The resolver inherits the policy automatically — no per-deployment code change needed.

**DEVELOPMENT-RULES §36.5** documents this rule as binding for all new resolver-tier address-to-stop functions.


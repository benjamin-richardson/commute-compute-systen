/**
 * CCDash™ Renderer v
 * Part of the Commute Compute System™
 *
 * Copyright (c) 2026 Angus Bergman
 * SPDX-License-Identifier: AGPL-3.0-or-later
 * Dual-licensed under AGPL-3.0 and commercial terms — see LICENSE
 *
 * Primary renderer for Commute Compute System dashboards.
 * Implements CCDashDesignV16.0 specification (UNLOCKED 2026-02-06).
 * V16.0: Dimension-aware rendering — all layout scales from REF_W×REF_H.
 *
 * ============================================================================
 * FEATURES (v3.1) — CCDashDesignV16.0 Dimension-Aware Rendering
 * ============================================================================
 *
 * V16.0: Dimension-aware rendering — all layout scales from REF_W×REF_H.
 * Transit countdown trusts leg.minutes with 180-min sanity cap.
 * Cafe closed case-insensitive matching. Confidence context line rendering.
 * Subtitle overflow protection with maxWidth. Unified cafe closed/skipped path.
 *
 * HEADER (0-94px scaled):
 * - Large clock positioned at bottom, touching status bar
 * - AM/PM aligned with bottom of coffee/weather boxes
 * - Service status indicator ([OK] SERVICES OK / [!] DISRUPTIONS)
 * - Data source indicator (LIVE DATA / NO LIVE DATA)
 * - CoffeeDecision™ box (GET A COFFEE / NO TIME / CAFE STATUS / Sleep mode)
 * - Weather box with temp, condition, lifestyle/umbrella indicator
 *
 * STATUS BAR (96-124px scaled):
 * - Full black background
 * - Status message with arrival time
 * - DepartureConfidence™ score and context line
 * - Disruption/Late badge
 * - Total journey time
 *
 * JOURNEY LEGS (132-432px scaled):
 * - Variable height legs (walk=1x, transit/coffee=2x)
 * - Walk legs: individual duration (X MIN)
 * - Transit legs show minutes until departure (trusts leg.minutes, 180-min cap)
 * - Coffee legs show busyness (Quiet/Moderate/Busy) and LEAVE time
 * - DEPART/LEAVE column with scheduled times
 * - Next departures in subtitle (Next: X, Y min LIVE)
 * - Arrow connectors between legs
 * - AltTransit™ notice when all transit cancelled
 *
 * FOOTER (scaled):
 * - Destination with address (WORK — 80 COLLINS ST)
 * - CC logo (BMP icon or text fallback)
 * - Arrival time (ARRIVE label + time)
 *
 * ============================================================================
 *
 * Reference Layout (REF_W×REF_H, scaled for actual display dimensions):
 * ┌─────────────────────────────────────────────────────────────────────┐
 * │ HEADER: Clock | Day/Date/Status | Coffee Box | Weather             │ 0-94
 * ├─────────────────────────────────────────────────────────────────────┤
 * │ STATUS BAR: Leave status | Confidence | Badge | Total time         │ 96-124
 * ├─────────────────────────────────────────────────────────────────────┤
 * │ LEG 1-7: Variable height legs with mode icons and departure times  │ 132-432
 * ├─────────────────────────────────────────────────────────────────────┤
 * │ FOOTER: WORK — ADDRESS    [CC LOGO]            ARRIVE  HH:MM       │ 440-480
 * └─────────────────────────────────────────────────────────────────────┘
 */

import { createCanvas, GlobalFonts, loadImage } from '@napi-rs/canvas';
import path from 'path';
import { fileURLToPath } from 'url';
import fs from 'fs';
import { formatLegTitle } from './leg-title-formatter.js';
import { formatArrivalTime } from '../utils/format-arrival-time.js';
import { LEG_CATCHABILITY_BUFFER_MS } from '../utils/timing-constants.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// v5.15.12 CC-FIX-12C — minimum minute delta at which the override-
// transparency chip + "Faster: HH:MM via …" small-print line render on the
// status bar. Loaded from scripts/cc-constants.json::overrideTransparency
// once at module init. The chip stays silent inside the band so noise-grade
// suppressions never reach the founder's e-ink surface.
const OVERRIDE_DISPLAY_DELTA_MIN = (() => {
  const possiblePaths = [
    path.join(process.cwd(), 'scripts/cc-constants.json'),
    path.join(__dirname, '../../scripts/cc-constants.json'),
    '/var/task/scripts/cc-constants.json'
  ];
  for (const p of possiblePaths) {
    try {
      const raw = fs.readFileSync(p, 'utf8');
      const parsed = JSON.parse(raw);
      const v = parsed?.overrideTransparency?.displayDeltaMinutes;
      if (Number.isFinite(v) && v > 0) return v;
    } catch (_e) { /* try next */ }
  }
  // Safety fallback — matches the JSON contents at v5.15.12 release.
  return 3;
})();

// Font loading flag
let fontsLoaded = false;

// Cached footer icon image (loaded on first use)
let footerIconImage = null;
let footerIconLoading = null;
let footerIconImageCache = null;  // V13.6: Sync cache for full render

/**
 * Load footer icon image (async, cached)
 * V13.6: Uses exact cc-footer-icon.bmp file - NO conversion, NO estimation
 */
async function loadFooterIcon() {
  if (footerIconImage) return footerIconImage;
  if (footerIconLoading) return footerIconLoading;

  footerIconLoading = (async () => {
    const possiblePaths = [
      path.join(process.cwd(), 'public/assets/brand/cc-footer-icon.bmp'),
      path.join(__dirname, '../../public/assets/brand/cc-footer-icon.bmp'),
      '/var/task/public/assets/brand/cc-footer-icon.bmp'
    ];

    for (const iconPath of possiblePaths) {
      try {
        if (fs.existsSync(iconPath)) {
          footerIconImage = await loadImage(iconPath);
          footerIconImageCache = footerIconImage;  // V13.6: Update sync cache
          return footerIconImage;
        }
      } catch (e) {
        // Continue to next path
      }
    }
    return null;
  })();

  return footerIconLoading;
}

/**
 * Preload footer icon (call during initialization)
 * V13.6: Ensures icon is loaded before first render
 */
async function preloadFooterIcon() {
  if (!footerIconImageCache) {
    await loadFooterIcon();
  }
  return footerIconImageCache;
}

// Try to load custom fonts from multiple possible locations
function loadFonts() {
  if (fontsLoaded) return;
  
  const possiblePaths = [
    path.join(process.cwd(), 'fonts'),           // Vercel serverless standard
    path.join(__dirname, '../../fonts'),          // Relative to src/services
    path.join(__dirname, '../../../fonts'),       // Relative to deeper path
    '/var/task/fonts'                              // Vercel absolute path
  ];
  
  for (const fontsDir of possiblePaths) {
    try {
      const boldPath = path.join(fontsDir, 'Inter-Bold.ttf');
      const regularPath = path.join(fontsDir, 'Inter-Regular.ttf');
      
      if (fs.existsSync(boldPath) && fs.existsSync(regularPath)) {
        GlobalFonts.registerFromPath(boldPath, 'Inter Bold');
        GlobalFonts.registerFromPath(regularPath, 'Inter');
        GlobalFonts.registerFromPath(boldPath, 'Inter');  // Also register bold as 'Inter' fallback
        fontsLoaded = true;
        return;
      }
    } catch (e) {
      // Continue to next path
    }
  }
  
}

// Load fonts on module init
loadFonts();

// =============================================================================
// TYPE CONSTANTS (merged from v11-journey-renderer.js)
// =============================================================================

export const StepType = {
  WALK: 'walk',
  TRAIN: 'train',
  TRAM: 'tram',
  BUS: 'bus',
  COFFEE: 'coffee',
  FERRY: 'ferry'
};

export const StepStatus = {
  NORMAL: 'normal',
  DELAYED: 'delayed',
  SKIPPED: 'skipped',
  CANCELLED: 'cancelled',
  DIVERTED: 'diverted',
  EXTENDED: 'extended'
};

export const JourneyStatus = {
  ON_TIME: 'on-time',
  LEAVE_NOW: 'leave-now',
  DELAY: 'delay',
  DISRUPTION: 'disruption',
  DIVERSION: 'diversion'
};

// =============================================================================
// DEVICE CONFIGURATIONS (merged from v11-dashboard-renderer.js)
// =============================================================================

/**
 * Device configurations for CC LiveDash™ multi-device rendering
 */
export const DEVICE_CONFIGS = {
  'trmnl-og': {
    name: 'TRMNL Display (OG)',
    width: 800,
    height: 480,
    orientation: 'landscape',
    colorDepth: 1,
    format: 'bmp'
  },
  'trmnl-mini': {
    name: 'TRMNL Mini',
    width: 600,
    height: 448,
    orientation: 'landscape',
    colorDepth: 1,
    format: 'bmp'
  },
  'kindle-pw3': {
    name: 'Kindle Paperwhite 3',
    width: 758,
    height: 1024,
    orientation: 'portrait',
    colorDepth: 8,
    format: 'png'
  },
  'kindle-pw5': {
    name: 'Kindle Paperwhite 5',
    width: 1236,
    height: 1648,
    orientation: 'portrait',
    colorDepth: 8,
    format: 'png'
  },
  'kindle-basic': {
    name: 'Kindle Basic',
    width: 600,
    height: 800,
    orientation: 'portrait',
    colorDepth: 8,
    format: 'png'
  },
  'inkplate-6': {
    name: 'Inkplate 6',
    width: 800,
    height: 600,
    orientation: 'landscape',
    colorDepth: 1,
    format: 'bmp'
  },
  'inkplate-10': {
    name: 'Inkplate 10',
    width: 1200,
    height: 825,
    orientation: 'landscape',
    colorDepth: 1,
    format: 'bmp'
  },
  'web': {
    name: 'Web Preview',
    width: 800,
    height: 480,
    orientation: 'landscape',
    colorDepth: 24,
    format: 'png'
  }
};

// =============================================================================
// TIERED REFRESH CONFIGURATION (merged from zone-renderer-tiered.js)
// =============================================================================

/**
 * Refresh tier configuration
 * - Tier 1 (1 min): Time-critical zones (clock, status, leg times)
 * - Tier 2 (2 min): Content zones (weather, leg content)
 * - Tier 3 (5 min): Static zones (location)
 * - Full refresh: 10 minutes
 */
export const TIER_CONFIG = {
  1: {
    interval: 60000,  // 1 minute
    zones: ['header.time', 'status', 'leg1.time', 'leg2.time', 'leg3.time', 'leg4.time', 'leg5.time']
  },
  2: {
    interval: 120000, // 2 minutes
    zones: ['header.weather', 'header.dayDate', 'footer', 'leg1', 'leg2', 'leg3', 'leg4', 'leg5']
  },
  3: {
    interval: 300000, // 5 minutes
    zones: ['header.location']
  },
  full: {
    interval: 600000  // 10 minutes
  }
};

/**
 * Get zones for a specific refresh tier
 */
export function getZonesForTier(tier) {
  return TIER_CONFIG[tier]?.zones || [];
}

// =============================================================================
// ZONE DEFINITIONS
// =============================================================================

/**
 * Safe-area insets for the 800×480 panel.
 * v5.14.2 BP — hardware bezels can clip ink within ~2–4 px of the panel
 * edge depending on enclosure tolerance. Leg zones already inset ≥ 8 px;
 * status and footer historically ran edge-to-edge. Inset both by
 * SAFE_AREA_X so no rendered ink falls inside the bezel clip band.
 */
export const SAFE_AREA_X = 4;
const SAFE_AREA_Y = 4;

// Zone definitions for the default layout (800x480)
export const ZONES = {
  // Header row (0-94px)
  'header.location': { id: 'header.location', x: 16, y: 2, w: 200, h: 18 },
  'header.time': { id: 'header.time', x: 12, y: 16, w: 320, h: 80 },  // v1.26: larger, lower, closer to status bar
  'header.dayDate': { id: 'header.dayDate', x: 320, y: 8, w: 260, h: 86 },
  'header.weather': { id: 'header.weather', x: 600, y: 8, w: 192, h: 86 },  // v1.26: slightly wider

  // Status bar (96-124px) - Safe-area inset per SAFE_AREA_X (v5.14.2 BP)
  'status': { id: 'status', x: SAFE_AREA_X, y: 96, w: 800 - 2 * SAFE_AREA_X, h: 32 },

  // Journey legs (132-440px) - Dynamic based on leg count
  'leg1': { id: 'leg1', x: 8, y: 132, w: 784, h: 54 },
  'leg2': { id: 'leg2', x: 8, y: 190, w: 784, h: 54 },
  'leg3': { id: 'leg3', x: 8, y: 248, w: 784, h: 54 },
  'leg4': { id: 'leg4', x: 8, y: 306, w: 784, h: 54 },
  'leg5': { id: 'leg5', x: 8, y: 364, w: 784, h: 54 },
  'leg6': { id: 'leg6', x: 8, y: 422, w: 784, h: 54 },

  // Footer (448-480px) - Safe-area inset per SAFE_AREA_X (v5.14.2 BP)
  'footer': { id: 'footer', x: SAFE_AREA_X, y: 440, w: 800 - 2 * SAFE_AREA_X, h: 40 }
};

// =============================================================================
// DISPLAY DIMENSION CONSTANTS
// =============================================================================

/** Reference dimensions — all proportional calculations are relative to these */
const REF_W = 800;
const REF_H = 480;

/**
 * Supported display dimensions lookup.
 * Used by the unified endpoint to resolve device model to pixel dimensions.
 */
export const DISPLAY_DIMENSIONS = {
  'trmnl-og':   { width: 800, height: 480 },
  'trmnl-mini': { width: 600, height: 448 }
};

/**
 * Compute zone definitions proportionally for arbitrary display dimensions.
 * All zone positions and sizes are scaled from the reference 800x480 layout.
 * Zone IDs and semantic meanings are preserved.
 *
 * @param {number} w - Display width in pixels
 * @param {number} h - Display height in pixels
 * @returns {Object} Zone map with same keys as ZONES
 */
function computeZones(w, h) {
  const sx = w / REF_W;   // horizontal scale factor
  const sy = h / REF_H;   // vertical scale factor

  return {
    'header.location': { id: 'header.location', x: Math.round(16 * sx), y: Math.round(2 * sy), w: Math.round(200 * sx), h: Math.round(18 * sy) },
    'header.time':     { id: 'header.time',     x: Math.round(12 * sx), y: Math.round(16 * sy), w: Math.round(320 * sx), h: Math.round(80 * sy) },
    'header.dayDate':  { id: 'header.dayDate',  x: Math.round(320 * sx), y: Math.round(8 * sy), w: Math.round(260 * sx), h: Math.round(86 * sy) },
    'header.weather':  { id: 'header.weather',  x: Math.round(600 * sx), y: Math.round(8 * sy), w: Math.round(192 * sx), h: Math.round(86 * sy) },
    'status':          { id: 'status',           x: 0, y: Math.round(96 * sy), w, h: Math.round(32 * sy) },
    'leg1':            { id: 'leg1', x: Math.round(8 * sx), y: Math.round(132 * sy), w: w - Math.round(16 * sx), h: Math.round(54 * sy) },
    'leg2':            { id: 'leg2', x: Math.round(8 * sx), y: Math.round(190 * sy), w: w - Math.round(16 * sx), h: Math.round(54 * sy) },
    'leg3':            { id: 'leg3', x: Math.round(8 * sx), y: Math.round(248 * sy), w: w - Math.round(16 * sx), h: Math.round(54 * sy) },
    'leg4':            { id: 'leg4', x: Math.round(8 * sx), y: Math.round(306 * sy), w: w - Math.round(16 * sx), h: Math.round(54 * sy) },
    'leg5':            { id: 'leg5', x: Math.round(8 * sx), y: Math.round(364 * sy), w: w - Math.round(16 * sx), h: Math.round(54 * sy) },
    'leg6':            { id: 'leg6', x: Math.round(8 * sx), y: Math.round(422 * sy), w: w - Math.round(16 * sx), h: Math.round(54 * sy) },
    'footer':          { id: 'footer',           x: 0, y: Math.round(440 * sy), w, h: Math.round(40 * sy) }
  };
}

// Cache for change detection and BMP data
let previousDataHash = {};
let cachedBMPs = {};

// =============================================================================
// MODE ICON DRAWING FUNCTIONS (V10 Spec Section 5.3)
// Canvas-drawn icons for 1-bit e-ink (no emojis, no anti-aliasing)
// =============================================================================

/**
 * Draw walk icon - person walking (32x32)
 * V10 Spec Section 5.3.1
 */
function drawWalkIcon(ctx, x, y, size = 32) {
  const scale = size / 32;
  ctx.save();
  ctx.translate(x, y);
  ctx.scale(scale, scale);
  
  ctx.fillStyle = '#000';
  ctx.strokeStyle = '#000';
  ctx.lineWidth = 3;
  ctx.lineCap = 'round';
  
  // Head
  ctx.beginPath();
  ctx.arc(16, 5, 4, 0, Math.PI * 2);
  ctx.fill();
  
  // Body
  ctx.beginPath();
  ctx.moveTo(16, 10);
  ctx.lineTo(16, 18);
  ctx.stroke();
  
  // Legs
  ctx.beginPath();
  ctx.moveTo(16, 18);
  ctx.lineTo(11, 28);
  ctx.stroke();
  
  ctx.beginPath();
  ctx.moveTo(16, 18);
  ctx.lineTo(21, 28);
  ctx.stroke();
  
  // Arms
  ctx.beginPath();
  ctx.moveTo(16, 12);
  ctx.lineTo(11, 17);
  ctx.stroke();
  
  ctx.beginPath();
  ctx.moveTo(16, 12);
  ctx.lineTo(21, 17);
  ctx.stroke();
  
  ctx.restore();
}

/**
 * Draw train icon (32x32)
 * V10 Spec Section 5.3.2
 */
function drawTrainIcon(ctx, x, y, size = 32) {
  const scale = size / 32;
  ctx.save();
  ctx.translate(x, y);
  ctx.scale(scale, scale);
  
  ctx.fillStyle = '#000';
  
  // Main body with rounded top
  ctx.beginPath();
  ctx.moveTo(5, 26);
  ctx.lineTo(5, 9);
  ctx.quadraticCurveTo(5, 4, 10, 4);
  ctx.lineTo(22, 4);
  ctx.quadraticCurveTo(27, 4, 27, 9);
  ctx.lineTo(27, 26);
  ctx.closePath();
  ctx.fill();
  
  // Window (white cutout)
  ctx.fillStyle = '#FFF';
  ctx.fillRect(8, 7, 16, 10);
  
  // Lights/details at bottom (white)
  ctx.fillRect(10, 20, 4, 3);
  ctx.fillRect(18, 20, 4, 3);
  
  // Wheels/rails
  ctx.fillStyle = '#000';
  ctx.fillRect(7, 26, 6, 3);
  ctx.fillRect(19, 26, 6, 3);
  
  ctx.restore();
}

/**
 * Draw tram icon - Melbourne W-class style (32x32)
 * V10 Spec Section 5.3.3
 */
function drawTramIcon(ctx, x, y, size = 32) {
  const scale = size / 32;
  ctx.save();
  ctx.translate(x, y);
  ctx.scale(scale, scale);
  
  ctx.fillStyle = '#000';
  ctx.strokeStyle = '#000';
  ctx.lineWidth = 2;
  
  // Pantograph pole
  ctx.beginPath();
  ctx.moveTo(16, 2);
  ctx.lineTo(16, 8);
  ctx.stroke();
  
  // Pantograph bar
  ctx.beginPath();
  ctx.moveTo(12, 2);
  ctx.lineTo(20, 2);
  ctx.stroke();
  
  // Main body
  ctx.beginPath();
  ctx.moveTo(4, 24);
  ctx.lineTo(4, 12);
  ctx.quadraticCurveTo(4, 8, 8, 8);
  ctx.lineTo(24, 8);
  ctx.quadraticCurveTo(28, 8, 28, 12);
  ctx.lineTo(28, 24);
  ctx.closePath();
  ctx.fill();
  
  // Windows (white cutouts)
  ctx.fillStyle = '#FFF';
  ctx.fillRect(6, 11, 6, 6);
  ctx.fillRect(13, 11, 6, 6);
  ctx.fillRect(20, 11, 6, 6);
  
  // Wheels
  ctx.fillStyle = '#000';
  ctx.beginPath();
  ctx.arc(9, 26, 2.5, 0, Math.PI * 2);
  ctx.fill();
  ctx.beginPath();
  ctx.arc(23, 26, 2.5, 0, Math.PI * 2);
  ctx.fill();
  
  ctx.restore();
}

/**
 * Draw bus icon (32x32)
 * V10 Spec Section 5.3.4
 */
function drawBusIcon(ctx, x, y, size = 32) {
  const scale = size / 32;
  ctx.save();
  ctx.translate(x, y);
  ctx.scale(scale, scale);
  
  ctx.fillStyle = '#000';
  
  // Main body
  ctx.beginPath();
  ctx.moveTo(3, 24);
  ctx.lineTo(3, 9);
  ctx.quadraticCurveTo(3, 6, 6, 6);
  ctx.lineTo(26, 6);
  ctx.quadraticCurveTo(29, 6, 29, 9);
  ctx.lineTo(29, 24);
  ctx.closePath();
  ctx.fill();
  
  // Windshield (white)
  ctx.fillStyle = '#FFF';
  ctx.fillRect(5, 8, 22, 8);
  
  // Side windows (white)
  ctx.fillRect(5, 17, 5, 4);
  ctx.fillRect(11, 17, 5, 4);
  ctx.fillRect(17, 17, 5, 4);
  
  // Wheels
  ctx.fillStyle = '#000';
  ctx.beginPath();
  ctx.arc(9, 26, 3, 0, Math.PI * 2);
  ctx.fill();
  ctx.beginPath();
  ctx.arc(23, 26, 3, 0, Math.PI * 2);
  ctx.fill();
  
  ctx.restore();
}

/**
 * Draw coffee icon (32x32) WITH STEAM LINES
 * V10 Spec Section 5.3.5 - Per reference image 2
 */
function drawCoffeeIcon(ctx, x, y, size = 32, color = '#000') {
  const scale = size / 32;
  ctx.save();
  ctx.translate(x, y);
  ctx.scale(scale, scale);

  ctx.fillStyle = color;
  ctx.strokeStyle = color;
  ctx.lineWidth = 2;
  
  // Steam lines (wavy lines above cup) - per reference image
  ctx.beginPath();
  ctx.moveTo(10, 8);
  ctx.quadraticCurveTo(8, 5, 10, 2);
  ctx.stroke();
  ctx.beginPath();
  ctx.moveTo(14, 8);
  ctx.quadraticCurveTo(16, 5, 14, 2);
  ctx.stroke();
  ctx.beginPath();
  ctx.moveTo(18, 8);
  ctx.quadraticCurveTo(16, 5, 18, 2);
  ctx.stroke();
  
  ctx.lineWidth = 2.5;
  
  // Cup body
  ctx.beginPath();
  ctx.moveTo(6, 10);
  ctx.lineTo(6, 13);
  ctx.quadraticCurveTo(6, 24, 14, 24);
  ctx.quadraticCurveTo(22, 24, 22, 13);
  ctx.lineTo(22, 10);
  ctx.closePath();
  ctx.fill();
  
  // Handle
  ctx.beginPath();
  ctx.moveTo(22, 12);
  ctx.lineTo(25, 12);
  ctx.quadraticCurveTo(28.5, 12, 28.5, 15.5);
  ctx.quadraticCurveTo(28.5, 19, 25, 19);
  ctx.lineTo(22, 19);
  ctx.stroke();
  
  // Saucer
  ctx.fillRect(4, 26, 20, 3);
  
  ctx.restore();
}

/**
 * Draw train icon OUTLINE variant (for delayed state)
 */
function drawTrainIconOutline(ctx, x, y, size = 32) {
  const scale = size / 32;
  ctx.save();
  ctx.translate(x, y);
  ctx.scale(scale, scale);
  
  ctx.strokeStyle = '#000';
  ctx.lineWidth = 2;
  ctx.fillStyle = '#FFF';
  
  // Main body outline
  ctx.beginPath();
  ctx.roundRect(5, 4, 22, 22, 5);
  ctx.stroke();
  
  // Window
  ctx.strokeRect(8, 7, 16, 10);
  
  // Wheels
  ctx.beginPath();
  ctx.arc(10, 28, 2, 0, Math.PI * 2);
  ctx.stroke();
  ctx.beginPath();
  ctx.arc(22, 28, 2, 0, Math.PI * 2);
  ctx.stroke();
  
  ctx.restore();
}

/**
 * Draw tram icon OUTLINE variant (for delayed state)
 */
function drawTramIconOutline(ctx, x, y, size = 32) {
  const scale = size / 32;
  ctx.save();
  ctx.translate(x, y);
  ctx.scale(scale, scale);
  
  ctx.strokeStyle = '#000';
  ctx.lineWidth = 2;
  
  // Pantograph
  ctx.beginPath();
  ctx.moveTo(16, 2);
  ctx.lineTo(16, 8);
  ctx.stroke();
  ctx.beginPath();
  ctx.moveTo(12, 2);
  ctx.lineTo(20, 2);
  ctx.stroke();
  
  // Main body outline
  ctx.beginPath();
  ctx.roundRect(4, 8, 24, 16, 4);
  ctx.stroke();
  
  // Windows
  ctx.strokeRect(6, 11, 6, 6);
  ctx.strokeRect(13, 11, 6, 6);
  ctx.strokeRect(20, 11, 6, 6);
  
  // Wheels
  ctx.beginPath();
  ctx.arc(9, 26, 2.5, 0, Math.PI * 2);
  ctx.stroke();
  ctx.beginPath();
  ctx.arc(23, 26, 2.5, 0, Math.PI * 2);
  ctx.stroke();
  
  ctx.restore();
}

/**
 * Draw bus icon OUTLINE variant (for delayed state)
 */
function drawBusIconOutline(ctx, x, y, size = 32) {
  const scale = size / 32;
  ctx.save();
  ctx.translate(x, y);
  ctx.scale(scale, scale);
  
  ctx.strokeStyle = '#000';
  ctx.lineWidth = 2;
  
  // Main body outline
  ctx.beginPath();
  ctx.roundRect(3, 6, 26, 18, 3);
  ctx.stroke();
  
  // Windshield
  ctx.strokeRect(5, 8, 22, 8);
  
  // Side windows
  ctx.strokeRect(5, 17, 5, 4);
  ctx.strokeRect(11, 17, 5, 4);
  ctx.strokeRect(17, 17, 5, 4);
  
  // Wheels
  ctx.beginPath();
  ctx.arc(9, 26, 3, 0, Math.PI * 2);
  ctx.stroke();
  ctx.beginPath();
  ctx.arc(23, 26, 3, 0, Math.PI * 2);
  ctx.stroke();
  
  ctx.restore();
}

/**
 * Draw coffee icon OUTLINE variant (for skipped state)
 */
function drawCoffeeIconOutline(ctx, x, y, size = 32) {
  const scale = size / 32;
  ctx.save();
  ctx.translate(x, y);
  ctx.scale(scale, scale);
  
  ctx.strokeStyle = '#000';
  ctx.lineWidth = 2.5;
  
  // Cup body outline
  ctx.beginPath();
  ctx.moveTo(6, 10);
  ctx.lineTo(6, 13);
  ctx.quadraticCurveTo(6, 24, 14, 24);
  ctx.quadraticCurveTo(22, 24, 22, 13);
  ctx.lineTo(22, 10);
  ctx.closePath();
  ctx.stroke();
  
  // Handle
  ctx.beginPath();
  ctx.moveTo(22, 12);
  ctx.lineTo(25, 12);
  ctx.quadraticCurveTo(28.5, 12, 28.5, 15.5);
  ctx.quadraticCurveTo(28.5, 19, 25, 19);
  ctx.lineTo(22, 19);
  ctx.stroke();
  
  // Saucer outline
  ctx.strokeRect(4, 26, 20, 3);
  
  ctx.restore();
}

/**
 * Draw ferry icon (canvas-drawn, no emojis)
 * Simple boat hull with cabin and wave line
 * @param {boolean} outline - If true, draw outline only
 */
function drawFerryIcon(ctx, x, y, size = 32, outline = false) {
  ctx.save();
  ctx.translate(x, y);
  const s = size / 32;
  ctx.scale(s, s);

  ctx.strokeStyle = '#000';
  ctx.fillStyle = '#000';
  ctx.lineWidth = 2;
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';

  // Hull
  ctx.beginPath();
  ctx.moveTo(4, 20);
  ctx.lineTo(8, 26);
  ctx.lineTo(24, 26);
  ctx.lineTo(28, 20);
  ctx.closePath();
  if (outline) { ctx.stroke(); } else { ctx.fill(); }

  // Cabin
  ctx.beginPath();
  ctx.rect(11, 12, 10, 8);
  if (outline) { ctx.stroke(); } else { ctx.fill(); }

  // Funnel
  ctx.beginPath();
  ctx.rect(14, 6, 4, 6);
  if (outline) { ctx.stroke(); } else { ctx.fill(); }

  // Wave line beneath hull
  ctx.beginPath();
  ctx.moveTo(2, 29);
  ctx.quadraticCurveTo(8, 32, 16, 29);
  ctx.quadraticCurveTo(24, 26, 30, 29);
  ctx.stroke();

  ctx.restore();
}

// v5.15.2 BB2: the v5.13.3 _TRAIN_LINE_NAMES Set + resolveIconType defence-
// in-depth coercion have been deleted. The Set was a hardcoded-identity
// violation (17 Victorian train line names baked into renderer code), and
// the coercion only fired when leg.lineName matched case-insensitively —
// any unknown / feed-variant line name (e.g. the trip-headsign form) slipped
// through and the wrong icon survived. That exact failure mode produced the
// v5.15.1 BUS-icon-on-train-leg regression caught by deploy-verify.
//
// The correct fix is upstream: Part BB1 canonicalises the GTFS route_type
// → mode mapping (src/utils/gtfs-route-type.js + scripts/cc-constants.json
// ::gtfsRouteTypeMapping) so `leg.type` is always the canonical value by
// the time it reaches drawModeIcon. With the upstream mapping correct the
// defensive coercion becomes obsolete and itself a failure mode — so it
// is deleted, not patched.

/**
 * Draw mode icon by type
 * @param {boolean} outline - If true, draw outline variant (for delayed/skipped states)
 * @param {object} [leg] - Optional leg object (retained for signature back-compat)
 */
function drawModeIcon(ctx, type, x, y, size = 32, outline = false, leg = null) {
  if (outline) {
    switch (type) {
      case 'train':
      case 'vline':
        drawTrainIconOutline(ctx, x, y, size);
        return;
      case 'tram':
        drawTramIconOutline(ctx, x, y, size);
        return;
      case 'bus':
        drawBusIconOutline(ctx, x, y, size);
        return;
      case 'coffee':
        drawCoffeeIconOutline(ctx, x, y, size);
        return;
      case 'ferry':
        drawFerryIcon(ctx, x, y, size, true);
        return;
      // Walk icon doesn't have outline variant - always show solid
    }
  }

  // v5.15.10 CC-FIX-10D-2: positive assertion at switch head. The API's
  // pre-emit invariant coerces any non-canonical `leg.type` at
  // api/commutecompute.js before the response is assembled, so the
  // renderer should never see a value outside the handled cases in
  // production. If it does, fall through to the circle-T fallback and
  // warn once (when NODE_ENV !== 'production') so the leak is surfaced
  // in dev without spamming prod logs. The bus icon is NEVER drawn
  // here as a default — only explicit `type === 'bus'` triggers the
  // bus glyph (root cause guard for the v5.15.9 BUS-icon-on-a-TRAIN-leg
  // regression).
  const _canonicalLegTypes = ['walk', 'train', 'tram', 'bus', 'vline', 'ferry', 'coffee'];
  if (!_canonicalLegTypes.includes(type)) {
    if (typeof process !== 'undefined' && process.env && process.env.NODE_ENV !== 'production') {
      // eslint-disable-next-line no-console
      console.warn(
        `[ccdash-renderer] drawModeIcon received non-canonical leg.type=${JSON.stringify(type)}; falling back to circle-T. Canonical enum: ${_canonicalLegTypes.join(', ')}`
      );
    }
  }

  switch (type) {
    case 'walk':
      drawWalkIcon(ctx, x, y, size);
      break;
    case 'train':
    case 'vline':
      drawTrainIcon(ctx, x, y, size);
      break;
    case 'tram':
      drawTramIcon(ctx, x, y, size);
      break;
    case 'bus':
      drawBusIcon(ctx, x, y, size);
      break;
    case 'coffee':
      drawCoffeeIcon(ctx, x, y, size);
      break;
    case 'ferry':
      drawFerryIcon(ctx, x, y, size);
      break;
    default:
      // Default: draw a simple transit icon (circle with T). The bus
      // icon MUST NOT be drawn here — only `type === 'bus'` above.
      ctx.fillStyle = '#000';
      ctx.beginPath();
      ctx.arc(x + size/2, y + size/2, size/2 - 2, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = '#FFF';
      ctx.font = `bold ${Math.floor(size * 0.5)}px Inter, sans-serif`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText('T', x + size/2, y + size/2);
      ctx.textAlign = 'left';
      break;
  }
}

/**
 * Draw leg number circle (V10 Spec Section 5.2)
 * Per design reference images:
 * - Normal: Filled black circle with white number
 * - Skipped/Coffee-skip: Dashed circle outline with black number inside
 * - Cancelled: Dashed circle with X
 */
function drawLegNumber(ctx, number, x, y, status = 'normal', sizeParam = 24) {
  // v1.20: Accept size parameter for scaling
  const size = typeof sizeParam === 'number' ? sizeParam : 24;
  const isSkippedCoffee = sizeParam === true;  // Backward compat: old boolean param
  const centerX = x + size / 2;
  const centerY = y + size / 2;
  // v5.14.2 BP — 11 px floor ensures glyph strokes survive the 1-bit
  // threshold; below 11 px, anti-aliased sub-pixel strokes disappear.
  const fontSize = Math.max(11, Math.round(size * 0.54));
  
  ctx.fillStyle = '#000';
  
  // Skipped coffee or cancelled: dashed circle outline
  if (status === 'skipped' || status === 'cancelled' || isSkippedCoffee) {
    // Dashed circle outline (per reference image 1 - leg 2)
    ctx.strokeStyle = '#000';
    ctx.lineWidth = 2;
    ctx.setLineDash([4, 3]);
    ctx.beginPath();
    ctx.arc(centerX, centerY, size / 2 - 1, 0, Math.PI * 2);
    ctx.stroke();
    ctx.setLineDash([]);
    
    // Number inside (black, no fill behind)
    if (status === 'cancelled') {
      ctx.fillStyle = '#000';
      ctx.font = `bold ${fontSize}px Inter, sans-serif`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText('X', centerX, centerY);
    } else {
      ctx.fillStyle = '#000';
      ctx.font = `bold ${fontSize}px Inter, sans-serif`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(number.toString(), centerX, centerY);
    }
  } else {
    // Normal: solid black circle
    ctx.beginPath();
    ctx.arc(centerX, centerY, size / 2, 0, Math.PI * 2);
    ctx.fill();
    
    // White number - v1.20: scaled font
    ctx.fillStyle = '#FFF';
    ctx.font = `bold ${fontSize}px Inter, sans-serif`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(number.toString(), centerX, centerY);
  }
  
  ctx.textAlign = 'left';
}

/**
 * Apply 1-bit threshold to a canvas in place.
 * v5.14.2 BP — device BMP has always hard-thresholded via canvasToBMP
 * (gray > 128 → white, else → black) so the panel paints only two
 * states. The PNG preview path used to export the pre-threshold
 * anti-aliased canvas, producing mid-grey pixels that misrepresent
 * what the hardware actually shows. Calling threshold1Bit before
 * canvas.toBuffer('image/png') makes the preview bit-equivalent to
 * the BMP that reaches the device.
 *
 * Shares the same luma formula (0.299R + 0.587G + 0.114B) and
 * threshold (>128) as canvasToBMP so the two export paths cannot
 * diverge.
 *
 * @param {Canvas} canvas - node-canvas instance; mutated in place
 */
export function threshold1Bit(canvas) {
  const ctx = canvas.getContext('2d');
  const w = canvas.width;
  const h = canvas.height;
  const imageData = ctx.getImageData(0, 0, w, h);
  const data = imageData.data;
  for (let i = 0; i < data.length; i += 4) {
    const gray = 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
    const v = gray > 128 ? 255 : 0;
    data[i] = v;
    data[i + 1] = v;
    data[i + 2] = v;
    data[i + 3] = 255;
  }
  ctx.putImageData(imageData, 0, 0);
}

/**
 * Convert canvas to 1-bit BMP for e-ink display
 */
function canvasToBMP(canvas) {
  const ctx = canvas.getContext('2d');
  ctx.imageSmoothingEnabled = false;
  const w = canvas.width;
  const h = canvas.height;
  const imageData = ctx.getImageData(0, 0, w, h);
  
  // BMP row size must be multiple of 4 bytes
  const rowSize = Math.ceil(w / 32) * 4;
  const dataSize = rowSize * h;
  
  // BMP header (14 bytes) + DIB header (40 bytes) + color table (8 bytes) = 62 bytes
  const buffer = Buffer.alloc(62 + dataSize);
  
  // BMP Header
  buffer.write('BM', 0);                        // Signature
  buffer.writeUInt32LE(62 + dataSize, 2);       // File size
  buffer.writeUInt32LE(62, 10);                 // Pixel data offset
  
  // DIB Header (BITMAPINFOHEADER)
  buffer.writeUInt32LE(40, 14);                 // DIB header size
  buffer.writeInt32LE(w, 18);                   // Width
  buffer.writeInt32LE(-h, 22);                  // Height (negative = top-down)
  buffer.writeUInt16LE(1, 26);                  // Color planes
  buffer.writeUInt16LE(1, 28);                  // Bits per pixel (1-bit)
  buffer.writeUInt32LE(0, 30);                  // Compression (none)
  buffer.writeUInt32LE(dataSize, 34);           // Image size
  buffer.writeInt32LE(2835, 38);                // X pixels per meter
  buffer.writeInt32LE(2835, 42);                // Y pixels per meter
  buffer.writeUInt32LE(2, 46);                  // Colors in color table
  buffer.writeUInt32LE(0, 50);                  // Important colors
  
  // Color table (black and white)
  buffer.writeUInt32LE(0x00000000, 54);         // Black (index 0)
  buffer.writeUInt32LE(0x00FFFFFF, 58);         // White (index 1)
  
  // Pixel data
  let offset = 62;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x += 8) {
      let byte = 0;
      for (let bit = 0; bit < 8 && (x + bit) < w; bit++) {
        const i = (y * w + x + bit) * 4;
        // Convert to grayscale and threshold
        const gray = 0.299 * imageData.data[i] + 0.587 * imageData.data[i + 1] + 0.114 * imageData.data[i + 2];
        if (gray > 128) {
          byte |= (0x80 >> bit); // White pixel = 1
        }
      }
      buffer.writeUInt8(byte, offset++);
    }
    // Pad row to 4-byte boundary
    const padding = rowSize - Math.ceil(w / 8);
    for (let p = 0; p < padding; p++) {
      buffer.writeUInt8(0, offset++);
    }
  }
  
  return buffer;
}

// v5.15.11 CC-FIX-11D — tz-aware HH:MM formatter for the cumulative
// clock-time band on transit leg cards. Mirrors the timezone fallback
// pattern already used for the status-bar arrival surface (line 2960).
function formatClockTime(ms, state) {
  if (!Number.isFinite(ms)) return null;
  const tzMap = { VIC:'Australia/Melbourne', NSW:'Australia/Sydney', QLD:'Australia/Brisbane',
    SA:'Australia/Adelaide', WA:'Australia/Perth', TAS:'Australia/Hobart', NT:'Australia/Darwin', ACT:'Australia/Sydney' };
  const tz = tzMap[state] || 'Australia/Melbourne';
  const local = new Date(new Date(ms).toLocaleString('en-US', { timeZone: tz }));
  const h24 = local.getHours();
  const min = local.getMinutes();
  const h12 = h24 % 12 || 12;
  const ampm = h24 >= 12 ? 'pm' : 'am';
  return `${h12}:${String(min).padStart(2, '0')}${ampm}`;
}

/**
 * Get dynamic leg zone based on total leg count
 * V13: Variable heights - walk legs are compact (1x), transit/coffee are double (2x)
 *
 * @param {number} legIndex - 1-based leg index
 * @param {number} totalLegs - total number of legs
 * @param {Array|null} legs - optional legs array for variable height calculation
 * @param {number} [displayWidth=800] - display width in pixels
 * @param {number} [displayHeight=480] - display height in pixels
 */
/**
 * v5.17.4 AM (RC: AJ refusal payload not surfaced on PNG) — render an
 * infeasibility banner in place of the legs band when the engine refuses
 * to ship the journey. Called at the legs-band entry when
 * `data.feasible === false` OR `data.summary.feasibility === 'infeasible'`.
 *
 * Renders a single full-width banner with:
 * - the user-readable feasibility message (centred, bold)
 * - a small forensic badge with the violation kind (e.g. "A1_INVERSION")
 *
 * Pure 1-bit (per Founder Principle P1) — no mid-grey pixels. Status-bar
 * + footer bands are preserved (caller doesn't enter this branch).
 *
 * See DEVELOPMENT-RULES §42.3.
 *
 * @pixel-exempt:1-bit-fillStyle-only — fillStyle is exclusively '#FFFFFF'
 *   (background) and '#000000' (text/border). No anti-aliased rendering
 *   primitives are used; output is naturally 1-bit black/white. The
 *   downstream `threshold1Bit()` pass at the top-level renderer entry is
 *   redundant for this band but applied uniformly to the canvas before
 *   PNG encode, so this exemption documents the local invariant rather
 *   than bypassing the global threshold.
 */
function renderInfeasibilityBanner(ctx, x, y, w, h, message, reason) { // @pixel-exempt:1-bit-fillStyle-only — pure 0/255, no anti-aliased primitives, downstream threshold1Bit applied uniformly
  ctx.save();
  // Pure-white background (defensive — band should already be white)
  ctx.fillStyle = '#FFFFFF';
  ctx.fillRect(x, y, w, h);
  // Black border for visual containment
  ctx.strokeStyle = '#000000';
  ctx.lineWidth = 2;
  ctx.strokeRect(x + 8, y + 8, w - 16, h - 16);
  // Banner heading
  ctx.fillStyle = '#000000';
  ctx.font = 'bold 28px Inter, sans-serif';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  const _heading = 'JOURNEY UNAVAILABLE';
  ctx.fillText(_heading, x + w / 2, y + h / 2 - 40);
  // User-readable message
  ctx.font = '20px Inter, sans-serif';
  const _msg = (message || 'Journey requires re-planning').toString();
  // Wrap if long — split at word boundaries to stay within band
  const _maxChars = Math.max(20, Math.floor((w - 64) / 11));
  let _line = '';
  const _lines = [];
  for (const word of _msg.split(/\s+/)) {
    const probe = _line ? `${_line} ${word}` : word;
    if (probe.length > _maxChars && _line) {
      _lines.push(_line);
      _line = word;
    } else {
      _line = probe;
    }
  }
  if (_line) _lines.push(_line);
  const _lineHeight = 28;
  const _msgStartY = y + h / 2 + 4 - ((_lines.length - 1) * _lineHeight) / 2;
  for (let i = 0; i < _lines.length; i++) {
    ctx.fillText(_lines[i], x + w / 2, _msgStartY + i * _lineHeight);
  }
  // Forensic reason badge (small, lower-right)
  if (reason) {
    ctx.font = '14px Inter, monospace';
    ctx.textAlign = 'right';
    ctx.fillText(String(reason), x + w - 24, y + h - 24);
  }
  ctx.restore();
}

function getDynamicLegZone(legIndex, totalLegs, legs = null, displayWidth = REF_W, displayHeight = REF_H) {
  const sy = displayHeight / REF_H;
  const sx = displayWidth / REF_W;
  const startY = Math.round(132 * sy);
  const endY = Math.round(432 * sy);  // V13: Reduced to 432 for taller footer (40px instead of 32px)
  const gap = Math.round(10 * sy);  // V13: Slightly smaller gap for more leg space
  const availableHeight = endY - startY;
  const legX = Math.round(8 * sx);
  const legW = displayWidth - Math.round(16 * sx);

  // V13: If we have the legs array, calculate variable heights
  if (legs && legs.length > 0) {
    // Calculate total "weight" - walk/coffee=1, transit=2
    let totalWeight = 0;
    const legWeights = legs.map(leg => {
      const isCompact = leg.type === 'walk' || leg.type === 'coffee';
      const weight = isCompact ? 1 : 2;
      totalWeight += weight;
      return weight;
    });

    // Calculate base unit height
    const totalGaps = (legs.length - 1) * gap;
    const baseUnit = Math.floor((availableHeight - totalGaps) / totalWeight);

    // Calculate Y position by summing previous legs
    let y = startY;
    for (let i = 0; i < legIndex - 1; i++) {
      y += (baseUnit * legWeights[i]) + gap;
    }

    const legHeight = baseUnit * legWeights[legIndex - 1];

    // Clamp heights — scale max based on leg count to avoid wasted space with few legs.
    // CC-FIX-13Pd-3: extended ladder to support 1-leg (walk-only) and 7-8 leg journeys.
    //   1 leg (walk-only): full-card; clampScale 2.0 yields a visible centred walk.
    //   2 legs: relaxed (clampScale 1.5).
    //   3 legs: relaxed (clampScale 1.25).
    //   4-6 legs: nominal (clampScale 1.0).
    //   7-8 legs: tightened (clampScale 0.85) to fit in the available band.
    const clampScale = legs.length <= 1 ? 2.0
      : legs.length <= 2 ? 1.5
      : legs.length <= 3 ? 1.25
      : legs.length <= 6 ? 1.0
      : 0.85;
    const walkMax = Math.round(40 * clampScale * sy);
    const transitMax = Math.round(80 * clampScale * sy);
    const maxHeight = legWeights[legIndex - 1] === 1 ? walkMax : transitMax;
    const finalHeight = Math.min(legHeight, maxHeight);

    return { id: `leg${legIndex}`, x: legX, y, w: legW, h: finalHeight };
  }

  // Fallback: equal heights (legacy behaviour)
  const maxLegHeight = Math.round(52 * sy);
  const legHeight = Math.min(maxLegHeight, Math.floor((availableHeight - (totalLegs - 1) * gap) / totalLegs));
  const y = startY + (legIndex - 1) * (legHeight + gap);

  return { id: `leg${legIndex}`, x: legX, y, w: legW, h: legHeight };
}

/**
 * Merge consecutive walk legs into a single leg (Section 7.5.1 MANDATORY)
 * Defensive pass — ensures no back-to-back walks ever appear in rendering
 */
function mergeConsecutiveWalkLegs(legs) {
  const merged = [];
  for (let i = 0; i < legs.length; i++) {
    const current = { ...legs[i] };
    if (current.type === 'walk' && i + 1 < legs.length && legs[i + 1].type === 'walk') {
      const next = legs[i + 1];
      current.minutes = (current.minutes || 0) + (next.minutes || 0);
      current.durationMinutes = (current.durationMinutes || 0) + (next.durationMinutes || 0);
      current.to = next.to || current.to;
      current.stopName = next.stopName || current.stopName;
      current.stationName = next.stationName || current.stationName;
      const resolvedDest = next.stopName || next.stationName ||
        current.stopName || current.stationName ||
        next.to || current.to || 'destination';
      current.title = next.title || `Walk to ${resolvedDest}`;
      i++;
    }
    merged.push(current);
  }
  return merged;
}

/**
 * v5.11.0: Collapse walk-faster transit legs into direct walks.
 * When a transit leg has walkFasterFlag=true AND is sandwiched between walk legs,
 * merge all three into a single walk to the final destination (the station).
 * The API marks legs but preserves them (Section 23.14). The renderer decides.
 */
function collapseWalkFasterLegs(legs) {
  const result = [];
  for (let i = 0; i < legs.length; i++) {
    const leg = legs[i];
    // Check: walk + walkFaster-transit + walk pattern
    if (leg.type === 'walk' && i + 2 < legs.length) {
      const transit = legs[i + 1];
      const walkAfter = legs[i + 2];
      if (transit.walkFasterFlag && walkAfter.type === 'walk') {
        // Merge into single walk to the final walk's destination
        const totalMins = (leg.minutes || 0) + (walkAfter.minutes || 0);
        const dest = walkAfter.stopName || walkAfter.stationName || walkAfter.to || 'station';
        result.push({
          ...leg,
          minutes: totalMins,
          durationMinutes: totalMins,
          title: `Walk to ${dest}`,
          subtitle: `${totalMins} min walk`,
          to: dest,
          stopName: walkAfter.stopName || leg.stopName,
          stationName: walkAfter.stationName || leg.stationName,
        });
        i += 2; // Skip the transit and second walk
        continue;
      }
    }
    result.push(leg);
  }
  return result;
}

/**
 * v5.14.7 F1 → v5.15.7 CC-FIX-5a: transit-leg MIN-box semantic.
 *
 * When the leg IS live and has a catchable next departure, the MIN-box
 * shows the departure countdown — the answer to "how long until I have
 * to leave?" The same value drives the "Next: N min LIVE" subtitle, so
 * the two surfaces read a single source of truth.
 *
 * When the leg is a timetable estimate, OR live data is present but the
 * catchability cascade left `nextDepartures` empty (CC-FIX-4b fallback
 * fired), the departure countdown is unknown — the MIN-box renders
 * `durationMinutes` (ride length), which is the only stable signal.
 * The v5.15.7 CC-FIX-4b `_catchabilityExhausted` / `_subtitleDegraded`
 * diagnostic flags indicate this branch fired.
 *
 * Fallback chain for transit legs:
 *   1. isLive + nextDepartures[0] finite → nextDepartures[0]
 *      (glanceable departure countdown — matches the live subtitle)
 *   2. isTimetableEstimate OR (isLive + empty nextDepartures) →
 *      durationMinutes (ride length — stable across renders)
 *   3. leg.minutes — scheduled-fallback minutesToDeparture
 *   4. leg.durationMinutes — last-resort sentinel so the box never blanks
 *   5. '--' — no data at all
 *
 * Walk/coffee legs are unchanged: leg.minutes (walk duration) remains
 * the correct value for those.
 *
 * The canonical semantic lives at
 * scripts/cc-constants.json::renderingConstants.legCardMinBoxSemantic.
 */
function pickLegTimeBoxMinutes(leg) {
  // v5.17.14 H4 — back-compat wrapper. Delegates to
  // `pickLegTimeBoxValueAndLabel` and returns just the value, preserving
  // existing callers that don't yet consume the conditional label. The
  // structured form is preferred at new call sites so the time-box label
  // ('MIN' vs 'RIDE') matches the value semantic. See DEVELOPMENT-RULES s44.5.
  const _structured = pickLegTimeBoxValueAndLabel(leg);
  return _structured == null ? null : _structured.value;
}

/**
 * v5.17.14 H4 — return time-box value AND its semantic label.
 *
 * RC: founder feedback "two-clock between MIN box and DEPART column" against
 * v5.17.13 production. The pre-v5.17.14 helper returned a number whose
 * semantic varied per branch (countdown vs ride length) but the renderer
 * always painted the label "MIN", causing user confusion: "3 MIN + DEPART
 * 8:29am" reads as "3 min countdown to 8:29am" but the value may be ride
 * duration in some branches.
 *
 * The fix surfaces a structured `{ value, label }` so the renderer can paint
 * an accurate semantic:
 *   • 'MIN'  — countdown to next catchable departure (today-mode live).
 *   • 'RIDE' — ride duration (tomorrow-mode or timetable-only).
 *
 * Returns `null` when the time box should be suppressed entirely
 * (`_tomorrowScheduledDeparture === true` per v5.16.18 FIX-R5). See
 * DEVELOPMENT-RULES s44.5.
 */
function pickLegTimeBoxValueAndLabel(leg) {
  // v5.17.18 N4 (RC: founder directive — *"the mins box on the legs should
  // show 'mins' not 'ride' and should indicate the minutes until the
  // departure for that catchable departure as it is from live gtfs data
  // and the arrival to that leg."*).
  //
  // The pre-v5.17.18 helper carried five 'RIDE' branches, an early-null
  // for `_tomorrowScheduledDeparture`, and an `_isTomorrowCommute` RIDE
  // override. All of those collectively suppressed the live-countdown
  // semantic in tomorrow-mode and replaced it with ride duration. Per
  // founder fix #2, commute-day affects only the coffee/cafe surface;
  // tomorrow-mode does NOT gate transit-leg display.
  //
  // The v5.17.14 H4 RIDE/MIN bifurcation rationale ("two-clock between
  // MIN box and DEPART column") is closed by v5.17.17 M3 (`_subtitleNowMs`
  // anchor sync), so the H4 disambiguation is no longer needed.
  //
  // Universal label: 'mins' (lowercase per founder's exact word).
  // Value source: legTiming.minutesToDeparture (preferred — v5.16.0
  // CC-FIX-13K + v5.16.12 CC-FIX-14B selected catchable, never first-
  // in-feed if uncatchable) → leg.minutes (scalar fallback) →
  // leg.nextDepartures[0] (scheduled-fallback countdown) → '--' sentinel.
  // See DEVELOPMENT-RULES §s44.5-supersede1.
  if (!leg) return null;
  const isTransitLeg = ['train', 'tram', 'bus', 'vline', 'ferry'].includes(leg.type);
  // v5.16.0 CC-FIX-13K — prefer the structured legTiming block when
  // present, falling back to scalar aliases for the v5.16.0 transition.
  const _minutesToDeparture = (leg.legTiming && Number.isFinite(leg.legTiming.minutesToDeparture))
    ? leg.legTiming.minutesToDeparture
    : (Number.isFinite(leg.minutes) ? leg.minutes : null);
  const _firstNextDeparture = (Array.isArray(leg.nextDepartures)
                               && leg.nextDepartures.length > 0
                               && Number.isFinite(leg.nextDepartures[0]))
    ? leg.nextDepartures[0]
    : null;
  if (isTransitLeg) {
    // v5.17.53 N2 — MIN-box derives from leg.departTimeMs - nowMs to match
    // DEPART label source. RC: v5.17.52 EXTENDED 30-min verify surfaced
    // 60/60 tram + 60/60 train DEPART/MIN-box mismatch — DEPART label
    // shows engine-cascade catchable (e.g., 3:20pm) while MIN-box read
    // nextDepartures[0]=soonest-live (often 0 = uncatchable). After v5.17.53
    // N2 engine fix, leg.departTimeMs is unified to the cascade-picked
    // catchable ms; MIN-box deriving from (leg.departTimeMs - nowMs)
    // ensures DEPART label and MIN-box show the SAME coherent value.
    // Falls through to legTiming/nextDepartures chain when leg.departTimeMs
    // is null (preserves prior fallback for graceful infeasibility render).
    const _n2NowMs = (typeof Date !== 'undefined' && Date.now) ? Date.now() : null;
    const _n2MinBoxValue = (Number.isFinite(leg.departTimeMs) && Number.isFinite(_n2NowMs))
      ? Math.max(0, Math.round((leg.departTimeMs - _n2NowMs) / 60000))
      : null;
    const _value = Number.isFinite(_n2MinBoxValue)
      ? _n2MinBoxValue
      : (Number.isFinite(_minutesToDeparture)
          ? _minutesToDeparture
          : (_firstNextDeparture != null ? _firstNextDeparture : '--'));
    return { value: _value, label: 'mins' };
  }
  // Walk / coffee legs do not paint the box upstream; preserve a non-null
  // return for any unanticipated future caller. Label 'mins' for parity.
  if (Number.isFinite(_minutesToDeparture)) return { value: _minutesToDeparture, label: 'mins' };
  return { value: '--', label: 'mins' };
}

/**
 * Render a journey leg zone (V10 Spec Section 5)
 * Includes: leg number, mode icon, title, subtitle, duration box
 * v1.20: Dynamic scaling based on leg height
 */
function renderLegZone(ctx, leg, zone, legNumber = 1, isHighlighted = false) { // @pixel-exempt:draws-to-caller-canvas-no-buffer-emission
  const { x, y, w, h } = { x: 0, y: 0, w: zone.w, h: zone.h };
  const status = leg.status || 'normal';
  
  // v1.20: Calculate scale factor based on leg height (baseline 52px)
  const baseHeight = 52;
  const scale = Math.min(1, h / baseHeight);
  const titleSize = Math.max(11, Math.round(16 * scale));
  const subtitleSize = Math.max(11, Math.round(12 * scale));  // v5.14.2 BP — 1-bit legibility floor
  const iconSize = Math.max(20, Math.round(32 * scale));
  const numberSize = Math.max(16, Math.round(24 * scale));
  
  // Determine border style based on status (V10 Spec Section 5.1)
  let borderWidth = 2;
  let borderDash = [];
  
  if (status === 'delayed') {
    borderWidth = 3;
    borderDash = [6, 4];
  } else if (leg.type === 'coffee' && leg.canGet) {
    borderWidth = 3;
  } else if (leg.type === 'coffee' && !leg.canGet) {
    borderWidth = 2;
    borderDash = [];  // Solid border for skipped coffee
  }
  
  // Background
  const isCoffeeInverted = leg.type === 'coffee' && leg.canGet;
  if (isHighlighted || isCoffeeInverted) {
    ctx.fillStyle = '#000';
    ctx.fillRect(x, y, w, h);
    ctx.fillStyle = '#FFF';
  } else {
    ctx.fillStyle = '#FFF';
    ctx.fillRect(x, y, w, h);
    ctx.fillStyle = '#000';

    // Border — V16.0: No border for walk legs (borderless, distinguished by compact height + icon)
    if (leg.type !== 'walk') {
      ctx.strokeStyle = '#000';
      ctx.lineWidth = borderWidth;
      ctx.setLineDash(borderDash);
      ctx.strokeRect(x + borderWidth/2, y + borderWidth/2, w - borderWidth, h - borderWidth);
      ctx.setLineDash([]);
    }
  }
  
  // Leg number circle (V10 Spec Section 5.2) - scaled
  // V16.0: Coffee-can-get legs have no number bubble
  const isCoffeeCanGetZone = leg.type === 'coffee' && leg.canGet !== false;
  const numberX = x + 6;
  const numberY = y + (h - numberSize) / 2;
  if (!isCoffeeCanGetZone) {
    drawLegNumber(ctx, legNumber, numberX, numberY, status, numberSize);
  }

  // Mode icon (V10 Spec Section 5.3) - scaled
  // V16.0: Coffee-can-get has no number bubble, icon starts closer to left
  const iconX = isCoffeeCanGetZone ? x + 6 : numberX + numberSize + 4;
  const iconY = y + (h - iconSize) / 2;

  // For skipped coffee, use outline variant (1-bit safe, no gray pixels)
  const useOutline = (leg.type === 'coffee' && !leg.canGet);
  // v5.15.2 BB2: upstream mapping (Part BB1) makes leg.type canonical, so
  // the rendered icon type IS leg.type. The stamp is retained as a
  // diagnostic trace for deploy-verify.
  leg._renderedAsType = leg.type;
  drawModeIcon(ctx, leg.type, iconX, iconY, iconSize, useOutline, leg);
  
  // Main text area (1-bit: ALL text must be #000 or #FFF, no gray)
  const textX = iconX + iconSize + 8;
  const textColor = (isHighlighted || isCoffeeInverted) ? '#FFF' : '#000';  // E-ink 1-bit: NO GRAY
  ctx.fillStyle = textColor;
  
  // v1.20: Calculate vertical positions based on height
  const textAreaHeight = h - 4;
  const titleY = y + Math.round(textAreaHeight * 0.15);
  const subtitleY = y + Math.round(textAreaHeight * 0.55);
  
  // Title with status prefix (V10 Spec Section 5.4)
  // v1.23: Removed emoji prefixes - they render as artifacts on e-ink
  // Status is already indicated by border style and we have proper icons
  ctx.font = `bold ${titleSize}px Inter, sans-serif`;
  ctx.textBaseline = 'top';
  
  // v5.9.0 (T7 + T11 / B7): Always call the shared formatter directly.
  // Previously the leg.title-OR-getLegTitle(leg) chain short-circuited to
  // the pre-populated leg.title (always set by buildLegTitle at the API),
  // making the renderer's own title logic dead code. Now both sites
  // consume the single shared formatLegTitle in leg-title-formatter.js.
  // v5.17.32 W36 — guard the description above against the source-pin
  // matcher: previous wording included the literal short-circuit pattern
  // verbatim, which the W36 regression test would otherwise count as a
  // surviving short-circuit. Behaviour is unchanged (this is a comment).
  const title = getLegTitle(leg);
  ctx.fillText(title, textX, titleY);
  
  // v1.20: Time box dimensions (scaled) - define early for DEPART positioning
  // V16.0: Coffee legs have no time box
  const hasTimeBox = leg.type !== 'coffee' && leg.type !== 'walk';
  const timeBoxW = hasTimeBox ? Math.max(56, Math.round(72 * scale)) : 0;
  const timeBoxX = w - timeBoxW;

  // Subtitle (V10 Spec Section 5.5)
  // Calculate max width to prevent overlap with DEPART column and time box
  const hasDepart = ['train', 'tram', 'bus', 'vline', 'ferry'].includes(leg.type) && leg.departTime;
  const departColW = hasDepart ? 55 : 0;  // v1.20: narrower DEPART column
  const subtitleMaxWidth = w - textX - timeBoxW - departColW - 8;
  
  ctx.font = `${subtitleSize}px Inter, sans-serif`;
  // V15.0: screen.js provides subtitle with "Next: X, Y min LIVE" (catchable only)
  let subtitle = leg.subtitle || getLegSubtitle(leg);

  // v5.15.7 CC-FIX-4c: width budget that prioritises "Next: ..." over any
  // decorative prefix. Phase 4.3 founder device evidence showed transit-leg
  // subtitles truncated so that the "Next:" content was clipped off the
  // right while a prefix occupied the left of the available width. When the
  // subtitle contains a "... • Next: ..." structure, drop prefix segments
  // left-first until the "Next:" span fits. "Next:" content is never
  // truncated mid-number. Falls through to the existing progressive-drop
  // logic below for the multi-departure case, then to the legacy Unicode-
  // ellipsis truncation as a final guard against render clip.
  const nextPrefixMatch = /^(.+? • )(Next: .+? min(?: LIVE)?)$/.exec(subtitle);
  if (nextPrefixMatch && ctx.measureText(subtitle).width > subtitleMaxWidth) {
    const nextSpan = nextPrefixMatch[2];
    let prefix = nextPrefixMatch[1];
    // Progressively drop leading "${seg} • " chunks while an earlier
    // separator exists. Always keep the "Next:" span intact.
    while (prefix && ctx.measureText(prefix + nextSpan).width > subtitleMaxWidth) {
      const cutIdx = prefix.indexOf(' • ');
      if (cutIdx < 0) { prefix = ''; break; }
      prefix = prefix.slice(cutIdx + 3);
    }
    subtitle = prefix + nextSpan;
    // If even the bare "Next:" span overflows the row (very narrow),
    // the progressive-drop and ellipsis paths below remain as guards.
  }

  // v5.15.0 L2: render-budget truncation for multi-departure subtitles.
  // Progressive drop of the 3rd then 2nd departure, then emit "+N" to
  // signal that more catchable departures were available but would not
  // fit the leg row. Preserves the first (soonest) departure and its
  // LIVE/Scheduled tag in every truncation. Falls through to the legacy
  // Unicode-ellipsis truncation for non-"Next:" subtitles.
  const nextMatch = /^(Next: )(.+?)( min(?: LIVE)?)$/.exec(subtitle);
  if (nextMatch && ctx.measureText(subtitle).width > subtitleMaxWidth) {
    const prefix = nextMatch[1];
    const tail = nextMatch[3];
    const parts = nextMatch[2].split(', ').map(s => s.trim()).filter(Boolean);
    let n = parts.length;
    while (n > 1 && ctx.measureText(`${prefix}${parts.slice(0, n).join(', ')}${tail}`).width > subtitleMaxWidth) {
      n -= 1;
    }
    const dropped = parts.length - n;
    subtitle = dropped > 0
      ? `${prefix}${parts.slice(0, n).join(', ')}${tail} +${dropped}`
      : `${prefix}${parts.slice(0, n).join(', ')}${tail}`;
    // If the +N form still overflows (very narrow row), fall through to
    // ellipsis truncation below to guarantee no render clip.
  }

  // Truncate subtitle if too long (pixel-aware with Unicode ellipsis)
  if (ctx.measureText(subtitle).width > subtitleMaxWidth) {
    const ellipsis = '\u2026';
    const ellipsisW = ctx.measureText(ellipsis).width;
    while (ctx.measureText(subtitle).width + ellipsisW > subtitleMaxWidth && subtitle.length > 5) {
      subtitle = subtitle.slice(0, -1);
    }
    subtitle = subtitle.trimEnd() + ellipsis;
  }
  ctx.fillText(subtitle, textX, subtitleY, subtitleMaxWidth);

  // v1.26: DEPART column - scales with leg height
  if (hasDepart) {
    const departColW = Math.max(35, Math.round(45 * scale));
    const departX = timeBoxX - departColW / 2 - 5;
    ctx.fillStyle = textColor;
    // Two-line label: "PLANNED" / "DEPART" - scaled
    const labelSize = Math.max(5, Math.round(6 * scale));
    const timeSize = Math.max(11, Math.round(10 * scale));  // v5.14.2 BP — 1-bit legibility floor
    ctx.font = `${labelSize}px Inter, sans-serif`;
    ctx.textAlign = 'center';
    ctx.fillText('PLANNED', departX, titleY);
    ctx.fillText('DEPART', departX, titleY + labelSize + 1);
    // Time below - scaled
    ctx.font = `bold ${timeSize}px Inter, sans-serif`;
    ctx.fillText(leg.departTime, departX, subtitleY);
    ctx.textAlign = 'left';
  }
  
  // Time box (right side, fills to edge) - V10 Spec Section 5.6
  // v1.20: timeBoxW and timeBoxX already defined above for DEPART positioning
  const timeBoxH = h;
  const timeBoxY = y;
  
  // V16.0: Time box only for transit legs (not coffee or walk)
  if (hasTimeBox) {
    let timeBoxBg = '#000';
    let timeBoxTextColor = '#FFF';

    if (isHighlighted) {
      timeBoxBg = '#FFF';
      timeBoxTextColor = '#000';
    } else if (status === 'delayed') {
      timeBoxBg = '#FFF';
      timeBoxTextColor = '#000';
      ctx.strokeStyle = '#000';
      ctx.lineWidth = 3;
      ctx.setLineDash([6, 4]);
      ctx.strokeRect(timeBoxX + 2, timeBoxY + 2, timeBoxW - 4, timeBoxH - 4);
      ctx.setLineDash([]);
    }

    // Time box background
    ctx.fillStyle = timeBoxBg;
    if (timeBoxBg === '#000') {
      ctx.fillRect(timeBoxX, timeBoxY, timeBoxW, timeBoxH);
    }

    const minFontSize = Math.max(16, Math.round(22 * scale));
    const labelFontSize = Math.max(7, Math.round(9 * scale));
    const minOffset = Math.round(8 * scale);
    const labelOffset = Math.round(12 * scale);

    ctx.fillStyle = timeBoxTextColor;
    ctx.font = `bold ${minFontSize}px Inter, sans-serif`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';

    // v5.14.7 (F1): delegate to the shared pickLegTimeBoxMinutes helper.
    // For transit legs, prefers leg.nextDepartures[0] (minutes from NOW to
    // next catchable departure) so the box matches the "Next: N min LIVE"
    // subtitle source. Falls back to leg.minutes (scheduled-fallback
    // countdown), then durationMinutes (ride length) as a last resort.
    // For walk/coffee legs, leg.minutes (walk duration) is still the
    // correct value.
    // v5.16.18 FIX-R5: picker returns null when leg._tomorrowScheduledDeparture
    // is true. Skip the MIN-box render — the leg's DEPART time string carries
    // the user-visible information for tomorrow's commute window.
    // v5.17.14 H4: structured form for conditional MIN/RIDE label.
    const _timeBox = pickLegTimeBoxValueAndLabel(leg);
    if (_timeBox != null) {
      ctx.fillText(String(_timeBox.value), timeBoxX + timeBoxW / 2, timeBoxY + timeBoxH / 2 - minOffset);

      ctx.font = `${labelFontSize}px Inter, sans-serif`;
      ctx.fillText(_timeBox.label, timeBoxX + timeBoxW / 2, timeBoxY + timeBoxH / 2 + labelOffset);
    }
  }
  
  // Reset
  ctx.textAlign = 'left';
  ctx.fillStyle = '#000';
}

/**
 * Generate leg title from leg data.
 *
 * v5.9.0 (T11): Delegates to the shared formatLegTitle module. Renderer-
 * specific overrides (diversion walks, rail replacement bus, ferry, vline,
 * transit, wait) are handled here before the shared formatter is called.
 */
function getLegTitle(leg) {
  // Renderer-specific overrides — not covered by the shared formatter.
  //
  // v5.15.9 CC-FIX-9A-3: every display-route read inside the renderer
  // prefers the display-only composite `_multiServiceDisplayRoute` (e.g.
  // "6/58+2") over the canonical scalar identity `routeNumber`. The
  // canonical field is always scalar post-CC-FIX-9A-1; the composite is
  // opt-in for the title surface only.
  if (leg.type === 'walk' && leg.isDiversion) return 'Walk Around Diversion';
  if (leg.type === 'tram' && leg.status === 'diverted') {
    const _displayRoute = leg._multiServiceDisplayRoute ?? leg.routeNumber;
    return `Route ${_displayRoute || ''} Diverted`;
  }
  if (leg.type === 'bus' && leg.isReplacement) return 'Rail Replacement Bus';

  if (leg.type === 'ferry') {
    const ferryDest = leg.destination?.name || leg.arrivalStop || leg.to || 'City';
    return `Ferry to ${ferryDest}`;
  }
  if (leg.type === 'vline') {
    const vlineDest = leg.destination?.name || leg.arrivalStop || leg.to || 'City';
    return `V/Line to ${vlineDest}`;
  }
  if (leg.type === 'transit') {
    const transitDest = leg.destination?.name || leg.arrivalStop || leg.to || 'City';
    const _displayRoute = leg._multiServiceDisplayRoute ?? leg.routeNumber;
    return `${leg.mode || 'Transit'} ${_displayRoute || ''} to ${transitDest}`;
  }
  if (leg.type === 'wait') {
    return `Wait at ${leg.location || leg.stopName || 'stop'}`;
  }

  // v5.17.53 N1 — Preserve engine-authoritative leg.title for walk legs.
  // RC: v5.17.52 EXTENDED 30-min verify surfaced JSON has 180/180 specific
  // walk titles ("Walk to Toorak Rd/Chapel St", "Walk to South Yarra Station",
  // "Walk to 80 Collins St") but admin DDP renders generic "Walk to Station"
  // for legs 1+5 (the home→tram-stop and station→work walks). Renderer's
  // getLegTitle() called formatLegTitle() unconditionally, which reads
  // leg.destinationName/leg.to/leg.stopName/leg.stationName/leg.workName
  // (often null for these walks) but NEVER reads leg.title. Mirrors v5.17.44
  // E1 pattern (renderer preserves engine-authoritative subtitle when
  // leg._subtitleSource set). Generic by construction: reads opaque leg.title
  // string; falls through to formatLegTitle for safety when title absent.
  if (leg.type === 'walk' && typeof leg.title === 'string' && leg.title.length > 0) {
    return leg.title;
  }
  // All other leg types (walk, coffee, train, tram, bus) go through the
  // canonical shared formatter so the API and renderer stay in sync.
  if (['walk', 'coffee', 'train', 'tram', 'bus'].includes(leg.type)) {
    return formatLegTitle(leg);
  }

  return leg.type || 'Leg';
}

/**
 * Check if a stop name is generic/unhelpful for display
 */
function isGenericStop(name) {
  if (!name) return true;
  const generic = ['station', 'tram stop', 'bus stop', 'platform', 'stop', 'city', 'terminus'];
  return generic.includes(name.toLowerCase().trim());
}

/**
 * Generate leg subtitle from leg data (V10 Spec Section 5.5)
 */
function getLegSubtitle(leg) {
  const status = leg.status || 'normal';
  
  switch (leg.type) {
    case 'walk':
      // V15.0: Coffee bypass walk — direct route skipping cafe
      if (leg.coffeeBypass) {
        const dest = leg.to || leg.stopName || leg.stationName || '';
        return dest ? `Bypass coffee, direct to ${dest}` : 'Bypass coffee, recalculating direct';
      }
      // Diversion walk (per ref image 8)
      if (leg.isDiversion) {
        return leg.diversionReason || 'Extra walk due to works';
      }
      // First walk: "From home • [dest]" or "From work • [dest]" (per ref images 5, 8)
      if (leg.isFirst || leg.fromHome || leg.fromWork) {
        const dest = leg.to || leg.destination?.name || '';
        const origin = leg.fromWork ? 'From work' : 'From home';
        return dest ? `${origin} • ${dest}` : origin;
      }
      // Final walk to home (per ref image 8)
      if (leg.toHome) {
        return leg.destination?.address || leg.to || '';
      }
      const location = leg.platform || leg.location || leg.to || '';
      const dist = leg.distanceMeters || leg.distance;
      return dist ? `${location} • ${dist}m` : location;
      
    case 'coffee':
      // V13.2: Coffee status - only show open/closed and busyness
      // No timing calculations relative to arrival (per user request)
      if (leg.skipReason === 'closed' || leg.cafeClosed) {
        // Cafe is closed
        const opensAt = leg.opensAt || leg.cafeOpensAt;
        return opensAt ? `CLOSED — Opens at ${opensAt}` : 'CLOSED — Cafe not open';
      }
      // V15.0: Handle skipped coffee (running late or other skip reasons)
      if (leg.canGet === false || leg.status === 'skipped' || leg.state === 'skip') {
        return leg.subtitle || '[X] SKIPPED — No time for coffee';
      }

      // V13.2: Show busyness level only (not timing-dependent)
      const busyness = leg.busyness || leg.busyLevel || 'low';
      const busyLabel = busyness === 'high' ? 'Busy' : busyness === 'medium' ? 'Moderate' : 'Quiet';
      const waitTime = leg.coffeeWaitTime || leg.coffeeTime || (busyness === 'high' ? 8 : busyness === 'medium' ? 5 : 3);

      // Show coffee with busyness and estimated wait
      if (leg.fridayTreat || leg.isFriday) {
        return `FRIDAY TREAT • ${busyLabel} • ~${waitTime} min`;
      }
      return `COFFEE • ${busyLabel} • ~${waitTime} min wait`;
      
    case 'tram':
    case 'train':
    case 'bus':
    case 'ferry':
    case 'vline':
    case 'transit':
      // Transit: show line name + routing + "Next: X, Y min"
      // V1.40: Metro Tunnel compliance
      const lineName = leg.lineName || leg.routeName || '';
      
      // v1.40: Calculate live countdown from absolute times if available
      // V15.0: Filter to catchable departures only (per Critical Pattern #6)
      // v5.17.18 N3 (RC: founder directive — *"the leg subtitles for transit
      // modes must show next x,y,z (as mins to departure, starting from the
      // soonest live catchable departure from that leg)."*). Pre-v5.17.18
      // gated the entire `Next: x, y, z` countdown on `_isTomorrowCommute
      // === true` (v5.16.6 Se / CC-FIX-13Sc), suppressing the subtitle on
      // every tomorrow-mode leg. Per founder fix #2, commute-day affects
      // only the coffee/cafe surface; the subtitle composition path now
      // runs unconditionally for transit legs.
      //
      // The v5.16.6 Se concern (tomorrow-anchored ms blending with
      // today's nowMs to produce 18-19hr countdowns) is closed upstream
      // by N1+N2 — `nextDepartureTimesMs` is no longer day-filtered or
      // tomorrow-anchored, so every entry is a live forward-window ms
      // from now.
      //
      // The v5.17.17 M3 anchor (`_subtitleNowMs`) is preserved verbatim
      // and now activates more often after this gate is removed.
      // See DEVELOPMENT-RULES §s44.8.
      let nextDepartures = [];
      if (leg.nextDepartureTimesMs && leg.nextDepartureTimesMs.length > 0) {
        // v5.17.17 M3 — anchor subtitle minute to API-stamped nowMs.
        // v5.17.31 W31 — _subtitleNowMs anchor clamp.
        // RC: v5.17.30 cycle 1 founder finding — admin DDP showed
        // "Next: ~2 min" with "Depart 12:17pm" while clock was 12:08pm,
        // a 9-min gap. Hypothesis: _subtitleNowMs was set at engine-
        // compute time but admin render fired later (renderer fetched
        // stale cached frame OR API ran on a previous cycle's render).
        // When `(Date.now() - _subtitleNowMs) >= STALE_SUBTITLE_THRESHOLD_MS`,
        // clamp to current Date.now() so the user sees minutes from now,
        // not minutes from cache-time.
        // Threshold matches GTFS-RT cache TTL (30s) — beyond that the
        // anchor is older than the freshest live data could be.
        // Generic by construction: data-format rule.
        const STALE_SUBTITLE_THRESHOLD_MS = 30000;
        const _subtitleAnchorMs = (
          Number.isFinite(leg._subtitleNowMs)
            && (Date.now() - leg._subtitleNowMs) < STALE_SUBTITLE_THRESHOLD_MS
        )
          ? leg._subtitleNowMs
          : Date.now();
        nextDepartures = leg.nextDepartureTimesMs
          .map(depMs => Math.max(0, Math.round((depMs - _subtitleAnchorMs) / 60000)))
          .filter(mins => mins >= 0 && mins <= 90);
      } else if (leg.nextDepartures && leg.nextDepartures.length > 0) {
        // Only use pre-filtered catchable departures from screen.js
        nextDepartures = leg.nextDepartures.filter(m => m >= 0 && m <= 90);
      }
      
      let parts = [];
      if (lineName) parts.push(lineName);
      
      // V1.40: Add Metro Tunnel or City Loop routing indicator
      if (leg.viaMetroTunnel || leg.via?.toLowerCase().includes('metro tunnel')) {
        parts.push('via Metro Tunnel');
      } else if (leg.viaCityLoop || leg.via?.toLowerCase().includes('city loop')) {
        parts.push('via City Loop');
      } else if (leg.via) {
        // Generic via indicator
        parts.push(`via ${leg.via}`);
      }
      
      // Add "Next: X, Y min" with LIVE/SCHED indicator or ~ prefix for timetable data
      // V15.0: Use explicit isLive flag — only true when GTFS-RT data matched
      // v5.14.6 Part E3: prefer leg.liveStateTag (canonical) with fallback to legacy leg.isLive
      //   — closes the leg-2-no-tag / leg-4-LIVE-tag drift where scheduled legs had no visual tag
      let legTag;
      if (leg.liveStateTag === 'LIVE') legTag = 'LIVE';
      else if (leg.liveStateTag === 'SCHEDULED') legTag = 'SCHED';
      else if (leg.liveStateTag === null || leg.liveStateTag === undefined) {
        // Legacy fallback for any pre-E1 data objects still in flight
        legTag = leg.isLive === true ? 'LIVE' : null;
      } else legTag = null;
      // v5.17.49 J5 — Suppress LIVE pill on uncatchable transit leg. RC: cycle
      // 18 + monitor30 showed `leg.feasible === false && leg.isLive === true`
      // produced `liveStateTag: 'LIVE'` and rendered the LIVE pill, contradicting
      // the summary-level "LAST X DEPARTED" I3 message (engine + per-summary
      // verdict say journey is infeasible; per-leg visual disagrees). J5 swaps
      // LIVE → MISSED when leg._feasibilityReason === 'fallback-minutes-pre-arrival'
      // so per-leg surface coheres with summary. Generic by construction:
      // reads opaque leg.feasible boolean + _feasibilityReason string; no
      // per-mode/route hardcoding; works for any user, any line.
      // Closes founder paramount "live data accurate AND meaningful" (v5.17.39+).
      if (leg.feasible === false && leg._feasibilityReason === 'fallback-minutes-pre-arrival' && legTag === 'LIVE') {
        legTag = 'MISSED';
      }
      const hasLiveData = legTag === 'LIVE';
      const liveIndicator = legTag ? ` ${legTag}` : '';
      const tilde = hasLiveData ? '' : '~';
      // v5.17.49 J1 — H6 per-entry tilde marker (Path B renderer fallback).
      // RC: engine pre-bakes the subtitle string at Path A (engine subtitle)
      // and renderer Path B previously applied an all-or-nothing tilde at
      // the start of the string. Neither distinguished per-entry live vs
      // padded. v5.17.47 H6 stamps _h6FirstPaddedIndex on the leg; Path B
      // consumes it here to mark padded entries with `~` prefix while
      // leaving live anchors unmarked. Closes founder paramount "3x next
      // live departures paramount" + "verify with live data and substitute
      // with dynamic timing until next verification" (v5.17.41).
      // Generic by construction: index-based; reads opaque per-entry array.
      const _j1FirstPaddedIdx = (typeof leg._h6FirstPaddedIndex === 'number' && leg._h6FirstPaddedIndex >= 0)
        ? leg._h6FirstPaddedIndex
        : -1;
      const _j1Mark = (m, idx) => (_j1FirstPaddedIdx >= 0 && idx >= _j1FirstPaddedIdx) ? `~${m}` : `${m}`;
      if (nextDepartures.length >= 3) {
        parts.push(`${tilde}Next: ${_j1Mark(nextDepartures[0], 0)}, ${_j1Mark(nextDepartures[1], 1)}, ${_j1Mark(nextDepartures[2], 2)} min${liveIndicator}`);
      } else if (nextDepartures.length === 2) {
        parts.push(`${tilde}Next: ${_j1Mark(nextDepartures[0], 0)}, ${_j1Mark(nextDepartures[1], 1)} min${liveIndicator}`);
      } else if (nextDepartures.length === 1) {
        parts.push(`${tilde}Next: ${_j1Mark(nextDepartures[0], 0)} min${liveIndicator}`);
      }
      
      // Add delay info if delayed
      if (status === 'delayed' && leg.delayMinutes) {
        return `+${leg.delayMinutes} MIN • ${parts.join(' • ')}`;
      }
      
      // Add diversion stop if diverted
      if (status === 'diverted' && leg.diversionStop) {
        parts.push(leg.diversionStop);
      }
      
      return parts.join(' • ');
      
    case 'wait':
      return leg.location ? `At ${leg.location}` : '';
      
    default:
      return leg.subtitle || '';
  }
}

/**
 * Draw battery icon with fill level
 * @param {CanvasRenderingContext2D} ctx - Canvas context
 * @param {number} x - X position
 * @param {number} y - Y position
 * @param {number} percent - Battery percentage (0-100)
 * @param {number} size - Icon size (default 12)
 */
function drawBatteryIcon(ctx, x, y, percent, size = 12) {
  const w = size * 1.8;  // Battery body width
  const h = size;        // Battery body height
  const tipW = size * 0.15;  // Battery tip width
  const tipH = size * 0.4;   // Battery tip height
  const padding = 2;

  // Battery outline
  ctx.strokeStyle = '#000';
  ctx.lineWidth = 1;
  ctx.strokeRect(x, y, w, h);

  // Battery tip (positive terminal)
  ctx.fillStyle = '#000';
  ctx.fillRect(x + w, y + (h - tipH) / 2, tipW, tipH);

  // Battery fill level
  const fillWidth = Math.max(0, ((w - padding * 2) * Math.min(100, percent)) / 100);
  ctx.fillStyle = '#000';
  ctx.fillRect(x + padding, y + padding, fillWidth, h - padding * 2);
}

/**
 * Render header location zone
 * V13.6: Now includes battery icon and percentage
 */
function renderHeaderLocation(data, prefs) {
  const zone = ZONES['header.location'];
  const canvas = createCanvas(zone.w, zone.h);
  const ctx = canvas.getContext('2d');
  ctx.imageSmoothingEnabled = false;

  ctx.fillStyle = '#FFF';
  ctx.fillRect(0, 0, zone.w, zone.h);

  ctx.fillStyle = '#000';
  ctx.font = 'bold 14px Inter, sans-serif';
  ctx.textBaseline = 'top';

  let location = (data.location || data.origin || 'HOME').toUpperCase();

  // B4: Truncate location text to zone width (Section 7.2-7.3 compliance)
  const locationMaxWidth = zone.w - 40;
  if (ctx.measureText(location).width > locationMaxWidth) {
    const ellipsis = '\u2026';
    const ellipsisW = ctx.measureText(ellipsis).width;
    while (ctx.measureText(location).width + ellipsisW > locationMaxWidth && location.length > 3) {
      location = location.slice(0, -1);
    }
    location = location.trimEnd() + ellipsis;
  }
  ctx.fillText(location, 0, 4);

  // V13.6: Battery indicator (if provided by device)
  const batteryPercent = data.battery_percent;
  if (batteryPercent !== null && batteryPercent !== undefined) {
    const locationWidth = ctx.measureText(location).width;
    const batteryX = locationWidth + 8;
    const batteryY = 3;

    // Draw battery icon
    drawBatteryIcon(ctx, batteryX, batteryY, batteryPercent, 10);

    // Draw percentage text
    ctx.font = 'bold 11px Inter, sans-serif';
    ctx.fillText(`${batteryPercent}%`, batteryX + 22, 4);
  }

  return canvasToBMP(canvas);
}

/**
 * Render header time zone
 */
function renderHeaderTime(data, prefs) {
  const zone = ZONES['header.time'];
  const canvas = createCanvas(zone.w, zone.h);
  const ctx = canvas.getContext('2d');
  ctx.imageSmoothingEnabled = false;

  ctx.fillStyle = '#FFF';
  ctx.fillRect(0, 0, zone.w, zone.h);
  
  ctx.fillStyle = '#000';
  // v1.26: Maximum clock size (96px), positioned to fill zone
  ctx.font = '900 96px Inter, sans-serif';
  ctx.textBaseline = 'top';
  
  const time = data.current_time || data.time || '--:--';
  ctx.fillText(time, 0, -10);  // Negative offset to maximize visible size
  
  return canvasToBMP(canvas);
}

/**
 * Render header day/date zone
 */
function renderHeaderDayDate(data, prefs) {
  const zone = ZONES['header.dayDate'];
  const canvas = createCanvas(zone.w, zone.h);
  const ctx = canvas.getContext('2d');
  ctx.imageSmoothingEnabled = false;

  ctx.fillStyle = '#FFF';
  ctx.fillRect(0, 0, zone.w, zone.h);
  
  ctx.fillStyle = '#000';
  
  // Day of week
  ctx.font = 'bold 20px Inter, sans-serif';
  ctx.textBaseline = 'top';
  ctx.fillText(data.day || '', 0, 8);
  
  // Date
  ctx.font = '16px Inter, sans-serif';
  ctx.fillText(data.date || '', 0, 36);
  
  return canvasToBMP(canvas);
}

/**
 * Render weather zone (V10 Spec Section 2.6 & 2.7)
 * Includes temperature, condition, and umbrella indicator
 */
function renderHeaderWeather(data, prefs) {
  const zone = ZONES['header.weather'];
  const canvas = createCanvas(zone.w, zone.h);
  const ctx = canvas.getContext('2d');
  ctx.imageSmoothingEnabled = false;

  ctx.fillStyle = '#FFF';
  ctx.fillRect(0, 0, zone.w, zone.h);
  
  // Weather box border (V10 Spec Section 2.6)
  // v1.26: Better spacing for temp and condition
  ctx.strokeStyle = '#000';
  ctx.lineWidth = 2;
  ctx.strokeRect(2, 2, zone.w - 4, 60);
  
  ctx.fillStyle = '#000';
  ctx.textAlign = 'center';
  
  // Temperature (larger, top of box)
  ctx.font = 'bold 32px Inter, sans-serif';
  ctx.textBaseline = 'top';
  const temp = data.temp ?? data.temperature ?? '--';
  ctx.fillText(`${temp}°`, zone.w / 2, 4);
  
  // Condition (below temp with clear separation)
  ctx.font = '14px Inter, sans-serif';
  let condition = data.condition || data.weather || '';
  // Truncate if too long for box width
  while (ctx.measureText(condition).width > zone.w - 16 && condition.length > 3) {
    condition = condition.slice(0, -1);
  }
  ctx.fillText(condition, zone.w / 2, 42);

  // V15.0: Feels-like temperature from mindset engine (wind chill)
  if (data.mindset_feels_like) {
    ctx.font = '12px Inter, sans-serif';
    ctx.fillStyle = '#000';
    ctx.fillText(data.mindset_feels_like, zone.w / 2, 56);
  }

  // V14.0: Lifestyle context suggestions (replaces simple umbrella indicator)
  // Uses lifestyle_display from LifestyleContext engine, falls back to umbrella logic
  const umbrellaY = 66;
  const umbrellaH = 18;
  const umbrellaW = zone.w - 8;
  const umbrellaX = 4;

  const lifestyleDisplay = data.lifestyle_display;
  const needsUmbrella = data.rain_expected || data.precipitation > 30 ||
    (data.condition && /rain|shower|storm|drizzle/i.test(data.condition));

  // Determine display text: prefer lifestyle engine output, fallback to basic umbrella
  let displayText = lifestyleDisplay || (needsUmbrella ? 'BRING UMBRELLA' : 'NO UMBRELLA');
  const isAlert = needsUmbrella || (lifestyleDisplay && /UMBRELLA|JACKET|HYDRAT/i.test(lifestyleDisplay));

  // B4: Truncate lifestyle text to weather zone width (Section 7.2-7.3 compliance)
  ctx.font = 'bold 12px Inter, sans-serif';
  if (ctx.measureText(displayText).width > umbrellaW - 8) {
    const ellipsis = '\u2026';
    const ellipsisW = ctx.measureText(ellipsis).width;
    while (ctx.measureText(displayText).width + ellipsisW > umbrellaW - 8 && displayText.length > 3) {
      displayText = displayText.slice(0, -1);
    }
    displayText = displayText.trimEnd() + ellipsis;
  }

  if (isAlert) {
    // V15.0: Black background with white text — action needed (bring umbrella, jacket, etc.)
    ctx.fillStyle = '#000';
    ctx.fillRect(umbrellaX, umbrellaY, umbrellaW, umbrellaH);
    ctx.fillStyle = '#FFF';
    ctx.font = 'bold 12px Inter, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(displayText, umbrellaX + umbrellaW / 2, umbrellaY + umbrellaH / 2);
  } else {
    // V15.0: Subtle text only — no action needed (no box, no border)
    ctx.fillStyle = '#000';
    ctx.font = '11px Inter, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(displayText, umbrellaX + umbrellaW / 2, umbrellaY + umbrellaH / 2);
  }

  ctx.textAlign = 'left';
  return canvasToBMP(canvas);
}

/**
 * Render status bar zone (V10 Spec Section 4)
 * Left: Status message (LEAVE NOW / DELAY / DISRUPTION)
 * Right: Total journey time
 */

function renderStatus(data, prefs) {
  const zone = ZONES['status'];
  const canvas = createCanvas(zone.w, zone.h);
  const ctx = canvas.getContext('2d');
  ctx.imageSmoothingEnabled = false;

  // Inverted bar (black background)
  ctx.fillStyle = '#000';
  ctx.fillRect(0, 0, zone.w, zone.h);
  
  ctx.fillStyle = '#FFF';
  ctx.textBaseline = 'middle';
  
  // v1.41: Calculate LIVE arrival time based on current time + journey duration
  // This ensures the arrival time is always fresh, not stale from when data was fetched
  const totalMinutes = data.total_minutes || data.totalMinutes || data.journeyDuration || 0;
  
  // Get Melbourne time for live calculation (DEVELOPMENT-RULES.md - location agnostic)
  const state = data.state || prefs?.state || 'VIC';
  const timezones = {
    'VIC': 'Australia/Melbourne', 'NSW': 'Australia/Sydney', 'ACT': 'Australia/Sydney',
    'QLD': 'Australia/Brisbane', 'SA': 'Australia/Adelaide', 'WA': 'Australia/Perth',
    'TAS': 'Australia/Hobart', 'NT': 'Australia/Darwin'
  };
  const timezone = timezones[state] || 'Australia/Melbourne';
  const now = new Date();
  const localNow = new Date(now.toLocaleString('en-US', { timeZone: timezone }));
  // v5.15.0 I2 + v5.15.2 CC2: cascade-ms is the single source of truth for the
  // ARRIVE banner clock. When cascade is null AND feasible=false, render
  // `feasibilityAdvisory` instead of inventing a planner-sum clock.
  const cascadeArriveFinite = Number.isFinite(data.arriveTimeMs);
  const isInfeasible = data.feasible === false;
  let arriveTime;
  if (cascadeArriveFinite) {
    arriveTime = new Date(data.arriveTimeMs);
  } else if (!isInfeasible) {
    // Legacy payloads (no feasibility flag AND no arriveTimeMs) — very old
    // clients only. Preserve the prior derivation so older fixtures still
    // render. New infeasible payloads fall through to the advisory branch.
    arriveTime = new Date(localNow.getTime() + totalMinutes * 60000);
  } else {
    arriveTime = null;
  }

  // Format in 12-hour format (per DEVELOPMENT-RULES.md Section 12.2)
  // When using cascade-ms, re-localise to the state timezone so the hours/minutes
  // reflect Melbourne (or other configured state) time rather than the host VM's
  // local timezone.
  let arrH, arrM;
  if (cascadeArriveFinite) {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: timezone, hour12: false, hour: '2-digit', minute: '2-digit'
    }).formatToParts(arriveTime);
    arrH = parseInt(parts.find(p => p.type === 'hour').value, 10) % 24;
    arrM = parts.find(p => p.type === 'minute').value;
  } else if (arriveTime) {
    arrH = arriveTime.getHours();
    arrM = arriveTime.getMinutes().toString().padStart(2, '0');
  } else {
    arrH = 0;
    arrM = '00';
  }
  const ampm = arrH >= 12 ? 'pm' : 'am';
  const arrH12 = arrH % 12 || 12;
  const arriveBy = arriveTime && totalMinutes > 0
    ? `${arrH12}:${arrM}${ampm}`
    : (data.arrive_by || '--:--');
  const leaveIn = data.leave_in_minutes ?? data.leave_in ?? data.leaveIn;
  const formatLeaveIn = (minutes) => {
    const safe = Math.max(0, Math.floor(minutes || 0));
    const hours = Math.floor(safe / 60);
    const mins = safe % 60;
    if (hours > 0) return `${hours}h ${mins}m`;
    return `${mins} min`;
  };
  
  // Determine status type and message (V10 Spec Section 4.1)
  // v5.15.2 CC2: when infeasible, render the advisory instead of a clock.
  let statusText = '';
  if (isInfeasible && data.feasibilityAdvisory) {
    statusText = `\u26A0 ${data.feasibilityAdvisory}`;
  } else if (data.status_type === 'disruption' || data.disruption) {
    const delayMin = data.delay_minutes || data.delayMinutes || 0;
    statusText = delayMin > 0
      ? `\u26A0 DISRUPTION \u2192 Arrive ${arriveBy} (+${delayMin} min)`
      : `\u26A0 DISRUPTION \u2192 Arrive ${arriveBy}`;
  } else if (data.status_type === 'delay' || data.isDelayed) {
    const delayMin = data.delay_minutes || data.delayMinutes || 0;
    statusText = `\u26A0 DELAY \u2192 Arrive ${arriveBy} (+${delayMin} min)`;
  } else if (data.status_type === 'diversion' || data.isDiverted) {
    const delayMin = data.delay_minutes || data.delayMinutes || 0;
    statusText = delayMin > 0
      ? `\u26A0 TRAM DIVERSION \u2192 Arrive ${arriveBy} (+${delayMin} min)`
      : `\u26A0 DIVERSION \u2192 Arrive ${arriveBy}`;
  } else if (data.isCommuteDay === false) {
    statusText = `NOT TODAY → Next commute: ${data.arrive_by || '9:00am'}`;
  } else {
    statusText = `LEAVE NOW → Arrive ${arriveBy}`;
  }

  // Left text (status message)
  ctx.font = 'bold 14px Inter, sans-serif';

  // B4: Truncate status text to available width (Section 7.2-7.3 compliance)
  const statusZoneMaxWidth = zone.w - 200;
  if (ctx.measureText(statusText).width > statusZoneMaxWidth) {
    const ellipsis = '\u2026';
    const ellipsisW = ctx.measureText(ellipsis).width;
    while (ctx.measureText(statusText).width + ellipsisW > statusZoneMaxWidth && statusText.length > 10) {
      statusText = statusText.slice(0, -1);
    }
    statusText = statusText.trimEnd() + ellipsis;
  }
  ctx.fillText(statusText, 16, zone.h / 2);

  // V14.0: Confidence score (before total minutes)
  // V5.5.18: Show confidence at all times when live data produces a valid score
  const confidenceScore = data.confidence_score;
  if (confidenceScore !== undefined && confidenceScore !== null) {
    ctx.textAlign = 'right';
    const confLabel = confidenceScore >= 75 ? 'ON TIME' : confidenceScore >= 50 ? 'AT RISK' : 'UNLIKELY';
    const needsAttention = confidenceScore < 75;
    // V15.1: Bold only when action needed (AT RISK / UNLIKELY). Subtle for ON TIME.
    ctx.font = needsAttention ? 'bold 17px Inter, sans-serif' : '16px Inter, sans-serif';
    // V16.0: Show both confidence context and mindset when both are actionable
    const stressIsLow = !data.mindset_stress || data.mindset_stress === 'LOW';
    // v5.17.29 W7: defence-in-depth gate \u2014 suppress contextText when service_status='OK'.
    const contextText = (data.confidence_context && data.service_status !== 'OK') ? ` \u2022 ${data.confidence_context}` : '';
    const mindsetText = (!stressIsLow && data.mindset_display) ? ` \u2022 ${data.mindset_display}` : '';
    ctx.fillText(`${confLabel} (${confidenceScore}%)${contextText}${mindsetText}`, zone.w - 80, zone.h / 2);
  }

  // Right text - Total journey time (V10 Spec Section 4.2)
  if (totalMinutes) {
    ctx.textAlign = 'right';
    ctx.font = 'bold 16px Inter, sans-serif';
    ctx.fillText(`${totalMinutes} min`, zone.w - 16, zone.h / 2);
    ctx.textAlign = 'left';
  }
  
  return canvasToBMP(canvas);
}
/**
 * Render a journey leg
 */
function renderLeg(legIndex, data, prefs) {
  const legs = data.journey_legs || data.legs || [];
  const totalLegs = legs.length;
  
  if (legIndex > totalLegs) {
    return null; // No leg at this index
  }
  
  const leg = legs[legIndex - 1];
  if (!leg) return null;
  
  // Mark first leg for subtitle generation
  if (legIndex === 1) {
    leg.isFirst = true;
  }

  // v5.17.16 L2 (RC: mindset_steps mutation at this site appended ` \u2022 ${data.mindset_steps}`
  // to leg.subtitle, breaking the H3 promotion regex at line ~4226-4234 which is anchored
  // to end-of-string `^...\(\d+\s*min\)\s*$`. Forensic finding: mindset_steps is NEVER
  // visually rendered (walks don't draw subtitle as a separate element \u2014 title slot is the
  // only visible text). The injection was a dead field that broke H3 promotion. L2 stores
  // the value on a non-mutating sibling field `leg.mindsetStepsExtra` so H3 sees clean
  // subtitle. Future cycles can paint mindsetStepsExtra at a dedicated visual position
  // when desired. See DEVELOPMENT-RULES s44.6.
  if (leg.type === 'walk' && data.mindset_steps && !leg._stepsInjected) {
    const isFirstWalkLeg = !legs.slice(0, legIndex - 1).some(l => l.type === 'walk' && l._stepsInjected);
    if (isFirstWalkLeg) {
      leg.mindsetStepsExtra = data.mindset_steps;
      leg._stepsInjected = true;
    }
  }

  const zone = getDynamicLegZone(legIndex, totalLegs, legs);
  const canvas = createCanvas(zone.w, zone.h);
  const ctx = canvas.getContext('2d');
  ctx.imageSmoothingEnabled = false;

  // Check if this leg is the current/next one to highlight
  const isHighlighted = leg.isCurrent || leg.isNext || (legIndex === 1 && data.highlight_first);

  // v5.16.4 CC-FIX-13Sh: thread tomorrow-mode flag onto the leg so
  // pickLegTimeBoxMinutes can short-circuit the today-relative
  // nextDepartures countdown for the MIN-box. Mirrors the existing
  // `leg.isFirst = true` injection pattern above — keeps the helper
  // signature stable and avoids re-threading data through renderLegZone.
  leg._isTomorrowCommute = data.isTomorrowCommute === true;

  renderLegZone(ctx, leg, zone, legIndex, isHighlighted);
  
  return canvasToBMP(canvas);
}

/**
 * Render footer zone
 * V13.6: Uses exact cc-footer-icon.bmp file - no conversion, no estimation
 */
async function renderFooter(data, prefs) {
  const zone = ZONES['footer'];
  const canvas = createCanvas(zone.w, zone.h);
  const ctx = canvas.getContext('2d');
  ctx.imageSmoothingEnabled = false;

  // V13: Inverted bar (black background)
  ctx.fillStyle = '#000';
  ctx.fillRect(0, 0, zone.w, zone.h);

  ctx.fillStyle = '#FFF';

  // V13: Destination (left) - 16px bold
  ctx.font = 'bold 16px Inter, sans-serif';
  ctx.textBaseline = 'middle';
  ctx.textAlign = 'left';

  const dest = (data.destination || data.work || 'WORK').toUpperCase();
  const destAddress = data.destination_address || data.destinationAddress || '';
  let footerDest = destAddress ? `${dest} — ${destAddress.toUpperCase()}` : dest;

  // B4: Truncate footer destination to available width (Section 7.2-7.3 compliance)
  const footerDestMaxWidth = zone.w / 2 - 32;
  if (ctx.measureText(footerDest).width > footerDestMaxWidth) {
    const ellipsis = '\u2026';
    const ellipsisW = ctx.measureText(ellipsis).width;
    while (ctx.measureText(footerDest).width + ellipsisW > footerDestMaxWidth && footerDest.length > 5) {
      footerDest = footerDest.slice(0, -1);
    }
    footerDest = footerDest.trimEnd() + ellipsis;
  }
  ctx.fillText(footerDest, 16, zone.h / 2);

  // V13.6: Load and draw exact BMP icon - no modification
  const footerIcon = await loadFooterIcon();
  if (footerIcon) {
    // Center the icon (33x38 original size)
    const iconW = footerIcon.width;
    const iconH = footerIcon.height;
    const iconX = (zone.w - iconW) / 2;
    const iconY = (zone.h - iconH) / 2;
    ctx.drawImage(footerIcon, iconX, iconY, iconW, iconH);
  } else {
    // Fallback: simple "CC" text if icon not found
    ctx.font = 'bold 16px Inter, sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText('CC', zone.w / 2, zone.h / 2);
  }

  // V13: Arrival time (right) - 22px bold with label
  ctx.fillStyle = '#FFF';
  ctx.textAlign = 'right';

  // "ARRIVE" label (smaller, above time) - white text on black footer background
  ctx.font = '10px Inter, sans-serif';
  ctx.fillStyle = '#FFF';
  ctx.fillText('ARRIVE', zone.w - 16, zone.h / 2 - 10);

  // Time (larger)
  ctx.fillStyle = '#FFF';
  ctx.font = 'bold 22px Inter, sans-serif';
  const arriveTime = data.arrive_by || data.arrivalTime || '--:--';
  ctx.fillText(arriveTime, zone.w - 16, zone.h / 2 + 6);

  ctx.textAlign = 'left';

  return canvasToBMP(canvas);
}

/**
 * Main render function for a single zone
 * V13.6: Now async to support footer icon loading
 */
export async function renderSingleZone(zoneId, data, prefs = {}) { // @pixel-exempt:dispatcher-delegates-to-thresholding-renderers
  try {
    switch (zoneId) {
      case 'header.location':
        return renderHeaderLocation(data, prefs);
      case 'header.time':
        return renderHeaderTime(data, prefs);
      case 'header.dayDate':
        return renderHeaderDayDate(data, prefs);
      case 'header.weather':
        return renderHeaderWeather(data, prefs);
      case 'status':
        return renderStatus(data, prefs);
      case 'footer':
        return await renderFooter(data, prefs);
      default:
        // Handle leg zones (leg1, leg2, etc.)
        if (zoneId.startsWith('leg')) {
          const legIndex = parseInt(zoneId.replace('leg', ''), 10);
          return renderLeg(legIndex, data, prefs);
        }
        return null;
    }
  } catch (error) {
    return null;
  }
}

/**
 * Get all active zone IDs based on data.
 *
 * v5.16.1 CC-FIX-13Pd-3: dynamic leg-zone count. Pre-v5.16.1 the
 * cap was hardcoded to 6 — any 7+ leg journey was silently truncated
 * at the zone-emission level. The new logic emits zones for ALL
 * legs the engine produced; `getDynamicLegZone` (line ~1138)
 * already scales heights for arbitrary N via the clampScale ladder.
 *
 * 1-leg (walk-only) journeys are now first-class: a single leg1
 * zone is emitted and `getDynamicLegZone` returns a full-card walk
 * view scaled to the available band.
 */
export function getActiveZones(data) {
  const zones = ['header.location', 'header.time', 'header.dayDate', 'header.weather', 'status', 'footer'];

  const legs = data.journey_legs || data.legs || [];
  // CC-FIX-13Pd-3: support 1..N legs, no static upper cap. The
  // clampScale ladder in getDynamicLegZone tightens heights as
  // N grows so 7-8 leg journeys still fit the visible band.
  const legCount = legs.length;

  for (let i = 1; i <= legCount; i++) {
    zones.push(`leg${i}`);
  }

  return zones;
}

/**
 * Get changed zones by comparing with previous data
 */
export function getChangedZones(data, forceAll = false) {
  const activeZones = getActiveZones(data);
  
  if (forceAll) {
    return activeZones;
  }
  
  const changedZones = [];
  
  for (const zoneId of activeZones) {
    // Create a hash of the relevant data for this zone
    let hash;
    
    if (zoneId === 'header.time') {
      hash = data.current_time || data.time;
    } else if (zoneId === 'header.weather') {
      hash = JSON.stringify({ temp: data.temp, condition: data.condition });
    } else if (zoneId === 'status') {
      hash = JSON.stringify({ 
        coffee: data.coffee_decision, 
        disruption: data.disruption,
        arrive: data.arrive_by 
      });
    } else if (zoneId.startsWith('leg')) {
      const legIndex = parseInt(zoneId.replace('leg', ''), 10) - 1;
      const leg = (data.journey_legs || data.legs || [])[legIndex];
      hash = leg ? JSON.stringify({ m: leg.minutes, t: leg.title }) : null;
    } else {
      hash = JSON.stringify(data[zoneId] || zoneId);
    }
    
    if (hash !== previousDataHash[zoneId]) {
      previousDataHash[zoneId] = hash;
      changedZones.push(zoneId);
    }
  }
  
  return changedZones;
}

/**
 * Get zone definition (for coordinates)
 */
export function getZoneDefinition(zoneId, data = null) {
  if (zoneId.startsWith('leg') && data) {
    const legIndex = parseInt(zoneId.replace('leg', ''), 10);
    const totalLegs = (data.journey_legs || data.legs || []).length;
    return getDynamicLegZone(legIndex, totalLegs);
  }
  return ZONES[zoneId] || null;
}

/**
 * Clear all caches
 */
export function clearCache() {
  previousDataHash = {};
  cachedBMPs = {};
}

/**
 * Internal helper - renders full dashboard to canvas
 * Used by both renderFullScreen (PNG) and renderFullScreenBMP (BMP)
 *
 * @param {Object} data - Dashboard data model
 * @param {Object} [prefs={}] - User preferences
 * @param {number} [displayWidth=800] - Display width in pixels
 * @param {number} [displayHeight=480] - Display height in pixels
 */
async function _renderFullScreenCanvas(data, prefs = {}, displayWidth = REF_W, displayHeight = REF_H) {
  // Ensure fonts are loaded
  loadFonts();

  // Scale factors relative to reference 800x480 layout
  const sx = displayWidth / REF_W;
  const sy = displayHeight / REF_H;
  // Font scale: use geometric mean of sx/sy so text scales proportionally,
  // but never below 0.7 (ensures 11px minimum from typical base sizes).
  const fs = Math.max(0.7, Math.sqrt(sx * sy));

  const canvas = createCanvas(displayWidth, displayHeight);
  const ctx = canvas.getContext('2d');
  ctx.imageSmoothingEnabled = false;

  // White background
  ctx.fillStyle = '#FFF';
  ctx.fillRect(0, 0, displayWidth, displayHeight);
  
  // Render each zone
  const activeZones = getActiveZones(data);
  
  for (const zoneId of activeZones) {
    const zoneDef = getZoneDefinition(zoneId, data);
    if (!zoneDef) continue;
    
    const bmp = await renderSingleZone(zoneId, data, prefs);
    if (!bmp) continue;
    
    // For the full screen render, we'd need to composite BMPs
    // For now, just re-render directly to the main canvas
    // This is a simplified version - actual compositing would parse BMP
  }
  
  // leaveIn + formatLeaveIn scoped inside _renderFullScreenCanvas
  // (previously defined only in renderStatus() — caused ReferenceError)
  const leaveIn = data.leave_in_minutes ?? data.leave_in ?? data.leaveIn;
  const formatLeaveIn = (minutes) => {
    const safe = Math.max(0, Math.floor(minutes || 0));
    const hours = Math.floor(safe / 60);
    const mins = safe % 60;
    if (hours > 0) return `${hours}h ${mins}m`;
    return `${mins} min`;
  };

  // Re-render zones directly to main canvas for preview
  // =========================================================================
  // HEADER (V10 Spec Section 2) - v1.31: Clock at bottom, coffee indicator
  // =========================================================================
  ctx.fillStyle = '#000';
  ctx.textBaseline = 'top';
  
  // Location — suburb name top left, simplified home address below
  ctx.font = `bold ${Math.max(11, Math.round(10 * fs))}px Inter, sans-serif`;
  const locationTextRaw = (data.location || 'HOME').toUpperCase();
  const maxLocationW = Math.round(150 * sx);
  let locationText = locationTextRaw;
  while (ctx.measureText(locationText).width > maxLocationW && locationText.length > 3) {
    locationText = locationText.slice(0, -1);
  }
  if (locationText !== locationTextRaw) locationText += '\u2026';
  ctx.fillText(locationText, Math.round(12 * sx), Math.round(4 * sy));

  // Home address removed from e-ink header — suburb name is sufficient context.
  // Full address visible in admin panel Journey Configuration section.

  // V15.1: Battery indicator next to location (if provided by device)
  const batteryPercent = data.battery_percent;
  if (batteryPercent !== null && batteryPercent !== undefined) {
    const locationWidth = ctx.measureText(locationText).width;
    const batteryX = Math.round(12 * sx) + locationWidth + Math.round(10 * sx);
    const batteryY = Math.round(2 * sy);

    // Draw battery icon (larger for device legibility)
    drawBatteryIcon(ctx, batteryX, batteryY, batteryPercent, Math.max(11, Math.round(13 * fs)));

    // Draw percentage text
    ctx.font = `bold ${Math.max(11, Math.round(14 * fs))}px Inter, sans-serif`;
    ctx.fillText(`${batteryPercent}%`, batteryX + Math.round(26 * sx), Math.round(4 * sy));
  }
  
  // Convert to 12-hour format (DEVELOPMENT-RULES.md: 12-hour time MANDATORY)
  let displayTime = data.current_time || '--:--';
  let isPM = false;
  
  // Parse and convert 24h to 12h
  const timeMatch = displayTime.match(/^(\d{1,2}):(\d{2})/);
  if (timeMatch) {
    let hours = parseInt(timeMatch[1]);
    const mins = timeMatch[2];
    isPM = hours >= 12;
    const hours12 = hours % 12 || 12;
    displayTime = `${hours12}:${mins}`;
  } else if (displayTime.toLowerCase().includes('pm')) {
    isPM = true;
    displayTime = displayTime.replace(/\s*(am|pm)/gi, '');
  } else if (displayTime.toLowerCase().includes('am')) {
    isPM = false;
    displayTime = displayTime.replace(/\s*(am|pm)/gi, '');
  }
  
  // v1.35: Clock LOWER - bottom touching status bar
  const clockFontSize = Math.max(11, Math.round(82 * fs));
  ctx.font = `bold ${clockFontSize}px Inter, sans-serif`;
  const clockY = Math.round(94 * sy) - clockFontSize + Math.round(12 * sy);  // Bottom of clock touching status bar
  ctx.fillText(displayTime, Math.round(8 * sx), clockY);

  // Measure clock width for AM/PM positioning
  const clockWidth = ctx.measureText(displayTime).width;

  // v1.37: AM/PM indicator - aligned with BOTTOM of coffee/weather boxes (y=90)
  const amPmFontSize = Math.max(11, Math.round(22 * fs));
  ctx.font = `bold ${amPmFontSize}px Inter, sans-serif`;
  const amPmX = Math.round(12 * sx) + clockWidth + Math.round(8 * sx);
  ctx.fillText(data.am_pm || (isPM ? 'pm' : 'am'), amPmX, Math.round(90 * sy) - amPmFontSize);  // Bottom aligned

  // v1.36: Day and date - to the right of AM/PM
  const dayDateX = amPmX + Math.round(50 * sx);
  ctx.font = `bold ${Math.max(11, Math.round(20 * fs))}px Inter, sans-serif`;
  ctx.fillText(data.day || '', dayDateX, Math.round(6 * sy));
  ctx.font = `${Math.max(11, Math.round(14 * fs))}px Inter, sans-serif`;
  ctx.fillText(data.date || '', dayDateX, Math.round(28 * sy));
  
  // v1.33: Service status box with live/scheduled data indicator
  // v5.17.29 W7 — renderer-side mirror of engine W7 status-bar nullification.
  // Engine should already nullify data.disruption / disruption_text /
  // transit_notice / confidence_context / status_type / per-leg
  // hasAlert when service_status === 'OK'. Renderer gates on the same
  // predicate as defence-in-depth against schema drift / mid-deploy
  // stale fields. See DEVELOPMENT-RULES s32.18-supersede7.
  const _w7StatusBarSuppressed = (data.service_status === 'OK');
  // When W7 is active, force the data.disruption fallback OFF so the
  // serviceStatus derivation cannot fall back to 'DISRUPTIONS' from a
  // stale `data.disruption: true` left over from a pre-W6/W7 deploy.
  const serviceStatus = data.service_status
    || (!_w7StatusBarSuppressed && data.disruption ? 'DISRUPTIONS' : 'OK');
  const hasDisruption = !_w7StatusBarSuppressed && (
    data.disruption || data.status_type === 'disruption' ||
    serviceStatus.toUpperCase().includes('DISRUPTION') || serviceStatus.toUpperCase() === 'DELAYS'
  );
  // Minor delays: not a full disruption but not fully OK either — keep badge consistent
  // with mindset strip to avoid contradicting "MINOR DELAYS" in confidence text (Bug 2 fix).
  // v5.17.29 W7: also gate on _w7StatusBarSuppressed.
  const hasMinorDelay = !_w7StatusBarSuppressed && !hasDisruption
    && serviceStatus.toUpperCase() === 'MINOR DELAYS';
  // Per Section 23.6: LIVE DATA badge reflects actual GTFS-RT feed availability.
  // When API key is set and GTFS-RT returns data, badges show LIVE regardless of time of day.
  // v5.14.6 (Part E3): admit data.liveState === 'live' | 'partial-live'
  // in addition to the legacy conditions so the renderer stays aligned
  // with the canonical enum emitted by the server. The OR keeps
  // backwards compatibility with any consumer still constructing a
  // pre-E1 data object during rollout.
  const isLiveData = data.isLive === true
    || data.dataSource === 'gtfs-rt'
    || data.dataSource === 'partial-live'
    || data.liveState === 'live'
    || data.liveState === 'partial-live';

  // V15.0 SPEC FIX: Service status and data source indicators per CCDashDesignV15.0 Section 2.6-2.7
  // Size: 115x16px each (at reference), positioned below day/date
  const statusBoxX = dayDateX;
  const statusBoxY = Math.round(46 * sy);      // Per spec Section 2.6: top: 46px
  const statusBoxW = Math.round(115 * sx);
  const statusBoxH = Math.round(16 * sy);      // Per spec Section 2.6: 115x16px

  // Data source indicator (below status box) per spec Section 2.7: top: 64px
  const dataBoxY = Math.round(64 * sy);
  const dataBoxH = Math.round(16 * sy);        // Per spec Section 2.7: 115x16px

  ctx.font = `bold ${Math.max(11, Math.round(8 * fs))}px Inter, sans-serif`;
  ctx.textBaseline = 'middle';

  // Service status box — per spec Section 2.6
  // Shows ONLY service disruption state (not data source — that's the second badge)
  // Inverted urgency: black filled = disruptions (attention needed), outlined = OK (normal)
  const statusTextPad = Math.round(6 * sx);
  if (hasDisruption) {
    // Black filled — disruptions need attention
    ctx.fillStyle = '#000';
    ctx.fillRect(statusBoxX, statusBoxY, statusBoxW, statusBoxH);
    ctx.fillStyle = '#FFF';
    ctx.fillText('\u26A0 DISRUPTIONS', statusBoxX + statusTextPad, statusBoxY + statusBoxH / 2);
  } else if (hasMinorDelay) {
    // Outlined with dash prefix — minor delays, consistent with confidence strip
    ctx.strokeStyle = '#000';
    ctx.lineWidth = 1;
    ctx.strokeRect(statusBoxX, statusBoxY, statusBoxW, statusBoxH);
    ctx.fillStyle = '#000';
    ctx.fillText('\u2014 MINOR DELAYS', statusBoxX + statusTextPad, statusBoxY + statusBoxH / 2);
  } else {
    // Outlined — no disruptions, services running normally
    ctx.strokeStyle = '#000';
    ctx.lineWidth = 1;
    ctx.strokeRect(statusBoxX, statusBoxY, statusBoxW, statusBoxH);
    ctx.fillStyle = '#000';
    ctx.fillText('\u2713 SERVICES OK', statusBoxX + statusTextPad, statusBoxY + statusBoxH / 2);
  }

  // Data source indicator — per spec Section 2.7
  // Inverted: live = outlined (normal), timetable/no-data = black filled (attention)
  ctx.font = `bold ${Math.max(11, Math.round(8 * fs))}px Inter, sans-serif`;
  if (isLiveData) {
    // Outlined — live data is the normal/good state
    ctx.strokeStyle = '#000';
    ctx.lineWidth = 1;
    ctx.strokeRect(statusBoxX, dataBoxY, statusBoxW, dataBoxH);
    ctx.fillStyle = '#000';
    // v5.14.6 (Part E3): switch on the canonical liveState enum so the
    // on-device status bar agrees with the admin banner and preview
    // chip on every load. Fall through to the legacy isPartialLive
    // ternary when liveState is absent (pre-E1 data object).
    let dataLabel;
    if (data.liveState === 'live') dataLabel = '\u25CF LIVE DATA';
    else if (data.liveState === 'partial-live') dataLabel = '\u25CF PARTIAL LIVE';
    else if (data.liveState === 'no-live') dataLabel = '\u25CF TIMETABLE';
    else if (data.liveState === 'no-key') dataLabel = '\u25CF NO KEY';
    else dataLabel = data.isPartialLive ? '\u25CF PARTIAL LIVE' : '\u25CF LIVE DATA';
    ctx.fillText(dataLabel, statusBoxX + statusTextPad, dataBoxY + dataBoxH / 2);

    // V16.0: Diagnostic detail removed from render — 7px text unreadable on e-ink display,
    // overlaps disruption banner. PARTIAL LIVE badge is sufficient indicator.
    // Diagnostic data still available in JSON response for admin panel debugging.
  } else if (data.dataSource === 'no-key') {
    // Black filled — no API key configured
    ctx.fillStyle = '#000';
    ctx.fillRect(statusBoxX, dataBoxY, statusBoxW, dataBoxH);
    ctx.fillStyle = '#FFF';
    ctx.fillText('\u25CB NO API KEY', statusBoxX + statusTextPad, dataBoxY + dataBoxH / 2);
  } else {
    // Black filled — timetable fallback, tomorrow mode without data, or no data
    ctx.fillStyle = '#000';
    ctx.fillRect(statusBoxX, dataBoxY, statusBoxW, dataBoxH);
    ctx.fillStyle = '#FFF';
    ctx.fillText('\u25CB SCHEDULED DATA', statusBoxX + statusTextPad, dataBoxY + dataBoxH / 2);
  }
  
  ctx.fillStyle = '#000';
  ctx.textBaseline = 'top';

  // v1.32: Weather box position (declared early for coffee box sizing)
  const weatherBoxX = Math.round(620 * sx);
  const weatherBoxY = Math.round(4 * sy);
  const weatherBoxW = Math.round(172 * sx);
  const weatherBoxH = Math.round(86 * sy);
  
  // v1.32: Check if route includes coffee
  const journeyLegs = data.journey_legs || data.legs || [];

  // V13.3: Calculate ±2 hour window from arrive-by time
  // If current time is outside this window, don't show coffee decision - just busyness
  const targetArriveBy = data.arrive_by || '09:00';
  const [targetHour, targetMin] = targetArriveBy.split(':').map(Number);
  const targetMinutes = (targetHour || 9) * 60 + (targetMin || 0);

  // Get current time in minutes
  let currentMins = 0;
  if (data.current_time) {
    const timeMatch = data.current_time.match(/(\d+):(\d+)/);
    if (timeMatch) {
      let h = parseInt(timeMatch[1]);
      const m = parseInt(timeMatch[2]);
      // V15.0 FIX: Handle embedded am/pm in current_time string
      if (data.current_time.toLowerCase().includes('pm') && h < 12) h += 12;
      if (data.current_time.toLowerCase().includes('am') && h === 12) h = 0;
      // V15.0 FIX: Use data.am_pm when current_time has no am/pm suffix (e.g. "8:53")
      // Without this, "8:53" at PM is interpreted as 8:53 AM (533 min) — falls within
      // ±2hr of 9:00 AM target, blocking sleep mode display at night
      if (!data.current_time.toLowerCase().includes('am') && !data.current_time.toLowerCase().includes('pm')) {
        if (data.am_pm?.toUpperCase() === 'PM' && h < 12) h += 12;
        if (data.am_pm?.toUpperCase() === 'AM' && h === 12) h = 0;
      }
      currentMins = h * 60 + m;
    }
  } else {
    // Timezone-aware fallback (not UTC — Vercel runs in UTC)
    const state = data.state || 'VIC';
    const tzMap = { VIC:'Australia/Melbourne', NSW:'Australia/Sydney', QLD:'Australia/Brisbane',
      SA:'Australia/Adelaide', WA:'Australia/Perth', TAS:'Australia/Hobart', NT:'Australia/Darwin', ACT:'Australia/Sydney' };
    const localNow = new Date(new Date().toLocaleString('en-US', { timeZone: tzMap[state] || 'Australia/Melbourne' }));
    currentMins = localNow.getHours() * 60 + localNow.getMinutes();
  }

  // Check if within ±2 hours of arrive-by time
  const minutesFromTarget = Math.abs(currentMins - targetMinutes);
  const isWithinArrivalWindow = minutesFromTarget <= 120; // ±2 hours = 120 minutes

  // Get coffee leg and cafe busyness info
  const coffeeLeg = journeyLegs.find(l => l.type === 'coffee');
  const cafeBusyness = coffeeLeg?.busyness || coffeeLeg?.busy_level || data.cafe_busyness || 'quiet';
  const cafeWaitTime = coffeeLeg?.waitTime || coffeeLeg?.wait_time || data.cafe_wait_time || '--';

  const coffeeLegCanGet = journeyLegs.find(l => l.type === 'coffee' && l.canGet !== false);
  const coffeeLegSkipped = journeyLegs.find(l => l.type === 'coffee' && l.canGet === false);
  const coffeeLegClosed = journeyLegs.find(l => l.type === "coffee" &&
    (l.cafeClosed === true || (l.skipReason && l.skipReason.toLowerCase().includes('closed'))));

  // V13.6: Check coffee_decision from dashboardData (used when cafe leg is removed entirely)
  // When cafe is closed, the leg is filtered out but we still want to show CAFE CLOSED in header
  const coffeeDecisionFromData = data.coffee_decision || '';
  const isCafeClosedFromData = coffeeDecisionFromData === 'CAFE CLOSED' ||
                               coffeeDecisionFromData.includes('CLOSED');

  // V13.3: Only show coffee decision when within ±2hr window
  // Non-commute days: suppress all coffee messaging (departure times still display)
  const hasCoffee = data.isCommuteDay !== false && isWithinArrivalWindow && !!coffeeLegCanGet;
  const cafeClosed = data.isCommuteDay !== false && (!!coffeeLegClosed || isCafeClosedFromData);
  const coffeeSkipped = data.isCommuteDay !== false && isWithinArrivalWindow && !!coffeeLegSkipped && !isCafeClosedFromData;
  const showCafeBusynessOnly = !hasCoffee && !coffeeSkipped && !cafeClosed && (coffeeLeg || data.cafe_busyness);
  
  // v1.40: Calculate arrival time early for coffee header display.
  // v5.9.1 (U2 / NEW-N18): Use nullish coalescing so a genuine 0 is respected.
  // Previously `||` collapsed `0` → literal 20, producing a phantom "20 min"
  // displayed alongside "NO COMMUTE TODAY" every Saturday and public holiday.
  const earlyTotalMinutes = data.total_minutes ?? data.totalMinutes ?? data.journeyDuration ?? 0;
  let earlyNowMins = 0;
  if (data.current_time) {
    const earlyTimeMatch = data.current_time.match(/(\d+):(\d+)/);
    if (earlyTimeMatch) {
      let earlyHours = parseInt(earlyTimeMatch[1]);
      const earlyMins = parseInt(earlyTimeMatch[2]);
      // Handle 12h format with embedded am/pm
      if (data.current_time.toLowerCase().includes('pm') && earlyHours < 12) earlyHours += 12;
      if (data.current_time.toLowerCase().includes('am') && earlyHours === 12) earlyHours = 0;
      // Use data.am_pm when current_time has no am/pm suffix (e.g. "5:45")
      if (!data.current_time.toLowerCase().includes('am') && !data.current_time.toLowerCase().includes('pm')) {
        if (data.am_pm === 'PM' && earlyHours < 12) earlyHours += 12;
        if (data.am_pm === 'AM' && earlyHours === 12) earlyHours = 0;
      }
      earlyNowMins = earlyHours * 60 + earlyMins;
    }
  } else {
    // Timezone-aware fallback (not UTC — Vercel runs in UTC)
    const state = data.state || 'VIC';
    const tzMap = { VIC:'Australia/Melbourne', NSW:'Australia/Sydney', QLD:'Australia/Brisbane',
      SA:'Australia/Adelaide', WA:'Australia/Perth', TAS:'Australia/Hobart', NT:'Australia/Darwin', ACT:'Australia/Sydney' };
    const localNow = new Date(new Date().toLocaleString('en-US', { timeZone: tzMap[state] || 'Australia/Melbourne' }));
    earlyNowMins = localNow.getHours() * 60 + localNow.getMinutes();
  }
  const earlyArrivalMins = earlyNowMins + earlyTotalMinutes;
  const earlyArrivalH = Math.floor(earlyArrivalMins / 60) % 24;
  const earlyArrivalM = earlyArrivalMins % 60;
  const earlyArrivalH12 = earlyArrivalH % 12 || 12;
  const earlyArrivalAmPm = earlyArrivalH >= 12 ? 'pm' : 'am';
  const coffeeArrivalTime = `${earlyArrivalH12}:${earlyArrivalM.toString().padStart(2, '0')}${earlyArrivalAmPm}`;
  
  // v1.32: COFFEE INDICATOR - larger box, spread to right edge before weather
  const coffeeBoxX = statusBoxX + statusBoxW + Math.round(10 * sx);
  const coffeeBoxY = Math.round(4 * sy);
  const coffeeBoxW = weatherBoxX - coffeeBoxX - Math.round(8 * sx);  // Spread to weather box
  const coffeeBoxH = Math.round(86 * sy);
  
  if (hasCoffee) {
    // Black filled box for coffee
    ctx.fillStyle = '#000';
    ctx.fillRect(coffeeBoxX, coffeeBoxY, coffeeBoxW, coffeeBoxH);
    
    // Draw coffee cup icon (no emoji - pure shapes)
    ctx.fillStyle = '#FFF';
    ctx.strokeStyle = '#FFF';
    ctx.lineWidth = Math.max(2, Math.round(3 * fs));
    // Cup body
    ctx.fillRect(coffeeBoxX + Math.round(16 * sx), coffeeBoxY + Math.round(28 * sy), Math.round(28 * sx), Math.round(36 * sy));
    // Handle
    ctx.beginPath();
    ctx.arc(coffeeBoxX + Math.round(44 * sx), coffeeBoxY + Math.round(44 * sy), Math.round(10 * fs), -Math.PI/2, Math.PI/2);
    ctx.stroke();
    // Steam lines
    ctx.lineWidth = Math.max(1, Math.round(2 * fs));
    for (let i = 0; i < 3; i++) {
      ctx.beginPath();
      ctx.moveTo(coffeeBoxX + Math.round((20 + i * 8) * sx), coffeeBoxY + Math.round(24 * sy));
      ctx.quadraticCurveTo(coffeeBoxX + Math.round((24 + i * 8) * sx), coffeeBoxY + Math.round(16 * sy), coffeeBoxX + Math.round((20 + i * 8) * sx), coffeeBoxY + Math.round(10 * sy));
      ctx.stroke();
    }

    // "GET A COFFEE" text - larger
    ctx.font = `bold ${Math.max(11, Math.round(18 * fs))}px Inter, sans-serif`;
    ctx.textAlign = 'left';
    ctx.fillText('GET A COFFEE', coffeeBoxX + Math.round(62 * sx), coffeeBoxY + Math.round(20 * sy));

    // "+ ARRIVE BY" + time
    ctx.font = `${Math.max(11, Math.round(12 * fs))}px Inter, sans-serif`;
    ctx.fillText('+ ARRIVE BY', coffeeBoxX + Math.round(62 * sx), coffeeBoxY + Math.round(42 * sy));

    // Large arrival time - v1.40: use calculated arrival, not configured arrive_by
    ctx.font = `bold ${Math.max(11, Math.round(28 * fs))}px Inter, sans-serif`;
    ctx.fillText(coffeeArrivalTime, coffeeBoxX + Math.round(62 * sx), coffeeBoxY + Math.round(58 * sy));

    ctx.textAlign = 'left';
    ctx.fillStyle = '#000';
  } else if (!isWithinArrivalWindow && data.sleep_active && data.sleep_display) {
    // V15.0: Sleep mode - evening bedtime/alarm display (only outside commute window)
    ctx.strokeStyle = '#000';
    ctx.lineWidth = 2;
    ctx.strokeRect(coffeeBoxX, coffeeBoxY, coffeeBoxW, coffeeBoxH);

    // Moon icon (crescent) - drawn with arcs
    ctx.fillStyle = '#000';
    ctx.beginPath();
    ctx.arc(coffeeBoxX + Math.round(30 * sx), coffeeBoxY + Math.round(43 * sy), Math.round(20 * fs), 0, Math.PI * 2);
    ctx.fill();
    // Cut out inner circle to make crescent
    ctx.fillStyle = '#FFF';
    ctx.beginPath();
    ctx.arc(coffeeBoxX + Math.round(38 * sx), coffeeBoxY + Math.round(37 * sy), Math.round(18 * fs), 0, Math.PI * 2);
    ctx.fill();

    // Primary line (BED BY 10:30PM or ALARM 6:15AM)
    ctx.fillStyle = '#000';
    ctx.font = `bold ${Math.max(11, Math.round(18 * fs))}px Inter, sans-serif`;
    ctx.textAlign = 'left';
    ctx.fillText(data.sleep_display, coffeeBoxX + Math.round(62 * sx), coffeeBoxY + Math.round(28 * sy));

    // Secondary line (ALARM time or sleep adequacy) — scaled for 1-bit e-ink legibility
    ctx.font = `bold ${Math.max(11, Math.round(16 * fs))}px Inter, sans-serif`;
    const sleepSecondary = data.sleep_secondary || '';
    ctx.fillText(sleepSecondary, coffeeBoxX + Math.round(62 * sx), coffeeBoxY + Math.round(50 * sy));

    // Sleep adequacy indicator
    if (data.sleep_adequacy === 'INSUFFICIENT') {
      ctx.font = `bold ${Math.max(11, Math.round(11 * fs))}px Inter, sans-serif`;
      ctx.fillStyle = '#000';
      ctx.fillRect(coffeeBoxX + Math.round(62 * sx), coffeeBoxY + Math.round(62 * sy), Math.round(80 * sx), Math.round(16 * sy));
      ctx.fillStyle = '#FFF';
      ctx.textAlign = 'center';
      ctx.fillText('LOW SLEEP', coffeeBoxX + Math.round(62 * sx) + Math.round(40 * sx), coffeeBoxY + Math.round(70 * sy));
    }

    // v5.17.42 C1b-sleep — coffee chip overlay inside sleep widget. RC:
    // founder reported "i dont see a coffee decision in my status box".
    // The sleep widget at line 2943 occupies the SAME coffee zone, so when
    // sleep mode is active (typical outside commute window), the dedicated
    // C1b chip-text branch at line 3146 never fires. Per founder principle
    // P3 ("all 5 engines emit non-null glanceable surface"), coffee MUST
    // remain visible even when sleep dominates. C1b-sleep renders the
    // coffeeStatusChipText (e.g., 'NOT YET', 'AFTER HOURS', 'NOT TODAY') as
    // a small label on the right side of the sleep widget, next to the
    // sleep adequacy indicator (which only fires for INSUFFICIENT — the
    // other states leave this area free).
    // Generic by construction: opaque chip text string; no per-user logic.
    // See DEVELOPMENT-RULES s44.X-C1b-sleep.
    if (typeof data.coffeeStatusChipText === 'string'
        && data.coffeeStatusChipText.length > 0
        && data.sleep_adequacy !== 'INSUFFICIENT') {
      // Right-aligned in the bottom row of the sleep widget
      ctx.font = `bold ${Math.max(10, Math.round(11 * fs))}px Inter, sans-serif`;
      ctx.fillStyle = '#000';
      ctx.textAlign = 'left';
      const _c1bSleepLabel = `COFFEE: ${String(data.coffeeStatusChipText).toUpperCase()}`;
      ctx.fillText(_c1bSleepLabel, coffeeBoxX + Math.round(62 * sx), coffeeBoxY + Math.round(72 * sy));
    }

    ctx.textAlign = 'left';
    ctx.fillStyle = '#000';
  } else if (cafeClosed || coffeeSkipped) {
    // V15.0 SPEC FIX: Per CCDashDesignV15.0 Section 2.8.2 — canGet: false
    // White box with 2px black border, sad face icon, "NO TIME FOR COFFEE"
    // v1.32: "No time for coffee" box with sad face
    ctx.strokeStyle = '#000';
    ctx.lineWidth = 2;
    ctx.strokeRect(coffeeBoxX, coffeeBoxY, coffeeBoxW, coffeeBoxH);
    
    // Sad face (simple drawn)
    ctx.fillStyle = '#000';
    ctx.strokeStyle = '#000';
    ctx.lineWidth = Math.max(1, Math.round(2 * fs));
    // Face circle
    ctx.beginPath();
    ctx.arc(coffeeBoxX + Math.round(30 * sx), coffeeBoxY + Math.round(43 * sy), Math.round(22 * fs), 0, Math.PI * 2);
    ctx.stroke();
    // Eyes
    ctx.fillRect(coffeeBoxX + Math.round(22 * sx), coffeeBoxY + Math.round(36 * sy), Math.round(4 * sx), Math.round(6 * sy));
    ctx.fillRect(coffeeBoxX + Math.round(34 * sx), coffeeBoxY + Math.round(36 * sy), Math.round(4 * sx), Math.round(6 * sy));
    // Sad mouth (frown)
    ctx.beginPath();
    ctx.arc(coffeeBoxX + Math.round(30 * sx), coffeeBoxY + Math.round(58 * sy), Math.round(10 * fs), Math.PI * 1.2, Math.PI * 1.8);
    ctx.stroke();

    // "NO TIME FOR COFFEE" text
    ctx.font = `bold ${Math.max(11, Math.round(16 * fs))}px Inter, sans-serif`;
    ctx.textAlign = 'left';
    ctx.fillText('NO TIME', coffeeBoxX + Math.round(62 * sx), coffeeBoxY + Math.round(28 * sy));
    ctx.fillText('FOR COFFEE', coffeeBoxX + Math.round(62 * sx), coffeeBoxY + Math.round(48 * sy));

    ctx.textAlign = 'left';
    ctx.fillStyle = '#000';
  } else if (showCafeBusynessOnly || (!hasCoffee && !coffeeSkipped && !cafeClosed && data.coffee_decision && (data.coffee_decision === 'TIME FOR COFFEE' || data.coffee_decision === 'FRIDAY TREAT'))) {
    // Cafe busyness display — also shows coffee timing when API reports time for coffee
    // but journey legs don't have a coffee-type leg (e.g. bypass removed it)
    ctx.strokeStyle = '#000';
    ctx.lineWidth = 2;
    ctx.strokeRect(coffeeBoxX, coffeeBoxY, coffeeBoxW, coffeeBoxH);

    // Coffee cup icon (outline only)
    ctx.fillStyle = '#000';
    ctx.strokeStyle = '#000';
    ctx.lineWidth = Math.max(1, Math.round(2 * fs));
    ctx.strokeRect(coffeeBoxX + Math.round(16 * sx), coffeeBoxY + Math.round(28 * sy), Math.round(28 * sx), Math.round(36 * sy));
    ctx.beginPath();
    ctx.arc(coffeeBoxX + Math.round(44 * sx), coffeeBoxY + Math.round(44 * sy), Math.round(10 * fs), -Math.PI/2, Math.PI/2);
    ctx.stroke();

    // Cafe name header (or fallback to "CAFE STATUS") — scale to fit
    const busyCafeTextX = coffeeBoxX + Math.round(62 * sx);
    const busyCafeMaxW = coffeeBoxX + coffeeBoxW - busyCafeTextX - Math.round(4 * sx);
    const cafeNameLabel = data.cafe_name ? data.cafe_name.toUpperCase() : 'CAFE STATUS';
    let busyCafeFontSize = Math.max(11, Math.round(14 * fs));
    ctx.font = `bold ${busyCafeFontSize}px Inter, sans-serif`;
    while (ctx.measureText(cafeNameLabel).width > busyCafeMaxW && busyCafeFontSize > 9) {
      busyCafeFontSize--;
      ctx.font = `bold ${busyCafeFontSize}px Inter, sans-serif`;
    }
    ctx.textAlign = 'left';
    ctx.fillText(cafeNameLabel, busyCafeTextX, coffeeBoxY + Math.round(18 * sy));

    // Open/closed + busyness combined
    // v5.16.3 CC-FIX-13Rd — gate the OPEN + busyness widget on
    // `_cafeWidgetVisible` (api emits true only when cafe is open AND
    // the user is in the coffee-decision window AND coffee is gettable).
    // Outside the window, the widget renders pure white where the chip
    // would have drawn — P1 pixel purity preserved (no mid-grey, no
    // partial draw). The CLOSED branch remains independent so an open/
    // closed signal still surfaces when the cafe is genuinely closed.
    ctx.font = `bold ${Math.max(11, Math.round(18 * fs))}px Inter, sans-serif`;
    if (data.cafe_is_open && data._cafeWidgetVisible) {
      const busyLabel = cafeBusyness === 'quiet' ? 'QUIET' :
                        cafeBusyness === 'moderate' ? 'MODERATE' :
                        cafeBusyness === 'busy' ? 'BUSY' : cafeBusyness.toUpperCase();
      ctx.fillText(`OPEN + ${busyLabel}`, coffeeBoxX + Math.round(62 * sx), coffeeBoxY + Math.round(42 * sy));
      // Coffee timing or wait time
      if (data.coffee_decision && (data.coffee_decision === 'TIME FOR COFFEE' || data.coffee_decision === 'FRIDAY TREAT')) {
        ctx.font = `bold ${Math.max(11, Math.round(12 * fs))}px Inter, sans-serif`;
        ctx.fillText('TIME FOR COFFEE', coffeeBoxX + Math.round(62 * sx), coffeeBoxY + Math.round(64 * sy));
      } else if (data.coffee_decision && (data.coffee_decision.includes('NO TIME') || data.coffee_decision.includes('SKIP'))) {
        ctx.font = `bold ${Math.max(11, Math.round(12 * fs))}px Inter, sans-serif`;
        ctx.fillText('NO TIME FOR COFFEE', coffeeBoxX + Math.round(62 * sx), coffeeBoxY + Math.round(64 * sy));
      } else if (cafeWaitTime !== '--' && cafeWaitTime !== null && cafeWaitTime !== undefined) {
        ctx.font = `${Math.max(11, Math.round(12 * fs))}px Inter, sans-serif`;
        ctx.fillText(`~${cafeWaitTime} min wait`, coffeeBoxX + Math.round(62 * sx), coffeeBoxY + Math.round(64 * sy));
      }
    } else if (data.cafe_is_open === false && data._cafeWidgetVisible) {
      // v5.16.6 Sf — gate CLOSED on `_cafeWidgetVisible`. Pre-v5.16.6 the
      // CLOSED branch rendered regardless of widget visibility, leaving a
      // "CLOSED" string staring out of the dashboard at 10pm in tomorrow
      // mode (when the user is not in a coffee-decision window). Symmetric
      // gate with the OPEN+busyness branch above closes that gap.
      ctx.fillText('CLOSED', coffeeBoxX + Math.round(62 * sx), coffeeBoxY + Math.round(42 * sy));
    }
    // v5.16.3 CC-FIX-13Rd — third branch (cafe_is_open === true but
    // _cafeWidgetVisible === false) draws nothing. The chip area stays
    // pure white per P1; the user is not in a coffee-decision window
    // so the widget has no glanceable contribution.

    ctx.textAlign = 'left';
    ctx.fillStyle = '#000';
  } else if (data._cafeWidgetVisible === true && data.cafe_name && data.cafe_is_open !== null && data.cafe_is_open !== undefined) {
    // Cafe status fallback — no busyness data, no coffee decision, no sleep mode,
    // but a cafe is configured. Shows cafe name + open/closed in the CoffeeDecision box.
    //
    // v5.16.4 CC-FIX-13Sa (B1): gate the fallback entry on `_cafeWidgetVisible`.
    // Pre-v5.16.4 the inner v5.16.3 fix only suppressed the busyness append
    // (`OPEN + BUSY`); border, coffee icon, cafe name, and OPEN/CLOSED label
    // still rendered outside the coffee-glanceability window — including in
    // tomorrow-mode (5:30pm tonight, target 9am tomorrow ⇒ widget invisible).
    // Per §32.17.R.d the chip area must be pure white when the widget is
    // not visible (no border, no icon, no cafe name, no status). Gating the
    // entry condition keeps the chip blank/white in those cycles. The
    // primary `showCafeBusynessOnly` path's `_cafeWidgetVisible` check
    // (line ~2890) already gates OPEN+busy correctly; this fallback was
    // the missing parallel.
    ctx.strokeStyle = '#000';
    ctx.lineWidth = 2;
    ctx.strokeRect(coffeeBoxX, coffeeBoxY, coffeeBoxW, coffeeBoxH);

    // Coffee cup icon (outline only)
    ctx.fillStyle = '#000';
    ctx.strokeStyle = '#000';
    ctx.lineWidth = Math.max(1, Math.round(2 * fs));
    ctx.strokeRect(coffeeBoxX + Math.round(16 * sx), coffeeBoxY + Math.round(28 * sy), Math.round(28 * sx), Math.round(36 * sy));
    ctx.beginPath();
    ctx.arc(coffeeBoxX + Math.round(44 * sx), coffeeBoxY + Math.round(44 * sy), Math.round(10 * fs), -Math.PI/2, Math.PI/2);
    ctx.stroke();

    // Cafe name — scale font to fit available width
    const cafeTextX = coffeeBoxX + Math.round(62 * sx);
    const cafeMaxW = coffeeBoxX + coffeeBoxW - cafeTextX - Math.round(4 * sx);
    const cafeNameStr = data.cafe_name.toUpperCase();
    let cafeFontSize = Math.max(11, Math.round(14 * fs));
    ctx.font = `bold ${cafeFontSize}px Inter, sans-serif`;
    while (ctx.measureText(cafeNameStr).width > cafeMaxW && cafeFontSize > 9) {
      cafeFontSize--;
      ctx.font = `bold ${cafeFontSize}px Inter, sans-serif`;
    }
    ctx.textAlign = 'left';
    ctx.fillText(cafeNameStr, cafeTextX, coffeeBoxY + Math.round(28 * sy));

    // Open/closed status — with busyness when open
    // v5.16.4 CC-FIX-13Sa: gate the busyness append on `_cafeWidgetVisible`
    // (parallel to the primary widget path's `_cafeWidgetVisible` gate at the
    // OPEN + busy chip site). §32.17.R.d preserves cafe_is_open as time-of-
    // day-aware but couples cafe_busyness glanceability to the coffee
    // decision window. Outside the window, OPEN still surfaces; the
    // busyness append (`+ QUIET`/`+ BUSY`/...) is suppressed.
    ctx.font = `bold ${Math.max(11, Math.round(22 * fs))}px Inter, sans-serif`;
    if (data.cafe_is_open) {
      const _busynessVisible = data._cafeWidgetVisible === true;
      const busyLevel = _busynessVisible && cafeBusyness && cafeBusyness !== 'quiet' && cafeBusyness !== '--'
        ? ` + ${cafeBusyness.toUpperCase()}`
        : _busynessVisible && cafeBusyness === 'quiet' ? ' + QUIET' : '';
      ctx.fillText(`OPEN${busyLevel}`, cafeTextX, coffeeBoxY + Math.round(54 * sy));
    } else {
      ctx.fillText('CLOSED', cafeTextX, coffeeBoxY + Math.round(54 * sy));
    }

    ctx.textAlign = 'left';
    ctx.fillStyle = '#000';
  } else if (typeof data.coffeeStatusChipText === 'string' && data.coffeeStatusChipText.length > 0) {
    // v5.17.42 C1b — CoffeeDecision chip-text fallback. RC: founder reported
    // "i dont see a coffee decision in my status box" at v5.17.41 cycle 10
    // (00:57 Tuesday, post-midnight). Pre-C1, the coffee zone rendered PURE
    // WHITE outside the ±120min window — no glanceable surface (P3 violation).
    // C1a stamps `coffeeStatusChipText` for all out-of-window states
    // ('NOT YET' / 'AFTER HOURS' / 'NOT TODAY' / 'NO TIME' / 'CLOSED'); C1b
    // renders the chip when this field is non-null AND none of the legacy
    // 4 paths (hasCoffee, cafeClosed, showCafeBusynessOnly, cafe-status-
    // fallback) fired. The user always sees a CoffeeDecision surface.
    // Generic by construction: opaque chip-text string; no per-user logic.
    // See DEVELOPMENT-RULES s44.X-C1b.
    ctx.strokeStyle = '#000';
    ctx.lineWidth = 2;
    ctx.strokeRect(coffeeBoxX, coffeeBoxY, coffeeBoxW, coffeeBoxH);
    // Coffee cup outline icon
    ctx.fillStyle = '#000';
    ctx.lineWidth = Math.max(1, Math.round(2 * fs));
    ctx.strokeRect(coffeeBoxX + Math.round(16 * sx), coffeeBoxY + Math.round(28 * sy), Math.round(28 * sx), Math.round(36 * sy));
    ctx.beginPath();
    ctx.arc(coffeeBoxX + Math.round(44 * sx), coffeeBoxY + Math.round(44 * sy), Math.round(10 * fs), -Math.PI/2, Math.PI/2);
    ctx.stroke();
    // "COFFEE" label
    ctx.font = `bold ${Math.max(11, Math.round(13 * fs))}px Inter, sans-serif`;
    ctx.textAlign = 'left';
    ctx.fillText('COFFEE', coffeeBoxX + Math.round(62 * sx), coffeeBoxY + Math.round(28 * sy));
    // Chip status text (e.g., "NOT YET", "AFTER HOURS", "NOT TODAY")
    ctx.font = `bold ${Math.max(11, Math.round(15 * fs))}px Inter, sans-serif`;
    const _c1bText = String(data.coffeeStatusChipText).toUpperCase();
    ctx.fillText(_c1bText, coffeeBoxX + Math.round(62 * sx), coffeeBoxY + Math.round(54 * sy));
    ctx.textAlign = 'left';
    ctx.fillStyle = '#000';
  }

  // v1.32: Weather box - draw (position already declared above)
  ctx.strokeStyle = '#000';
  ctx.lineWidth = 2;
  ctx.strokeRect(weatherBoxX, weatherBoxY, weatherBoxW, weatherBoxH);
  
  // Temperature - centered in upper portion of box
  // V15.0 SPEC FIX: Per CCDashDesignV15.0 Section 2.9.1 — 36px bold
  ctx.font = `bold ${Math.max(11, Math.round(36 * fs))}px Inter, sans-serif`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(`${data.temp || '--'}°`, weatherBoxX + weatherBoxW / 2, weatherBoxY + Math.round(26 * sy));

  // Condition - below temp
  ctx.font = `${Math.max(11, Math.round(15 * fs))}px Inter, sans-serif`;
  let condition = data.condition || '';
  while (ctx.measureText(condition).width > weatherBoxW - Math.round(12 * sx) && condition.length > 3) {
    condition = condition.slice(0, -1);
  }
  ctx.fillText(condition, weatherBoxX + weatherBoxW / 2, weatherBoxY + Math.round(52 * sy));

  // V15.0: Feels-like temperature from mindset engine (wind chill)
  if (data.mindset_feels_like) {
    ctx.font = `${Math.max(11, Math.round(15 * fs))}px Inter, sans-serif`;
    ctx.fillStyle = '#000';
    ctx.fillText(data.mindset_feels_like, weatherBoxX + weatherBoxW / 2, weatherBoxY + Math.round(66 * sy));
  }

  // V14.0: Lifestyle context suggestions (replaces simple umbrella indicator)
  const needsUmbrella = data.rain_expected || data.precipitation > 30 ||
    (data.condition && /rain|shower|storm|drizzle/i.test(data.condition));
  const umbrellaY = weatherBoxY + weatherBoxH - Math.round(22 * sy);

  const lifestyleDisplay = data.lifestyle_display;
  const displayText = lifestyleDisplay || (needsUmbrella ? 'BRING UMBRELLA' : 'NO UMBRELLA');
  // V15.0: Black-filled box ONLY for positive obligations (BRING UMBRELLA, JACKET, etc.)
  // White/plain text for passive notices (NO UMBRELLA, etc.)
  const isObligation = needsUmbrella || (lifestyleDisplay && !/^NO\s/i.test(lifestyleDisplay) && /UMBRELLA|JACKET|HYDRAT|SUNGLASSES|SUNSCREEN|LAYERS/i.test(lifestyleDisplay));

  ctx.font = `bold ${Math.max(11, Math.round(14 * fs))}px Inter, sans-serif`;

  // B1: Truncate lifestyle display text to weather box width (Section 7.2-7.3 compliance)
  let lifestyleText = displayText;
  const lifestyleMaxWidth = weatherBoxW - Math.round(16 * sx);
  if (ctx.measureText(lifestyleText).width > lifestyleMaxWidth) {
    const ellipsis = '\u2026';
    const ellipsisW = ctx.measureText(ellipsis).width;
    while (ctx.measureText(lifestyleText).width + ellipsisW > lifestyleMaxWidth && lifestyleText.length > 3) {
      lifestyleText = lifestyleText.slice(0, -1);
    }
    lifestyleText = lifestyleText.trimEnd() + ellipsis;
  }

  if (isObligation) {
    ctx.fillStyle = '#000';
    ctx.fillRect(weatherBoxX + Math.round(4 * sx), umbrellaY, weatherBoxW - Math.round(8 * sx), Math.round(18 * sy));
    ctx.fillStyle = '#FFF';
  } else {
    ctx.fillStyle = '#000';
  }
  ctx.fillText(lifestyleText, weatherBoxX + weatherBoxW / 2, umbrellaY + 9);

  ctx.textAlign = 'left';
  ctx.textBaseline = 'alphabetic';
  ctx.fillStyle = '#000';

  // Divider line — v5.14.3 Part B: respect SAFE_AREA_X frame
  const safeAreaInsetX = Math.round(SAFE_AREA_X * sx);
  ctx.fillRect(safeAreaInsetX, Math.round(94 * sy), displayWidth - 2 * safeAreaInsetX, Math.max(1, Math.round(2 * sy)));
  
  // =========================================================================
  // STATUS BAR (V10 Spec Section 4) - Real-Time Arrival Amendment 2026-01-31
  // =========================================================================
  
  // Calculate real-time arrival: current time + total journey duration.
  // v5.9.1 (U2 / NEW-N18): Nullish coalescing so 0 is respected and never
  // collapses to the literal 20-minute fallback that produced the phantom
  // "20 min" glyph on non-commute days.
  const totalMinutes = data.total_minutes ?? data.totalMinutes ?? data.journeyDuration ?? 0;
  const targetArrival = data.arrive_by || data.arrivalTime || '09:00';
  
  // Parse current time from display data or use now
  let nowMins = 0;
  if (data.current_time) {
    const timeMatch = data.current_time.match(/(\d+):(\d+)/);
    if (timeMatch) {
      let hours = parseInt(timeMatch[1]);
      const mins = parseInt(timeMatch[2]);
      // Handle 12h format with embedded am/pm
      if (data.current_time.toLowerCase().includes('pm') && hours < 12) hours += 12;
      if (data.current_time.toLowerCase().includes('am') && hours === 12) hours = 0;
      // Use data.am_pm when current_time has no am/pm suffix (e.g. "5:45")
      if (!data.current_time.toLowerCase().includes('am') && !data.current_time.toLowerCase().includes('pm')) {
        if (data.am_pm?.toUpperCase() === 'PM' && hours < 12) hours += 12;
        if (data.am_pm?.toUpperCase() === 'AM' && hours === 12) hours = 0;
      }
      nowMins = hours * 60 + mins;
    }
  } else {
    // Timezone-aware fallback (not UTC — Vercel runs in UTC)
    const state = data.state || 'VIC';
    const tzMap = { VIC:'Australia/Melbourne', NSW:'Australia/Sydney', QLD:'Australia/Brisbane',
      SA:'Australia/Adelaide', WA:'Australia/Perth', TAS:'Australia/Hobart', NT:'Australia/Darwin', ACT:'Australia/Sydney' };
    const localNow = new Date(new Date().toLocaleString('en-US', { timeZone: tzMap[state] || 'Australia/Melbourne' }));
    nowMins = localNow.getHours() * 60 + localNow.getMinutes();
  }
  
  // arrivalMins is always needed for diffMins calculation (late/early/on-time status)
  const arrivalMins = nowMins + totalMinutes;

  // Use pre-calculated arrival from API when available (ensures consistency with admin panel).
  // Only recalculate locally as fallback when API value is missing.
  // v5.14.0 BB: single-rounding-point shared formatter (JSON + PNG parity).
  let calculatedArrival = data._calculatedArrival;
  if (!calculatedArrival) {
    calculatedArrival = formatArrivalTime(arrivalMins);
  }
  
  // Parse target arrival time
  const [targetH, targetM] = targetArrival.split(':').map(Number);
  const targetMins = (targetH || 9) * 60 + (targetM || 0);
  const targetArrivalDisplay = Number.isFinite(targetH) && Number.isFinite(targetM)
    ? `${(targetH % 12) || 12}:${String(targetM).padStart(2, '0')}${targetH >= 12 ? 'pm' : 'am'}`
    : targetArrival;
  
  // V15.1: Only consider target-arrival timing inside an actionable departure window.
  // If the user is looking far ahead, show "if you left now" context only.
  const ACTIONABLE_DEPARTURE_WINDOW_MINS = 120;
  const isObscenelyFarFromDeparture = Number.isFinite(leaveIn) && leaveIn > ACTIONABLE_DEPARTURE_WINDOW_MINS;
  // V13.2: Only consider late/early relative to arrive-by time when target timing is actionable.
  const diffMins = arrivalMins - targetMins;
  // Use explicit flag from screen.js — any user-configured arrival time counts, including 09:00
  const hasArriveByTarget = (data.hasExplicitArrivalTarget || data.arrive_by) && !isObscenelyFarFromDeparture;
  const isCommuteDay = data.isCommuteDay !== false; // default true for backwards compat
  const isLate = isCommuteDay && hasArriveByTarget && isWithinArrivalWindow && diffMins > 5;
  const isEarly = isCommuteDay && hasArriveByTarget && isWithinArrivalWindow && diffMins < -5;
  const isOnTime = isCommuteDay && hasArriveByTarget && isWithinArrivalWindow && !isLate && !isEarly;

  // V15.0 SPEC FIX: Status bar per CCDashDesignV15.0 Section 3 — 28px height, 13px bold
  const statusBarY = Math.round(96 * sy);
  const statusBarH = Math.round(28 * sy);
  ctx.fillStyle = '#000';
  // v5.14.3 Part B: respect SAFE_AREA_X frame so no ink falls inside the bezel clip band
  const statusBarInsetX = Math.round(SAFE_AREA_X * sx);
  ctx.fillRect(statusBarInsetX, statusBarY, displayWidth - 2 * statusBarInsetX, statusBarH);

  ctx.fillStyle = '#FFF';
  ctx.font = `bold ${Math.max(11, Math.round(13 * fs))}px Inter, sans-serif`;
  ctx.textBaseline = 'middle';

  // -----------------------------------------------------------------------
  // V13.2: Simplified status display
  // - Non-commute day: show "NOT TODAY" message
  // - Only show LATE if user has arrive-by time set and would miss it
  // - Service alerts shown for transit disruptions
  // - Otherwise just "LEAVE NOW → Arrive X:XX"
  // -----------------------------------------------------------------------
  let statusText;

  // Check for service alerts (transit disruptions only)
  const legsForStatus = data.journey_legs || data.legs || [];
  // v5.17.28 W5 — status-bar disruption gating MUST honour service_status
  // as the SOLE source of truth. v5.17.26 T4 + v5.17.27 V2 ensures
  // `service_status` reflects ONLY journey-impacting disruptions. v5.17.27
  // cycle 1 evidence: admin still rendered "SERVICE ALERT" + "Service
  // delayed" text fragments because per-leg `serviceAlert/hasAlert/status`
  // flags fire from raw disruption attribution that isn't always journey-
  // material. W5 short-circuits: when `service_status === 'OK'`, suppress
  // ALL disruption text in the status bar regardless of per-leg flags.
  // This makes T4's gate authoritative across the render path.
  // Founder finding (v5.17.27): "these text in this bar must be meaningful,
  // live and directly and only displayed if a material affect is present
  // for the journey the user is taking".
  // See DEVELOPMENT-RULES s44.X-supersede3.
  const _w5StatusBarSuppressed = (data.service_status === 'OK');
  const hasServiceAlert = _w5StatusBarSuppressed ? false : legsForStatus.some(leg =>
    leg.serviceAlert || leg.hasAlert || leg.status === 'disruption' ||
    leg.status === 'suspended' || leg.status === 'cancelled'
  );
  const delayedLegCount = data._delayedLegCount || legsForStatus.filter(l => l.status === 'delayed' || l.delayMinutes > 0).length;
  const totalLegDelay = legsForStatus.reduce((sum, leg) => sum + (leg.delayMinutes || 0), 0);

  // V13.2: Track disruption type for badge display
  // Only show LATE badge if user has an arrive-by target
  // V13.6: Extract actual disruption text to display
  let disruptionType = null;  // 'service' | 'late' | null
  let disruptionText = '';  // V13.6: Actual disruption description

  // V13.6: Find the actual disruption/delay details from legs
  const disruptedLeg = legsForStatus.find(leg =>
    leg.serviceAlert || leg.hasAlert || leg.status === 'disruption' ||
    leg.status === 'suspended' || leg.status === 'cancelled' || leg.status === 'delayed' ||
    leg.status === 'diverted' || leg.state === 'diverted'
  );

  // v5.17.28 W5 — gate disruption text block on service_status='OK' suppressor too
  if (!_w5StatusBarSuppressed && (data.status_type === 'disruption' || data.disruption || hasServiceAlert)) {
    // Service alert (transit disruption) - always show
    disruptionType = 'service';
    // V13.6: Extract actual disruption reason
    // v5.17.32 W34b — drop generic 'SERVICE ALERT' fallback. Founder verbatim
    // (this cycle): "long wait and service alert should never be displayed in
    // the status bar, these mean nothing to the user, are not live or
    // contemporary and are an express breach of the founders directives".
    // When NO specific alertText / reason / serviceAlert / disruption_text
    // exists, the disruption text band MUST NOT render the generic
    // 'SERVICE ALERT' placeholder. Specific SUSPENDED / CANCELLED states
    // remain (those ARE meaningful when they fire). Otherwise reset
    // disruptionType so subsequent else-if chain re-evaluates and falls
    // through to the LEAVE NOW pattern.
    // See DEVELOPMENT-RULES s44.X-W34b.
    disruptionText = disruptedLeg?.alertText || disruptedLeg?.reason ||
                     disruptedLeg?.serviceAlert || data.disruption_text ||
                     (disruptedLeg?.status === 'suspended' ? 'SERVICE SUSPENDED' :
                      disruptedLeg?.status === 'cancelled' ? 'SERVICE CANCELLED' : null);
    if (disruptionText) {
      statusText = `\u26A0 ${disruptionText} \u2192 Arrive ${calculatedArrival}`;
      if (totalLegDelay > 0) statusText += ` (+${totalLegDelay} min)`;
    } else {
      // No meaningful text \u2014 fall back to standard LEAVE NOW pattern.
      disruptionType = null;
      statusText = `LEAVE NOW \u2192 Arrive ${calculatedArrival}`;
    }
  } else if (delayedLegCount > 0 || data.status_type === 'delay') {
    // Service delays — show total accumulated delay across all delayed legs
    disruptionType = 'service';
    const delayedLeg = legsForStatus.find(l => l.status === 'delayed' || l.delayMinutes > 0);
    // v5.15.9 CC-FIX-9A-3: prefer the display composite over the scalar
    // identity when building the status badge label.
    const _delayedDisplayRoute = delayedLeg?._multiServiceDisplayRoute ?? delayedLeg?.routeNumber;
    const delayedService = delayedLegCount > 1
      ? `${delayedLegCount} DELAYS`
      : (_delayedDisplayRoute ? `${delayedLeg.type?.toUpperCase()} ${_delayedDisplayRoute}` :
         delayedLeg?.lineName || delayedLeg?.type?.toUpperCase() || 'SERVICE');
    disruptionText = `+${totalLegDelay} MIN${delayedLegCount > 1 ? ' TOTAL' : ''}`;
    statusText = `\u26A0 ${delayedService} DELAYED \u2192 Arrive ${calculatedArrival}`;
    if (totalLegDelay > 0) statusText += ` (+${totalLegDelay} min)`;
  } else if (data.status_type === 'diversion' || legsForStatus.some(l => l.status === 'diverted' || l.state === 'diverted')) {
    // Tram/bus diversion — show badge with delay if applicable
    disruptionType = 'service';
    const divertedLeg = legsForStatus.find(l => l.status === 'diverted' || l.state === 'diverted');
    // v5.15.9 CC-FIX-9A-3: prefer the display composite over the scalar
    // identity when building the diversion badge label.
    const _divertedDisplayRoute = divertedLeg?._multiServiceDisplayRoute ?? divertedLeg?.routeNumber;
    const divertedService = _divertedDisplayRoute ? `${divertedLeg.type?.toUpperCase()} ${_divertedDisplayRoute}` :
                            divertedLeg?.lineName || divertedLeg?.type?.toUpperCase() || 'SERVICE';
    const delayMin = data.delay_minutes || data.delayMinutes || 0;
    disruptionText = delayMin > 0 ? `+${delayMin} min DELAY` : `${divertedService} DIVERTED`;
    statusText = `LEAVE NOW \u2022 Arrive ${calculatedArrival}`;
    if (delayMin > 0) statusText += ` (+${delayMin} min)`;
  } else if (data.isTomorrowCommute) {
    // v5.17.34 Y1 — single-source the status-bar leave time from the live-
    // anchored summary.leaveBy field. RC: live Chrome-MCP probe at 1:05pm
    // Tuesday 12 May showed "LEAVE 8:10am tmrw" status alongside leg cards
    // anchored to NOW (1:05pm \u2192 1:55pm) \u2014 internal contradiction. The
    // engine populates summary.leaveBy = _firstLegDepartTimeMs (live truth)
    // at api/commutecompute.js:~14697; the renderer must trust that
    // value rather than recompute from target-arrival math. Founder
    // verbatim: "should always show live and current data - does not
    // matter if not commute day or commute window. Ive said this
    // numerous times".
    //
    // When the legs ARE today-anchored (leaveBy on today's wall clock),
    // drop the "tmrw" suffix \u2014 the user sees today's live journey.
    // When the legs ARE genuinely tomorrow-anchored (leaveBy on tomorrow's
    // wall clock), the existing summary.leaveBy already includes the
    // tomorrow-relative time; keep the "tmrw" suffix for that case.
    //
    // Generic by construction: data-format consumption only.
    // See DEVELOPMENT-RULES s44.X-Y1.
    const _liveLeaveBy = data.summary?.leaveBy || null;
    const _liveArriveAt = data.summary?.arriveAt || targetArrivalDisplay;
    // Detect today-anchored vs tomorrow-anchored by comparing summary.leaveByMs
    // against now. When the leaveBy ms is within \u00b14 hours of now, treat as
    // today-anchored (current live commute). Otherwise treat as tomorrow-anchored.
    const _leaveByMs = data.summary?.leaveByMs;
    const _nowMs = Date.now();
    const _isTodayAnchored = Number.isFinite(_leaveByMs)
      && Math.abs(_leaveByMs - _nowMs) < 4 * 60 * 60 * 1000;
    if (_liveLeaveBy && _isTodayAnchored) {
      // Today-anchored live journey \u2014 no "tmrw" suffix per founder rule.
      statusText = `LEAVE ${_liveLeaveBy} \u2022 Arrive ${_liveArriveAt}`;
    } else if (_liveLeaveBy) {
      // Genuinely tomorrow-anchored \u2014 preserve the "tmrw" suffix.
      statusText = `LEAVE ${_liveLeaveBy} tmrw \u2022 Arrive ${_liveArriveAt}`;
    } else {
      // Defensive fallback when summary.leaveBy is null (engine-emit gap).
      // Compute from target-arrival math as legacy behavior, but log a
      // diagnostic via the underscore-prefixed convention so deploy-verify
      // can audit the gap.
      const totalMins = data._journeyDurationMins || data.total_minutes || 0;
      const targetMinsFromMidnight = (() => {
        const [h, m] = (data.arrive_by || '9:00').split(':').map(Number);
        return h * 60 + (m || 0);
      })();
      const leaveByMins = Math.max(0, targetMinsFromMidnight - totalMins);
      const leaveByH = Math.floor(leaveByMins / 60) % 24;
      const leaveByM = leaveByMins % 60;
      const leaveByH12 = leaveByH % 12 || 12;
      const leaveByAmPm = leaveByH >= 12 ? 'pm' : 'am';
      const leaveByTime = `${leaveByH12}:${String(leaveByM).padStart(2, '0')}${leaveByAmPm}`;
      statusText = `LEAVE ${leaveByTime} tmrw \u2022 Arrive ${targetArrivalDisplay}`;
    }
  // v5.17.31 W29 — NO COMMUTE TODAY banner removed unconditionally per
  // founder directive ("'no commute today' should never appear as this
  // goes against founder directives; you must always show live and
  // current information"). Non-commute days now fall through to the
  // LEAVE NOW / LEAVE IN pattern and surface the live journey legs
  // (computed unconditionally upstream at api/commutecompute.js:9687).
  // See DEVELOPMENT-RULES s44.X-W29.
  } else if (isLate) {
    // V13.2: Only show LATE if user has arrive-by time set and within commute window
    // No disruption badge — status text already conveys LATE info. Badge only for service disruptions.
    const lateMinutes = Math.abs(diffMins);
    statusText = `LATE +${lateMinutes}min \u2022 Arrive ${calculatedArrival}`;
  } else if (isCommuteDay && !isWithinArrivalWindow) {
    // Outside commute window — show journey info without target arrival comparison
    statusText = `LEAVE NOW \u2022 Arrive ${calculatedArrival}`;
  } else if (hasArriveByTarget && Number.isFinite(leaveIn) && leaveIn > 1) {
    // Respect configured arrival target when user still has buffer time.
    statusText = `LEAVE IN ${formatLeaveIn(leaveIn)} \u2022 Arrive ${targetArrivalDisplay}`;
  } else {
    // Normal - leave now when no explicit target window remains.
    statusText = `LEAVE NOW → Arrive ${calculatedArrival}`;
  }

  // -----------------------------------------------------------------------
  // Right-to-left status bar layout: total time → badge → confidence → status text
  // Each element reserves space from the right to prevent overlap
  // -----------------------------------------------------------------------

  // Status bar vertical center
  const statusBarMidY = statusBarY + statusBarH / 2;
  const statusBarRight = displayWidth - Math.round(16 * sx);

  // 1. Total journey time (always rightmost).
  // v5.17.31 W30 — total journey duration is an invariant fact, always
  // renders when populated. Removed isCommuteDay gate (was suppressing
  // total on weekends) so non-commute-day journeys (computed
  // unconditionally per W29 + api/commutecompute.js:9687) also surface
  // the total minutes per founder directive ("status back bar show the
  // total journey duration"). The pre-W30 isCommuteDay gate was the
  // companion to the v5.9.1 NO COMMUTE TODAY banner; both are retired
  // together so weekend journeys render fully.
  // See DEVELOPMENT-RULES s44.X-W30.
  const showTotalMinutes = totalMinutes > 0;
  ctx.textAlign = 'right';
  ctx.font = `bold ${Math.max(11, Math.round(18 * fs))}px Inter, sans-serif`;
  const statusRight = showTotalMinutes ? `${totalMinutes} min` : '';
  const totalTimeWidth = showTotalMinutes ? ctx.measureText(statusRight).width : 0;
  if (showTotalMinutes) {
    ctx.fillText(statusRight, statusBarRight, statusBarMidY);
  }
  let rightBoundary = statusBarRight - totalTimeWidth - (showTotalMinutes ? Math.round(10 * sx) : 0);

  // 2. Disruption badge (if present) — positioned left of total time
  if (disruptionType) {
    ctx.font = `bold ${Math.max(11, Math.round(12 * fs))}px Inter, sans-serif`;
    // V16.0: Extract key info from disruption text instead of blind truncation.
    // "Planned work: Buses replace trains between Parliament and Caulfield" → "Parliament–Caulfield"
    // "TRAM 58 +5 MIN" → "TRAM 58 +5 MIN" (already concise)
    let badgeText = disruptionText;
    const betweenMatch = disruptionText.match(/between\s+(.+?)\s+and\s+(.+?)(?:\s*[→\-.]|$)/i);
    if (betweenMatch) {
      badgeText = `${betweenMatch[1]}\u2013${betweenMatch[2]}`;
    } else if (disruptionText.startsWith('Planned work:')) {
      badgeText = disruptionText.replace('Planned work: ', '');
    }
    // Cap badge width to prevent it consuming too much bar space
    const maxBadgeW = Math.round(200 * sx);
    if (ctx.measureText(badgeText).width > maxBadgeW - Math.round(16 * sx)) {
      const ellipsis = '\u2026';
      const ellipsisW = ctx.measureText(ellipsis).width;
      while (ctx.measureText(badgeText).width + ellipsisW > maxBadgeW - Math.round(16 * sx) && badgeText.length > 5) {
        badgeText = badgeText.slice(0, -1);
      }
      badgeText = badgeText.trimEnd() + ellipsis;
    }
    const textWidth = ctx.measureText(badgeText).width;
    const delayBoxW = Math.min(maxBadgeW, Math.max(Math.round(110 * sx), textWidth + Math.round(16 * sx)));
    const delayBoxH = Math.round(22 * sy);
    const delayBoxX = rightBoundary - delayBoxW;
    const delayBoxY = statusBarY + Math.round(5 * sy);

    ctx.fillStyle = '#FFF';
    ctx.fillRect(delayBoxX, delayBoxY, delayBoxW, delayBoxH);
    ctx.fillStyle = '#000';
    ctx.font = `bold ${Math.max(11, Math.round(12 * fs))}px Inter, sans-serif`;
    ctx.textAlign = 'center';
    ctx.fillText(badgeText, delayBoxX + delayBoxW / 2, statusBarMidY);
    ctx.fillStyle = '#FFF';
    rightBoundary = delayBoxX - Math.round(8 * sx);
  }

  // v5.15.11 CC-FIX-11A: only LONG WAIT + TOMORROW chips ship to the
  // user-visible status bar. The post-enrichment escape diagnostic
  // remains in `_liveDataDiag.routeSelectionOverride.reason` for
  // deploy-verify and operations; it no longer surfaces as a chip
  // because the prior label was internal jargon to end users. Per
  // DEVELOPMENT-RULES §28.6, a long wait must never ship silent —
  // LONG WAIT continues to satisfy that requirement.
  const LONG_WAIT_MIN_THRESHOLD = 30;
  const _transitTypes = new Set(['tram', 'train', 'bus', 'vline', 'ferry']);
  // v5.17.27 V1 — LONG WAIT gates on ACTUAL wait time at stop, not
  // on `leg.minutes` which conflates wait + ride duration.
  // RC: v5.17.26 sample-25 evidence: train leg dep=9:41pm arr=9:47pm
  // (6 min ride) but `leg.minutes=67` (because it represents
  // "minutes until departure" not "ride duration"), causing LONG WAIT
  // to fire on a normal 6-min ride. V1 computes the wait from
  // ms anchors: wait = max(0, departTimeMs - (prevArriveTimeMs OR now))
  // for each transit leg. Triggers only when the user genuinely
  // waits >30 min at the stop. See DEVELOPMENT-RULES s44.X-supersede2.
  const _hasLongWait = (() => {
    const legs = Array.isArray(data.journey_legs) ? data.journey_legs : [];
    const _nowMs = Date.now();
    for (let i = 0; i < legs.length; i++) {
      const l = legs[i];
      if (!l || !_transitTypes.has(l.type)) continue;
      const _depMs = Number.isFinite(l.departTimeMs) ? l.departTimeMs : null;
      if (!Number.isFinite(_depMs)) continue;
      const _prev = i > 0 ? legs[i - 1] : null;
      const _refMs = (_prev && Number.isFinite(_prev.arriveTimeMs))
        ? _prev.arriveTimeMs
        : _nowMs;
      const _waitMin = (_depMs - _refMs) / 60000;
      if (Number.isFinite(_waitMin) && _waitMin > LONG_WAIT_MIN_THRESHOLD) {
        return true;
      }
    }
    return false;
  })();

  function _drawSmallBadge(label, bg) {
    ctx.font = `bold ${Math.max(11, Math.round(11 * fs))}px Inter, sans-serif`;  // v5.14.2 BP — 1-bit legibility floor
    const w = ctx.measureText(label).width;
    const boxW = Math.round(w + Math.round(16 * sx));
    const boxH = Math.round(22 * sy);
    const boxX = rightBoundary - boxW;
    const boxY = statusBarY + Math.round(5 * sy);
    // v5.17.19 O8 (RC: cycle 1 admin preview showed multiple chips
    // overlapping — "transfers • Service delayed" + NOW PICKED + TOMORROW
    // + LONG WAIT + SERVICE ALERT all stacked, bleeding into the
    // status-text region). The pre-v5.17.19 cascade reduced rightBoundary
    // unconditionally per badge; with 4+ badges + a long total-minute
    // string, badges crossed left into the status text. Add an overflow
    // guard: when the proposed boxX falls below `statusBarInsetX +
    // 10*sx` (10px from the left edge of the safe-area band), skip the
    // badge entirely. Higher-priority badges (drawn first in the call
    // sequence — LONG WAIT > TOMORROW > NOW PICKED) win the display
    // slot; later badges are dropped silently rather than colliding
    // with status text. See DEVELOPMENT-RULES §s44.10.
    const _statusBarInsetX = (typeof statusBarInsetX === 'number') ? statusBarInsetX : 0;
    if (boxX < _statusBarInsetX + Math.round(10 * sx)) {
      // Overflow: skip drawing this badge to preserve status-text region.
      return;
    }
    // v5.17.5 AZ (RC: header chip overdraw — "ATtanansferpac" stacked
    // on "Service delayed" per Agent D blind v5.17.4): clear the badge
    // box AND a 2px halo to white before painting the new badge. Sequential
    // _drawSmallBadge calls reduce rightBoundary but the previous text may
    // bleed through if it was wider than the new box. The clearRect halo
    // catches that case. See DEVELOPMENT-RULES §44.
    ctx.clearRect(boxX - 2, boxY - 1, boxW + 4, boxH + 2);
    ctx.fillStyle = '#FFFFFF';
    ctx.fillRect(boxX - 2, boxY - 1, boxW + 4, boxH + 2);
    ctx.fillStyle = bg;
    ctx.fillRect(boxX, boxY, boxW, boxH);
    ctx.fillStyle = '#000';
    ctx.textAlign = 'center';
    ctx.fillText(label, boxX + boxW / 2, statusBarMidY);
    ctx.fillStyle = '#FFF';
    rightBoundary = boxX - Math.round(8 * sx);
  }
  // v5.17.32 W34a — LONG WAIT badge suppressed unconditionally per founder
  // directive. Founder verbatim (this cycle): "long wait and service alert
  // should never be displayed in the status bar, these mean nothing to the
  // user, are not live or contemporary and are an express breach of the
  // founders directives". Long-wait context (>30 min at stop) is implicit
  // in the rendered leg.minutes ("Next: 42 min LIVE"); the LONG WAIT label
  // adds no actionable information. v5.17.27 V1's actual-wait gate is
  // preserved on `_hasLongWait` predicate (forensic), but the SCREEN render
  // is suppressed. Mirrors v5.17.22 R6 NOW PICKED + TOMORROW pattern.
  // See DEVELOPMENT-RULES s44.X-W34.
  const _RENDER_LONG_WAIT_BADGE = false;
  if (_RENDER_LONG_WAIT_BADGE && _hasLongWait && !_w5StatusBarSuppressed) {
    _drawSmallBadge('LONG WAIT', '#FFB74D');
  }
  // v5.17.22 R6 (founder directive verbatim, this turn): "'now picked' and
  // 'tomorrow' should not be in the status bar ever - they are not relevant
  // to the current departure for a user". The status bar is for badges that
  // describe properties of the user's CURRENT departure (delays, alerts,
  // long-wait warnings, total mins). 'TOMORROW' restates a fact already
  // visible in the date ("Friday 8 May") and the leaveBy/arriveAt clock
  // strings — redundant glance content. 'NOW PICKED' is a meta-label for
  // the override-transparency mechanism; the user doesn't need to know
  // which selection arm fired, only what the journey IS.
  //
  // Both badges' diagnostic/data sources remain populated (consumers of
  // _liveDataDiag.routeSelectionOverride and _tomorrowBadge are unaffected
  // — admin overlays, JSON contract, deploy-verify Step 0b assertions can
  // still read them). Only the SCREEN render is suppressed.
  //
  // See DEVELOPMENT-RULES s44.11.
  const _RENDER_TOMORROW_BADGE = false;
  // const _isTomorrowBadge = data?._tomorrowBadge === 'TOMORROW' || data?.isTomorrowCommute === true;
  // if (_isTomorrowBadge) _drawSmallBadge('TOMORROW', '#90CAF9');
  if (_RENDER_TOMORROW_BADGE) {
    const _isTomorrowBadge = data?._tomorrowBadge === 'TOMORROW' || data?.isTomorrowCommute === true;
    if (_isTomorrowBadge) _drawSmallBadge('TOMORROW', '#90CAF9');
  }

  // v5.15.12 CC-FIX-12C+D — override-transparency surface. When the engine
  // is actively suppressing a discoverable faster preferred-mode alt for a
  // stability reason (route-selection lock holding a slower selection over
  // a faster alt that is below the LOCK_INVALIDATION delta but above the
  // OVERRIDE_DISPLAY delta; or AQ post-enrichment-escape considered the
  // faster alt and reverted), the response carries
  // `_liveDataDiag.routeSelectionOverride.altSuppressedTotalMinutes` and
  // `altSuppressedSummary`. The chip ("NOW PICKED") + small-print line
  // ("Faster: HH:MM via …") render only when:
  //   1. altSuppressedTotalMinutes is finite, AND
  //   2. (totalMinutes - altSuppressedTotalMinutes) >= OVERRIDE_DISPLAY_DELTA_MIN
  //      (the suppressed alt is materially faster than the current pick).
  //
  // Restores the v5.14.0 SAFETY-NET transparency intent that v5.15.11
  // CC-FIX-11A removed, but with non-jargon labelling ("NOW PICKED" rather
  // than "SAFETY NET") and a delta gate that keeps the chip silent on
  // noise-grade suppressions. SAFE_AREA frame purity is preserved — the
  // chip uses the same `_drawSmallBadge` helper as LONG WAIT / TOMORROW
  // and the small-print line renders below the status bar in the leg-card
  // gap (y > statusBarY + statusBarH).
  const _overrideDiag = data?._liveDataDiag?.routeSelectionOverride;
  const _altSuppressedTotal = _overrideDiag?.altSuppressedTotalMinutes;
  const _altSuppressedSummary = _overrideDiag?.altSuppressedSummary;
  // v5.17.22 R6 (founder directive verbatim, this turn): "'now picked' and
  // 'tomorrow' should not be in the status bar ever". The override-
  // transparency chip is suppressed at the SCREEN render only — the
  // _liveDataDiag.routeSelectionOverride.altSuppressedSummary diagnostic
  // remains populated for forensic visibility (deploy-verify Step 0b
  // assertion #15 v5.15.12 CC-FIX-12C+D continues to read the diagnostic).
  // The "Faster: HH:MM via …" small-print line below the status bar (if
  // it remains in the rendered output via a separate path) also lands
  // outside the status bar by definition. See DEVELOPMENT-RULES §s44.11.
  const _RENDER_OVERRIDE_NOW_PICKED_BADGE = false;
  const _showOverrideChip = Number.isFinite(_altSuppressedTotal)
    && Number.isFinite(totalMinutes)
    && totalMinutes > 0
    && (totalMinutes - _altSuppressedTotal) >= OVERRIDE_DISPLAY_DELTA_MIN;
  if (_RENDER_OVERRIDE_NOW_PICKED_BADGE && _showOverrideChip) {
    _drawSmallBadge('NOW PICKED', '#FFE082');
  }

  // 3. Confidence score + mindset (if present) — positioned left of badge
  const confidenceScore = data.confidence_score;
  // V5.5.18: Show confidence at all times when a valid score exists
  // v5.16.6 Sf — gate against 0%. A literal 0 score is glanceability-
  // destructive (it shouts UNLIKELY (0%) when in practice the journey
  // calculator hasn't produced a real score yet). Treat 0 as missing.
  if (confidenceScore !== undefined && confidenceScore !== null && confidenceScore > 0) {
    ctx.textAlign = 'right';
    // v5.11.0: In tomorrow mode, suppress urgency labels (AT RISK / UNLIKELY) —
    // confidence scoring is meaningless 12+ hours out. Show journey summary instead.
    // Section 12.5: outside 120-min window, don't evaluate against target arrival.
    const isTomorrow = data.isTomorrowCommute;
    let confText;
    if (isTomorrow) {
      // Tomorrow: show transfer count + context without urgency label
      const transferCount = (data.journey_legs || []).filter(l => ['train', 'tram', 'bus', 'vline'].includes(l.type)).length;
      const transferLabel = transferCount === 1 ? '1 transfer' : transferCount > 1 ? `${transferCount} transfers` : 'direct';
      confText = transferLabel;
      if (data.confidence_context) confText += ` \u2022 ${data.confidence_context}`;
      ctx.font = `${Math.max(11, Math.round(16 * fs))}px Inter, sans-serif`;
    } else {
      const confLabel = confidenceScore >= 75 ? 'ON TIME' : confidenceScore >= 50 ? 'AT RISK' : 'UNLIKELY';
      const needsAttention = confidenceScore < 75;
      ctx.font = needsAttention ? `bold ${Math.max(11, Math.round(17 * fs))}px Inter, sans-serif` : `${Math.max(11, Math.round(16 * fs))}px Inter, sans-serif`;
      confText = `${confLabel} (${confidenceScore}%)`;
      // V16.0: Show confidence context, mindset, and resilience when actionable
      // Build incrementally — prioritise core label, then context, then optional segments
      const stressIsLow = !data.mindset_stress || data.mindset_stress === 'LOW';
      const optionalSegments = [];
      if (data.confidence_resilience_detail) optionalSegments.push(` \u2022 ${data.confidence_resilience_detail}`);
      else if (data.confidence_context) optionalSegments.push(` \u2022 ${data.confidence_context}`);
      if (!stressIsLow && data.mindset_display) optionalSegments.push(` \u2022 ${data.mindset_display}`);
      const confMaxWidth = Math.max(Math.round(100 * sx), rightBoundary - Math.round(200 * sx));
      for (const segment of optionalSegments) {
        const candidate = confText + segment;
        if (ctx.measureText(candidate).width <= confMaxWidth) {
          confText = candidate;
        }
      }
    }
    ctx.fillText(confText, rightBoundary, statusBarMidY);
    const confWidth = ctx.measureText(confText).width;
    rightBoundary = rightBoundary - confWidth - Math.round(8 * sx);
  }

  // 4. Status text (leftmost) — maxWidth capped to remaining space
  ctx.textAlign = 'left';
  ctx.fillStyle = '#FFF';
  ctx.font = `bold ${Math.max(11, Math.round(13 * fs))}px Inter, sans-serif`;
  const statusTextX = Math.round(16 * sx);
  const statusMaxWidth = Math.max(Math.round(120 * sx), rightBoundary - statusTextX - Math.round(8 * sx));
  if (ctx.measureText(statusText).width > statusMaxWidth) {
    const ellipsis = '\u2026';
    const ellipsisW = ctx.measureText(ellipsis).width;
    while (ctx.measureText(statusText).width + ellipsisW > statusMaxWidth && statusText.length > 10) {
      statusText = statusText.slice(0, -1);
    }
    statusText = statusText.trimEnd() + ellipsis;
  }
  ctx.fillText(statusText, statusTextX, statusBarMidY);
  ctx.textAlign = 'left';

  // v5.15.12 CC-FIX-12D — small-print "Faster: HH:MM via {modeLabel}" line.
  // Renders ONLY when the override-transparency chip from CC-FIX-12C is
  // active AND the suppressed alt's summary is well-formed. Position is in
  // the leg-card gutter immediately below the status bar (statusBarY +
  // statusBarH + ~6px), well outside the SAFE_AREA frame bands so 1-bit
  // pixel purity is preserved. Pure black ink on the page background;
  // no fill rectangle so the SAFE_AREA frame stays untouched.
  if (_showOverrideChip
      && _altSuppressedSummary
      && typeof _altSuppressedSummary.arriveAtClock === 'string'
      && typeof _altSuppressedSummary.legSummaryShort === 'string'
      && _altSuppressedSummary.legSummaryShort.length > 0) {
    const _fasterLineY = statusBarY + statusBarH + Math.round(10 * sy);
    const _fasterLineFontPx = Math.max(11, Math.round(12 * fs));
    ctx.font = `${_fasterLineFontPx}px Inter, sans-serif`;
    ctx.fillStyle = '#000';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'top';
    const _fasterLineText = `Faster: ${_altSuppressedSummary.arriveAtClock} via ${_altSuppressedSummary.legSummaryShort}`;
    ctx.fillText(_fasterLineText, statusTextX, _fasterLineY);
    // Restore baseline to the surrounding renderer's contract (middle is
    // the dominant baseline for status-bar drawing further up).
    ctx.textBaseline = 'middle';
    ctx.fillStyle = '#FFF';
  }

  // Confidence context now rendered inline in status bar (see confText above)

  // Store calculated values for footer
  data._calculatedArrival = data._calculatedArrival || calculatedArrival;
  data._targetArrival = targetArrival;
  
  // =========================================================================
  // =========================================================================
  // JOURNEY LEGS (V10 Spec Section 5) - Per Reference Design Images
  // v1.29: Improved scaling, spacing, and time display
  // =========================================================================
  let legs = data.journey_legs || data.legs || [];

  // V13.3: Filter out coffee legs when outside ±2hr arrival window
  // Coffee decisions only relevant within commute window
  if (!isWithinArrivalWindow) {
    legs = legs.filter(l => l.type !== 'coffee');
  }

  // v5.11.0: Collapse transit legs flagged walk-faster into direct walks.
  // When the API marks a tram/bus as slower than walking, merge the
  // walk+transit+walk pattern into a single walk to the station.
  legs = collapseWalkFasterLegs(legs);

  // Section 7.5.1: Defensive merge — no consecutive walk legs ever
  legs = mergeConsecutiveWalkLegs(legs);

  // V13.2: MUCH LARGER font sizes for e-ink visibility
  const legCount = legs.length;
  const baseLegs = 5;
  const scale = Math.min(1, Math.max(0.8, baseLegs / Math.max(legCount, 3)));

  // V15.1: Significantly increased font sizes for e-ink readability at device scale
  // All font sizes now apply the display font-scale factor (fs) with 11px minimum floor
  const titleSize = Math.max(11, Math.round(26 * fs));        // V15.1: Increased from 22px for physical device legibility
  const subtitleSize = Math.max(11, Math.round(22 * fs));     // V15.1: Increased from 18px for "Next: x,y,z" visibility
  const subtitleSize2 = Math.max(11, Math.round(16 * fs));    // V15.1: Increased from 14px
  // V13.3: Transit icons double height to match two text lines; walk icons normal
  const transitIconSize = Math.max(Math.round(48 * fs), Math.round(56 * scale * fs));  // V13.3: Double height for transit
  const walkIconSize = Math.max(Math.round(24 * fs), Math.round(28 * scale * fs));     // V13.3: Normal size for walk
  const iconSize = Math.max(Math.round(28 * fs), Math.round(36 * scale * fs));         // Default fallback
  const numberSize = Math.max(11, Math.round(32 * fs));       // V15.1: Increased from 28px for device legibility
  const departLabelSize = Math.max(11, Math.round(14 * fs));  // Reduced from 16px — was too large on device
  const departTimeSize = Math.max(11, Math.round(24 * fs));   // Reduced from 30px — was too large on device
  // V15.1: Larger duration numbers and label for e-ink visibility
  const durationSize = Math.max(Math.round(36 * fs), Math.round(42 * scale * fs));  // V15.1: Increased from 32->38
  const durationLabelSize = Math.max(Math.round(14 * fs), Math.round(16 * scale * fs));  // V15.1: Increased from 12->14
  
  // V13.1: Pre-calculate "minutes until departure" for each leg
  // This represents how long from NOW until the user needs to leave for/catch this leg
  // Walk legs: show duration (time to complete the walk)
  // Transit legs: show minutes until the service departs
  // Coffee legs: show minutes until user must leave cafe
  // V13.5: Skipped legs (cafe detour when running late) are excluded from timing
  // V13.6: Transit legs show: time to reach stop + live departure time from that point

  // Use scenario timestamp for demos so countdowns are relative to the scenario's simulated time,
  // not the real clock. Live mode doesn't set _scenarioNowMs, so falls through to Date.now().
  const nowMs = data._scenarioNowMs || Date.now();
  let cumulativeMinutes = 0;
  const departureCountdowns = legs.map((leg, idx) => {
    // V13.5: Skipped legs return 0 and don't contribute to cumulative time
    if (leg.skippedForTiming) {
      return 0;  // Will show as dashed/skipped visually
    }

    // V13.6: For transit legs with live departure data (nextDepartureTimesMs),
    // calculate: time to reach stop + minutes until next departure after arrival
    if (['train', 'tram', 'bus', 'vline', 'ferry'].includes(leg.type)) {
      // Time user will arrive at the stop
      const arrivalAtStopMs = nowMs + (cumulativeMinutes * 60000);

      // v5.16.0 CC-FIX-13K — prefer the structured legTiming block when
      // present, falling back to scalar aliases for the v5.16.0 transition
      // window. v5.17.0 removes the scalar aliases per §32.16.K.
      const _contributionMinutes = (leg.legTiming && Number.isFinite(leg.legTiming.contributionMinutes))
        ? leg.legTiming.contributionMinutes
        : leg.journeyContribution;
      const _rideMinutes = (leg.legTiming && Number.isFinite(leg.legTiming.rideMinutes))
        ? leg.legTiming.rideMinutes
        : leg.durationMinutes;
      const _minutesToDeparture = (leg.legTiming && Number.isFinite(leg.legTiming.minutesToDeparture))
        ? leg.legTiming.minutesToDeparture
        : leg.minutes;

      // Find first live departure AFTER user arrives at stop
      if (leg.nextDepartureTimesMs && leg.nextDepartureTimesMs.length > 0) {
        const validDeparture = leg.nextDepartureTimesMs.find(depMs => depMs >= arrivalAtStopMs);
        if (validDeparture) {
          // Minutes from NOW until that departure
          const minsUntilDepart = Math.max(0, Math.round((validDeparture - nowMs) / 60000));
          cumulativeMinutes += (_contributionMinutes || _minutesToDeparture || _rideMinutes || 0);
          return minsUntilDepart;
        }
      }

      // Trust server-computed minutesToDeparture for transit legs
      if (_minutesToDeparture !== undefined && _minutesToDeparture !== null && !isNaN(_minutesToDeparture)) {
        const legDuration = _contributionMinutes || _rideMinutes || 0;
        cumulativeMinutes += legDuration;
        return Math.max(0, _minutesToDeparture);
      }

      // Fallback: use cumulative time + leg duration (sanity cap at 180 min)
      cumulativeMinutes += (leg.journeyContribution || leg.minutes || leg.durationMinutes || 0);
      return Math.min(cumulativeMinutes, 180);
    }

    // If leg has explicit departTime, calculate minutes from now
    if (leg.departTime && typeof leg.departTime === 'string') {
      // Strip ~ prefix from timetable estimates before parsing
      const cleanDepartTime = leg.departTime.replace(/^~/, '');
      const [h, m] = cleanDepartTime.replace(/[ap]m/i, '').split(':').map(Number);
      const isPM = cleanDepartTime.toLowerCase().includes('pm') && h !== 12;
      const isAM = cleanDepartTime.toLowerCase().includes('am') && h === 12;
      const hour24 = isPM ? h + 12 : (isAM ? 0 : h);
      const now = new Date(nowMs);
      const departMs = new Date(now.getFullYear(), now.getMonth(), now.getDate(), hour24, m).getTime();
      const minsUntilDepart = Math.max(0, Math.round((departMs - nowMs) / 60000));
      cumulativeMinutes += (leg.journeyContribution || leg.minutes || leg.durationMinutes || 0);
      return minsUntilDepart;
    }

    // Walk legs return own duration; other legs return cumulative (capped)
    const legDuration = leg.journeyContribution || leg.minutes || leg.durationMinutes || 0;
    cumulativeMinutes += legDuration;
    if (leg.type === 'walk') {
      return legDuration;
    }
    // Sanity cap to prevent absurd values (e.g. 701+ minutes)
    return Math.min(cumulativeMinutes, 180);
  });

  // v5.15.11 CC-FIX-11D — cumulative clock-time timeline.
  // For each leg, derive depart and arrive ms using the priority ladder from the
  // approved plan. Renderer-only consumption — no new API surface required.
  // Depart: leg.selectedCatchableDepartureMs → leg.departTimeMs → nowMs + cum*60000
  // Arrive: leg.arriveTimeMs → leg.endTimeMs → departClockMs + duration*60000
  const legClockTimes = (() => {
    // v5.17.2 AA (RC8): tomorrow-mode coherence at the renderer-stamp source.
    // The v5.17.1 deploy-verify documented "Dep 3:11pm → Arr 8:54am" — leg 2's
    // dep was today-anchored (now+cum*60000 fallback) while arr was correctly
    // tomorrow-anchored (from leg.arriveTimeMs). The renderer fell back to
    // today's clock for the dep when leg.departTimeMs was missing. In
    // tomorrow-mode, the today-anchored fallback is FORBIDDEN — the leg has no
    // legitimate today departure to render, so the stamp must be null
    // (callers / band-gate suppress when null). See DEVELOPMENT-RULES §42.
    const _isTomorrowCommute = data?.isTomorrowCommute === true;
    const out = [];
    let cum = 0;
    for (let i = 0; i < legs.length; i++) {
      const leg = legs[i];
      if (leg.skippedForTiming) {
        out.push({ departClockMs: null, arriveClockMs: null });
        continue;
      }
      const dur = leg.journeyContribution || leg.minutes || leg.durationMinutes || 0;
      const isTransit = ['train', 'tram', 'bus', 'vline', 'ferry'].includes(leg.type);
      // v5.17.3 AD2: in tomorrow-mode, refuse a today-anchored finite ms even
      // if the field exists. The v5.17.2 deploy-verify documented the renderer
      // pulling `selectedCatchableDepartureMs` (today-anchored 5:55pm) over
      // `departTimeMs` (tomorrow-anchored 8:46am after the post-build shift),
      // producing "Dep 5:55pm → Arr 8:54am" two-clock mix. The fix at the
      // engine level (AD1) shifts both anchors into tomorrow; this guard is
      // the renderer-side defence-in-depth against any path that emits a
      // today-anchored ms in tomorrow-mode. Day extraction MUST be tz-aware
      // (en-CA YYYY-MM-DD) — UTC-day-floor is broken for AEST timing because
      // 5:55pm AEST today and 8:46am AEST tomorrow are both ≈ same UTC day.
      // See DEVELOPMENT-RULES §42.2.
      const _legClockTz = (data?.state === 'NSW' || data?.state === 'ACT') ? 'Australia/Sydney'
        : data?.state === 'QLD' ? 'Australia/Brisbane'
        : data?.state === 'SA' ? 'Australia/Adelaide'
        : data?.state === 'WA' ? 'Australia/Perth'
        : data?.state === 'TAS' ? 'Australia/Hobart'
        : data?.state === 'NT' ? 'Australia/Darwin'
        : 'Australia/Melbourne';
      const _localDayStr = (ms) => {
        if (!Number.isFinite(ms)) return null;
        try { return new Date(ms).toLocaleDateString('en-CA', { timeZone: _legClockTz }); }
        catch (_) { return null; }
      };
      const _nowDayStr = _localDayStr(nowMs);
      const _isTodayMs = (ms) => _localDayStr(ms) === _nowDayStr && _nowDayStr !== null;
      const _msRejectedByTomorrowGuard = (ms) => _isTomorrowCommute && _isTodayMs(ms);
      let departClockMs;
      if (isTransit && Number.isFinite(leg.selectedCatchableDepartureMs)
          && !_msRejectedByTomorrowGuard(leg.selectedCatchableDepartureMs)) {
        departClockMs = leg.selectedCatchableDepartureMs;
      } else if (Number.isFinite(leg.departTimeMs)
          && !_msRejectedByTomorrowGuard(leg.departTimeMs)) {
        departClockMs = leg.departTimeMs;
      } else if (_isTomorrowCommute) {
        // Tomorrow-mode + no valid tomorrow-anchored ms → null (NOT today-
        // anchored fallback). The downstream band gate suppresses rendering.
        departClockMs = null;
      } else {
        departClockMs = nowMs + cum * 60000;
      }
      let arriveClockMs;
      if (Number.isFinite(leg.arriveTimeMs)) {
        arriveClockMs = leg.arriveTimeMs;
      } else if (Number.isFinite(leg.endTimeMs)) {
        arriveClockMs = leg.endTimeMs;
      } else if (Number.isFinite(departClockMs)) {
        arriveClockMs = departClockMs + dur * 60000;
      } else {
        arriveClockMs = null;
      }
      // Tomorrow-mode coherence guard: if dep + arr decode to different LOCAL
      // days (tz-aware), null both. The downstream band gate then suppresses
      // rendering rather than printing an internally-inconsistent stamp.
      // v5.17.3 AD2: tz-aware day extraction (was UTC-day-floor in v5.17.2,
      // which silently passed through AEST today→tomorrow stamps because
      // both decoded to the same UTC day).
      if (_isTomorrowCommute && Number.isFinite(departClockMs) && Number.isFinite(arriveClockMs)) {
        const _depDayStr = _localDayStr(departClockMs);
        const _arrDayStr = _localDayStr(arriveClockMs);
        if (_depDayStr && _arrDayStr && _depDayStr !== _arrDayStr) {
          // Cross-day stamp — at least one anchor is today-mistaken; null both.
          departClockMs = null;
          arriveClockMs = null;
        }
      }
      out.push({ departClockMs, arriveClockMs });
      cum += dur;
    }
    return out;
  })();

  // V16.0: Transit leg types that have time boxes (coffee removed — no longer has time box)
  const isTransitLeg = (type) => ['train', 'tram', 'bus', 'vline', 'ferry'].includes(type);
  
  // Count delayed legs for status bar (DELAY vs DELAYS)
  const delayedLegs = legs.filter(l => l.status === 'delayed' || l.delayMinutes > 0);
  const hasMultipleDelays = delayedLegs.length > 1;
  
  // v5.17.4 AM (RC: AJ refusal payload not surfaced on PNG): when the engine
  // has marked the journey infeasible (legInvariants.timelineValid: false +
  // production timelineBlocking: true), it populates `feasible: false` +
  // `summary.feasibility: 'infeasible'` + `summary.feasibilityMessage` per
  // DEVELOPMENT-RULES §28.17. The renderer MUST consume this payload —
  // shipping the broken legs as if feasible is the v5.17.3 BLOCKING
  // regression Agent D blind investigator surfaced. When refused, replace
  // the legs band with a single full-width banner; preserve the status-bar
  // and footer so disruption + weather context still render. See
  // DEVELOPMENT-RULES §42.3.
  const _ajRefused = data && (data.feasible === false
    || (data.summary && data.summary.feasibility === 'infeasible'));
  // v5.17.11 FB (RC: founder live-screenshot review v5.17.10 deploy showed
  // "JOURNEY UNAVAILABLE / Journey requires re-planning" CONSISTENTLY despite
  // the JSON containing perfectly viable leg data — lineName, departTimeMs,
  // walks with time anchors, leaveBy=2:10am, ARRIVE 2:43am footer. Founder
  // diagnosis: "json should be always making it to the screen — youve missed
  // the crucial disconnect"):
  //
  // The pre-v5.17.11 binary gate suppressed ALL legs entirely when
  // data.feasible === false, even when journey_legs had populated entries
  // with finite live ms anchors. The user saw an empty banner instead of
  // their actual journey.
  //
  // v5.17.11 FB splits the gate: when journey_legs has populated entries
  // with finite ms anchors, RENDER THE LEGS (with an inline sparse-data
  // advisory badge if applicable). Only fall through to the full-band
  // refusal banner when truly NO live data exists. This matches the
  // founder principle "live data only" + "json should always make it to
  // the screen". See DEVELOPMENT-RULES s44.3.
  const _hasPopulatedLegs = Array.isArray(data?.journey_legs)
    && data.journey_legs.length > 0
    && data.journey_legs.some(l => Number.isFinite(l?.departTimeMs) || Number.isFinite(l?.arriveTimeMs));
  if (_ajRefused && !_hasPopulatedLegs) {
    // No live data at all — full-band refusal banner (existing path).
    const _msg = data.summary?.feasibilityMessage
      || 'Journey requires re-planning';
    const _reason = data.summary?.feasibilityReason || null;
    renderInfeasibilityBanner(ctx, 0, 130, displayWidth, displayHeight - 130 - 50, _msg, _reason);
  } else {
    // Render legs (with optional inline sparse-data advisory when AJ refused
    // but live data exists on legs).
    if (_ajRefused && _hasPopulatedLegs) {
      // v5.17.40 A2 — strengthen advisory when feasibility=infeasible AND
      // _hasPopulatedLegs. RC: v5.17.39 cycle 8 had 38/60 samples with
      // summary.feasibility='infeasible' (Frankston disruption causing
      // timeline inversion at engine line :15603), but rendered journey
      // looked normal — only the generic "Live data sparse" badge. Founder
      // paramount rule "live data accurate AND meaningful": the user must
      // SEE the disruption-driven infeasibility. A2 widens the badge text
      // priority to feasibilityMessage first (the engine-stamped disruption
      // explanation), enlarges the font from 12px → 14px Inter Bold, and
      // prefixes "DISRUPTED:" so the user can't miss it. Falls back to the
      // pre-A2 sparse-data advisory when no feasibilityMessage is set
      // (covers the non-disruption sparse-data case).
      // Generic by construction: reads opaque summary.feasibilityMessage
      // string; no per-mode/route/line logic. Status-bar surface emitted
      // via the same ctx.fillRect/fillText pipeline.
      // See DEVELOPMENT-RULES s44.X-A2.
      const _feasMsg = data?.summary?.feasibilityMessage || null;
      const _badgeMsg = _feasMsg
        ? `DISRUPTED: ${_feasMsg}`
        : (data?.summary?.liveDataSparseAdvisory
            || data?.liveDataSparseAdvisory
            || 'Live data sparse · refresh closer to commute time');
      // Paint advisoryBanner near the top of the legs band, doesn't
      // suppress the legs. Renders inside the same band the legs occupy —
      // user sees their journey + a contextual statusBar advisory banner.
      ctx.save();
      const _badgeX = 16;
      const _badgeY = 138;
      const _badgeH = _feasMsg ? 28 : 22;
      const _badgePad = 10;
      ctx.font = _feasMsg ? `bold 14px Inter, sans-serif` : `12px Inter, sans-serif`;
      const _badgeW = Math.min(displayWidth - 32, ctx.measureText(_badgeMsg).width + _badgePad * 2);
      ctx.fillStyle = '#000';
      ctx.fillRect(_badgeX, _badgeY, _badgeW, _badgeH);
      ctx.fillStyle = '#FFF';
      ctx.textBaseline = 'middle';
      ctx.fillText(_badgeMsg, _badgeX + _badgePad, _badgeY + _badgeH / 2);
      ctx.restore();
    }
  legs.forEach((leg, idx) => {
    const legNum = idx + 1;
    const zone = getDynamicLegZone(legNum, legs.length, legs, displayWidth, displayHeight);  // V13: Pass legs for variable heights
    const status = leg.status || leg.state || 'normal';
    const isDelayed = status === 'delayed' || leg.delayMinutes > 0;
    const isSuspended = status === 'suspended' || status === 'cancelled';
    const isDiverted = status === 'diverted';
    const isSkippedCoffee = leg.type === 'coffee' && (leg.canGet === false || status === 'skipped' || status === 'skip');
    const isCoffeeCanGet = leg.type === 'coffee' && !isSkippedCoffee;
    const isExtraTimeCoffee = leg.type === 'coffee' && (leg.extraTime || status === 'extended');
    // V13.5: Skipped legs (cafe detour when running late)
    const isSkippedLeg = leg.skippedForTiming || (status === 'skipped' || status === 'skip');
    // V13.5: Move isWalkLeg declaration before border logic that uses it
    const isWalkLeg = leg.type === 'walk';

    // V16.0: Per-leg element scaling — cap sizes to zone height to prevent overlap
    const zh = zone.h;
    const isCompactLeg = isWalkLeg || leg.type === 'coffee';
    // Compact legs (walk/coffee): elements must fit in ~27-40px
    // Transit legs: elements must fit in ~53-80px
    const effNumberSize = Math.min(numberSize, Math.round(zh * 0.65));
    const effTitleSize = isCompactLeg
      ? Math.min(titleSize, Math.max(11, Math.round(zh * 0.5)))
      : Math.min(titleSize, Math.max(11, Math.round(zh * 0.38)));
    const effSubtitleSize = Math.min(subtitleSize, Math.max(11, Math.round(zh * 0.3)));
    const effTransitIconSize = Math.min(transitIconSize, Math.round(zh * 0.8));
    const effWalkIconSize = Math.min(walkIconSize, Math.round(zh * 0.7));
    const effDepartLabelSize = Math.min(departLabelSize, Math.max(7, Math.round(zh * 0.18)));
    const effDepartTimeSize = Math.min(departTimeSize, Math.max(11, Math.round(zh * 0.32)));  // v5.14.2 BP — 1-bit legibility floor
    const effDurationSize = Math.min(durationSize, Math.max(14, Math.round(zh * 0.55)));
    const effDurationLabelSize = Math.min(durationLabelSize, Math.max(11, Math.round(zh * 0.2)));  // v5.14.2 BP — 1-bit legibility floor

    // v5.17.16 L2 (second injection site, mirrors :2317 fix). RC: founder
    // live-screenshot \u2014 leg-1 walk renders legacy "(9 min)" because this site
    // mutated leg.subtitle by appending ` \u2022 ${data.mindset_steps}`, which
    // breaks the H3 promotion regex at line ~4226-4234. Forensic finding:
    // mindset_steps is NEVER visually rendered. L2 stores on
    // `leg.mindsetStepsExtra` (non-mutating sibling field) so H3 sees clean
    // subtitle. See DEVELOPMENT-RULES s44.6.
    if (isWalkLeg && data.mindset_steps && !leg._stepsInjected) {
      const isFirstWalkLeg = !legs.slice(0, idx).some(l => l.type === 'walk' && l._stepsInjected);
      if (isFirstWalkLeg) {
        leg.mindsetStepsExtra = data.mindset_steps;
        leg._stepsInjected = true;
      }
    }

    // -----------------------------------------------------------------------
    // BACKGROUND (varies by state per reference images 6, 8)
    // - Suspended: Diagonal stripes pattern (//////)
    // - Diverted: Vertical stripes pattern (|||||)
    // - Normal: Solid white
    // -----------------------------------------------------------------------
    ctx.fillStyle = '#FFF';
    ctx.fillRect(zone.x, zone.y, zone.w, zone.h);
    
    // Draw stripe patterns for suspended/diverted
    // v1.42: Stripes cover entire leg EXCEPT time box, text is "carved out" (knocked out)
    // Per Angus 2026-02-01: Pattern covers leg, text has white background knockout
    // v1.81: stripeTimeBoxW must match actual timeBoxW (88*scale) to prevent stripe bleed
    const stripeTimeBoxW = Math.max(72, Math.round(88 * scale));
    const stripeAreaW = zone.w - stripeTimeBoxW;  // Everything except time box
    
    if (isSuspended) {
      // Diagonal stripes on content area (not time box)
      ctx.save();
      ctx.beginPath();
      ctx.rect(zone.x, zone.y, stripeAreaW, zone.h);
      ctx.clip();
      ctx.strokeStyle = '#000';
      ctx.lineWidth = 2;
      for (let i = -zone.h; i < stripeAreaW + zone.h; i += 8) {
        ctx.beginPath();
        ctx.moveTo(zone.x + i, zone.y);
        ctx.lineTo(zone.x + i + zone.h, zone.y + zone.h);
        ctx.stroke();
      }
      ctx.restore();
    } else if (isDiverted) {
      // Vertical stripes on content area (not time box)
      ctx.save();
      ctx.beginPath();
      ctx.rect(zone.x, zone.y, stripeAreaW, zone.h);
      ctx.clip();
      ctx.strokeStyle = '#000';
      ctx.lineWidth = 2;
      for (let i = 0; i < stripeAreaW; i += 6) {
        ctx.beginPath();
        ctx.moveTo(zone.x + i, zone.y);
        ctx.lineTo(zone.x + i, zone.y + zone.h);
        ctx.stroke();
      }
      ctx.restore();
    }
    
    // v1.81: Unified knockout system - white zones protecting text from stripe patterns
    // Per Angus 2026-02-01: All knockouts scale equally
    // v1.81 FIX: Knockout must use actual rendered subtitle (leg.subtitle), not fallback text
    // v1.81 FIX: timeBoxW must match actual time box (88*scale not 72*scale)
    // v1.81 FIX: Increased padding from 2px to 4px for reliable stripe clearance
    if (isSuspended || isDiverted) {
      const pad = Math.max(6, Math.round(6 * scale));  // Increased from 4px for reliable stripe clearance

      // Use the SAME eff* sizes as actual element rendering (defined above for this leg)
      // Previously used hardcoded smaller values that didn't match the rendered text sizes
      const koNumSize = effNumberSize;
      const koIconSize = isWalkLeg ? effWalkIconSize : effTransitIconSize;
      const koTitleSize = effTitleSize;
      const koSubtitleSize = effSubtitleSize;
      const koDepartLabelSize = effDepartLabelSize;
      const koDepartTimeSize = effDepartTimeSize;
      const timeBoxW = Math.max(72, Math.round(88 * scale));
      const departColW = isTransitLeg(leg.type) && leg.departTime ? 55 : 0;

      ctx.fillStyle = '#FFF';

      // Leg number and mode icon render over stripes without knockouts —
      // only text (title/subtitle) and DEPART times get white exclusion zones.
      const numX = zone.x + 6;
      const iconX = numX + koNumSize + 6;

      // Title/subtitle knockout — measured at actual rendered font sizes
      const textX = iconX + koIconSize + 8;
      const textBlockH = koTitleSize + koSubtitleSize + 4;
      const textBlockY = zone.y + (zone.h - textBlockH) / 2;

      // v5.17.32 W36 — always invoke getLegTitle to re-apply the W32 alighting
      // helper at paint time. Defends against stale leg.title cached from an
      // API response computed BEFORE assignTransferPointAlighting populated
      // alightingStop. Belt-and-braces with the API-side W36 post-build
      // re-compute. See DEVELOPMENT-RULES s44.X-W36.
      const legTitle = getLegTitle(leg);
      ctx.font = `bold ${koTitleSize}px Inter, sans-serif`;
      const titleW = ctx.measureText(legTitle).width;

      let subtitleText;
      if (leg.subtitle) {
        subtitleText = leg.subtitle;
      } else if (isSuspended) {
        subtitleText = `SUSPENDED \u2014 ${leg.reason || leg.cancelReason || 'Service disruption'}`;
      } else {
        subtitleText = leg.divertedStop || 'Diverted route';
      }
      ctx.font = `${koSubtitleSize}px Inter, sans-serif`;
      const subtitleW = ctx.measureText(subtitleText).width;

      const textW = Math.min(Math.max(titleW, subtitleW), stripeAreaW - textX + zone.x);
      ctx.fillRect(textX - pad, textBlockY - pad, textW + pad * 2, textBlockH + pad * 2);

      // 4. DEPART knockout — at actual rendered sizes
      if (departColW > 0) {
        const deptColCenter = zone.x + zone.w - timeBoxW - departColW - 8;
        const deptBlockY = zone.y + (zone.h - koDepartLabelSize - koDepartTimeSize - 1) / 2;

        ctx.font = `bold ${koDepartLabelSize}px Inter, sans-serif`;
        const labelW = ctx.measureText('DEPART').width;
        ctx.font = `bold ${koDepartTimeSize}px Inter, sans-serif`;
        const timeW = ctx.measureText(leg.departTime || '').width;
        const deptW = Math.max(labelW, timeW);
        const deptH = koDepartLabelSize + koDepartTimeSize + 1;

        ctx.fillRect(deptColCenter - deptW / 2 - pad, deptBlockY - pad, deptW + pad * 2, deptH + pad * 2);
      }
    }
    
    // -----------------------------------------------------------------------
    // BORDER - V16.0: Normalised 1px borders for all standard leg types
    // - Walk: 1px dotted
    // - Normal transit: 1px solid
    // - Coffee can-get: 1px solid
    // - Coffee skip: 1px dashed
    // - Delayed: 2px dashed
    // - Suspended/Diverted: 2px solid
    // -----------------------------------------------------------------------
    ctx.strokeStyle = '#000';

    if (isCoffeeCanGet) {
      ctx.lineWidth = 1;
      ctx.setLineDash([]);
    } else if (isSkippedCoffee || isSkippedLeg) {
      // V13.5: All skipped legs (coffee or walk detour) get dashed borders
      ctx.lineWidth = 1;
      ctx.setLineDash([4, 4]);
    } else if (isDelayed) {
      ctx.lineWidth = 2;
      ctx.setLineDash([6, 4]);
    } else if (isSuspended || isDiverted) {
      ctx.lineWidth = 2;
      ctx.setLineDash([]);
    } else if (isWalkLeg) {
      // V16.0: No border for walk legs — distinguished by compact height, walk icon, and "MIN WALK" label
      ctx.lineWidth = 0;
      ctx.setLineDash([]);
    } else {
      ctx.lineWidth = 1;  // v1.32: Thinner normal borders
      ctx.setLineDash([]);
    }

    // V16.0: Skip stroke for walk legs (borderless)
    if (!isWalkLeg) {
      ctx.strokeRect(zone.x + 1, zone.y + 1, zone.w - 2, zone.h - 2);
    }
    ctx.setLineDash([]);

    // -----------------------------------------------------------------------
    // LEG NUMBER CIRCLE (V10 Spec Section 5.2)
    // - Normal: Filled black circle with white number
    // - Skipped: Dashed circle outline with black number
    // - Suspended: Dashed circle with X (per ref image 6)
    // v1.27: scaled leg numbers
    // -----------------------------------------------------------------------
    // V16.0: Coffee-can-get legs have no number bubble (icon serves as identifier)
    if (isCoffeeCanGet) {
      // No number bubble for coffee — coffee icon drawn below serves as identifier
    } else if (isSuspended) {
      drawLegNumber(ctx, 'X', zone.x + 6, zone.y + (zone.h - effNumberSize) / 2, 'cancelled', effNumberSize);
    } else if (isSkippedLeg) {
      // V13.5: Skipped legs get dashed circle outline (same as skipped coffee)
      drawLegNumber(ctx, legNum, zone.x + 6, zone.y + (zone.h - effNumberSize) / 2, 'skipped', effNumberSize);
    } else {
      drawLegNumber(ctx, legNum, zone.x + 6, zone.y + (zone.h - effNumberSize) / 2, status, effNumberSize);
    }

    // -----------------------------------------------------------------------
    // MODE ICON (V10 Spec Section 5.3) - v1.27: scaled
    // V13.3: Transit icons double height to match two text lines
    // - Normal: Filled solid icons
    // - Delayed/Skipped/Suspended/Diverted: Outline icons
    // -----------------------------------------------------------------------
    // V13.5: Use outline icons for all skipped/delayed/diverted/suspended legs
    const useOutlineIcon = isDelayed || isSkippedCoffee || isSkippedLeg || isSuspended || isDiverted;
    const currentIconSize = isWalkLeg ? effWalkIconSize : effTransitIconSize;
    // V16.0: Coffee-can-get has no number bubble, so icon starts closer to left edge
    const iconX = isCoffeeCanGet ? zone.x + 8 : zone.x + 8 + effNumberSize + 6;
    // v5.15.2 BB2: upstream mapping (Part BB1) makes leg.type canonical, so
    // the rendered icon type IS leg.type. The stamp is retained as a
    // diagnostic trace for deploy-verify.
    leg._renderedAsType = leg.type;
    drawModeIcon(ctx, leg.type, iconX, zone.y + (zone.h - currentIconSize) / 2, currentIconSize, useOutlineIcon, leg);

    // -----------------------------------------------------------------------
    // TITLE (V10 Spec Section 5.4) - v1.30: title/subtitle closer together
    // -----------------------------------------------------------------------
    ctx.fillStyle = '#000';
    ctx.textBaseline = 'top';
    const textX = iconX + currentIconSize + 8;

    // V16.0: Walk and coffee legs are compact (single line). Transit is multi-line.
    if (isWalkLeg || leg.type === 'coffee') {
      if (leg.type === 'coffee') {
        // V16.0: Coffee leg — compact single-line, NO time box, NO number bubble
        // Black bar fills entire zone width for can-get; white for skipped
        if (isCoffeeCanGet) {
          ctx.fillStyle = '#000';
          ctx.fillRect(zone.x, zone.y, zone.w, zone.h);
        }
        const coffeeFontSize = effTitleSize;
        ctx.font = `bold ${coffeeFontSize}px Inter, sans-serif`;
        // V16.0: Vertically centre text using textBaseline 'middle' for accurate alignment
        ctx.textBaseline = 'middle';
        const coffTitleY = zone.y + zone.h / 2;
        const coffeeTextMaxW = zone.w - textX + zone.x - 10;
        if (isCoffeeCanGet) {
          ctx.fillStyle = '#FFF';
          // V16.0: Draw small coffee icon instead of [OK] prefix
          const coffeeIconSz = Math.min(Math.round(zh * 0.6), 20);
          const coffeeIconY = coffTitleY - coffeeIconSz / 2;
          drawCoffeeIcon(ctx, textX, coffeeIconY, coffeeIconSz, '#FFF');
          ctx.fillStyle = '#FFF';
          const labelX = textX + coffeeIconSz + 6;
          let coffeeLabel = leg.subtitle || (isExtraTimeCoffee ? 'EXTRA TIME' : 'TIME FOR COFFEE');
          const labelMaxW = coffeeTextMaxW - coffeeIconSz - 6;
          if (ctx.measureText(coffeeLabel).width > labelMaxW) {
            while (ctx.measureText(coffeeLabel + '\u2026').width > labelMaxW && coffeeLabel.length > 5) {
              coffeeLabel = coffeeLabel.slice(0, -1);
            }
            coffeeLabel = coffeeLabel.trimEnd() + '\u2026';
          }
          ctx.fillText(coffeeLabel, labelX, coffTitleY);
        } else {
          ctx.fillStyle = '#000';
          let skipLabel = leg.subtitle || '[X] SKIP';
          if (ctx.measureText(skipLabel).width > coffeeTextMaxW) {
            while (ctx.measureText(skipLabel + '\u2026').width > coffeeTextMaxW && skipLabel.length > 5) {
              skipLabel = skipLabel.slice(0, -1);
            }
            skipLabel = skipLabel.trimEnd() + '\u2026';
          }
          ctx.fillText(skipLabel, textX, coffTitleY);
        }
        ctx.textBaseline = 'top';  // Reset
      } else {
        // Walk leg - single line with duration in text (no duration box)
        ctx.font = `bold ${effTitleSize}px Inter, sans-serif`;
        const titleY = zone.y + (zone.h - effTitleSize) / 2;
        if (idx === 0) leg.isFirst = true;
        const walkDuration = leg.minutes || leg.durationMinutes || 0;
        // v5.17.32 W36 — always invoke getLegTitle (no leg.title short-circuit).
        let legTitle = getLegTitle(leg);

        if (isSkippedLeg) {
          legTitle = `[X] ${legTitle} -- SKIPPED`;
        } else if (walkDuration > 0 && !legTitle.includes('→')) {
          // v5.17.14 H3 (supersede v5.17.13 G2 gate condition).
          //
          // RC: founder live-screenshot at 3:41pm AEST against v5.17.13
          // production showed leg-3 walk correctly time-anchored ("Walk to
          // 80 Collins St · 8:53am → 8:59am (6 min)") but leg-1 walk
          // legacy ("Walk to South Yarra Station (9 min)") — G2 promotion
          // didn't fire on leg-1.
          //
          // The pre-v5.17.14 G2 gate `!legTitle.includes('min')` was too
          // broad: the engine's `formatLegTitle` for the FIRST walk leg
          // can produce a title that incidentally contains the substring
          // "min" elsewhere (e.g. corridor names like "Tivoli Rd · 5 min
          // radius" or any future title that mentions "min" non-duration).
          // The substring check then false-positives and skips G2.
          //
          // The arrow character `→` is unique to the time-anchored subtitle
          // format ("H:MMam → H:MMam") and never appears in plain
          // destination names. Gating on `!legTitle.includes('→')` is the
          // correct sentinel for "already promoted, don't double-append" and
          // makes G2 fire UNIFORMLY on all walk legs whose subtitle matches
          // the time-anchored regex. See DEVELOPMENT-RULES s44.4-supersede2.
          const _walkSubtitle = (typeof leg.subtitle === 'string' ? leg.subtitle : '') || '';
          const _walkSubtitleHasAnchors = /^\s*\d{1,2}:\d{2}[ap]m\s*→\s*\d{1,2}:\d{2}[ap]m\s*\(\d+\s*min\)\s*$/i.test(_walkSubtitle.trim());
          if (_walkSubtitleHasAnchors) {
            // Promote subtitle into title: "Walk to <dest> · 8:26am → 8:30am (4 min)"
            legTitle = `${legTitle} · ${_walkSubtitle.trim()}`;
          } else {
            // Legacy fallback: "(X min)"
            legTitle = `${legTitle} (${walkDuration} min)`;
          }
        }

        // Truncate walk title to available width
        const walkTitleMaxWidth = zone.w - textX - 20;
        if (ctx.measureText(legTitle).width > walkTitleMaxWidth) {
          const ellipsis = '\u2026';
          const ellipsisW = ctx.measureText(ellipsis).width;
          while (ctx.measureText(legTitle).width + ellipsisW > walkTitleMaxWidth && legTitle.length > 5) {
            legTitle = legTitle.slice(0, -1);
          }
          legTitle = legTitle.trimEnd() + ellipsis;
        }
        ctx.fillText(legTitle, textX, titleY);
      }
    } else {
      // V13: Transit - multi-line layout
      ctx.font = `bold ${effTitleSize}px Inter, sans-serif`;

      // v1.30: Title and subtitle CLOSE together, vertically centered as a unit
      const textBlockHeight = effTitleSize + effSubtitleSize + 4;
      const textBlockY = zone.y + (zone.h - textBlockHeight) / 2;
      const titleY = textBlockY;
      const subtitleY = textBlockY + effTitleSize + 4;
      const verticalPadding = Math.max(4, Math.round(zone.h * 0.08));

      if (idx === 0) leg.isFirst = true;
      // v5.17.32 W36 — always invoke getLegTitle (no leg.title short-circuit).
      let legTitle = getLegTitle(leg);

      // B3: Truncate title to available width (Section 7.2-7.3 compliance)
      // Compute inline to avoid referencing timeBoxW/departColW before declaration
      const titleTimeBoxW = isWalkLeg ? 0 : Math.max(72, Math.round(88 * scale));
      const titleDepartColW = (['train', 'tram', 'bus', 'vline', 'ferry'].includes(leg.type) && leg.departTime) ? Math.max(40, Math.round(50 * scale)) : 0;
      const titleMaxWidth = zone.w - textX - titleTimeBoxW - titleDepartColW - Math.round(30 * scale);
      if (ctx.measureText(legTitle).width > titleMaxWidth) {
        const ellipsis = '\u2026';
        const ellipsisW = ctx.measureText(ellipsis).width;
        while (ctx.measureText(legTitle).width + ellipsisW > titleMaxWidth && legTitle.length > 5) {
          legTitle = legTitle.slice(0, -1);
        }
        legTitle = legTitle.trimEnd() + ellipsis;
      }
      ctx.fillText(legTitle, textX, titleY);

      // -----------------------------------------------------------------------
      // SUBTITLE (V10 Spec Section 5.5) - v1.27: scaled
      // V13: Only for transit legs (walk/coffee legs are single-line)
      // -----------------------------------------------------------------------
      ctx.font = `${effSubtitleSize}px Inter, sans-serif`;
      let legSubtitle = leg.subtitle;

      // V15.0: screen.js provides subtitle with "Next: X, Y min LIVE" (catchable only)

    if (!legSubtitle) {
      if (isExtraTimeCoffee) {
        legSubtitle = '\u2713 EXTRA TIME -- Disruption';
      } else if (isCoffeeCanGet) {
        const dayOfWeek = new Date().getDay();
        legSubtitle = dayOfWeek === 5 ? '\u2713 FRIDAY TREAT' : '\u2713 TIME FOR COFFEE';
      } else if (isSkippedCoffee) {
        legSubtitle = '\u2717 SKIP -- Running late';
      } else if (isSuspended) {
        legSubtitle = `SUSPENDED — ${leg.reason || 'Service disruption'}`;
      } else if (isDiverted) {
        // v1.40: Live countdown from absolute times
        let nextTimes = leg.nextDepartures || [];
        if (leg.nextDepartureTimesMs && leg.nextDepartureTimesMs.length > 0) {
          const nowMs = Date.now();
          nextTimes = leg.nextDepartureTimesMs
            .map(depMs => Math.max(0, Math.round((depMs - nowMs) / 60000)))
            .filter(mins => mins >= 0 && mins <= 90);
        }
        const divertedStop = leg.divertedStop || '';
        legSubtitle = nextTimes.length > 0 
          ? `Next: ${nextTimes.join(', ')} min • ${divertedStop}`
          : divertedStop || 'Diverted route';
      } else if (isDelayed && leg.delayMinutes && leg.type !== 'walk') {
        // v1.40: Live countdown from absolute times
        let nextTimes = leg.nextDepartures || [leg.nextDeparture, leg.nextDeparture2].filter(Boolean);
        if (leg.nextDepartureTimesMs && leg.nextDepartureTimesMs.length > 0) {
          const nowMs = Date.now();
          nextTimes = leg.nextDepartureTimesMs
            .map(depMs => Math.max(0, Math.round((depMs - nowMs) / 60000)))
            .filter(mins => mins >= 0 && mins <= 90);
        }
        const nextStr = nextTimes.length > 0 ? ` • Next: ${nextTimes.join(', ')} min` : '';
        legSubtitle = `+${leg.delayMinutes} MIN${nextStr}`;
      } else if (['train', 'tram', 'bus', 'vline', 'ferry'].includes(leg.type)) {
        // V13.6: Transit legs - calculate time-adjusted "Next" departures
        // Account for time user needs to reach the stop before showing departure times
        const lineName = leg.lineName || leg.routeName || '';
        let parts = [];
        if (lineName) parts.push(lineName);

        // V1.40: Add routing indicator
        if (leg.viaMetroTunnel || leg.via?.toLowerCase().includes('metro tunnel')) {
          parts.push('via Metro Tunnel');
        } else if (leg.viaCityLoop || leg.via?.toLowerCase().includes('city loop')) {
          parts.push('via City Loop');
        } else if (leg.via) {
          parts.push(`via ${leg.via}`);
        }

        // V13.6: Calculate ADJUSTED "Next" times - departures user can actually catch
        // Filter to departures AFTER user arrives at the stop, then show mins from now
        // V15.0: Use explicit isLive flag — only true when GTFS-RT data matched
        // v5.14.6 Part E3: prefer leg.liveStateTag with fallback to legacy leg.isLive
        let legTag;
        if (leg.liveStateTag === 'LIVE') legTag = 'LIVE';
        else if (leg.liveStateTag === 'SCHEDULED') legTag = 'SCHED';
        else if (leg.liveStateTag === null || leg.liveStateTag === undefined) {
          legTag = leg.isLive === true ? 'LIVE' : null;
        } else legTag = null;
        // v5.17.49 J5 — mirror MISSED override at second LIVE-pill site for
        // per-leg/summary coherence (uncatchable leg pre-arrival).
        if (leg.feasible === false && leg._feasibilityReason === 'fallback-minutes-pre-arrival' && legTag === 'LIVE') {
          legTag = 'MISSED';
        }
        const hasLiveData = legTag === 'LIVE';
        const liveIndicator = legTag ? ` ${legTag}` : '';
        const tilde = hasLiveData ? '' : '~';
        // v5.17.18 N3 (RC: founder directive #4 — *"the leg subtitles for
        // transit modes must show next x,y,z (as mins to departure, starting
        // from the soonest live catchable departure from that leg)."*).
        // Pre-v5.17.18 had two output forms: today-mode rendered minutes
        // ("Next: 7, 12, 18 min LIVE"), tomorrow-mode rendered clock
        // strings ("Next: 8:46am, 9:01am SCHED"). Per founder fix #2,
        // commute-day affects only coffee/cafe; the subtitle is always
        // minutes-to-departure regardless of journey-day status.
        //
        // Post-v5.17.16 L1, `leg.arrivalAtStopMs` is the canonical
        // truth source for "when the user reaches this stop" and is
        // populated by `reanchorArrivalAtStopMs()` from prev.arriveTimeMs.
        // Use it directly instead of recomputing cumulative-mins
        // (which mis-sums journeyContribution for transit legs).
        // See DEVELOPMENT-RULES §s44.8.
        if (leg.nextDepartureTimesMs && leg.nextDepartureTimesMs.length > 0) {
          const arrivalAtStopMs = Number.isFinite(leg.arrivalAtStopMs)
            ? leg.arrivalAtStopMs
            : nowMs;
          // v5.15.2 CC1 catchability buffer; centralised in cc-constants.json.
          // v5.17.19 O5 (RC: founder directive — "3 next catchable departures
          // counting down by minutes to departure"): slice to 3 directly. The
          // pre-v5.17.19 `.slice(0, 4)` was a leftover artefact (the 4th entry
          // was never rendered downstream). See DEVELOPMENT-RULES §s44.8.
          let catchableDepartures = leg.nextDepartureTimesMs
            .filter(depMs => depMs >= arrivalAtStopMs - LEG_CATCHABILITY_BUFFER_MS)
            .slice(0, 3)
            .map(depMs => Math.max(0, Math.round((depMs - nowMs) / 60000)));

          // v5.17.39 T2 — empty-catchable fallback. RC: live JSON probe
          // (Tuesday 8pm) showed train leg with 10 entries in
          // nextDepartureTimesMs AND isLive=true AND liveStateTag="LIVE",
          // but admin DDP rendered subtitle without "Next: X min LIVE".
          // Cause: for long-ride or downstream transit legs (e.g. train
          // after a tram + walk to platform), arrivalAtStopMs lands far
          // in the future (say nowMs+40min). All forward departures from
          // the engine fall BEFORE arrivalAtStopMs - LEG_CATCHABILITY_BUFFER_MS,
          // so catchableDepartures = []. Parts then contains only the
          // lineName ("Frankston via City Loop") — no "Next:" emitted.
          //
          // Founder paramount rule: "always show live and current data".
          // Falling back to the next 3 forward departures from nowMs preserves
          // the live signal even when strict catchability filters drop them
          // (the user can still see "next trains in N min" — a glanceable
          // surface). Generic by construction: data-format only; mode-
          // agnostic; no hardcoded fallback minutes.
          // See DEVELOPMENT-RULES s44.X-T2.
          if (catchableDepartures.length === 0) {
            const forwardDepartures = leg.nextDepartureTimesMs
              .filter(depMs => Number.isFinite(depMs) && depMs >= nowMs - LEG_CATCHABILITY_BUFFER_MS)
              .slice(0, 3)
              .map(depMs => Math.max(0, Math.round((depMs - nowMs) / 60000)));
            if (forwardDepartures.length > 0) {
              catchableDepartures = forwardDepartures;
            }
          }

          if (catchableDepartures.length >= 3) {
            parts.push(`${tilde}Next: ${catchableDepartures[0]}, ${catchableDepartures[1]}, ${catchableDepartures[2]} min${liveIndicator}`);
          } else if (catchableDepartures.length === 2) {
            parts.push(`${tilde}Next: ${catchableDepartures[0]}, ${catchableDepartures[1]} min${liveIndicator}`);
          } else if (catchableDepartures.length === 1) {
            parts.push(`${tilde}Next: ${catchableDepartures[0]} min${liveIndicator}`);
          }
        } else if (leg.nextDepartures && leg.nextDepartures.length > 0) {
          // Fallback to raw nextDepartures if no absolute times (timetable
          // data). Always rendered as minutes-from-now per the live-always
          // contract — the array is already pre-filtered for catchability
          // upstream (per §23.6 / CC2).
          parts.push(`${tilde}Next: ${leg.nextDepartures.slice(0, 3).join(', ')} min${liveIndicator}`);
        }

        legSubtitle = parts.join(' • ') || getLegSubtitle(leg);
      } else {
        legSubtitle = getLegSubtitle(leg);
      }
    }

    // V15.1/V5.4.1: Recompute "Next:" from absolute departure times when available.
    // The renderer independently verifies catchability using nextDepartureTimesMs.
    // Only strip existing "Next:" when we have absolute timestamps to rebuild from —
    // otherwise preserve the API subtitle (timetable fallback has no timestamps).
    //
    // v5.17.41 B5 — renderer preserves tagged multi-route subtitle. RC:
    // when the engine emits a multi-route tagged subtitle like "Next: 58@4,
    // 5@7, 58@9 min LIVE" (via v5.17.41 B1+B2+B3 path), the renderer's
    // V15.1 clobber would strip it and rebuild plain-format from
    // nextDepartureTimesMs. The tagged format carries multi-route
    // information the plain format LOSES. B5 detects the tagged format
    // (presence of "@" character in the "Next:" portion) and preserves
    // the engine-stamped subtitle verbatim.
    // Generic by construction: opaque "@" tagged-format marker check;
    // mode-agnostic; no per-route logic.
    // See DEVELOPMENT-RULES s44.X-B5.
    // v5.17.44 E1 — preserve engine-authoritative subtitle. RC: v5.17.43
    // cycle 12 D4 ABORT — train Next: subtitle visually absent despite
    // JSON showing subtitle="Next: 26, 56, 86 min LIVE" + _subtitleSource=
    // 'live-with-headway-padding'. The pre-E1 V15.1 clobber + rebuild path
    // degraded the engine's authoritative 3-entry subtitle:
    //   (a) stripped it (legSubtitle = "" after replace + trim),
    //   (b) re-filtered with `>= arrivalAtStopMs + 60000` (1 min STRICTER
    //       than engine's `arrivalAtStopMs - 120000` buffer) + `mins <= 90`
    //       cap which leaves catchableDepartures sparse for long-ride legs,
    //   (c) downstream assembly produced empty result in some scenarios.
    // Per simulation, train should have rendered "Next: 25 min LIVE" — but
    // DDP showed nothing. Rather than chase the rebuild bug, trust the
    // engine.
    //
    // Post v5.17.41 B1 + v5.17.42 C2/C5 + v5.17.43 D1, the engine subtitle
    // is authoritative:
    //   - ms-anchored to _subtitleNowMs (same as renderer's nowMs)
    //   - Composed via shared _composeTransitSubtitleMinutes helper
    //   - 3-entry contract via headway-padding when live sparse
    //   - Stamped with _subtitleSource enum (C5)
    //   - Z1-persistence-aware (D1 LIVE-ALWAYS)
    //
    // E1 widens the v5.17.41 B5 preservation logic. B5 preserves tagged
    // subtitles (`@` character marker for multi-route). E1 ALSO preserves
    // when leg._subtitleSource is set (any non-null C5 enum), indicating
    // the engine emitted an authoritative subtitle. The rebuild path
    // remains intact for legacy data where _subtitleSource is absent.
    //
    // Generic by construction: opaque _subtitleSource string check; no per-
    // mode/per-route hardcoding. See DEVELOPMENT-RULES s44.X-E1.
    //
    // Zone-Trace: ccdash-renderer.js renderLegZone subtitle chain —
    //   line ~4467 read leg.subtitle → line ~4471 if (!legSubtitle) (skipped
    //   when engine sets subtitle) → THIS BLOCK (4703-4708 V15.1 clobber,
    //   E1 modifies gate to skip when _subtitleSource present) → line ~4713
    //   rebuild block (unchanged; still fires when legSubtitle empty for
    //   legacy data path) → line ~4782 fullSubtitle assembly (unchanged).
    //   No upstream branches shadow E1; downstream rebuild block remains
    //   the legacy compat path.
    const _b5IsTagged = legSubtitle
      && legSubtitle.includes('Next:')
      && legSubtitle.includes('@');
    const _e1IsEngineAuthoritative = typeof leg._subtitleSource === 'string'
      && leg._subtitleSource.length > 0;
    if (legSubtitle && legSubtitle.includes('Next:')
        && !_b5IsTagged && !_e1IsEngineAuthoritative
        && leg.nextDepartureTimesMs && leg.nextDepartureTimesMs.length > 0) {
      legSubtitle = legSubtitle.replace(/\s*Next:.*$/i, '').trim();
    }
    // V5.4.7: Also skip when subtitle already contains "Scheduled" departure times.
    // Previously only checked for "Next:" — when API set "Scheduled ~9, 17, 25 min",
    // this block appended a duplicate "• ~Next: 9, 17, 25 min" on top.
    if (['train', 'tram', 'bus', 'vline', 'ferry'].includes(leg.type) &&
        !isSuspended && (!legSubtitle || (!legSubtitle.includes('Next:') && !legSubtitle.startsWith('Scheduled')))) {
      // v5.14.6 Part E3: prefer leg.liveStateTag with fallback to legacy leg.isLive
      let legTag;
      if (leg.liveStateTag === 'LIVE') legTag = 'LIVE';
      else if (leg.liveStateTag === 'SCHEDULED') legTag = 'SCHED';
      else if (leg.liveStateTag === null || leg.liveStateTag === undefined) {
        legTag = leg.isLive === true ? 'LIVE' : null;
      } else legTag = null;
      // v5.17.49 J5 — mirror MISSED override at third LIVE-pill site for
      // per-leg/summary coherence (uncatchable leg pre-arrival).
      if (leg.feasible === false && leg._feasibilityReason === 'fallback-minutes-pre-arrival' && legTag === 'LIVE') {
        legTag = 'MISSED';
      }
      const hasLiveData = legTag === 'LIVE';
      const liveIndicator = legTag ? ` ${legTag}` : '';
      const tilde = hasLiveData ? '' : '~';
      let nextStr = '';

      // v5.17.18 N3 (RC: founder directive #4 — universal minutes-to-
      // departure subtitle. Pre-v5.17.18 had a tomorrow-mode clock-string
      // branch that produced "Next: 8:46am ~SCHED" instead of minutes;
      // per founder fix #2 the subtitle is always minutes regardless of
      // journey-day status. The original "540 min" countdown problem
      // that drove the clock-string branch is closed upstream by N1+N2
      // — `nextDepartureTimesMs` is no longer day-filtered or
      // tomorrow-anchored, so every entry is a live forward-window ms
      // from now and the catchability filter trims correctly.)
      // See DEVELOPMENT-RULES §s44.8.
      if (leg.nextDepartureTimesMs && leg.nextDepartureTimesMs.length > 0) {
        // Post-v5.17.16 L1, `leg.arrivalAtStopMs` is the canonical
        // truth source. Fall back to `nowMs` for the leg-0 walk case
        // where arrivalAtStopMs may be the user's depart-now time.
        const arrivalAtStopMs = Number.isFinite(leg.arrivalAtStopMs)
          ? leg.arrivalAtStopMs
          : nowMs;
        const catchableDepartures = leg.nextDepartureTimesMs
          .filter(depMs => depMs >= arrivalAtStopMs + 60000)
          .slice(0, 3)
          .map(depMs => Math.max(0, Math.round((depMs - nowMs) / 60000)))
          .filter(mins => mins <= 90);

        if (catchableDepartures.length >= 3) {
          nextStr = `${tilde}Next: ${catchableDepartures[0]}, ${catchableDepartures[1]}, ${catchableDepartures[2]} min${liveIndicator}`;
        } else if (catchableDepartures.length === 2) {
          nextStr = `${tilde}Next: ${catchableDepartures[0]}, ${catchableDepartures[1]} min${liveIndicator}`;
        } else if (catchableDepartures.length === 1) {
          nextStr = `${tilde}Next: ${catchableDepartures[0]} min${liveIndicator}`;
        }
      } else if (leg.nextDepartures && leg.nextDepartures.length > 0) {
        // Fallback to pre-computed nextDepartures from screen.js. Always
        // rendered as minutes-from-now per the live-always contract.
        const filtered = leg.nextDepartures.filter(m => m >= 0 && m <= 90);
        if (filtered.length >= 3) {
          nextStr = `${tilde}Next: ${filtered[0]}, ${filtered[1]}, ${filtered[2]} min${liveIndicator}`;
        } else if (filtered.length === 2) {
          nextStr = `${tilde}Next: ${filtered[0]}, ${filtered[1]} min${liveIndicator}`;
        } else if (filtered.length === 1) {
          nextStr = `${tilde}Next: ${filtered[0]} min${liveIndicator}`;
        }
      }

      // V5.4.5: Alight info removed — leg title already shows "to [destination]"
      // which implies the alighting stop. Saves display space on e-ink.
      let alightSuffix = '';

      // v5.17.7 CY (RC: founder UX feedback): the v5.16.4 CC-FIX-13Sc
      // tomorrow-mode subtitle suppression is REMOVED. Engine-side v5.17.7
      // CT+CU clean the today-residual bleed at the source so it's now safe
      // to render Next: in tomorrow-mode. The tomorrow-mode render path
      // above formats ms anchors as clock-form (e.g. "Next: 8:46am ~SCHED")
      // rather than mins-from-now to avoid the meaningless 540-min countdown
      // problem that originally drove the suppression. See feedback_two_clock
      // _render_incoherence.md (which the engine input now satisfies).
      let fullSubtitle = legSubtitle + alightSuffix;
      if (nextStr) fullSubtitle += ` \u2022 ${nextStr}`;

      legSubtitle = fullSubtitle;
    }

    // v1.27: Calculate max width with scaled elements
    // V16.0: DEPART column for transit legs only (coffee no longer has time box/depart)
    const hasDepart = ['train', 'tram', 'bus', 'vline', 'ferry'].includes(leg.type) && leg.departTime;
    const timeBoxW = (isWalkLeg || leg.type === 'coffee') ? 0 : Math.max(72, Math.round(88 * scale));
    const departColW = hasDepart ? Math.max(40, Math.round(50 * scale)) : 0;
    const subtitleMaxWidth = zone.w - textX - timeBoxW - departColW - Math.round(60 * scale);

    // If subtitle is too wide, drop "Alight at" first (departure times are more useful)
    ctx.font = `${effSubtitleSize}px Inter, sans-serif`;
    if (ctx.measureText(legSubtitle).width > subtitleMaxWidth) {
      const alightIdx = legSubtitle.indexOf(' \u2022 Alight at ');
      if (alightIdx > -1) {
        const nextIdx2 = legSubtitle.indexOf(' \u2022 Next:', alightIdx);
        const tildeNextIdx2 = legSubtitle.indexOf(' \u2022 ~Next:', alightIdx);
        const nextStart = nextIdx2 > -1 ? nextIdx2 : tildeNextIdx2;
        if (nextStart > -1) {
          legSubtitle = legSubtitle.substring(0, alightIdx) + legSubtitle.substring(nextStart);
        } else {
          legSubtitle = legSubtitle.substring(0, alightIdx);
        }
      }
    }

    if (ctx.measureText(legSubtitle).width > subtitleMaxWidth) {
      const ellipsis = '\u2026';
      const ellipsisW = ctx.measureText(ellipsis).width;
      while (ctx.measureText(legSubtitle).width + ellipsisW > subtitleMaxWidth && legSubtitle.length > 5) {
        legSubtitle = legSubtitle.slice(0, -1);
      }
      legSubtitle = legSubtitle.trimEnd() + ellipsis;
    }

    // V13.6: Render "Next:" portion in BOLD for glanceability
    // V15.1: Also match "~Next:" (timetable estimates with tilde prefix)
    const nextIdx = legSubtitle.indexOf(' \u2022 Next:') > -1
      ? legSubtitle.indexOf(' \u2022 Next:')
      : legSubtitle.indexOf(' \u2022 ~Next:');
    const startsWithNext = legSubtitle.startsWith('Next:') || legSubtitle.startsWith('~Next:');

    // B1: Canvas clipping region for subtitle zone (Section 7.2-7.3 compliance)
    ctx.save();
    ctx.beginPath();
    ctx.rect(textX, subtitleY - 2, subtitleMaxWidth, effSubtitleSize + 4);
    ctx.clip();

    if (nextIdx > -1) {
      // Render part before "Next:" in normal font (include " • ")
      const beforeNext = legSubtitle.substring(0, nextIdx + 3);
      const nextPart = legSubtitle.substring(nextIdx + 3);

      ctx.font = `${effSubtitleSize}px Inter, sans-serif`;
      ctx.fillText(beforeNext, textX, subtitleY, subtitleMaxWidth);
      const beforeWidth = ctx.measureText(beforeNext).width;

      // Render "Next:" portion in bold with maxWidth protection
      ctx.font = `bold ${effSubtitleSize}px Inter, sans-serif`;
      const remainingWidth = subtitleMaxWidth - beforeWidth;
      if (remainingWidth > 0) {
        ctx.fillText(nextPart, textX + beforeWidth, subtitleY, remainingWidth);
      }
    } else if (startsWithNext) {
      // Entire subtitle is "Next: x,y,z min" - render all bold
      ctx.font = `bold ${effSubtitleSize}px Inter, sans-serif`;
      ctx.fillText(legSubtitle, textX, subtitleY, subtitleMaxWidth);
    } else {
      // No "Next:" - render normally
      ctx.fillText(legSubtitle, textX, subtitleY, subtitleMaxWidth);
    }

    ctx.restore();

    // -----------------------------------------------------------------------
    // v5.15.11 CC-FIX-11D — cumulative clock-time band.
    // Glanceable "Dep H:MMam → Arr H:MMam" stamp directly below the subtitle.
    // Transit legs only (walk/coffee zones are too compact at 40-60px tall).
    // Gated by zh >= 70 so we never overflow into the next leg's zone.
    // -----------------------------------------------------------------------
    // v5.17.12 (RC: founder live-screenshot review — "i want the tiny text
    // footers that are redundant to be removed entirely"):
    //
    // The pre-v5.17.12 cumulative clock-time band (v5.15.11 CC-FIX-11D)
    // painted a tiny "Dep H:MMam → Arr H:MMam" stamp directly below the
    // subtitle on every transit leg. The information was REDUNDANT —
    // already shown by the DEPART column on the right (DEPART H:MMam),
    // the MIN box (countdown number), and the bold "Next: ..." subtitle.
    // The tiny stamp added clutter without information; founder
    // explicitly directed its removal in v5.17.12.
    //
    // The block below is gated to NEVER FIRE (`if (false &&`). The full
    // logic is preserved as historical context but cannot render. To
    // re-enable a glanceable inline clock anchor on transit legs, design
    // it to NOT duplicate the DEPART column. See DEVELOPMENT-RULES s44.4.
    if (false && zh >= 70 && ['train', 'tram', 'bus', 'vline', 'ferry'].includes(leg.type)) {
      const clockEntry = legClockTimes[idx];
      // v5.16.6 Se — tomorrow-mode coherence guard. In tomorrow-mode the
      // clock band MUST source from legitimate ms anchors (leg.departTimeMs /
      // leg.arriveTimeMs), not the today-relative `nowMs + cum*60000`
      // fallback inside legClockTimes. When the leg lacks finite departTimeMs
      // or arriveTimeMs in tomorrow-mode, suppress the band rather than
      // render a today-anchored stamp that disagrees with the headline
      // tomorrow-clock arrival.
      const _isTomorrowCommuteLeg = data.isTomorrowCommute === true;
      const _msAnchorsPresentForBand = Number.isFinite(leg.departTimeMs)
        && (Number.isFinite(leg.arriveTimeMs) || Number.isFinite(leg.endTimeMs));
      const _bandAllowed = !_isTomorrowCommuteLeg || _msAnchorsPresentForBand;
      if (_bandAllowed && clockEntry && clockEntry.departClockMs && clockEntry.arriveClockMs) {
        const depStr = formatClockTime(clockEntry.departClockMs, data.state);
        const arrStr = formatClockTime(clockEntry.arriveClockMs, data.state);
        if (depStr && arrStr) {
          const clockSize = Math.max(9, Math.round(zh * 0.14));
          const clockY = subtitleY + effSubtitleSize + Math.round(clockSize * 0.6);
          const clockText = `Dep ${depStr} \u2192 Arr ${arrStr}`;
          ctx.save();
          ctx.beginPath();
          ctx.rect(textX, clockY - 2, subtitleMaxWidth, clockSize + 4);
          ctx.clip();
          // v5.17.5 AZ (RC: subtitle overdraw "Dep ... Ar ..." struck
          // through under transit chips per Agent D blind v5.17.4): clear
          // the band to white BEFORE redrawing. ctx.clip() bounds the area
          // but does NOT clear it \u2014 without this clearRect, a previous
          // paint at the same y (e.g. subtitle "Next: ..." text) bleeds
          // through producing the strikethrough artefact.
          // See DEVELOPMENT-RULES \u00a744.
          ctx.clearRect(textX, clockY - 2, subtitleMaxWidth, clockSize + 4);
          ctx.fillStyle = '#FFFFFF';
          ctx.fillRect(textX, clockY - 2, subtitleMaxWidth, clockSize + 4);
          ctx.font = `${clockSize}px Inter, sans-serif`;
          ctx.fillStyle = '#000';
          ctx.fillText(clockText, textX, clockY, subtitleMaxWidth);
          ctx.restore();
        }
      }
    }

    // -----------------------------------------------------------------------
    // DEPART TIME COLUMN - V16.0: Transit legs only (coffee no longer has depart column)
    // Shows the scheduled departure time for this leg in sequence
    // -----------------------------------------------------------------------
    if (hasDepart) {
      // V13.6: DEPART column further left for clear separation from countdown box
      const departColCenter = zone.x + zone.w - timeBoxW - departColW - Math.round(35 * scale);
      const departBlockY = zone.y + (zone.h - effDepartLabelSize - effDepartTimeSize - 1) / 2;

      // B1: Canvas clipping region for DEPART column (Section 7.2-7.3 compliance)
      ctx.save();
      ctx.beginPath();
      ctx.rect(departColCenter - departColW, zone.y, departColW * 2, zone.h);
      ctx.clip();

      ctx.font = `bold ${effDepartLabelSize}px Inter, sans-serif`;
      ctx.textAlign = 'center';
      ctx.fillText('DEPART', departColCenter, departBlockY);

      // Time directly below with minimal gap
      const displayDepartTime = leg.departTime;

      ctx.font = `bold ${effDepartTimeSize}px Inter, sans-serif`;
      ctx.fillText(displayDepartTime, departColCenter, departBlockY + effDepartLabelSize + 1, departColW * 2);
      ctx.textAlign = 'left';

      ctx.restore();
    }
    }  // V13: Close else block for transit/coffee legs

    // -----------------------------------------------------------------------
    // TIME BOX (V10 Spec Section 5.6) - Per reference images
    // V16.0: Walk and coffee legs have NO time box
    // Transit legs show minutes until departure in black box
    // -----------------------------------------------------------------------
    if (!isWalkLeg && leg.type !== 'coffee') {
    const timeBoxW2 = Math.max(72, Math.round(88 * scale));
    const timeBoxX = zone.x + zone.w - timeBoxW2;
    const minOffset = Math.round(6 * scale);
    const labelOffset = Math.round(16 * scale);

    // B1: Canvas clipping region for time box (Section 7.2-7.3 compliance)
    ctx.save();
    ctx.beginPath();
    ctx.rect(timeBoxX, zone.y, timeBoxW2, zone.h);
    ctx.clip();

    // v5.13.6 (AT): time-box MIN shows ride duration for transit legs, not
    // wait-to-departure. departureCountdowns[idx] is the wait-countdown and
    // is still used for the DEPART/LEAVE column upstream; here in the
    // time-box we prefer the ride duration via the shared helper so this
    // path matches renderLegZone (which v5.13.3 AA already corrected).
    // Walk/coffee legs never reach this block — gated by isWalkLeg && !coffee
    // at line ~3746 — so the helper is called on transit legs only.
    // v5.16.4 CC-FIX-13Sh: thread tomorrow-mode onto the leg so the helper
    // can short-circuit the today-relative live countdown.
    leg._isTomorrowCommute = data.isTomorrowCommute === true;
    // v5.17.14 H4: structured form so MIN-box label matches value semantic
    // (MIN for live countdown, RIDE for ride duration).
    const _displayBox = pickLegTimeBoxValueAndLabel(leg);
    const displayMinutes = _displayBox == null ? null : _displayBox.value;
    const _displayLabel = _displayBox == null ? 'MIN' : _displayBox.label;

    if (isSuspended) {
      ctx.fillStyle = '#000';
      ctx.font = `bold ${Math.max(11, Math.round(11 * scale * fs))}px Inter, sans-serif`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText('CANCELLED', timeBoxX + timeBoxW2 / 2, zone.y + zone.h / 2);
    } else if (displayMinutes == null) {
      // FIX-R5 (v5.16.18): picker returned null (leg._tomorrowScheduledDeparture
      // is true). Suppress the time-box entirely — the leg's DEPART time string
      // already carries the user-visible information for tomorrow's clock.
    } else if (isDiverted) {
      ctx.fillStyle = '#000';
      ctx.font = `bold ${effDurationSize}px Inter, sans-serif`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(String(displayMinutes), timeBoxX + timeBoxW2 / 2, zone.y + zone.h / 2 - minOffset);
      ctx.font = `${effDurationLabelSize}px Inter, sans-serif`;
      ctx.fillText(_displayLabel, timeBoxX + timeBoxW2 / 2, zone.y + zone.h / 2 + labelOffset);
    } else if (isDelayed) {
      ctx.fillStyle = '#FFF';
      ctx.fillRect(timeBoxX, zone.y, timeBoxW2, zone.h);
      ctx.strokeStyle = '#000';
      ctx.lineWidth = 3;
      ctx.setLineDash([6, 4]);
      ctx.beginPath();
      ctx.moveTo(timeBoxX, zone.y);
      ctx.lineTo(timeBoxX, zone.y + zone.h);
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.fillStyle = '#000';
      ctx.font = `bold ${effDurationSize}px Inter, sans-serif`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(String(displayMinutes), timeBoxX + timeBoxW2 / 2, zone.y + zone.h / 2 - minOffset);
      ctx.font = `${effDurationLabelSize}px Inter, sans-serif`;
      ctx.fillText(_displayLabel, timeBoxX + timeBoxW2 / 2, zone.y + zone.h / 2 + labelOffset);
    } else {
      ctx.fillStyle = '#000';
      ctx.fillRect(timeBoxX, zone.y, timeBoxW2, zone.h);
      ctx.fillStyle = '#FFF';
      ctx.font = `bold ${effDurationSize}px Inter, sans-serif`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(String(displayMinutes), timeBoxX + timeBoxW2 / 2, zone.y + zone.h / 2 - minOffset);
      ctx.font = `${effDurationLabelSize}px Inter, sans-serif`;
      ctx.fillText(_displayLabel, timeBoxX + timeBoxW2 / 2, zone.y + zone.h / 2 + labelOffset);
    }
    ctx.restore();
    }  // V16.0: End of transit-only time box block

    ctx.textAlign = 'left';
    ctx.fillStyle = '#000';

    // -----------------------------------------------------------------------
    // ARROW CONNECTOR ▼ (between legs) - Per reference images
    // Downward-pointing triangle centered between leg boxes
    // V13: Smaller arrows (12x8) for compact layout
    // V13.6: NO arrows after walk legs (cleaner visual hierarchy)
    // -----------------------------------------------------------------------
    if (idx < legs.length - 1 && !isWalkLeg) {
      const nextZone = getDynamicLegZone(legNum + 1, legs.length, legs, displayWidth, displayHeight);  // V13: Pass legs
      const gapTop = zone.y + zone.h;
      const gapBottom = nextZone.y;
      const gapCenter = gapTop + (gapBottom - gapTop) / 2;
      const arrowX = Math.round(displayWidth / 2);  // Center of screen

      // Draw filled black arrow pointing down
      const arrowHalf = Math.round(8 * sx);
      const arrowVert = Math.round(5 * sy);
      ctx.save();
      ctx.fillStyle = '#000';
      ctx.beginPath();
      ctx.moveTo(arrowX - arrowHalf, gapCenter - arrowVert);  // Top left
      ctx.lineTo(arrowX + arrowHalf, gapCenter - arrowVert);  // Top right
      ctx.lineTo(arrowX, gapCenter + arrowVert);               // Bottom point
      ctx.closePath();
      ctx.fill();
      ctx.restore();
    }
  });
  } // v5.17.4 AM: end of else (legs band only renders when not AJ-refused)

  // Store delay count for status bar
  data._delayedLegCount = delayedLegs.length;

  // =========================================================================
  // V15.0: ALTERNATIVE TRANSIT NOTICE
  // When all public transit is cancelled, show rideshare/bike/scooter costs
  // Renders below the last journey leg, above footer
  // =========================================================================
  if (data.alt_transit_active && data.alt_transit_display) {
    const altY = Math.round(430 * sy) - Math.round(52 * sy);  // Above footer
    const altH = Math.round(48 * sy);
    const altW = displayWidth - Math.round(20 * sx);
    const altX = Math.round(10 * sx);

    // Black background panel
    ctx.fillStyle = '#000';
    ctx.fillRect(altX, altY, altW, altH);

    ctx.fillStyle = '#FFF';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';

    // "ALTERNATIVES" header
    ctx.font = `bold ${Math.max(11, Math.round(11 * fs))}px Inter, sans-serif`;
    ctx.fillText('ALTERNATIVES', altX + altW / 2, altY + Math.round(12 * sy));

    // Cost estimates line (e.g. "UBER ~$12 | BIKE ~$4")
    ctx.font = `bold ${Math.max(11, Math.round(20 * fs))}px Inter, sans-serif`;
    ctx.fillText(data.alt_transit_display, altX + altW / 2, altY + Math.round(32 * sy));

    ctx.textAlign = 'left';
    ctx.textBaseline = 'alphabetic';
    ctx.fillStyle = '#000';
  }

  // =========================================================================
  // FOOTER (V13 Spec Section 5) - Taller footer with centered CC logo
  // Height: 40px (increased from 32px)
  // V13.6: Moved up 4px to prevent device frame cutoff
  // =========================================================================
  const footerY = Math.round(430 * sy);  // V13.6: Moved higher for better visibility on device frames
  const footerH = Math.round(50 * sy);   // V13.6: Taller footer for better e-ink visibility

  ctx.fillStyle = '#000';
  // v5.14.3 Part B: respect SAFE_AREA_X frame so no ink falls inside the bezel clip band
  const footerInsetX = Math.round(SAFE_AREA_X * sx);
  ctx.fillRect(footerInsetX, footerY, displayWidth - 2 * footerInsetX, footerH);
  ctx.fillStyle = '#FFF';

  // V13.2: Destination address (left side, LARGER for visibility)
  ctx.font = `bold ${Math.max(11, Math.round(18 * fs))}px Inter, sans-serif`;  // V13.2: Increased from 16px
  ctx.textBaseline = 'middle';
  ctx.textAlign = 'left';

  // V13.6: Footer text raised for better e-ink visibility
  const footerTextY = footerY + footerH / 2 - Math.round(6 * sy);

  // v1.38: Show destination with address (e.g., "SOUTH YARRA — 80 COLLINS ST")
  let footerDest = (data.destination || 'WORK').toUpperCase();
  let destAddress = data.destination_address || data.workAddress || data.address || '';
  // Strip building/complex name prefix before street number (e.g. "Nauru House, 80 Collins St" → "80 Collins St")
  const streetNumIdx = destAddress.search(/\d+\s+[A-Za-z]/);
  if (streetNumIdx > 0) {
    destAddress = destAddress.substring(streetNumIdx);
  }
  // Trim trailing state/postcode/country components to save space
  // e.g. "80 Collins Street, Melbourne VIC 3000, Australia" → "80 Collins St"
  const commaIdx = destAddress.indexOf(',');
  if (commaIdx > 0) {
    destAddress = destAddress.substring(0, commaIdx);
  }
  // Shorten "Street" → "St", "Road" → "Rd" etc for footer brevity
  destAddress = destAddress.replace(/\bStreet\b/gi, 'St').replace(/\bRoad\b/gi, 'Rd').replace(/\bAvenue\b/gi, 'Ave');

  const isHomeDestination = data.destinationType === 'home' ||
                            data.isReverseCommute ||
                            data.destination?.toLowerCase().includes('home') ||
                            footerDest.includes('HOME');

  if (isHomeDestination && !footerDest.startsWith('HOME')) {
    footerDest = `HOME — ${destAddress || footerDest}`.toUpperCase();
  } else if (destAddress && !footerDest.includes(destAddress.toUpperCase())) {
    footerDest = `${footerDest} — ${destAddress}`.toUpperCase();
  }
  // Truncate to prevent overlap with CC logo — increased from 300 to 340 for wider addresses
  const maxDestW = Math.round(340 * sx);
  let truncatedDest = footerDest;
  while (ctx.measureText(truncatedDest).width > maxDestW && truncatedDest.length > 3) {
    truncatedDest = truncatedDest.slice(0, -1);
  }
  if (truncatedDest !== footerDest) truncatedDest += '\u2026';
  // v5.17.8 hot-fix CX (RC: founder live-screenshot collision \u2014 v5.17.7 CX
  // painted "LEAVE H:MMam" at the SAME (x=16, footerTextY) as the existing
  // destination paint, producing overlapping text "LEAVE 12:54amWORK \u2014 80
  // COLLINS ST" \u2192 garbled "WORK-12:54LINS ST" in the founder's screenshot):
  // collapse the two paints into one. When `data.summary.leaveBy` is a
  // truthy clock string, prefix the destination with "LEAVE H:MMam \u00b7 " so
  // the user sees BOTH the leave-by anchor AND the destination context in
  // a single line. Re-truncate after concatenation to respect maxDestW.
  // The standalone CX block at the bottom of the footer paint
  // (~line 4827) is REMOVED in this hot-fix \u2014 only this combined paint
  // ships now. See DEVELOPMENT-RULES s31.4 (updated).
  const _leaveByCombined = data?.summary?.leaveBy;
  if (typeof _leaveByCombined === 'string' && _leaveByCombined.length > 0) {
    truncatedDest = `LEAVE ${_leaveByCombined} \u00b7 ${truncatedDest}`;
    // Re-truncate after prefix to respect maxDestW
    while (ctx.measureText(truncatedDest).width > maxDestW && truncatedDest.length > 3) {
      truncatedDest = truncatedDest.slice(0, -1);
    }
  }
  ctx.fillText(truncatedDest, Math.round(16 * sx), footerTextY);

  // V13.6: Load and draw exact cc-footer-icon.bmp - NO conversion, NO estimation
  // The icon is drawn exactly as stored in the BMP file
  // V13.6: Icon raised 6px to match text position
  if (footerIconImageCache) {
    const iconW = footerIconImageCache.width;
    const iconH = footerIconImageCache.height;
    const logoX = (displayWidth - iconW) / 2;
    const logoY = footerY + (footerH - iconH) / 2 - Math.round(6 * sy);
    ctx.drawImage(footerIconImageCache, logoX, logoY, iconW, iconH);
  } else {
    // Fallback: simple "CC" text if icon not loaded
    ctx.font = `bold ${Math.max(11, Math.round(16 * fs))}px Inter, sans-serif`;
    ctx.textAlign = 'center';
    ctx.fillText('CC', Math.round(displayWidth / 2), footerTextY);
    ctx.textAlign = 'left';
  }

  // V13.3: "ARRIVE" + time on SAME LINE (right aligned, larger for e-ink visibility)
  ctx.fillStyle = '#FFF';
  ctx.textAlign = 'right';
  // Ensure arrival time is in 12-hour format (per dev rules Section 12.2)
  // v5.16.4 CC-FIX-13Sb: in tomorrow mode, `_calculatedArrival` is a today-
  // clock projection of `nowMins + totalMinutes` and lands ~17-19 hours
  // off the actual tomorrow-AM arrival. The API's v5.16.3 Ra fix projects
  // `summary.arriveAt` against the last finite-arriveTimeMs non-walk leg
  // when `isTomorrowCommute === true`. Mirror that here so the e-ink
  // footer ARRIVE clock agrees with the status-bar tomorrow projection.
  let footerArrival;
  if (data.isTomorrowCommute === true
      && data.summary
      && typeof data.summary.arriveAt === 'string'
      && data.summary.arriveAt.length > 0) {
    footerArrival = data.summary.arriveAt;
  } else {
    footerArrival = data._calculatedArrival || '--:--';
  }
  // v5.16.6 Sf — last-leg ms derive. Before falling back to `data.arrive_by`
  // (a target time, not an actual projected arrival), try to derive a clock
  // string from the last finite `arriveTimeMs` on `journey_legs`. This
  // mirrors the api/commutecompute.js Sb `_lastLegArriveTimeMs` fix at the
  // renderer layer so the footer survives a missing/empty `summary.arriveAt`
  // payload without silently substituting the target arrival.
  if (footerArrival === '--:--' && Array.isArray(data.journey_legs)) {
    let _lastLegArriveMs = null;
    for (let i = data.journey_legs.length - 1; i >= 0; i--) {
      const _l = data.journey_legs[i];
      if (_l && Number.isFinite(_l.arriveTimeMs)) {
        _lastLegArriveMs = _l.arriveTimeMs;
        break;
      }
    }
    if (Number.isFinite(_lastLegArriveMs)) {
      try {
        const _derived = formatClockTime(_lastLegArriveMs, data.state);
        if (_derived) footerArrival = _derived;
      } catch (_e) { /* fall through to arrive_by below */ }
    }
  }
  if (footerArrival === '--:--' && data.arrive_by) {
    // Convert arrive_by from 24h to 12h if needed
    const arrMatch = String(data.arrive_by).match(/^(\d{1,2}):(\d{2})/);
    if (arrMatch) {
      const h = parseInt(arrMatch[1], 10);
      const m = arrMatch[2];
      const ampm = h >= 12 ? 'pm' : 'am';
      const h12 = h % 12 || 12;
      footerArrival = `${h12}:${m}${ampm}`;
    } else {
      footerArrival = data.arrive_by;
    }
  }

  // V13.3: Combined "ARRIVE X:XX" on same line - fits in footer without cutoff
  // V13.6: Uses footerTextY for raised position
  ctx.font = `bold ${Math.max(11, Math.round(20 * fs))}px Inter, sans-serif`;
  ctx.fillText(`ARRIVE ${footerArrival}`, displayWidth - Math.round(16 * sx), footerTextY);

  // v5.17.8 hot-fix: the v5.17.7 standalone "LEAVE H:MMam" footer paint
  // collided with the existing destination paint at (x=16, footerTextY).
  // The hot-fix combined the LEAVE prefix INTO the destination paint at
  // line ~4738 (search "v5.17.8 hot-fix CX") so there's only ONE paint at
  // that coordinate. The duplicate paint that used to live HERE has been
  // REMOVED. Do not re-introduce a standalone LEAVE paint at the footer
  // left without first relocating the destination paint to a different
  // band — they collide.

  return canvas;
}

/**
 * Render full screen image as PNG (for debugging/preview)
 * V13.6: Now async to support footer icon loading
 *
 * @param {Object} data - Dashboard data model
 * @param {Object} [prefs={}] - User preferences
 * @param {Object} [options={}] - Render options
 * @param {number} [options.width=800] - Display width in pixels
 * @param {number} [options.height=480] - Display height in pixels
 */
export async function renderFullScreen(data, prefs = {}, options = {}) {
  // V13.6: Preload footer icon before rendering
  await preloadFooterIcon();
  const displayWidth = options.width || REF_W;
  const displayHeight = options.height || REF_H;
  const canvas = await _renderFullScreenCanvas(data, prefs, displayWidth, displayHeight);
  // v5.14.2 BP — hard-threshold before PNG export so admin preview is
  // pixel-equivalent to the BMP that the device paints. Without this,
  // the preview showed an 8-bit anti-aliased lie.
  threshold1Bit(canvas);
  return canvas.toBuffer('image/png');
}

/**
 * Render full screen as 1-bit BMP for e-ink devices
 * Uses same rendering as renderFullScreen but outputs BMP format
 * V13.6: Now async to support footer icon loading
 *
 * @param {Object} data - Dashboard data model
 * @param {Object} [prefs={}] - User preferences
 * @param {Object} [options={}] - Render options
 * @param {number} [options.width=800] - Display width in pixels
 * @param {number} [options.height=480] - Display height in pixels
 */
export async function renderFullScreenBMP(data, prefs = {}, options = {}) {
  // V13.6: Preload footer icon before rendering
  await preloadFooterIcon();
  const displayWidth = options.width || REF_W;
  const displayHeight = options.height || REF_H;
  const canvas = await _renderFullScreenCanvas(data, prefs, displayWidth, displayHeight);
  return canvasToBMP(canvas);
}

// =============================================================================
// UTILITY FUNCTIONS (merged from image-renderer.js)
// =============================================================================

/**
 * Render a test pattern for display calibration
 *
 * @param {Object} [options={}] - Render options
 * @param {number} [options.width=800] - Display width in pixels
 * @param {number} [options.height=480] - Display height in pixels
 */
export function renderTestPattern(options = {}) {
  const w = options.width || REF_W;
  const h = options.height || REF_H;
  const canvas = createCanvas(w, h);
  const ctx = canvas.getContext('2d');
  ctx.imageSmoothingEnabled = false;

  // White background
  ctx.fillStyle = '#FFF';
  ctx.fillRect(0, 0, w, h);

  // Black border
  ctx.strokeStyle = '#000';
  ctx.lineWidth = 2;
  ctx.strokeRect(1, 1, w - 2, h - 2);

  // Grid pattern
  ctx.lineWidth = 1;
  const gridX = Math.round(100 * w / REF_W);
  const gridY = Math.round(60 * h / REF_H);
  for (let x = 0; x <= w; x += gridX) {
    ctx.beginPath();
    ctx.moveTo(x, 0);
    ctx.lineTo(x, h);
    ctx.stroke();
  }
  for (let y = 0; y <= h; y += gridY) {
    ctx.beginPath();
    ctx.moveTo(0, y);
    ctx.lineTo(w, y);
    ctx.stroke();
  }

  // Center text
  ctx.fillStyle = '#000';
  ctx.font = 'bold 24px Inter, sans-serif';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText('CCDash Test Pattern', w / 2, h / 2);
  ctx.font = '16px Inter, sans-serif';
  ctx.fillText(`${w} x ${h}`, w / 2, h / 2 + 40);

  return canvasToBMP(canvas);
}

// =============================================================================
// BACKWARD COMPATIBILITY (aliases for zone-renderer.js)
// =============================================================================

export async function renderZones(data, forceAll = false) { // @pixel-exempt:dispatcher-delegates-to-thresholding-renderers
  const zones = getChangedZones(data, forceAll);
  const result = {};
  for (const zoneId of zones) {
    result[zoneId] = await renderSingleZone(zoneId, data);
  }
  return result;
}

/**
 * Render full dashboard as PNG (backward-compatible alias)
 *
 * @param {Object} data - Dashboard data model
 * @param {Object} [options={}] - Render options { width, height }
 */
export async function renderFullDashboard(data, options = {}) { // @pixel-exempt:wraps-renderFullScreen-which-thresholds
  return await renderFullScreen(data, {}, options);
}

export { ZONES as ZONES_V10 };

// =============================================================================
// EXPORTS
// =============================================================================

/**
 * Get device configuration by type
 */
export function getDeviceConfig(deviceType) {
  return DEVICE_CONFIGS[deviceType] || DEVICE_CONFIGS['trmnl-og'];
}

/**
 * Render for a specific device (wrapper for multi-device support)
 */
export function render(options) {
  // Extract data from options
  const data = {
    ...options.journeyData,
    coffee_decision: options.coffeeDecision,
    transit: options.transitData,
    alerts: options.alerts,
    weather: options.weather,
    temp: options.weather?.temp,
    condition: options.weather?.condition
  };
  
  return renderFullScreen(data);
}

export default {
  // Device configs
  DEVICE_CONFIGS,
  getDeviceConfig,
  
  // Zone definitions
  ZONES,
  TIER_CONFIG,
  
  // Primary API
  render,
  renderSingleZone,
  renderFullScreen,
  renderZones,
  renderFullDashboard,
  renderTestPattern,
  
  // Zone utilities
  getActiveZones,
  getChangedZones,
  getZoneDefinition,
  getZonesForTier,
  clearCache,
  
  // Low-level utilities
  canvasToBMP
};

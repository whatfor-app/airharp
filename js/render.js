// AirHarp — Canvas2D renderer (Wave-2 piece f: RENDER/VISUALS).
//
// Pure rendering: no gesture/audio/DOM-UI knowledge. Coordinates in are
// stage space 0..1 (mirrored selfie space); drawing is in CSS pixels
// (ctx is assumed pre-scaled by DPR by the integrator). One renderer draws
// both the live overlay and the recording composite.
//
// Spec: research/piece-visuals.md (palettes §8, glow §2, sparkles §5,
// trails §6, vignette §7, skeleton §9, tiers §11) + research/piece-strings.md
// §7 (degree-threshold ticks measured from the anchor endpoint, note-label
// lifecycle 180/1400/600ms, delete progress ring §6.3, grab feedback §5).
//
// Integrator contract — renderScene(ctx, w, h, state):
//   state = {
//     strings: HarpString[] | plain {a,b,tension?,noteName?,createdAt?,id?,
//              fading?,opacityAt?(now),displacementAt?(t,now),
//              vibrationLevel?(now),pluckedAt?}[],
//     preview: {a,b,tension,noteName,tooShort} | null,
//     hands: [{landmarks: 21×{x,y}, pinching, pinchPoint?}],
//     sparkles: ParticlePool | particle[] | null,   // pool auto-updates to `now`
//     trails: [{points:[{x,y,t}]} | TrailBuffer | [{x,y,t}][]] | null,
//     theme: 'video' | 'sunset' | 'ice',            // 'video-green' alias ok
//     skeletonMode: 'auto' | 'full' | 'off',
//     elegance: 0..1,          // auto-mode skeleton fade (0=full video look)
//     beauty: boolean,         // hides skeleton; strings/labels/shimmer stay
//     labels: [{text|noteName, x,y | point, alpha?, danger?, scale?}]
//             | undefined    // undefined = auto (preview + creation/pluck)
//             | false,       // no labels at all
//     qualityTier: 'high' | 'medium' | 'low',
//     now: ms timestamp (same clock as string createdAt/pluckedAt),
//     crop?: {x,y,w,h} stage-space rect — dims + frames outside it
//            (vertical recording guide), OR {scale,offsetX,offsetY} px
//            transform applied to every stage point (cover-fit mapping),
//     // optional extras, all safe to omit:
//     background: 'demo' | 'transparent' | undefined, // demo = theme gradient
//     dimAlpha: number (default 0.12; 0 = none),
//     reducedMotion: boolean,
//     deleteProgress: {string?|point?|midpoint?, progress:0..1} | null,
//     grab: {string, end:'a'|'b', noteName?} | null,        // re-tune feedback
//     stretch: {string, point, t, ratio, tension, noteName?} | null,
//             // rubber-band pull: string deforms through point
//     grabCandidate: {string, end} | {point} | null,       // hover ring
//     damp: 0..1,              // open-palm damp-all visual amount
//   }

import { tensionFor } from './strings.js';

// ---------------------------------------------------------------- helpers
export const clamp01 = (v) => (Number.isFinite(v) ? Math.min(1, Math.max(0, v)) : 0);
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, Number.isFinite(v) ? v : lo));
const lerp = (a, b, k) => a + (b - a) * k;
export const easeOutCubic = (k) => 1 - Math.pow(1 - clamp01(k), 3);

/** Global size scale: CSS px multiplier from the short side (visuals §0). */
export function scaleFor(w, h) {
  return clamp(Math.min(w, h) / 390, 0.8, 1.6);
}

function hexToRgb(hex) {
  const n = parseInt(String(hex).replace('#', ''), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}
export function hexToRgba(hex, alpha) {
  const [r, g, b] = hexToRgb(hex);
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}
const rgbString = ([r, g, b]) => `rgb(${r}, ${g}, ${b})`;

// ---------------------------------------------------------------- themes (§8 verbatim)
export const THEMES = {
  video: {
    name: 'video', label: 'Video green',
    ramp: [
      { t: 0.0, hex: '#FFFFFF' }, { t: 0.35, hex: '#39FF78' },
      { t: 0.6, hex: '#FFC800' }, { t: 0.85, hex: '#FF50B4' },
      { t: 1.0, hex: '#00FFFF' },
    ],
    skeletonBone: '#2BFF5E', skeletonJoint: '#FF2B2B', pinchRing: '#FFFFFF',
    endpointGlow: '#39FF78', sparkle: '#B9FFD2', trail: '#39FF78',
    labelText: '#F2FFF5', labelBg: 'rgba(4,18,9,0.62)', labelBorder: 'rgba(57,255,120,0.45)',
    uiAccent: '#39FF78', uiBg: 'rgba(6,20,11,0.72)', uiText: '#F2FFF5',
    vignetteEdge: 'rgba(0,12,5,0.42)', bgTop: '#0A1F12', bgBottom: '#030B06',
    danger: '#FF3B30',
  },
  sunset: {
    name: 'sunset', label: 'Sunset',
    ramp: [
      { t: 0.0, hex: '#FFF3D6' }, { t: 0.32, hex: '#FFB347' },
      { t: 0.58, hex: '#FF6B4A' }, { t: 0.82, hex: '#FF3D7F' },
      { t: 1.0, hex: '#B967FF' },
    ],
    skeletonBone: '#FFD166', skeletonJoint: '#FF4D6D', pinchRing: '#FFF3D6',
    endpointGlow: '#FF9E5C', sparkle: '#FFE3B3', trail: '#FF8A5C',
    labelText: '#FFF6E8', labelBg: 'rgba(28,8,16,0.62)', labelBorder: 'rgba(255,138,92,0.50)',
    uiAccent: '#FF8A5C', uiBg: 'rgba(30,10,18,0.72)', uiText: '#FFF6E8',
    vignetteEdge: 'rgba(26,4,22,0.48)', bgTop: '#2A1026', bgBottom: '#0D0510',
    danger: '#FF3B30',
  },
  ice: {
    name: 'ice', label: 'Ice',
    ramp: [
      { t: 0.0, hex: '#FFFFFF' }, { t: 0.3, hex: '#BFF3FF' },
      { t: 0.55, hex: '#4DD8FF' }, { t: 0.8, hex: '#4D7CFF' },
      { t: 1.0, hex: '#7C5CFF' },
    ],
    skeletonBone: '#7CE7FF', skeletonJoint: '#EAFBFF', pinchRing: '#FFFFFF',
    endpointGlow: '#59D9FF', sparkle: '#D8F6FF', trail: '#59D9FF',
    labelText: '#EFFBFF', labelBg: 'rgba(4,16,32,0.62)', labelBorder: 'rgba(89,217,255,0.50)',
    uiAccent: '#59D9FF', uiBg: 'rgba(6,18,34,0.72)', uiText: '#EFFBFF',
    vignetteEdge: 'rgba(2,8,26,0.46)', bgTop: '#0B1E3A', bgBottom: '#040A18',
    danger: '#FF5C7A',
  },
};
for (const th of Object.values(THEMES)) {
  for (const s of th.ramp) s.rgb = hexToRgb(s.hex);
  Object.freeze(th.ramp);
}

/** Resolve a theme name/object; unknown → video (spec: garbage → Video-green). */
export function resolveTheme(theme) {
  if (theme && typeof theme === 'object' && theme.ramp) return theme;
  if (theme === 'video-green' || theme === 'videoGreen') return THEMES.video;
  return THEMES[theme] || THEMES.video;
}

/** Exact tension colour for a theme: "rgb(r, g, b)". At a stop t, exact stop. */
export function tensionColorForTheme(theme, t) {
  const stops = resolveTheme(theme).ramp;
  const v = clamp01(t);
  if (v <= stops[0].t) return rgbString(stops[0].rgb);
  for (let i = 1; i < stops.length; i++) {
    if (v <= stops[i].t) {
      const lo = stops[i - 1], hi = stops[i];
      const k = (v - lo.t) / (hi.t - lo.t);
      return rgbString(lo.rgb.map((c, j) => Math.round(c + (hi.rgb[j] - c) * k)));
    }
  }
  return rgbString(stops[stops.length - 1].rgb);
}

// 256-entry LUT per theme (§8.4): hot path is one lookup, no string building.
const _luts = new Map();
export function tensionLUT(theme) {
  const th = resolveTheme(theme);
  let lut = _luts.get(th.name);
  if (!lut) {
    lut = Array.from({ length: 256 }, (_, i) => tensionColorForTheme(th, i / 255));
    _luts.set(th.name, lut);
  }
  return lut;
}
export function tensionLUTColor(theme, t) {
  return tensionLUT(theme)[Math.round(clamp01(t) * 255)];
}

// ---------------------------------------------------------------- quality tiers (§11)
export const TIERS = {
  high:   { name: 'high',   dprCap: 2.0,  passes: 5, segDiv: 22, segMin: 12, segMax: 48,
            shadowBudget: 2, particleCap: 240, spawnMult: 1.0,  trailPoints: 18, shimmer: 'segment' },
  medium: { name: 'medium', dprCap: 1.5,  passes: 4, segDiv: 34, segMin: 8,  segMax: 28,
            shadowBudget: 0, particleCap: 140, spawnMult: 0.65, trailPoints: 12, shimmer: 'breathing' },
  low:    { name: 'low',    dprCap: 1.25, passes: 2, segDiv: 52, segMin: 6,  segMax: 16,
            shadowBudget: 0, particleCap: 64,  spawnMult: 0.35, trailPoints: 0,  shimmer: 'off' },
};
export function resolveTier(tier) {
  if (tier && typeof tier === 'object' && tier.name) return tier;
  if (tier === 0) return TIERS.high;
  if (tier === 1) return TIERS.medium;
  if (tier === 2) return TIERS.low;
  return TIERS[tier] || TIERS.high;
}
export function segmentCount(lenPx, tier) {
  const tr = resolveTier(tier);
  return clamp(Math.round(lenPx / tr.segDiv), tr.segMin, tr.segMax);
}

/** FPS-adaptive tier controller (§11). Pure; feed rAF dt, read .tier. */
export class QualityController {
  constructor(startTier = 'high') {
    this._order = ['low', 'medium', 'high'];
    this._idx = this._order.indexOf(resolveTier(startTier).name);
    this._startIdx = this._idx;
    this.ema = null; this._slowSince = null; this._fastSince = null;
    this._lastChange = -Infinity;
  }
  get tier() { return this._order[this._idx]; }
  reset() { this.ema = null; this._slowSince = this._fastSince = null; }
  /** @returns {string|null} new tier name if it changed this frame */
  update(dtMs, now) {
    if (!Number.isFinite(dtMs) || dtMs <= 0 || dtMs > 100) return null; // hitch ignored
    this.ema = this.ema === null ? dtMs : this.ema + 0.05 * (dtMs - this.ema);
    if (this.ema > 21) { this._slowSince ??= now; this._fastSince = null; }
    else if (this.ema < 13.5) { this._fastSince ??= now; this._slowSince = null; }
    else { this._slowSince = this._fastSince = null; }
    if (now - this._lastChange < 5000) return null;
    if (this._slowSince !== null && now - this._slowSince >= 2000 && this._idx > 0) {
      this._idx--; this._lastChange = now; this._slowSince = null; return this.tier;
    }
    if (this._fastSince !== null && now - this._fastSince >= 8000 && this._idx < this._startIdx) {
      this._idx++; this._lastChange = now; this._fastSince = null; return this.tier;
    }
    return null;
  }
}

// ---------------------------------------------------------------- geometry
const isPoint = (p) => p && Number.isFinite(p.x) && Number.isFinite(p.y);

/** Stage 0..1 → CSS px. crop transform form: {scale,offsetX,offsetY}. */
export function stageToPx(p, w, h, crop) {
  if (crop && Number.isFinite(crop.scale)) {
    return { x: p.x * w * crop.scale + (crop.offsetX || 0),
             y: p.y * h * crop.scale + (crop.offsetY || 0) };
  }
  return { x: p.x * w, y: p.y * h };
}

/**
 * Sample a string polyline into `out` (Float32Array ≥ (segments+1)*2),
 * applying perpendicular vibration displacement (stage units → px via
 * min(w,h), visuals §2.3). Returns point count.
 */
export function sampleStringPoints(aPx, bPx, str, now, segments, minDim, out, bend = null) {
  const dx = bPx.x - aPx.x, dy = bPx.y - aPx.y;
  const len = Math.hypot(dx, dy) || 1;
  const px = -dy / len, py = dx / len;
  const disp = str && typeof str.displacementAt === 'function'
    ? (t) => str.displacementAt(t, now) || 0 : () => 0;
  // Rubber-band stretch: polyline bends through bend.pointPx at bend.t
  // (two straight segments), vibration displacement rides on top.
  const bendT = bend && Number.isFinite(bend.t) ? Math.min(0.98, Math.max(0.02, bend.t)) : null;
  for (let i = 0; i <= segments; i++) {
    const t = i / segments;
    const d = (i === 0 || i === segments) ? 0 : disp(t) * minDim;
    let bx = aPx.x + dx * t;
    let by = aPx.y + dy * t;
    if (bendT !== null && bend.pointPx) {
      if (t <= bendT) {
        const k = bendT > 0 ? t / bendT : 0;
        bx = aPx.x + (bend.pointPx.x - aPx.x) * k;
        by = aPx.y + (bend.pointPx.y - aPx.y) * k;
      } else {
        const k = (t - bendT) / (1 - bendT);
        bx = bend.pointPx.x + (bPx.x - bend.pointPx.x) * k;
        by = bend.pointPx.y + (bPx.y - bend.pointPx.y) * k;
      }
    }
    out[i * 2] = bx + px * d;
    out[i * 2 + 1] = by + py * d;
  }
  return segments + 1;
}

// ---------------------------------------------------------------- ticks
/**
 * Degree-threshold ticks (piece-strings §7.1): tick k (0..12) sits at stage
 * distance L_k=(1−k/12)·√2 from the anchor; only passed ticks are drawn.
 * @returns {{t:number, degree:number, current:boolean}[]} t along anchor→moving
 */
export function degreeTickTs(lengthStage) {
  if (!Number.isFinite(lengthStage) || lengthStage <= 0) return [];
  const out = [];
  for (let k = 0; k <= 12; k++) {
    const Lk = (1 - k / 12) * Math.SQRT2;
    if (Lk <= lengthStage && Lk > 0) out.push({ t: Lk / lengthStage, degree: k, current: false });
  }
  // Tick nearest the moving end = largest passed L_k = smallest k passed
  // (t closest to 1): the current degree threshold (piece-strings §7.1).
  if (out.length) out[0].current = true;
  return out;
}
/** Ruler tick count (piece-visuals §3), for tickMode:'ruler'. */
export function rulerTickCount(lenPx, S = 1) {
  return clamp(Math.floor(lenPx / (34 * S)) - 1, 0, 23);
}

// ---------------------------------------------------------------- particles (§5)
export const PARTICLE = { rise: 0.018, drag: 2.2, fadeInMs: 60, peakAlpha: 0.9 };

/** Preallocated sparkle pool. Never grows/allocates after construction;
 *  spawning overwrites the oldest slot (ring cursor). Stage units. */
export class ParticlePool {
  constructor(capacity = 240, { rng = Math.random } = {}) {
    this.capacity = Math.max(1, Math.floor(capacity) || 240);
    this.rng = rng;
    this.particles = Array.from({ length: this.capacity }, () => ({
      x: 0, y: 0, vx: 0, vy: 0, born: 0, life: 0, size: 2, hueIdx: 0, seed: 0, alive: false,
    }));
    this._cursor = 0;
    this._lastUpdate = null;
    this._previewAcc = 0;
  }
  get liveCount() { let n = 0; for (const p of this.particles) if (p.alive) n++; return n; }
  setCapacity(cap) { // tier change: excess dies on next spawn overwrite (§11)
    this._cap = clamp(Math.floor(cap) || this.capacity, 1, this.capacity);
  }
  spawn({ x, y, vx = 0, vy = 0, now = 0, life = 700, size = 2.4, hueIdx = null } = {}) {
    if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
    const cap = this._cap || this.capacity;
    const p = this.particles[this._cursor % cap];
    this._cursor = (this._cursor + 1) % cap;
    p.x = x; p.y = y; p.vx = vx; p.vy = vy; p.born = now; p.life = life;
    p.size = size; p.seed = this.rng(); p.alive = true;
    p.hueIdx = hueIdx !== null ? hueIdx : (this.rng() < 0.7 ? 0 : 1);
    if (this._lastUpdate === null) this._lastUpdate = now;
    return p;
  }
  _burst(point, count, now, { speedLo, speedHi, lifeLo, lifeHi, sizeLo, sizeHi, hueIdx = null, dirAngle = null, cone = Math.PI } = {}) {
    let spawned = 0;
    for (let i = 0; i < count; i++) {
      const ang = dirAngle === null ? this.rng() * Math.PI * 2
        : dirAngle + (this.rng() * 2 - 1) * cone;
      const sp = lerp(speedLo, speedHi, this.rng());
      this.spawn({
        x: point.x, y: point.y,
        vx: Math.cos(ang) * sp, vy: Math.sin(ang) * sp - 0.01, // slight upward bias
        now, life: lerp(lifeLo, lifeHi, this.rng()),
        size: lerp(sizeLo, sizeHi, this.rng()), hueIdx,
      });
      spawned++;
    }
    return spawned;
  }
  /** §5.1 emitter counts (High tier; pass tier spawnMult via opts.mult). */
  spawnAnchor(a, b, now, { mult = 1 } = {}) {
    const n = Math.round(22 * mult);
    const per = Math.round(8 * mult), along = Math.max(0, n - per * 2);
    let s = this._burst(a, per, now, { speedLo: 0.05, speedHi: 0.16, lifeLo: 450, lifeHi: 850, sizeLo: 1.8, sizeHi: 3.6 });
    s += this._burst(b, per, now, { speedLo: 0.05, speedHi: 0.16, lifeLo: 450, lifeHi: 850, sizeLo: 1.8, sizeHi: 3.6 });
    for (let i = 0; i < along; i++) {
      const t = 0.08 + 0.84 * this.rng();
      s += this._burst({ x: lerp(a.x, b.x, t), y: lerp(a.y, b.y, t) }, 1, now,
        { speedLo: 0.05, speedHi: 0.16, lifeLo: 450, lifeHi: 850, sizeLo: 1.8, sizeHi: 3.6 });
    }
    return s;
  }
  spawnPluck(point, velocity = 0.5, now = 0, { mult = 1, angle = null, strum = false } = {}) {
    const v = clamp01(velocity);
    const count = Math.round((14 + Math.round(20 * v)) * mult * (strum ? 0.7 : 1));
    return this._burst(point, count, now, {
      speedLo: 0.06 * (0.5 + v), speedHi: 0.22 * (0.5 + v),
      lifeLo: 400, lifeHi: 800, sizeLo: 1.6, sizeHi: 3.4,
      dirAngle: angle, cone: Math.PI / 3,
    });
  }
  spawnGrab(point, now, { mult = 1 } = {}) {
    return this._burst(point, Math.round(8 * mult), now,
      { speedLo: 0.03, speedHi: 0.09, lifeLo: 350, lifeHi: 600, sizeLo: 1.4, sizeHi: 2.6 });
  }
  spawnDelete(point, now, { mult = 1 } = {}) {
    return this._burst(point, Math.round(12 * mult), now,
      { speedLo: 0.04, speedHi: 0.12, lifeLo: 400, lifeHi: 700, sizeLo: 1.6, sizeHi: 3.0, hueIdx: 2 });
  }
  /** Continuous preview emission, rate 10+26·tension /s, fractional
   *  accumulator → frame-rate independent (§5.1, V-12). Returns spawned. */
  emitPreview(a, b, tension, dtMs, now, { mult = 1 } = {}) {
    if (!isPoint(a) || !isPoint(b) || !(dtMs > 0)) return 0;
    const rate = (10 + 26 * clamp01(tension)) * mult;
    this._previewAcc += rate * (dtMs / 1000);
    const n = Math.floor(this._previewAcc);
    this._previewAcc -= n;
    for (let i = 0; i < n; i++) {
      const t = 0.06 + 0.88 * this.rng();
      this._burst({ x: lerp(a.x, b.x, t), y: lerp(a.y, b.y, t) }, 1, now,
        { speedLo: 0.02, speedHi: 0.07, lifeLo: 500, lifeHi: 950, sizeLo: 1.6, sizeHi: 3.2 });
    }
    return n;
  }
  update(dtMs, now) {
    const dt = Math.max(0, dtMs) / 1000;
    if (dt > 0) {
      const drag = Math.exp(-PARTICLE.drag * dt);
      for (const p of this.particles) {
        if (!p.alive) continue;
        if (now - p.born >= p.life) { p.alive = false; continue; }
        p.vy -= PARTICLE.rise * dt;
        p.vx *= drag; p.vy *= drag;
        p.x += p.vx * dt; p.y += p.vy * dt;
      }
    } else {
      for (const p of this.particles) if (p.alive && now - p.born >= p.life) p.alive = false;
    }
    this._lastUpdate = now;
  }
  /** Idempotent per timestamp — renderScene calls this; integrator may too. */
  updateTo(now) {
    if (this._lastUpdate === now) return;
    const dt = this._lastUpdate === null ? 0 : now - this._lastUpdate;
    this.update(clamp(dt, 0, 100), now);
  }
  clear() { for (const p of this.particles) p.alive = false; this._previewAcc = 0; }
}

/** Alpha envelope: 60ms in, out over last 40%, twinkle (§5.2). */
export function particleAlpha(p, now, reducedMotion = false) {
  if (!p || p.alive === false || !(p.life > 0)) return 0;
  const age = now - p.born;
  if (age < 0 || age >= p.life) return 0;
  let a = Math.min(1, age / PARTICLE.fadeInMs);
  const remain = 1 - age / p.life;
  if (remain < 0.4) a *= remain / 0.4;
  const tw = reducedMotion ? 1 : 0.75 + 0.25 * Math.sin(now / 90 + (p.seed || 0) * 17);
  return PARTICLE.peakAlpha * a * tw;
}

// ---------------------------------------------------------------- trails (§6)
/** Ring buffer of fingertip points (stage units), speed-gated + expiring. */
export class TrailBuffer {
  constructor(capacity = 18) {
    this.capacity = capacity;
    this._pts = Array.from({ length: Math.max(1, capacity) }, () => ({ x: 0, y: 0, t: -Infinity }));
    this._head = 0; this._count = 0;
  }
  clear() { this._count = 0; this._head = 0; }
  /** speed in stage/s if known; ≤0.18 paints nothing. Gap >90ms clears. */
  push(point, now, speed = Infinity) {
    if (!isPoint(point) || this.capacity <= 0) return false;
    if (speed <= 0.18) return false;
    const last = this._count ? this._pts[(this._head - 1 + this.capacity) % this.capacity] : null;
    if (last && now - last.t > 90) this.clear();
    const slot = this._pts[this._head % this.capacity];
    slot.x = point.x; slot.y = point.y; slot.t = now;
    this._head = (this._head + 1) % this.capacity;
    this._count = Math.min(this._count + 1, this.capacity);
    return true;
  }
  /** Live points oldest→newest (age ≤220ms). */
  points(now) {
    const out = [];
    const start = (this._head - this._count + this.capacity) % this.capacity;
    for (let i = 0; i < this._count; i++) {
      const p = this._pts[(start + i) % this.capacity];
      if (now - p.t <= 220) out.push(p);
    }
    return out;
  }
}

// ---------------------------------------------------------------- skeleton (§9)
export const HAND_CONNECTIONS = [
  [0, 1], [1, 2], [2, 3], [3, 4],
  [0, 5], [5, 6], [6, 7], [7, 8],
  [5, 9], [9, 10], [10, 11], [11, 12],
  [9, 13], [13, 14], [14, 15], [15, 16],
  [13, 17], [17, 18], [18, 19], [19, 20],
  [0, 17],
];
/** Interpolated full↔elegant skeleton params (§9 table). */
export function skeletonParams(elegance, S = 1) {
  const e = clamp01(elegance);
  return {
    boneWidth: lerp(3, 1.5, e) * S, boneAlpha: lerp(0.95, 0.55, e),
    jointRadius: lerp(4, 2, e) * S, jointAlpha: lerp(1.0, 0.55, e),
    outlineAlpha: 0.35 * (1 - e),
  };
}

// ---------------------------------------------------------------- labels (§10 / strings §7.2)
export const LABEL_TIMING = { fadeInMs: 180, holdMs: 1400, fadeOutMs: 600,
                              pluckHoldMs: 500, pluckFadeOutMs: 400 };
/** Creation-label alpha at age ms (0 outside the lifecycle). */
export function creationLabelAlpha(ageMs) {
  const { fadeInMs, holdMs, fadeOutMs } = LABEL_TIMING;
  if (ageMs < 0) return 0;
  if (ageMs < fadeInMs) return easeOutCubic(ageMs / fadeInMs);
  if (ageMs < fadeInMs + holdMs) return 1;
  if (ageMs < fadeInMs + holdMs + fadeOutMs) return 1 - (ageMs - fadeInMs - holdMs) / fadeOutMs;
  return 0;
}
const _measureCache = new Map();
function measureCached(ctx, text, font) {
  const key = font + '|' + text;
  let w = _measureCache.get(key);
  if (w === undefined) {
    w = (typeof ctx.measureText === 'function' ? ctx.measureText(text).width : text.length * 8) || 0;
    if (_measureCache.size > 128) _measureCache.clear();
    _measureCache.set(key, w);
  }
  return w;
}
function roundRectPath(ctx, x, y, w, h, r) {
  const rr = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + rr, y);
  ctx.lineTo(x + w - rr, y); ctx.arcTo(x + w, y, x + w, y + rr, rr);
  ctx.lineTo(x + w, y + h - rr); ctx.arcTo(x + w, y + h, x + w - rr, y + h, rr);
  ctx.lineTo(x + rr, y + h); ctx.arcTo(x, y + h, x, y + h - rr, rr);
  ctx.lineTo(x, y + rr); ctx.arcTo(x, y, x + rr, y, rr);
  ctx.closePath();
}
/** Note-name pill centred at (cx,cy) px, clamped into the frame. */
export function drawLabelPill(ctx, cx, cy, text, { theme, alpha = 1, S = 1, danger = false, scale = 1, w = Infinity, h = Infinity } = {}) {
  if (!text || alpha <= 0.01) return false;
  const th = resolveTheme(theme);
  const fontPx = 13 * S * scale;
  const font = `600 ${fontPx}px system-ui, -apple-system, sans-serif`;
  ctx.font = font;
  const tw = measureCached(ctx, text, font);
  const padX = 7 * S * scale, padY = 3.5 * S * scale;
  const pw = tw + padX * 2, ph = fontPx + padY * 2;
  const x = clamp(cx - pw / 2, 8, Math.max(8, w - pw - 8));
  const y = clamp(cy - ph / 2, 8, Math.max(8, h - ph - 8));
  ctx.globalCompositeOperation = 'source-over';
  ctx.globalAlpha = clamp01(alpha);
  roundRectPath(ctx, x, y, pw, ph, 8 * S);
  ctx.fillStyle = th.labelBg; ctx.fill();
  ctx.strokeStyle = danger ? th.danger : th.labelBorder; ctx.lineWidth = 1; ctx.stroke();
  ctx.fillStyle = th.labelText;
  ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
  ctx.fillText(text, x + pw / 2, y + ph / 2 + 0.5);
  ctx.globalAlpha = 1;
  return true;
}

// ---------------------------------------------------------------- glow passes (§2)
export function glowPasses(tier, alpha, flash = 0, reducedMotion = false) {
  const tr = resolveTier(tier);
  const F = clamp01(flash);
  const flashCap = reducedMotion ? 0.3 : 1;
  if (tr.name === 'low') {
    return [
      { kind: 'halo', width: 7, alpha: 0.13 * alpha, composite: 'lighter', color: 'string' },
      { kind: 'core', width: 2.4 + 1.6 * F, alpha: 0.95 * alpha, composite: 'source-over', color: 'string' },
    ];
  }
  const haloBoost = 1 + 1.6 * F;
  const passes = [];
  if (tr.name === 'high') passes.push({ kind: 'halo', width: 15, alpha: 0.045 * alpha * haloBoost, composite: 'lighter', color: 'string' });
  passes.push({ kind: 'halo', width: 9, alpha: 0.085 * alpha * haloBoost, composite: 'lighter', color: 'string' });
  passes.push({ kind: 'halo', width: 5, alpha: 0.16 * alpha * haloBoost, composite: 'lighter', color: 'string' });
  passes.push({ kind: 'core', width: 2.6 + 2.2 * F, alpha: 0.92 * alpha, composite: 'source-over', color: 'string' });
  passes.push({ kind: 'centre', width: 1.1, alpha: 0.85 * alpha, composite: 'source-over', color: '#FFFFFF' });
  if (F > 0.01) passes.push({ kind: 'flash', width: 1.1 + 2.6 * F, alpha: 0.55 * F * alpha * flashCap, composite: 'lighter', color: '#FFFFFF' });
  return passes;
}

// Preallocated string-draw jobs (sampled once per frame, reused per pass).
const MAX_JOBS = 16, MAX_PTS = 49;
const _jobs = Array.from({ length: MAX_JOBS }, () => ({
  pts: new Float32Array(MAX_PTS * 2), count: 0, aPx: { x: 0, y: 0 }, bPx: { x: 0, y: 0 },
  color: '#fff', alpha: 1, flash: 0, lenPx: 0, str: null, preview: false,
  tooShort: false, shadow: false, id: 0, fading: false, createdAt: null,
}));

function prepareJob(job, str, a, b, env) {
  const { w, h, theme, tier, now, crop, damp } = env;
  job.aPx = stageToPx(a, w, h, crop);
  job.bPx = stageToPx(b, w, h, crop);
  job.lenPx = Math.hypot(job.bPx.x - job.aPx.x, job.bPx.y - job.aPx.y);
  const segments = segmentCount(job.lenPx, tier);
  const bend = env.stretch && isPoint(env.stretch.point)
    ? { pointPx: stageToPx(env.stretch.point, w, h, crop), t: env.stretch.t }
    : null;
  job.count = sampleStringPoints(job.aPx, job.bPx, env.preview ? null : str, now, segments, Math.min(w, h), job.pts, bend);
  job.stretch = bend ? env.stretch : null;
  const tension = Number.isFinite(env.tension) ? env.tension
    : (str && Number.isFinite(str.tension) ? str.tension : tensionFor(a, b));
  job.color = tensionLUTColor(theme, tension);
  job.tension = tension;
  job.str = str; job.preview = !!env.preview; job.tooShort = !!env.tooShort;
  job.id = (str && str.id) || env.index || 0;
  job.fading = !!(str && str.fading);
  job.createdAt = str && Number.isFinite(str.createdAt) ? str.createdAt : null;
  job.flash = !env.preview && str && typeof str.vibrationLevel === 'function'
    ? clamp01(str.vibrationLevel(now)) : 0;
  // Stretch glow grows with ratio (visual tension).
  if (job.stretch) {
    job.flash = Math.max(job.flash, clamp01(((env.stretch.ratio ?? 1) - 1) * 1.6));
  }
  // Base alpha (§2.1): anchored opacity × creation pop × damp; preview 0.95/0.45.
  let alpha;
  if (env.preview) alpha = env.tooShort ? 0.45 : 0.95;
  else {
    alpha = str && typeof str.opacityAt === 'function' ? clamp01(str.opacityAt(now))
      : clamp01(str && Number.isFinite(str.opacity) ? str.opacity : 1);
    if (job.createdAt !== null) {
      const age = now - job.createdAt;
      if (age < 0) alpha = 0;                       // staggered preset spawn
      else if (age < 180) alpha *= easeOutCubic(age / 180);
    }
    if (damp > 0) alpha *= lerp(1, 0.55, clamp01(damp));
    // Idle breathing ±0.05 / 4.8s (medium+ shimmer substitute, §5.4)
    if (!env.reducedMotion && !job.fading && tier.shimmer !== 'off' && job.flash <= 0.1) {
      alpha *= 1 + 0.05 * Math.sin((now / 4800) * Math.PI * 2 + job.id * 1.7);
    }
  }
  job.alpha = clamp01(alpha * (env.alphaScale ?? 1));
  job.shadow = false;
  return job;
}

function strokeJob(ctx, job, pass, S) {
  if (job.alpha <= 0.003 || job.count < 2) return;
  ctx.globalCompositeOperation = pass.composite;
  ctx.globalAlpha = clamp01(pass.alpha);
  ctx.strokeStyle = pass.color === 'string' ? job.color : pass.color;
  ctx.lineWidth = Math.max(0.5, pass.width * S);
  ctx.beginPath();
  ctx.moveTo(job.pts[0], job.pts[1]);
  for (let i = 1; i < job.count; i++) ctx.lineTo(job.pts[i * 2], job.pts[i * 2 + 1]);
  ctx.stroke();
}

/** Draw one string (standalone; renderScene uses the pass-major path).
 *  geom: {a,b} stage points, or a HarpString. Returns job info. */
export function drawString(ctx, geom, opts = {}) {
  const w = opts.w ?? 390, h = opts.h ?? 844;
  const theme = resolveTheme(opts.theme), tier = resolveTier(opts.tier ?? opts.qualityTier);
  const now = opts.now ?? Date.now(), S = opts.S ?? scaleFor(w, h);
  const str = geom && (typeof geom.displacementAt === 'function' || geom.createdAt !== undefined) ? geom : null;
  const a = geom.a, b = geom.b;
  if (!ctx || !isPoint(a) || !isPoint(b)) return null;
  const job = prepareJob(_jobs[MAX_JOBS - 1], str, a, b, {
    w, h, theme, tier, now, crop: opts.crop, damp: opts.damp || 0,
    preview: opts.preview, tooShort: opts.tooShort, tension: opts.tension ?? geom.tension,
    alphaScale: opts.alphaScale, reducedMotion: opts.reducedMotion, index: opts.index,
  });
  ctx.lineCap = 'round'; ctx.lineJoin = 'round';
  const passes = glowPasses(tier, job.alpha, job.flash, opts.reducedMotion);
  for (const pass of passes) {
    const useShadow = opts.shadow && pass.kind === 'core' && tier.shadowBudget > 0;
    if (useShadow) { ctx.shadowColor = job.color; ctx.shadowBlur = 18; ctx.shadowOffsetX = 0; ctx.shadowOffsetY = 0; }
    strokeJob(ctx, job, pass, S);
    if (useShadow) ctx.shadowBlur = 0;
  }
  if (opts.ticks) drawTicks(ctx, job, { theme, S, tooShort: opts.tooShort, tickMode: opts.tickMode, alpha: opts.tickAlpha });
  if (opts.endpoints !== false) drawEndpoints(ctx, [job], { theme, S, now, reducedMotion: opts.reducedMotion });
  ctx.globalAlpha = 1; ctx.globalCompositeOperation = 'source-over';
  return { lenPx: job.lenPx, color: job.color, alpha: job.alpha, flash: job.flash, passes: passes.length };
}

/** Batched ticks: ≤2 strokes (minor + major/current). Anchor = job.aPx. */
export function drawTicks(ctx, job, { theme, S = 1, tooShort = false, tickMode = 'degree', alpha = null } = {}) {
  const th = resolveTheme(theme);
  const dx = job.bPx.x - job.aPx.x, dy = job.bPx.y - job.aPx.y;
  const lenPx = Math.hypot(dx, dy);
  if (lenPx < 8) return 0;
  const ux = dx / lenPx, uy = dy / lenPx, px = -uy, py = ux;
  let ticks;
  if (tickMode === 'ruler') {
    const count = rulerTickCount(lenPx, S);
    ticks = Array.from({ length: count }, (_, i) => ({ t: (i + 1) / (count + 1), current: i % 4 === 3 }));
  } else {
    const a = job.str ? job.str.a : null, b = job.str ? job.str.b : null;
    const lengthStage = a && b ? Math.hypot(b.x - a.x, b.y - a.y) : lenPx / Math.max(1, job.minDim || lenPx);
    ticks = degreeTickTs(lengthStage);
  }
  if (!ticks.length) return 0;
  ctx.globalCompositeOperation = 'lighter';
  ctx.lineCap = 'round';
  for (const majorPass of [false, true]) {
    const group = ticks.filter((t) => !!t.current === majorPass);
    if (!group.length) continue;
    const half = (majorPass ? 11 : 7) * S / 2;
    ctx.strokeStyle = tooShort ? th.danger : '#FFFFFF';
    ctx.globalAlpha = alpha !== null ? alpha : (tooShort ? 0.7 : majorPass ? 0.9 : 0.5);
    ctx.lineWidth = (majorPass ? 2 : 1.6) * S;
    ctx.beginPath();
    for (const tick of group) {
      const cx = job.aPx.x + dx * tick.t, cy = job.aPx.y + dy * tick.t;
      ctx.moveTo(cx - px * half, cy - py * half);
      ctx.lineTo(cx + px * half, cy + py * half);
    }
    ctx.stroke();
  }
  ctx.globalAlpha = 1;
  return ticks.length;
}

// ------------------------------------------------- vignette / endpoint sprite
const _vignetteCache = new Map();
const _spriteCache = new Map();
function makeCanvas(w, h) {
  if (typeof document === 'undefined' || !document.createElement) return null;
  try { const c = document.createElement('canvas'); c.width = w; c.height = h; return c; }
  catch { return null; }
}
function vignetteImage(w, h, theme, demo) {
  const key = `${w}x${h}|${theme.name}|${demo ? 'demo' : 'live'}`;
  let img = _vignetteCache.get(key);
  if (img) return img;
  const canvas = makeCanvas(Math.max(2, Math.round(w)), Math.max(2, Math.round(h)));
  if (!canvas) return null;
  const c = canvas.getContext('2d');
  if (!c) return null;
  if (demo) {
    const g = c.createLinearGradient(0, 0, 0, h);
    g.addColorStop(0, theme.bgTop); g.addColorStop(1, theme.bgBottom);
    c.fillStyle = g; c.fillRect(0, 0, w, h);
  }
  const r1 = 0.95 * Math.max(w, h);
  const g = c.createRadialGradient(w / 2, h * 0.46, 0.42 * Math.max(w, h), w / 2, h * 0.46, r1);
  g.addColorStop(0, 'rgba(0,0,0,0)');
  // edge colour at 25% of final alpha for the 0.55 stop (§7)
  g.addColorStop(0.55, theme.vignetteEdge.replace(/([\d.]+)\)$/, (_, a) => `${(parseFloat(a) * 0.25).toFixed(3)})`));
  g.addColorStop(1, theme.vignetteEdge);
  c.fillStyle = g; c.fillRect(0, 0, w, h);
  if (_vignetteCache.size > 8) _vignetteCache.clear();
  _vignetteCache.set(key, canvas);
  return canvas;
}
function endpointSprite(theme) {
  let img = _spriteCache.get(theme.name);
  if (img) return img;
  const canvas = makeCanvas(128, 128);
  if (!canvas) return null;
  const c = canvas.getContext('2d');
  if (!c) return null;
  const g = c.createRadialGradient(64, 64, 0, 64, 64, 64);
  g.addColorStop(0, hexToRgba(theme.endpointGlow, 0.85));
  g.addColorStop(0.35, hexToRgba(theme.endpointGlow, 0.25));
  g.addColorStop(1, hexToRgba(theme.endpointGlow, 0));
  c.fillStyle = g; c.fillRect(0, 0, 128, 128);
  _spriteCache.set(theme.name, canvas);
  return canvas;
}

/** Vignette (+ demo bg). One drawImage in browser; cached-gradient fallback. */
export function drawVignette(ctx, w, h, theme, { demo = false } = {}) {
  const th = resolveTheme(theme);
  const img = vignetteImage(w, h, th, demo);
  ctx.globalCompositeOperation = 'source-over'; ctx.globalAlpha = 1;
  if (img && typeof ctx.drawImage === 'function') { ctx.drawImage(img, 0, 0, w, h); return 'image'; }
  if (demo && typeof ctx.createLinearGradient === 'function') {
    const lg = ctx.createLinearGradient(0, 0, 0, h);
    lg.addColorStop(0, th.bgTop); lg.addColorStop(1, th.bgBottom);
    ctx.fillStyle = lg; ctx.fillRect(0, 0, w, h);
  }
  if (typeof ctx.createRadialGradient === 'function') {
    const g = ctx.createRadialGradient(w / 2, h * 0.46, 0.42 * Math.max(w, h), w / 2, h * 0.46, 0.95 * Math.max(w, h));
    g.addColorStop(0, 'rgba(0,0,0,0)');
    g.addColorStop(0.55, th.vignetteEdge.replace(/([\d.]+)\)$/, (_, a) => `${(parseFloat(a) * 0.25).toFixed(3)})`));
    g.addColorStop(1, th.vignetteEdge);
    ctx.fillStyle = g; ctx.fillRect(0, 0, w, h);
  }
  return 'gradient';
}

/** Endpoint glow sprites + rings + core dots, batched (§4). */
export function drawEndpoints(ctx, jobs, { theme, S = 1, now = 0, reducedMotion = false, damp = 0, highlight = null } = {}) {
  const th = resolveTheme(theme);
  const sprite = endpointSprite(th);
  const ends = [];
  for (const job of jobs) {
    if (job.alpha <= 0.003) continue;
    ends.push({ p: job.aPx, job }, { p: job.bPx, job });
  }
  if (!ends.length) return 0;
  // glow sprites (lighter); fallback = 3 batched layered-circle fills total
  ctx.globalCompositeOperation = 'lighter';
  const glowOf = ({ p, job }) => {
    const isHi = highlight && Math.abs(p.x - highlight.x) < 1 && Math.abs(p.y - highlight.y) < 1;
    const pulse = reducedMotion ? 0.65 : 0.55 + 0.2 * Math.sin(now / 900 + job.id * 1.7);
    return { dia: 52 * S * (1 + 0.35 * job.flash) * (isHi ? 1.5 : 1),
             alpha: clamp01(pulse * job.alpha * lerp(1, 0.15, clamp01(damp))) };
  };
  if (sprite && typeof ctx.drawImage === 'function') {
    for (const e of ends) {
      const g = glowOf(e);
      ctx.globalAlpha = g.alpha;
      ctx.drawImage(sprite, e.p.x - g.dia / 2, e.p.y - g.dia / 2, g.dia, g.dia);
    }
  } else {
    ctx.fillStyle = th.endpointGlow;
    for (const [r, a] of [[0.5, 0.10], [0.3, 0.16], [0.16, 0.28]]) {
      ctx.beginPath();
      let maxA = 0;
      for (const e of ends) {
        const g = glowOf(e); maxA = Math.max(maxA, g.alpha);
        ctx.moveTo(e.p.x + g.dia * r, e.p.y);
        ctx.arc(e.p.x, e.p.y, g.dia * r, 0, Math.PI * 2);
      }
      ctx.globalAlpha = clamp01(maxA * a * 3);
      ctx.fill();
    }
  }
  // rings grouped by colour (source-over)
  ctx.globalCompositeOperation = 'source-over';
  const byColor = new Map();
  for (const e of ends) {
    if (!byColor.has(e.job.color)) byColor.set(e.job.color, []);
    byColor.get(e.job.color).push(e);
  }
  for (const [color, group] of byColor) {
    ctx.strokeStyle = color; ctx.lineWidth = 1.8 * S;
    ctx.beginPath();
    for (const { p } of group) { ctx.moveTo(p.x + 7 * S, p.y); ctx.arc(p.x, p.y, 7 * S, 0, Math.PI * 2); }
    ctx.globalAlpha = 0.9 * Math.max(...group.map((e) => e.job.alpha));
    ctx.stroke();
  }
  // creation pop rings (6→16px, 300ms)
  for (const job of jobs) {
    if (job.preview || job.createdAt === null || reducedMotion) continue;
    const age = now - job.createdAt;
    if (age < 0 || age > 300) continue;
    const k = age / 300;
    ctx.strokeStyle = job.color; ctx.lineWidth = 1.6 * S;
    ctx.globalAlpha = 0.7 * (1 - k) * job.alpha;
    for (const p of [job.aPx, job.bPx]) {
      ctx.beginPath(); ctx.arc(p.x, p.y, lerp(6, 16, easeOutCubic(k)) * S, 0, Math.PI * 2); ctx.stroke();
    }
  }
  // white core dots, one fill + one outline stroke
  ctx.fillStyle = '#FFFFFF';
  ctx.beginPath();
  for (const { p } of ends) { ctx.moveTo(p.x + 3.2 * S, p.y); ctx.arc(p.x, p.y, 3.2 * S, 0, Math.PI * 2); }
  ctx.globalAlpha = 0.95; ctx.fill();
  ctx.strokeStyle = 'rgba(0,0,0,0.35)'; ctx.lineWidth = 1; ctx.globalAlpha = 0.8; ctx.stroke();
  ctx.globalAlpha = 1;
  return ends.length;
}

// ---------------------------------------------------------------- skeleton
export function drawSkeleton(ctx, hands, { theme, S = 1, w, h, crop, elegance = 0, now = 0 } = {}) {
  const th = resolveTheme(theme);
  const prm = skeletonParams(elegance, S);
  let drawn = 0;
  ctx.lineCap = 'round'; ctx.lineJoin = 'round';
  for (const hand of hands || []) {
    const lm = hand && hand.landmarks;
    if (!lm || lm.length < 21) continue;
    const pts = lm.map((p) => (isPoint(p) ? stageToPx(p, w, h, crop) : null));
    if (pts.some((p) => !p)) continue;
    ctx.globalCompositeOperation = 'source-over';
    ctx.strokeStyle = th.skeletonBone; ctx.lineWidth = prm.boneWidth;
    ctx.globalAlpha = prm.boneAlpha;
    ctx.beginPath();
    for (const [i, j] of HAND_CONNECTIONS) { ctx.moveTo(pts[i].x, pts[i].y); ctx.lineTo(pts[j].x, pts[j].y); }
    ctx.stroke();
    // joints: one batched fill per hand (§9 — never 21 fills)
    ctx.fillStyle = th.skeletonJoint; ctx.globalAlpha = prm.jointAlpha;
    ctx.beginPath();
    for (const p of pts) { ctx.moveTo(p.x + prm.jointRadius, p.y); ctx.arc(p.x, p.y, prm.jointRadius, 0, Math.PI * 2); }
    ctx.fill();
    if (prm.outlineAlpha > 0.02) {
      ctx.strokeStyle = `rgba(0,0,0,${prm.outlineAlpha.toFixed(3)})`;
      ctx.lineWidth = 1; ctx.globalAlpha = 1; ctx.stroke();
    }
    drawn++;
  }
  ctx.globalAlpha = 1;
  return drawn;
}

/** Pulsing pinch ring at a px point (§4 — never fades with elegance). */
export function drawPinchRing(ctx, pPx, { theme, S = 1, now = 0, reducedMotion = false, radius = null } = {}) {
  const th = resolveTheme(theme);
  const r = radius !== null ? radius : (8 + (reducedMotion ? 0 : 1.5 * Math.sin(now / 160))) * S;
  ctx.globalCompositeOperation = 'source-over';
  ctx.strokeStyle = th.pinchRing; ctx.lineWidth = 2 * S; ctx.globalAlpha = 0.95;
  ctx.beginPath(); ctx.arc(pPx.x, pPx.y, r, 0, Math.PI * 2); ctx.stroke();
  ctx.globalAlpha = 1;
  return r;
}

/** Delete-hold progress ring (§6.3 strings): white→pink→danger arc. */
export function drawDeleteRing(ctx, pPx, progress, { theme, S = 1 } = {}) {
  const th = resolveTheme(theme);
  const p = clamp01(progress);
  const r = 17 * S;
  ctx.globalCompositeOperation = 'source-over';
  ctx.lineCap = 'round';
  ctx.strokeStyle = '#FFFFFF'; ctx.globalAlpha = 0.25; ctx.lineWidth = 3 * S;
  ctx.beginPath(); ctx.arc(pPx.x, pPx.y, r, 0, Math.PI * 2); ctx.stroke();
  const color = p < 0.5 ? tensionColorForTheme({ ramp: [{ t: 0, hex: '#FFFFFF', rgb: [255, 255, 255] }, { t: 1, hex: '#FF50B4', rgb: [255, 80, 180] }] }, p * 2)
    : th.danger;
  ctx.strokeStyle = color; ctx.globalAlpha = 1; ctx.lineWidth = (p >= 0.8 ? 4 : 3) * S;
  ctx.beginPath();
  ctx.arc(pPx.x, pPx.y, r, -Math.PI / 2, -Math.PI / 2 + p * Math.PI * 2);
  ctx.stroke();
  ctx.globalAlpha = 1;
  return p;
}

// ---------------------------------------------------------------- sparkles / trails draw
/** Alpha-banded sparkle draw: ≤8 fills for normal particles (§5.3). */
export function drawSparkles(ctx, sparkles, { theme, S = 1, w, h, crop, now = 0, reducedMotion = false } = {}) {
  const th = resolveTheme(theme);
  const list = !sparkles ? [] : sparkles instanceof ParticlePool ? sparkles.particles
    : Array.isArray(sparkles) ? sparkles : sparkles.particles || [];
  const colors = [th.sparkle, '#FFFFFF', th.danger];
  const buckets = new Map(); // key colourIdx*4+band → particle refs
  for (const p of list) {
    if (!p || p.alive === false || !Number.isFinite(p.x)) continue;
    const a = p.life ? particleAlpha(p, now, reducedMotion)
      : clamp01(p.alpha ?? 0.8);
    if (a <= 0.01) continue;
    const band = Math.min(3, Math.floor(a * 4));
    const key = (p.hueIdx || 0) * 4 + band;
    if (!buckets.has(key)) buckets.set(key, []);
    buckets.get(key).push({ p, a });
  }
  if (!buckets.size) return 0;
  ctx.globalCompositeOperation = 'lighter';
  let fills = 0;
  for (const [key, group] of buckets) {
    const hueIdx = Math.floor(key / 4), band = key % 4;
    ctx.fillStyle = colors[hueIdx] || colors[0];
    ctx.globalAlpha = (band + 0.5) / 4;
    ctx.beginPath();
    for (const { p } of group) {
      const c = stageToPx(p, w, h, crop);
      const tw = reducedMotion ? 1 : 0.7 + 0.3 * (0.75 + 0.25 * Math.sin(now / 90 + (p.seed || 0) * 17));
      const r = (p.size || 2.4) * S * tw, ri = r * 0.32;
      ctx.moveTo(c.x, c.y - r); ctx.lineTo(c.x + ri, c.y - ri);
      ctx.lineTo(c.x + r, c.y); ctx.lineTo(c.x + ri, c.y + ri);
      ctx.lineTo(c.x, c.y + r); ctx.lineTo(c.x - ri, c.y + ri);
      ctx.lineTo(c.x - r, c.y); ctx.lineTo(c.x - ri, c.y - ri);
      ctx.closePath();
    }
    ctx.fill(); fills++;
  }
  ctx.globalAlpha = 1;
  return fills;
}

/** Fingertip trails: tapered segments, age-faded (§6). Low/reduced = off. */
export function drawTrails(ctx, trails, { theme, S = 1, w, h, crop, now = 0, tier, reducedMotion = false } = {}) {
  const tr = resolveTier(tier);
  if (!trails || reducedMotion || tr.trailPoints === 0) return 0;
  const th = resolveTheme(theme);
  ctx.globalCompositeOperation = 'lighter';
  ctx.lineCap = 'round'; ctx.lineJoin = 'round';
  ctx.strokeStyle = th.trail;
  let strokes = 0;
  for (const trail of trails) {
    const raw = trail instanceof TrailBuffer ? trail.points(now)
      : Array.isArray(trail) ? trail : trail.points || [];
    const pts = raw.filter((p) => isPoint(p) && (p.t === undefined || now - p.t <= 220))
      .slice(-tr.trailPoints);
    if (pts.length < 2) continue;
    for (let i = 1; i < pts.length; i++) {
      const k = i / (pts.length - 1);
      const ageFade = pts[i].t === undefined ? 1 : clamp01(1 - (now - pts[i].t) / 220);
      ctx.globalAlpha = 0.34 * k * ageFade;
      ctx.lineWidth = lerp(1, 3.4, k) * S;
      const a = stageToPx(pts[i - 1], w, h, crop), b = stageToPx(pts[i], w, h, crop);
      ctx.beginPath(); ctx.moveTo(a.x, a.y); ctx.lineTo(b.x, b.y); ctx.stroke();
      strokes++;
    }
  }
  ctx.globalAlpha = 1;
  return strokes;
}

// ---------------------------------------------------------------- main scene
export function renderScene(ctx, w, h, state = {}) {
  if (!ctx || !(w > 0) || !(h > 0)) return false;
  const theme = resolveTheme(state.theme);
  const tier = resolveTier(state.qualityTier ?? state.tier);
  const now = Number.isFinite(state.now) ? state.now : Date.now();
  const S = scaleFor(w, h);
  const crop = state.crop || null;
  const reduced = !!state.reducedMotion;
  const beauty = !!state.beauty;
  const damp = clamp01(state.damp || 0);
  const strings = Array.isArray(state.strings) ? state.strings : [];
  const preview = state.preview && isPoint(state.preview.a) && isPoint(state.preview.b)
    ? state.preview : null;

  ctx.lineCap = 'round'; ctx.lineJoin = 'round';
  ctx.shadowBlur = 0;

  // 1–3. background / dim wash / vignette
  const demo = state.background === 'demo' || state.demo === true;
  if (demo) {
    drawVignette(ctx, w, h, theme, { demo: true });
  } else {
    const dim = state.dimAlpha !== undefined ? state.dimAlpha : 0.12;
    if (dim > 0) {
      ctx.globalCompositeOperation = 'source-over';
      ctx.globalAlpha = 1; ctx.fillStyle = `rgba(0,0,0,${clamp01(dim)})`;
      ctx.fillRect(0, 0, w, h);
    }
    drawVignette(ctx, w, h, theme, { demo: false });
  }

  // 4. fingertip trails (under strings)
  drawTrails(ctx, state.trails, { theme, S, w, h, crop, now, tier, reducedMotion: reduced });

  // 5. skeleton (hidden in Beauty / off; auto fades by elegance, full = video)
  const skeletonMode = state.skeletonMode || 'auto';
  if (!beauty && skeletonMode !== 'off' && Array.isArray(state.hands)) {
    const elegance = skeletonMode === 'full' ? 0 : clamp01(state.elegance ?? 0);
    drawSkeleton(ctx, state.hands, { theme, S, w, h, crop, elegance, now });
  }

  // 6–7. strings + preview, pass-major (halos lighter → core source-over)
  const jobs = [];
  let ji = 0;
  const grab = state.grab && state.grab.string ? state.grab : null;
  const stretch = state.stretch && state.stretch.string && isPoint(state.stretch.point)
    ? state.stretch : null;
  for (const str of strings.slice(0, MAX_JOBS - 1)) {
    if (!str || !isPoint(str.a) || !isPoint(str.b)) continue;
    const isStretched = stretch && stretch.string === str;
    const job = prepareJob(_jobs[ji++], str, str.a, str.b, {
      w, h, theme, tier, now, crop, damp, reducedMotion: reduced,
      alphaScale: (grab && grab.string !== str) || (stretch && !isStretched) ? 0.7 : 1,
      stretch: isStretched ? stretch : null,
      tension: isStretched && Number.isFinite(stretch.tension) ? stretch.tension : undefined,
    });
    job.minDim = Math.min(w, h);
    if (job.alpha > 0.003) jobs.push(job);
  }
  let previewJob = null;
  if (preview) {
    previewJob = prepareJob(_jobs[ji++], preview, preview.a, preview.b, {
      w, h, theme, tier, now, crop, damp: 0, preview: true,
      tooShort: preview.tooShort, tension: preview.tension, reducedMotion: reduced,
    });
    previewJob.minDim = Math.min(w, h);
    jobs.push(previewJob);
  }
  // shadowBlur ration (§2.2): High only, ≤2 — preview core + freshest pluck.
  if (tier.shadowBudget > 0) {
    let budget = tier.shadowBudget;
    if (previewJob && !preview.tooShort && budget > 0) { previewJob.shadow = true; budget--; }
    let freshest = null;
    for (const job of jobs) {
      if (!job.preview && job.flash > 0.35 && (!freshest || job.flash > freshest.flash)) freshest = job;
    }
    if (freshest && budget > 0) freshest.shadow = true;
  }
  for (const job of jobs) job.passes = glowPasses(tier, job.alpha, job.flash, reduced);
  const passCount = Math.max(0, ...jobs.map((j) => j.passes.length));
  for (let pi = 0; pi < passCount; pi++) {
    for (const job of jobs) {
      const pass = job.passes[pi];
      if (!pass) continue;
      const useShadow = job.shadow && pass.kind === 'core';
      if (useShadow) {
        ctx.shadowColor = job.color; ctx.shadowBlur = 18;
        ctx.shadowOffsetX = 0; ctx.shadowOffsetY = 0;
      }
      strokeJob(ctx, job, pass, S);
      if (useShadow) ctx.shadowBlur = 0;
    }
  }

  // 8. ticks (preview + grabbed re-tune; anchored fade handled via alpha)
  if (previewJob) {
    drawTicks(ctx, previewJob, { theme, S, tooShort: preview.tooShort, tickMode: preview.tickMode });
  }
  // Opt-in faint persistent ticks on anchored strings (piece-strings §7.1
  // alpha 0.18); default off per piece-visuals §3 (idle strings stay clean).
  if (state.anchoredTicks && !beauty) {
    for (const job of jobs) if (!job.preview && !job.fading) drawTicks(ctx, job, { theme, S, alpha: 0.18 });
  }
  if (grab) {
    const job = jobs.find((j) => j.str === grab.string);
    if (job) {
      // ticks measured from the fixed endpoint: flip job ends if grabbing 'a'
      const tickJob = grab.end === 'a'
        ? { ...job, aPx: job.bPx, bPx: job.aPx, str: { a: grab.string.b, b: grab.string.a } }
        : job;
      drawTicks(ctx, tickJob, { theme, S });
    }
  }

  // idle shimmer segment (§5.4, High tier; Beauty keeps it)
  if (tier.shimmer === 'segment' && !reduced && damp < 0.5) {
    ctx.globalCompositeOperation = 'lighter';
    ctx.strokeStyle = '#FFFFFF'; ctx.lineWidth = 4.5 * S;
    for (const job of jobs) {
      if (job.preview || job.fading || job.flash > 0.1 || job.alpha <= 0.003) continue;
      const c = ((now / 3600 + job.id * 0.37) % 1 + 1) % 1;
      const lo = c - 0.09, hi = c + 0.09;
      if (hi < 0 || lo > 1) continue;
      ctx.globalAlpha = 0.16 * Math.sin(Math.PI * clamp01(c)) * job.alpha;
      ctx.beginPath();
      let started = false;
      for (let i = 0; i < job.count; i++) {
        const t = i / (job.count - 1);
        if (t < lo || t > hi) continue;
        if (!started) { ctx.moveTo(job.pts[i * 2], job.pts[i * 2 + 1]); started = true; }
        else ctx.lineTo(job.pts[i * 2], job.pts[i * 2 + 1]);
      }
      if (started) ctx.stroke();
    }
    ctx.globalAlpha = 1;
  }

  // 9. endpoints + pinch rings + grab/delete feedback
  let highlightPx = null;
  const candidate = state.grabCandidate || null;
  const candidatePoint = candidate
    ? (candidate.point || (candidate.string ? candidate.string[candidate.end || 'a'] : null)) : null;
  if (isPoint(candidatePoint)) highlightPx = stageToPx(candidatePoint, w, h, crop);
  drawEndpoints(ctx, jobs, { theme, S, now, reducedMotion: reduced, damp, highlight: highlightPx });
  if (highlightPx) drawPinchRing(ctx, highlightPx, { theme, S, now, reducedMotion: reduced, radius: 14 * S });
  if (grab) {
    const p = grab.string[grab.end || 'b'];
    if (isPoint(p)) drawPinchRing(ctx, stageToPx(p, w, h, crop), { theme, S, now, reducedMotion: reduced, radius: 14 * S });
  }
  if (stretch) {
    drawPinchRing(ctx, stageToPx(stretch.point, w, h, crop),
      { theme, S, now, reducedMotion: reduced, radius: 14 * S });
  }
  if (Array.isArray(state.hands)) {
    for (const hand of state.hands) {
      if (!hand || !hand.pinching) continue;
      const pp = hand.pinchPoint
        || (hand.landmarks && isPoint(hand.landmarks[4]) && isPoint(hand.landmarks[8])
          ? { x: (hand.landmarks[4].x + hand.landmarks[8].x) / 2,
              y: (hand.landmarks[4].y + hand.landmarks[8].y) / 2 } : null);
      if (isPoint(pp)) drawPinchRing(ctx, stageToPx(pp, w, h, crop), { theme, S, now, reducedMotion: reduced });
    }
  }
  const del = state.deleteProgress || state.delete || null;
  if (del && Number.isFinite(del.progress)) {
    const dp = del.point || del.midpoint
      || (del.string ? { x: (del.string.a.x + del.string.b.x) / 2, y: (del.string.a.y + del.string.b.y) / 2 } : null);
    if (isPoint(dp)) drawDeleteRing(ctx, stageToPx(dp, w, h, crop), del.progress, { theme, S });
  }

  // 10. sparkles
  if (state.sparkles instanceof ParticlePool) state.sparkles.updateTo(now);
  drawSparkles(ctx, state.sparkles, { theme, S, w, h, crop, now, reducedMotion: reduced });

  // 11. note labels
  if (state.labels !== false) {
    const labelJobs = [];
    if (Array.isArray(state.labels)) {
      for (const l of state.labels) {
        const text = l && (l.text || l.noteName);
        const pt = l && (l.point || (Number.isFinite(l.x) ? l : null));
        if (text && isPoint(pt)) {
          labelJobs.push({ text, pt, alpha: l.alpha ?? 0.95, danger: !!l.danger, scale: l.scale || 1, aPx: null, bPx: null });
        }
      }
    } else {
      if (preview) {
        labelJobs.push({
          text: preview.tooShort ? 'pull further' : preview.noteName,
          aPx: previewJob.aPx, bPx: previewJob.bPx, alpha: 0.9, danger: !!preview.tooShort,
        });
      }
      if (stretch && stretch.noteName) {
        labelJobs.push({ text: stretch.noteName, pt: stretch.point, alpha: 0.95 });
      }
      const anchored = [];
      for (const job of jobs) {
        if (job.preview || !job.str) continue;
        if (stretch && stretch.string === job.str) continue; // bent label above
        const name = job.str.noteName || job.str.label;
        if (!name) continue;
        let alpha = 0;
        if (grab && grab.string === job.str) alpha = 0.95;
        else if (job.createdAt !== null) alpha = creationLabelAlpha(now - job.createdAt);
        if (alpha <= 0 && Number.isFinite(job.str.pluckedAt)) {
          const pa = now - job.str.pluckedAt;
          const total = LABEL_TIMING.pluckHoldMs + LABEL_TIMING.pluckFadeOutMs;
          if (pa >= 0 && pa < total) alpha = 0.85 * (pa < LABEL_TIMING.pluckHoldMs ? 1 : 1 - (pa - LABEL_TIMING.pluckHoldMs) / LABEL_TIMING.pluckFadeOutMs);
        }
        if (alpha > 0.01) anchored.push({ text: name, aPx: job.aPx, bPx: job.bPx, alpha, createdAt: job.createdAt || 0 });
      }
      anchored.sort((x, y) => y.createdAt - x.createdAt);
      labelJobs.push(...anchored.slice(0, 3)); // max 3 concurrent (strings §1.3)
    }
    const placed = [];
    for (const l of labelJobs) {
      if (!l.text) continue;
      let cx, cy;
      if (l.pt) { const p = stageToPx(l.pt, w, h, crop); cx = p.x; cy = p.y; }
      else {
        const mx = (l.aPx.x + l.bPx.x) / 2, my = (l.aPx.y + l.bPx.y) / 2;
        const dx = l.bPx.x - l.aPx.x, dy = l.bPx.y - l.aPx.y;
        const len = Math.hypot(dx, dy) || 1;
        let px = -dy / len, py = dx / len;
        // offset toward screen centre; through-centre → upward (§10)
        if ((w / 2 - mx) * px + (h / 2 - my) * py < 0) { px = -px; py = -py; }
        if (Math.abs(w / 2 - mx) < 4 && Math.abs(h / 2 - my) < 4) { px = 0; py = -1; }
        let off = 20 * S;
        cx = mx + px * off; cy = my + py * off;
        if (placed.some((q) => Math.hypot(q.x - cx, q.y - cy) < 36 * S)) {
          off += 22 * S; cx = mx + px * off; cy = my + py * off; // one nudge (§10)
        }
      }
      drawLabelPill(ctx, cx, cy, l.text, { theme, alpha: l.alpha, S, danger: l.danger, scale: l.scale, w, h });
      placed.push({ x: cx, y: cy });
    }
  }

  // crop framing guide: dim outside the stage-space rect
  if (crop && Number.isFinite(crop.w) && Number.isFinite(crop.h)) {
    const x0 = (crop.x || 0) * w, y0 = (crop.y || 0) * h;
    const x1 = x0 + crop.w * w, y1 = y0 + crop.h * h;
    ctx.globalCompositeOperation = 'source-over'; ctx.globalAlpha = 1;
    ctx.fillStyle = 'rgba(0,0,0,0.45)';
    ctx.fillRect(0, 0, w, y0); ctx.fillRect(0, y1, w, h - y1);
    ctx.fillRect(0, y0, x0, y1 - y0); ctx.fillRect(x1, y0, w - x1, y1 - y0);
    ctx.strokeStyle = 'rgba(255,255,255,0.35)'; ctx.lineWidth = 1;
    ctx.beginPath(); ctx.moveTo(x0, y0); ctx.lineTo(x1, y0); ctx.lineTo(x1, y1);
    ctx.lineTo(x0, y1); ctx.closePath(); ctx.stroke();
  }

  ctx.globalAlpha = 1;
  ctx.globalCompositeOperation = 'source-over';
  ctx.shadowBlur = 0;
  return true;
}

export default renderScene;

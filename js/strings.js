// AirHarp — string model: collection, tension colour, vibration, cooldown.
// Pure, no DOM/WebAudio. Coordinates normalised stage space 0..1, points {x, y}.
// Times are milliseconds (performance.now() or Date.now(), caller's choice —
// just be consistent). Every time-taking method defaults `now` to Date.now().
//
// Wave-2 extensions (research/piece-strings.md §2, §5, §6, §9;
// research/piece-magic.md D2/D4/D6), all backwards compatible:
//   - multi-mode (1..4) plucked-string vibration with up to 2 superposed
//     excitations and a pluck direction; displacementAt(t, now, {maxMode})
//   - vibrationHz = 7.5 - 3*lengthNorm, decayTauMs = 520 + 380*lengthNorm
//     (intentional feel change from 14-8*lengthNorm / flat 450 — the old
//     rates alias/buzz at 60fps; see piece-strings §2.3)
//   - degree / source ('user'|'preset'|...) / presetId fields on HarpString
//     (`origin` is kept as a synced alias of `source`)
//   - moveEndpoint() + retune(), dampExcitations(), markFading(now, fadeMs)
//   - StringModel.deleteString(), snapshot()/restore() for preset
//     batch-undo (one Undo unit restores the whole previous set)

import { dist, toPoint } from './gesture.js';

export const MAX_STRINGS = 12;
export const DEFAULT_FADE_MS = 600;
export const DEFAULT_COOLDOWN_MS = 150;
// Suggested minimum for anchoring (integrator shows the "too short" hint
// below this; StringModel.add itself only rejects zero-length/invalid).
export const MIN_STRING_LENGTH_NORM = 0.05;
// lengthNorm at which tension/colour reaches full (pink->cyan extreme).
export const TENSION_FULL_LENGTH = 0.75;
export const MAX_AMPLITUDE = 0.03; // stage units, peak visual displacement

// --- Multi-mode vibration constants (piece-strings §1.1) --------------------
export const VIBRATION_MODES = [1, 2, 3, 4];
export const DISPLACEMENT_CLAMP = 1.15 * MAX_AMPLITUDE; // superposition ceiling
export const INHARMONICITY_B = 0.0004; // f_n = n*f1*sqrt(1 + B*n^2)
export const MAX_EXCITATIONS = 2; // re-pluck superposes; 3rd replaces oldest
// Faster, more decisive fade for a user-caused pinch-hold delete (§6.3).
export const DELETE_FADE_MS = 280;

const clamp01 = (v) => (Number.isFinite(v) ? Math.min(1, Math.max(0, v)) : 0);
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

/** Length normalised by the stage diagonal: corner-to-corner = 1. */
export function lengthNorm(a, b) {
  const d = dist(a, b);
  return Number.isFinite(d) ? Math.min(1, d / Math.SQRT2) : 0;
}

/** Tension 0..1 from a lengthNorm value (grows as the string is pulled longer). */
export function tensionFromLength(norm) {
  return clamp01((Number.isFinite(norm) ? norm : 0) / TENSION_FULL_LENGTH);
}

/** Tension 0..1 for a string spanning a-b. */
export function tensionFor(a, b) {
  return tensionFromLength(lengthNorm(a, b));
}

/**
 * Scale degree 0..12 implied by a lengthNorm (13 degrees, longer = lower).
 * Mirrors audio.js noteFromLength: degree = round((1 - lengthNorm) * 12).
 */
export function degreeFromLengthNorm(norm) {
  return clamp(Math.round((1 - clamp01(norm)) * 12), 0, 12);
}

/** Visual fundamental frequency (Hz) for a lengthNorm: 7.5 short -> 4.5 long. */
export function vibrationHzFor(norm) {
  return 7.5 - 3.0 * clamp01(norm);
}

/** Visual decay e-folding time (ms) for a lengthNorm: 520 short -> 900 long. */
export function decayTauMsFor(norm) {
  return 520 + 380 * clamp01(norm);
}

/**
 * Normalised modal coefficients c_n/S for a pluck at fractional position p,
 * n = 1..maxMode, where c_n = sin(n*pi*p)/n^2 (exact Fourier series of a
 * triangular pluck shape) and S = max(0.35, sum sin^2(n*pi*p)/n^2) is the
 * peak normaliser: displacement at (t=p, dt=0) equals the excitation
 * amplitude for p in {0.25, 1/3, 0.5}. Plucking at p=0.5 kills even modes;
 * p=1/3 kills mode 3. Exported for tests/renderer shape tables.
 */
export function modeCoefficients(p, maxMode = 4) {
  const pp = clamp01(p);
  const top = clamp(Math.floor(maxMode) || 4, 1, 4);
  let s = 0;
  for (let n = 1; n <= 4; n++) {
    const sn = Math.sin(n * Math.PI * pp);
    s += (sn * sn) / (n * n);
  }
  const norm = Math.max(0.35, s);
  const out = [];
  for (let n = 1; n <= top; n++) {
    out.push(Math.sin(n * Math.PI * pp) / (n * n) / norm);
  }
  return out;
}

// white -> green -> gold -> pink -> cyan (extreme)
export const TENSION_STOPS = [
  { t: 0.0, rgb: [255, 255, 255] },
  { t: 0.35, rgb: [57, 255, 120] },
  { t: 0.6, rgb: [255, 200, 0] },
  { t: 0.85, rgb: [255, 80, 180] },
  { t: 1.0, rgb: [0, 255, 255] },
];

/** CSS colour for tension t (clamped 0..1): "rgb(r, g, b)". */
export function tensionColor(t) {
  const v = clamp01(t);
  const stops = TENSION_STOPS;
  if (v <= stops[0].t) return rgbString(stops[0].rgb);
  for (let i = 1; i < stops.length; i++) {
    if (v <= stops[i].t) {
      const lo = stops[i - 1];
      const hi = stops[i];
      const k = (v - lo.t) / (hi.t - lo.t);
      return rgbString(lo.rgb.map((c, j) => Math.round(c + (hi.rgb[j] - c) * k)));
    }
  }
  return rgbString(stops[stops.length - 1].rgb);
}

function rgbString([r, g, b]) {
  return `rgb(${r}, ${g}, ${b})`;
}

function normaliseDegree(degree) {
  if (degree === null || degree === undefined || !Number.isFinite(degree)) return null;
  return clamp(Math.round(degree), 0, 12);
}

/**
 * One anchored string. Created via StringModel.add (or directly).
 * Endpoints are copied — mutating the input points afterwards has no effect.
 *
 * Extra fields: `degree` (stored scale degree 0..12 for preset strings, or
 * null = derive from length), `source` ('user' default, 'preset', ...;
 * `origin` is a synced alias), `presetId`, `pinned` (grabbed: exempt from
 * cap-eviction while held), `grabbed` (renderer hint), `excitations`.
 */
export class HarpString {
  constructor(a, b, {
    now = Date.now(), id = null, fadeMs = DEFAULT_FADE_MS,
    cooldownMs = DEFAULT_COOLDOWN_MS,
    degree = null, source = null, origin = null, presetId = null, preset = null, presetIndex = null,
  } = {}) {
    this.a = toPoint(a);
    this.b = toPoint(b);
    if (!this.a || !this.b) throw new TypeError('HarpString: endpoints must be finite {x, y} points');
    this.id = id;
    this.createdAt = now;
    this.fadeMs = fadeMs;
    this.cooldownMs = cooldownMs;
    this.fading = false;
    this.fadeStartedAt = null;
    this.degree = normaliseDegree(degree);
    this._source = source || origin || 'user';
    this.presetId = presetId ?? preset ?? null;
    this.preset = this.presetId; // alias used by presets.js
    this.presetIndex = Number.isFinite(presetIndex) ? presetIndex : null;
    this.pinned = false;
    this.grabbed = false;
    this.stretch = null; // rubber-band deformation while held (.4)
    // Vibration state. `amplitude`/`pluckedAt`/`lastVelocity`/`pluckT`
    // describe the LATEST excitation (glow/cooldown code); `excitations`
    // holds up to MAX_EXCITATIONS for modal superposition.
    this.amplitude = 0; // stage units, peak at the pluck point
    this.pluckedAt = null;
    this.lastVelocity = 0;
    this.pluckT = 0.5; // where along the string it was last plucked
    this.excitations = []; // [{at, amplitude, p, dir}], oldest first
    // Shorter strings vibrate faster on screen (visual only, not pitch).
    this.retune();
  }

  /** 'user' | 'preset' | ... — `origin` below is the same field. */
  get source() { return this._source; }
  set source(v) { this._source = v || 'user'; }
  get origin() { return this._source; }
  set origin(v) { this._source = v || 'user'; }

  get endpoints() {
    return [{ ...this.a }, { ...this.b }];
  }

  get midpoint() {
    return { x: (this.a.x + this.b.x) / 2, y: (this.a.y + this.b.y) / 2 };
  }

  /** Raw length in stage units. */
  get length() {
    return dist(this.a, this.b);
  }

  /** Diagonal-normalised length 0..1 — feed this to the pitch mapper. */
  get lengthNorm() {
    return lengthNorm(this.a, this.b);
  }

  get tension() {
    return tensionFromLength(this.lengthNorm);
  }

  get color() {
    return tensionColor(this.tension);
  }

  /** Degree the pitch should use: stored degree if set, else from length. */
  get effectiveDegree() {
    return this.degree ?? degreeFromLengthNorm(this.lengthNorm);
  }

  /** Recompute visual vibration rate/decay from current length. */
  retune() {
    const norm = this.lengthNorm;
    this.vibrationHz = vibrationHzFor(norm);
    this.decayTauMs = decayTauMsFor(norm);
    return this;
  }

  /**
   * Move one endpoint ('a' | 'b') to `point`, clamped to the stage margin
   * [margin, 1-margin] on both axes. Returns false for an invalid point/end.
   * Options: `retune` (default true — pass false while drag-grabbing so the
   * vibration phase stays continuous; retune() once on commit),
   * `detach` (default false — true clears stored degree/presetId and sets
   * source='user', i.e. a preset string the user has made their own).
   */
  moveEndpoint(end, point, { margin = 0.02, retune = true, detach = false } = {}) {
    if (end !== 'a' && end !== 'b') return false;
    const p = toPoint(point);
    if (!p) return false;
    const m = clamp(Number.isFinite(margin) ? margin : 0.02, 0, 0.49);
    this[end] = { x: clamp(p.x, m, 1 - m), y: clamp(p.y, m, 1 - m) };
    if (detach) {
      this.degree = null;
      this.presetId = null;
      this.preset = null;
      this.presetIndex = null;
      this.source = 'user';
    }
    if (retune) this.retune();
    return true;
  }

  /** Scale live excitation amplitudes (grabbing a ringing string quietens it). */
  dampExcitations(factor = 0.4) {
    const f = clamp01(factor);
    for (const e of this.excitations) e.amplitude *= f;
    this.amplitude *= f;
    return this;
  }

  /**
   * Start fading. `fadeMsOverride` replaces this string's fade duration
   * (pinch-hold delete uses DELETE_FADE_MS=280, cap-eviction the default).
   * No-op (returns false) if already fading.
   */
  markFading(now = Date.now(), fadeMsOverride = null) {
    if (this.fading) return false;
    if (Number.isFinite(fadeMsOverride) && fadeMsOverride >= 0) this.fadeMs = fadeMsOverride;
    this.fading = true;
    this.fadeStartedAt = now;
    return true;
  }

  /** 1 while alive, ramps to 0 over fadeMs once fading. */
  opacityAt(now = Date.now()) {
    if (!this.fading) return 1;
    if (this.fadeMs <= 0) return 0;
    return clamp01(1 - (now - this.fadeStartedAt) / this.fadeMs);
  }

  /** True once fully faded and safe to drop (StringModel.prune does this). */
  isGone(now = Date.now()) {
    return this.fading && now - this.fadeStartedAt >= this.fadeMs;
  }

  canPluck(now = Date.now()) {
    if (this.fading) return false;
    return this.pluckedAt === null || now - this.pluckedAt >= this.cooldownMs;
  }

  /**
   * Pluck the string. Starts/continues vibration unless on cooldown or fading.
   * @param {number|object} velocity 0..1, or {velocity, atT, now, dir}
   * @param {number} [atT=0.5] pluck position along the string, 0 at a, 1 at b
   * @param {number} [now] ms timestamp
   * @param {number} [dir=1] sign of fingertip velocity along the string
   *   perpendicular at crossing; the string first deflects that way.
   * @returns {boolean} true if the pluck was accepted (play the note then)
   */
  pluck(velocity = 0.5, atT = 0.5, now = Date.now(), dir = 1) {
    if (velocity && typeof velocity === 'object') {
      ({ velocity = 0.5, atT = 0.5, now = Date.now(), dir = velocity.dir ?? velocity.direction ?? 1 } = velocity);
    }
    if (!this.canPluck(now)) return false;
    const v = clamp01(velocity);
    this.pluckT = clamp01(atT);
    this.lastVelocity = v;
    this.pluckedAt = now;
    // Plucking near an endpoint excites the fundamental less.
    this.amplitude = MAX_AMPLITUDE * v * (0.4 + 0.6 * Math.sin(Math.PI * this.pluckT));
    this.excitations.push({
      at: now,
      amplitude: this.amplitude,
      p: this.pluckT,
      dir: dir < 0 ? -1 : 1,
    });
    if (this.excitations.length > MAX_EXCITATIONS) {
      this.excitations.splice(0, this.excitations.length - MAX_EXCITATIONS);
    }
    return true;
  }

  /** Vibration envelope 0..1 (for glow/flash); decays after a pluck. */
  vibrationLevel(now = Date.now()) {
    if (this.pluckedAt === null || this.amplitude <= 0) return 0;
    const elapsed = Math.max(0, now - this.pluckedAt);
    return clamp01((this.amplitude / MAX_AMPLITUDE) * Math.exp(-elapsed / this.decayTauMs));
  }

  /**
   * Signed perpendicular displacement (stage units) at position t01 along
   * the string (0 at a, 1 at b) at time `now`. Multi-mode plucked-string
   * shape: sum over excitations and modes n=1..maxMode of
   * dir * amplitude * (sin(n*pi*p)/n^2/S) * sin(n*pi*t) * cos(2*pi*f_n*dt)
   * * exp(-dt/tau_n), with f_n = n*f1*sqrt(1+B*n^2) and
   * tau_n = tau1/(1+0.85*(n-1)) so high modes die first and the shape
   * rounds out. Exactly 0 at both endpoints; clamped to
   * +/-DISPLACEMENT_CLAMP. `maxMode` (option object or bare number) lets
   * the renderer cap modes under FPS pressure; mode 1 is never dropped.
   * Idle shimmer is a renderer effect and is deliberately NOT in here.
   */
  displacementAt(t01, now = Date.now(), opts = {}) {
    const maxModeRaw = typeof opts === 'number' ? opts : (opts?.maxMode ?? 4);
    const maxMode = clamp(Math.floor(maxModeRaw) || 4, 1, 4);
    if (!this.excitations.length) return 0;
    const t = clamp01(t01);
    if (t <= 0 || t >= 1) return 0;
    let sum = 0;
    for (const e of this.excitations) {
      const dt = now - e.at;
      if (dt < 0 || e.amplitude <= 0) continue;
      const coeffs = modeCoefficients(e.p, maxMode);
      for (let n = 1; n <= maxMode; n++) {
        const tauN = this.decayTauMs / (1 + 0.85 * (n - 1));
        const env = Math.exp(-dt / tauN);
        if (env < 0.001) continue;
        const f = n * this.vibrationHz * Math.sqrt(1 + INHARMONICITY_B * n * n);
        sum += e.dir * e.amplitude * coeffs[n - 1]
          * Math.sin(n * Math.PI * t)
          * Math.cos(2 * Math.PI * f * (dt / 1000))
          * env;
      }
    }
    return clamp(sum, -DISPLACEMENT_CLAMP, DISPLACEMENT_CLAMP);
  }

  /** Plain JSON-safe snapshot of this string (see StringModel.snapshot). */
  snapshot() {
    return {
      id: this.id,
      a: { ...this.a },
      b: { ...this.b },
      degree: this.degree,
      source: this.source,
      origin: this.source,
      presetId: this.presetId,
      preset: this.preset ?? this.presetId,
      presetIndex: Number.isFinite(this.presetIndex) ? this.presetIndex : null,
      createdAt: this.createdAt,
    };
  }
}

/**
 * The collection of anchored strings (max 12 alive; the oldest non-pinned
 * fades out when a 13th is added). Fading strings stay in `strings` until
 * prune(now) removes them — call prune once per frame; render with
 * opacityAt(now).
 */
export class StringModel {
  constructor({ max = MAX_STRINGS, fadeMs = DEFAULT_FADE_MS, cooldownMs = DEFAULT_COOLDOWN_MS } = {}) {
    this.max = Math.max(1, Math.floor(max) || MAX_STRINGS);
    this.fadeMs = fadeMs;
    this.cooldownMs = cooldownMs;
    this._strings = [];
    this._nextId = 1;
  }

  /** All strings not yet pruned, oldest first (includes fading). Copy. */
  get strings() {
    return [...this._strings];
  }

  /** Strings still alive (not fading). */
  get active() {
    return this._strings.filter((s) => !s.fading);
  }

  get activeCount() {
    return this._strings.reduce((n, s) => n + (s.fading ? 0 : 1), 0);
  }

  /** Find a string by id (or pass a HarpString through). Null if absent. */
  get(stringOrId) {
    if (stringOrId && typeof stringOrId === 'object') {
      return this._strings.includes(stringOrId) ? stringOrId : null;
    }
    return this._strings.find((s) => s.id === stringOrId) ?? null;
  }

  /**
   * Anchor a new string between a and b.
   * `add(a, b, now, {degree, source, presetId})` or `add(a, b, {now, ...})`.
   * @returns {HarpString|null} the string, or null for invalid/zero-length.
   *   If this exceeds `max` alive strings, the oldest alive non-pinned one
   *   starts fading (a grabbed/pinned string is never evicted from under
   *   the user's hand; if every other string is pinned the cap is exceeded
   *   rather than stealing one).
   */
  add(a, b, now = Date.now(), opts = {}) {
    if (now && typeof now === 'object') {
      opts = now;
      now = opts.now ?? Date.now();
    }
    const pa = toPoint(a);
    const pb = toPoint(b);
    if (!pa || !pb || dist(pa, pb) <= 1e-9) return null;
    this.prune(now);
    const s = new HarpString(pa, pb, {
      now,
      id: this._nextId++,
      fadeMs: opts.fadeMs ?? this.fadeMs,
      cooldownMs: opts.cooldownMs ?? this.cooldownMs,
      degree: opts.degree ?? null,
      source: opts.source ?? opts.origin ?? null,
      presetId: opts.presetId ?? opts.preset ?? null,
      presetIndex: opts.presetIndex ?? null,
    });
    this._strings.push(s);
    let excess = this.activeCount - this.max;
    for (const candidate of this._strings) {
      if (excess <= 0) break;
      if (candidate === s || candidate.fading || candidate.pinned) continue;
      candidate.markFading(now);
      excess--;
    }
    return s;
  }

  /**
   * Delete one string (pinch-hold delete): it starts fading over
   * `fadeMs` (default DELETE_FADE_MS=280, decisive) and prune() drops it.
   * Accepts a HarpString or an id. Returns the string, or null if it is
   * not in the model or already fading. The caller keeps a snapshot()
   * first if it wants delete-undo.
   */
  deleteString(stringOrId, now = Date.now(), { fadeMs = DELETE_FADE_MS } = {}) {
    if (now && typeof now === 'object') {
      ({ fadeMs = DELETE_FADE_MS } = now);
      now = now.now ?? Date.now();
    }
    const s = this.get(stringOrId);
    if (!s || s.fading) return null;
    s.pinned = false;
    s.grabbed = false;
    s.markFading(now, fadeMs);
    return s;
  }

  /** Alias for deleteString. */
  removeString(stringOrId, now, opts) {
    return this.deleteString(stringOrId, now, opts);
  }

  /** Fade out the newest alive string. Returns it, or null if none. */
  undo(now = Date.now()) {
    for (let i = this._strings.length - 1; i >= 0; i--) {
      if (!this._strings[i].fading) {
        this._strings[i].markFading(now);
        return this._strings[i];
      }
    }
    return null;
  }

  /** Fade out every alive string. Returns how many were cleared. */
  clear(now = Date.now()) {
    let n = 0;
    for (const s of this._strings) {
      if (!s.fading) {
        s.markFading(now);
        n++;
      }
    }
    return n;
  }

  /** Drop strings whose fade has finished. Returns how many were removed. */
  prune(now = Date.now()) {
    const before = this._strings.length;
    this._strings = this._strings.filter((s) => !s.isGone(now));
    return before - this._strings.length;
  }

  /**
   * Snapshot the alive set for preset batch-undo (piece-magic D2: applying
   * a preset is ONE Undo unit that restores the previous set whole).
   * Plain JSON-safe object, deep-copied: mutating it (or the strings)
   * afterwards affects nothing. Fading strings are excluded unless
   * {includeFading:true}. Order (oldest first), ids, endpoints, degree,
   * source and presetId are all preserved.
   */
  snapshot({ includeFading = false } = {}) {
    const list = includeFading ? this._strings : this.active;
    return {
      version: 1,
      nextId: this._nextId,
      strings: list.map((s) => s.snapshot()),
    };
  }

  /**
   * Replace the whole set with a snapshot() (batch-undo / preset restore).
   * Restored strings are alive immediately (no fade-in in the model — the
   * renderer may animate), keep their ids/order/degree/source/createdAt,
   * and start silent (excitations cleared). Any current strings, fading
   * or not, are dropped. If the snapshot holds more than `max`, the
   * newest `max` are kept. Returns the restored strings (oldest first),
   * or null — with no mutation — for an invalid snapshot.
   */
  restore(snapshot, now = Date.now()) {
    if (!snapshot || !Array.isArray(snapshot.strings)) return null;
    const entries = snapshot.strings.slice(-this.max);
    const restored = [];
    for (const entry of entries) {
      const pa = toPoint(entry?.a);
      const pb = toPoint(entry?.b);
      if (!pa || !pb || dist(pa, pb) <= 1e-9) return null; // validate all first
      restored.push(new HarpString(pa, pb, {
        now: Number.isFinite(entry.createdAt) ? entry.createdAt : now,
        id: Number.isFinite(entry.id) ? entry.id : null,
        fadeMs: this.fadeMs,
        cooldownMs: this.cooldownMs,
        degree: entry.degree ?? null,
        source: entry.source ?? entry.origin ?? null,
        presetId: entry.presetId ?? entry.preset ?? null,
        presetIndex: entry.presetIndex ?? null,
      }));
    }
    this._strings = restored;
    const maxId = restored.reduce((m, s) => Math.max(m, s.id ?? 0), 0);
    // Monotonic: never reuse an id, even one belonging to a string the
    // restore just dropped (suppressions/undo entries may reference it).
    this._nextId = Math.max(
      this._nextId,
      Number.isFinite(snapshot.nextId) ? snapshot.nextId : 1,
      maxId + 1,
    );
    // Strings restored without ids get fresh ones, in order.
    for (const s of restored) if (s.id === null) s.id = this._nextId++;
    return [...restored];
  }
}
